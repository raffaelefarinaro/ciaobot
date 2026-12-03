import { expect, test } from '@playwright/test'
import { boot, horizontalOverflow, isolate, TOUCH_FLOOR } from '../support/app'
import { UNSURE_FIXTURE_ITEMS } from '../../src/stories/unsureFixture'

const questionId = `q-${'a'.repeat(32)}`
const text = 'Should we keep these deprecated prep notes as a historical reference?'

for (const viewport of [{ width: 1440, height: 960 }, { width: 390, height: 844 }]) {
  test(`an Unsure question keeps answers and approval separate at ${viewport.width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize(viewport)
    await isolate(page, `memory-queue-question-${testInfo.workerIndex}`)
    const items = UNSURE_FIXTURE_ITEMS.slice(0, 2)
    const sent: unknown[] = []
    const errors: string[] = []
    page.on('pageerror', error => { errors.push(error.message) })
    await page.route('**/api/memory/unsure?*', route => route.fulfill({ json: {
      workspace: 'alpha', path: 'memory-vault/alpha/Workspace/Unsure.md', found: true,
      items, counts: { waiting: items.length, ticked: 0 },
    } }))
    const question = {
      id: questionId, item_id: items[1].id, revision: 1, status: 'open', question: text,
      choices: [{ id: 'keep', label: 'Keep as a historical reference' }, { id: 'compare', label: 'Compare with the replacement first' }],
      sources: [{ path: 'Projects/SDK Prep.md', label: 'SDK prep notes' }],
    }
    await page.route('**/api/memory/managed-queue?*', route => {
      const request = route.request()
      if (request.method() === 'GET') return route.fulfill({ json: { workspace: 'alpha', questions: [question] } })
      sent.push(request.postDataJSON())
      return route.fulfill({ json: {
        ...question, revision: 2, status: 'answered', answer: { choice: 'keep', comment: 'It explains the old format.' },
      } })
    })

    await boot(page, `/memory/queue?question=${questionId}`, '#mu-detail-title')
    const card = page.getByRole('region', { name: text }).last()
    await expect(card.getByRole('heading', { name: text })).toBeVisible()
    await expect(card.getByRole('button', { name: 'SDK prep notes' })).toBeVisible()
    await expect(page.getByRole('button', { name: /^Approve/ })).toHaveCount(0)
    await card.getByRole('radio', { name: 'Keep as a historical reference' }).check()
    await card.getByRole('textbox', { name: 'Add context (optional)' }).fill('It explains the old format.')
    expect((await horizontalOverflow(page)).overflow).toBeLessThanOrEqual(0)
    const submit = card.getByRole('button', { name: 'Send answer' })
    expect((await submit.boundingBox())!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR)
    await page.screenshot({ path: testInfo.outputPath('queue-question.png') })
    await submit.click()
    await expect(card.getByRole('status')).toHaveText('Answer sent')
    await expect(page).toHaveURL(new RegExp(`/memory/queue\\?question=${questionId}$`))
    expect(sent).toEqual([{
      action: 'answer_question', question_id: questionId, revision: 1,
      choice: 'keep', comment: 'It explains the old format.',
    }])
    expect(errors).toEqual([])
  })
}
