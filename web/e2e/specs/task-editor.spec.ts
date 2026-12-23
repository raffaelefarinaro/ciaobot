import { expect, test, type Page } from '@playwright/test'
import { boot, isolate, quiesce, TOUCH_FLOOR } from '../support/app'

async function openDuringRefresh(page: Page, id: string) {
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  const detail = `**/api/tasks/${id}?*`
  await page.route(detail, async route => {
    const response = await route.fetch()
    await held
    await route.fulfill({ response })
  })
  try {
    const started = page.waitForRequest(detail)
    await boot(page, `/tasks/${id}`, '#task-detail-name')
    await started
    await expect.poll(async () => (await (await page.request.get('/__fixture__/ws-count')).json()).open).toBeGreaterThan(0)
    // The event reloads task signals, then the board. Both reads must overtake
    // the open editor's pending detail request.
    let lists = 0
    page.on('response', response => {
      if (new URL(response.url()).pathname === '/api/tasks' && response.ok()) lists++
    })
    await page.request.post('/__fixture__/inbox', { data: { events: [{ type: 'tasks_changed', workspace: 'alpha' }] } })
    await expect.poll(() => lists).toBeGreaterThanOrEqual(2)
  } finally {
    release()
  }
}

for (const width of [1440, 390]) {
  test.describe(`task editor at ${width}px`, () => {
    test.use({ viewport: { width, height: 900 }, hasTouch: width === 390 })

    for (const entry of ['board', 'direct link during refresh']) test(`explicitly confirms a procedure from the ${entry}`, async ({ page }, testInfo) => {
      await isolate(page, `task-reuse-${testInfo.testId}`)
      const { tasks } = await (await page.request.get('/api/tasks?workspace=alpha')).json()
      const row = {
        ...tasks[0], title: 'Review the weekly report', status: 'in_review', assignee: 'agent',
        attempt_state: 'ready_for_review', live_attempt_id: 'att-review', attempt_id: 'att-review', chat_id: 'alpha-chat-2',
        updates: [{ id: 'note', actor: 'agent', text: 'Procedure: weekly-report', recorded_at: '2026-03-01T09:00:00Z' }],
      }
      await page.request.post('/__fixture__/inbox', { data: { tasks: { alpha: [row] } } })
      if (entry === 'board') {
        await boot(page, '/tasks', '.task-lanes')
        await page.locator('.task-open').first().press('Enter')
      } else {
        await openDuringRefresh(page, row.id)
      }
      await expect(page.locator('.task-note').filter({ hasText: 'Procedure: weekly-report' })).toBeVisible()
      await page.getByRole('radio', { name: 'Done', exact: true }).click()
      const sheet = page.locator('.task-resolution-sheet')
      await expect(sheet.locator('textarea')).toHaveCount(1)
      const feedback = sheet.getByRole('textbox', { name: /Anything worth remembering/ })
      const reuse = sheet.getByRole('checkbox', { name: 'Confirm reuse of weekly-report' })
      const label = sheet.locator('.task-confirm-reuse')
      await expect(reuse).toBeVisible()
      await expect(reuse).not.toBeChecked()
      await expect(feedback).toHaveValue('')
      await expect(feedback).toHaveAccessibleDescription('What worked, what you corrected, or what you’d like done differently next time.')
      if (width === 390) {
        await page.locator('html').evaluate(el => el.classList.remove('theme-light'))
        await quiesce(page)
        const box = (await label.boundingBox())!
        expect(box.height).toBeGreaterThanOrEqual(TOUCH_FLOOR)
        expect(box.x).toBeGreaterThanOrEqual(0)
        expect(box.x + box.width).toBeLessThanOrEqual(width)
      }
      await page.screenshot({ path: testInfo.outputPath(`reuse-${width}.png`) })
      await feedback.fill('Reviewed the totals.')
      if (width === 390) await label.tap()
      else await reuse.press('Space')
      await expect(reuse).toBeChecked()
      await expect(feedback).toHaveValue('Reviewed the totals.')
      await page.screenshot({ path: testInfo.outputPath(`confirmed-${width}.png`) })
      if (entry === 'board') await reuse.uncheck()
      await page.route('**/api/tasks/*/complete', route => route.fulfill({ json: {
        workspace: 'alpha', task: { ...row, status: 'done', revision: 'b'.repeat(64), live_attempt_id: '', attempt_id: '', chat_id: '' },
      } }))
      const sent = page.waitForRequest('**/api/tasks/*/complete')
      await sheet.getByRole('button', { name: 'Approve', exact: true }).click()
      expect((await sent).postDataJSON()).toEqual({
        workspace: 'alpha', expected_revision: row.revision, resolution: 'Reviewed the totals.',
        ...(entry === 'board' ? {} : { reason: 'Reused: weekly-report' }),
      })
      await expect(sheet).toHaveCount(0)
    })

    test('contains resized text fields and closes after completion with keyboard focus on the board', async ({ page }, testInfo) => {
      await isolate(page, `task-editor-${width}`)
      await page.route('**/api/tasks/*/complete', async route => {
        const read = await page.request.get(route.request().url().replace('/complete', ''))
        const payload = await read.json()
        await route.fulfill({ json: { ...payload, task: {
          ...payload.task, status: 'done', revision: 'b'.repeat(64),
          completed_at: new Date().toISOString(), resolution: '', completions: [],
        } } })
      })
      // Done is collapsed by default; this spec follows focus to the completed card in its lane.
      await page.addInitScript(() => localStorage.setItem('ciao.tasks.doneShown', '1'))
      await boot(page, '/tasks', '.task-lanes')
      await page.locator('.task-open').first().focus()
      await page.keyboard.press('Enter')
      await expect(page.locator('#task-detail-name')).toBeFocused()
      await page.locator('.task-body').click()
      const field = page.locator('#task-detail-body')
      await expect(field).toBeFocused()
      // Simulate an extreme resize; CSS must clamp both dimensions.
      await field.evaluate(el => {
        el.style.width = '2000px'
        el.style.height = '2000px'
      })
      const bounds = await field.boundingBox()
      const form = await page.locator('.task-form').boundingBox()
      expect(bounds!.width).toBeLessThan(form!.width)
      expect(bounds!.height).toBeLessThanOrEqual(450)
      expect(await field.evaluate(el => getComputedStyle(el).resize)).toBe('vertical')
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
      await page.screenshot({ path: testInfo.outputPath('editor-light.png'), fullPage: true })
      await page.locator('html').evaluate(el => el.classList.remove('theme-light'))
      await page.screenshot({ path: testInfo.outputPath('editor-dark.png'), fullPage: true })
      await page.getByRole('radio', { name: 'Done', exact: true }).click()
      await expect(page.locator('#task-resolution-text')).toBeFocused()
      const completion = page.locator('.task-resolution-sheet')
      await expect(completion.getByRole('heading', { name: 'Complete task' })).toBeVisible()
      await expect(completion.getByRole('textbox', { name: /Anything worth remembering/ })).toHaveValue('')
      await expect(completion.getByRole('checkbox')).toHaveCount(0)
      await page.screenshot({ path: testInfo.outputPath(`completion-${width}.png`) })
      const actions = page.locator('.task-resolution-sheet .form-actions button')
      await expect(actions).toHaveCount(2)
      await expect(actions).toHaveText(['Mark done', 'Cancel'])
      if (width === 390) {
        // The sheet has just mounted: measure it only once its styles have applied.
        await quiesce(page)
        expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches), 'touch emulation is a coarse pointer').toBe(true)
        expect((await page.getByRole('button', { name: 'Mark done' }).boundingBox())!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR)
      }
      await page.getByRole('button', { name: 'Mark done' }).click()
      await expect(page.locator('#task-detail-name')).toHaveCount(0)
      await expect(page.locator('.task-card--done .task-open')).toBeFocused()
      await expect(page).toHaveURL(/\/tasks$/)
      // 200% zoom's equivalent CSS viewport also keeps the field in the sheet.
      await page.setViewportSize({ width: Math.round(width / 2), height: 450 })
      await page.keyboard.press('Enter')
      await page.locator('.task-body').click()
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    })
  })
}
