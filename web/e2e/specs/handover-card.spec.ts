import { expect, test } from '@playwright/test'
import { COMPOSER, boot, isolate, TOUCH_FLOOR } from '../support/app'

/**
 * A provider handover is drawn as the injected-turn notice card, collapsed,
 * with the exact pack the new agent received one disclosure away (#2397).
 * Checked on a phone, where the header's facts must stay inside the card.
 */
test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })

test.describe('handover card', () => {
  test.beforeEach(async ({ page }, testInfo) => {
    await isolate(page, `handover-card-${testInfo.workerIndex}`)
  })

  test('draws the marker as a collapsed card that reveals what the agent received', async ({ page }) => {
    await boot(page, '/chat/alpha-chat-1', COMPOSER)
    await page.evaluate(() => fetch('/__fixture__/transcript', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ shape: 'handover' }),
    }))
    await page.reload()

    const card = page.locator('.injected-card--handover')
    await expect(card).toHaveCount(1)
    await expect(card.locator('.injected-card-kind')).toHaveText('Handed over')
    await expect(page.locator('.message.system', { hasText: 'Handed over from' })).toHaveCount(0)
    const toggle = card.locator('.injected-card-toggle')
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    const cardBox = (await card.boundingBox())!
    const toggleBox = (await toggle.boundingBox())!
    expect(toggleBox.height).toBeGreaterThanOrEqual(TOUCH_FLOOR)
    expect(toggleBox.x + toggleBox.width).toBeLessThanOrEqual(cardBox.x + cardBox.width + 0.5)
    await card.screenshot({ path: test.info().outputPath('handover-collapsed.png') })

    await toggle.click()
    await card.getByText('Show what the agent received').click()
    const region = card.getByRole('region', { name: 'What the agent received' })
    await expect(region).toContainText('<provider-handover>')
    await expect(region).toContainText('Assistant: The native wizard worker hit the usage limit mid-change.')
    await card.screenshot({ path: test.info().outputPath('handover-open.png') })
  })

  test('offers Continue after a failed turn and runs the request once confirmed', async ({ page }) => {
    await boot(page, '/chat/alpha-chat-1', COMPOSER)
    const chat = {
      failure_id: 'failure-1', session_id: '', user_turn_count: 1,
      last_error: 'Provider authentication failed.', replay_eligible: true,
    }
    await page.evaluate(async (row) => {
      const post = (path: string, body: unknown) => fetch(path, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      })
      await post('/__fixture__/transcript', { shape: 'handover-failed' })
      await post('/__fixture__/inbox', { chats: { 'alpha-chat-1': row } })
    }, chat)
    const sent: unknown[] = []
    await page.route('**/api/chats/alpha-chat-1/retry', async route => {
      sent.push(route.request().postDataJSON())
      const current = await (await page.request.get('/api/chats/alpha-chat-1')).json()
      await route.fulfill({ json: { ...current, failure_id: '', replay_eligible: false } })
    })
    await page.reload()

    const card = page.locator('.injected-card--handover')
    const button = card.getByRole('button', { name: 'Continue', exact: true })
    await expect(button).toBeVisible()
    await expect(page.getByRole('button', { name: 'Retry', exact: true })).toHaveCount(0)
    const box = (await button.boundingBox())!
    expect(box.height).toBeGreaterThanOrEqual(TOUCH_FLOOR)
    await page.screenshot({ path: test.info().outputPath('handover-continue.png') })

    await button.click()
    expect(sent).toEqual([])
    await page.getByRole('button', { name: 'Retry request' }).click()
    await expect.poll(() => sent).toEqual([{ action: 'confirm_replay', failure_id: 'failure-1' }])
    await expect(button).toHaveCount(0)
  })
})
