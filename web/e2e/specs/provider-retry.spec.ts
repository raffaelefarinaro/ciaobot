import { expect, test } from '@playwright/test'
import { snapshot } from '../../src/test/agUiFixtures'
import { boot, COMPOSER, isolate } from '../support/app'

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })

test('a direct retry warns inline and submits exactly one verified replay', async ({ page }, info) => {
  await isolate(page, info.testId)
  const reason = 'opencode could not complete the turn. Provider authentication failed.'
  const failure = {
    failure_id: 'auth-failure', replay_eligible: true, session_id: '', user_turn_count: 1,
    provider: 'opencode', model: 'openai/gpt-5', last_error: reason,
  }
  await page.request.post('/__fixture__/inbox', { data: { chats: { 'alpha-chat-1': failure } } })
  await page.route('**/api/chats/alpha-chat-1/messages*', route => route.fulfill({ json: {
    events: snapshot([
      { role: 'user', content: 'Review the weekly report', turn_index: 0, i: 0 },
      { role: 'assistant', content: reason, is_error: true, i: 1 },
    ]), total: 2, offset: 0, limit: 50, hasMore: false, nextOffset: null,
  } }))
  const sent: unknown[] = []
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  await page.route('**/api/chats/alpha-chat-1/retry', async route => {
    sent.push(route.request().postDataJSON())
    await pending
    const current = await (await page.request.get('/api/chats/alpha-chat-1')).json()
    await route.fulfill({ json: { ...current, failure_id: '', replay_eligible: false } })
  })
  await boot(page, '/chat/alpha-chat-1', COMPOSER)
  const button = page.locator('.error-actions').getByRole('button', { name: 'Retry', exact: true })
  await expect(button).toBeEnabled()
  const login = page.getByRole('button', { name: 'Sign in via terminal' })
  await expect(login).toBeVisible()
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 844 })
    const retryBox = (await button.boundingBox())!
    const loginBox = (await login.boundingBox())!
    expect(loginBox.height).toBeGreaterThanOrEqual(44)
    for (const key of ['y', 'height', 'width'] as const) {
      expect(Math.abs(loginBox[key] - retryBox[key])).toBeLessThan(1)
    }
  }
  await expect(page.getByText(/Retrying the original request may repeat work/)).toBeVisible()
  await page.screenshot({ path: info.outputPath('provider-retry.png') })
  try {
    await button.tap()
    await expect.poll(() => sent).toEqual([{ action: 'confirm_replay', failure_id: failure.failure_id }])
    await expect(button).toBeDisabled()
    await expect(page.getByText('Retry the original request?')).toHaveCount(0)
  } finally {
    release()
    // Let the retry handler read the fixture and fulfill before page teardown.
    await page.unrouteAll({ behavior: 'wait' })
  }
})
