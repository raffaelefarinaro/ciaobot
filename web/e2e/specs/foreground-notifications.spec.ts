import { test, expect } from '@playwright/test'
import { boot, COMPOSER, isolate } from '../support/app'

test('visible page acknowledges and renders distinct foreground notices', async ({ page }) => {
  await isolate(page, 'foreground-notifications')
  await boot(page, '/chat/alpha-chat-1', COMPOSER)
  for (const body of ['Waiting for approval', 'Which branch?', 'Which branch?']) {
    const shown = await page.evaluate(async body => {
      const channel = new MessageChannel()
      const reply = new Promise(resolve => { channel.port1.onmessage = ev => resolve(ev.data.shown) })
      navigator.serviceWorker.dispatchEvent(new MessageEvent('message', {
        data: { type: 'push-foreground', chat_id: 'alpha-chat-2', title: 'Ciaobot', body },
        ports: [channel.port2],
      }))
      return reply
    }, body)
    expect(shown).toBe(true)
  }
  await expect(page.getByText('Waiting for approval', { exact: true })).toBeVisible()
  await expect(page.getByText('Which branch?', { exact: true })).toBeVisible()
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('ciao-unread') || '{}')['alpha-chat-2'])).toBe(1)
  const nativeReceipt = (chat: string) => page.evaluate(chat_id =>
    !window.dispatchEvent(new CustomEvent('ciaobot-check-notification', {
      cancelable: true, detail: { chat_id, title: 'Ciaobot', body: 'Which branch?' },
    })), chat)
  expect(await nativeReceipt('alpha-chat-2')).toBe(true)
  expect(await nativeReceipt('beta-chat-1')).toBe(false)
  const otherWorkspaceShown = await page.evaluate(async () => {
    const channel = new MessageChannel()
    const reply = new Promise(resolve => { channel.port1.onmessage = ev => resolve(ev.data.shown) })
    navigator.serviceWorker.dispatchEvent(new MessageEvent('message', {
      data: { type: 'push-foreground', chat_id: 'beta-chat-1', title: 'Beta', body: 'Review the beta result' },
      ports: [channel.port2],
    }))
    return reply
  })
  await expect(page.getByText('Review the beta result', { exact: true })).toHaveCount(0)
  expect(otherWorkspaceShown).toBe(false)
})
