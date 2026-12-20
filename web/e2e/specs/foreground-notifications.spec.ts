import { snapshot } from '../../src/test/agUiFixtures'
import { test, expect, type Page } from '@playwright/test'
import { boot, COMPOSER, isolate } from '../support/app'

function handoff(page: Page, kind: string, chat_id: string, body: string, event_id = `${kind}-1`, native = false, timeout = 1500) {
  return page.evaluate(async ({ detail, native, timeout }) => {
    const channel = new MessageChannel()
    const reply = new Promise(resolve => { channel.port1.onmessage = ev => resolve(ev.data.shown) })
    const target = native ? window : navigator.serviceWorker
    target.dispatchEvent(new MessageEvent(native ? 'ciaobot-present-notification' : 'message', {
      data: { type: 'push-foreground-event', title: 'Ciaobot', deadline: Date.now() + timeout, ...detail }, ports: [channel.port2],
    }))
    return reply
  }, { detail: { kind, chat_id, body, event_id }, native, timeout })
}

test('different kinds with identical text get distinct visible notices', async ({ page }) => {
  await isolate(page, 'foreground-notifications')
  await boot(page, '/chat/alpha-chat-1', COMPOSER)
  const body = 'Which branch?'
  for (const kind of ['approval', 'question', 'question']) {
    expect(await handoff(page, kind, 'alpha-chat-2', body)).toBe(true)
  }
  for (const kind of ['approval', 'question']) {
    await expect(page.locator(`.toast[data-notification-kind="${kind}"]`).getByText(body, { exact: true })).toBeVisible()
  }
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('ciao-unread') || '{}')['alpha-chat-2'])).toBe(1)
  expect(await handoff(page, 'result', 'beta-chat-1', body, 'native-other', true)).toBe(false)
  expect(await handoff(page, 'result', 'beta-chat-1', 'Review the beta result')).toBe(false)
  await expect(page.getByText('Review the beta result', { exact: true })).toHaveCount(0)
  for (const native of [false, true]) {
    expect(await handoff(page, 'result', 'alpha-chat-2', 'Expired result', 'expired', native, -1)).toBe(false)
  }
  await expect(page.getByText('Expired result', { exact: true })).toHaveCount(0)
})

test('off-chat replies update unread quietly through either handoff', async ({ page }) => {
  await isolate(page, 'quiet-results')
  await boot(page, '/chat/alpha-chat-1', COMPOSER)
  for (const native of [false, true]) {
    expect(await handoff(page, 'result', 'alpha-chat-2', 'Done', `reply-${native}`, native)).toBe(true)
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem('ciao-unread') || '{}')['alpha-chat-2'])).toBe(1)
    await expect(page.locator('.toast')).toHaveCount(0)
  }
  for (const native of [false, true]) {
    expect(await handoff(page, 'result', 'alpha-chat-2', 'Loop stopped', 'notice:stop', native)).toBe(true)
    await expect(page.locator('.toast')).toHaveCount(1)
    await expect(page.locator('.toast')).toContainText('Loop stopped')
  }
})

test('a visible assistant reply cannot acknowledge an approval or question with identical text', async ({ page }) => {
  await isolate(page, 'foreground-notification-reply')
  const body = 'Which branch?'
  await page.route('**/api/chats/alpha-chat-1/messages*', route => route.fulfill({ json: snapshot([
    { role: 'assistant', content: body, sent_at: '2026-01-01T09:50:00Z', turn_index: 0 },
  ]) }))
  await boot(page, '/chat/alpha-chat-1', COMPOSER)
  await expect(page.locator('.message.assistant .message-content')).toHaveText(body)
  expect(await handoff(page, 'result', 'alpha-chat-1', body, 'previous', true)).toBe(true)
  expect(await handoff(page, 'result', 'alpha-chat-1', body, 'current', true)).toBe(true)
  await expect(page.locator('.toast')).toHaveCount(0)
  expect(await handoff(page, 'question', 'alpha-chat-1', body)).toBe(false)
  expect(await handoff(page, 'approval', 'alpha-chat-1', body)).toBe(false)
})
