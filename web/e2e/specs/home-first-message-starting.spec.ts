import { expect, test } from '@playwright/test'
import { boot, isolate } from '../support/app'

/**
 * A phone-sized Home send opens the new chat before its chat socket is open.
 * The first message must show Working/Thinking and Stop at once, not sit
 * beside an idle composer until a retry notices the socket.
 */
test.describe('Home first message starting state', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, colorScheme: 'dark' })

  test('shows Working and Stop immediately while the chat socket connects', async ({ page }, info) => {
    await isolate(page, `home-first-message-starting-${info.testId}`)
    await page.addInitScript(() => {
      // Native iOS voice controls in the composer (the TestFlight shape).
      const w = window as unknown as { ciaoManualVoice?: boolean; webkit?: unknown }
      w.ciaoManualVoice = true
      w.webkit = { messageHandlers: { ciaoVoice: { postMessage: () => {} } } }
    })
    await page.addInitScript(() => {
      const Native = window.WebSocket
      const state = window as unknown as { __homeChatSocketSent?: number; __releaseHomeChatSocket?: () => void }
      state.__homeChatSocketSent = 0
      function HoldingWebSocket(this: unknown, url: string, protocols?: string | string[]) {
        if (!String(url).includes('/ws/chat/home-new-chat')) return new Native(url, protocols)
        const real = new Native(url, protocols)
        const queued: Array<() => void> = []
        let released = false
        const proxy = {
          url: real.url,
          readyState: Native.CONNECTING as number,
          onopen: null as ((event: Event) => void) | null,
          onmessage: null as ((event: MessageEvent) => void) | null,
          onclose: null as ((event: CloseEvent) => void) | null,
          onerror: null as ((event: Event) => void) | null,
          send(data: string | ArrayBufferLike | Blob | ArrayBufferView) {
            // The socket also announces focus on open. Count actual turn
            // submissions so a control frame cannot satisfy the assertion.
            if (typeof data === 'string' && JSON.parse(data).runId) {
              state.__homeChatSocketSent = (state.__homeChatSocketSent ?? 0) + 1
            }
            real.send(data)
          },
          close() { real.close() },
        }
        real.onopen = event => {
          const open = () => { proxy.readyState = Native.OPEN; proxy.onopen?.(event) }
          if (released) open(); else queued.push(open)
        }
        real.onmessage = event => {
          if (released) proxy.onmessage?.(event); else queued.push(() => proxy.onmessage?.(event))
        }
        real.onclose = event => {
          if (released) proxy.onclose?.(event); else queued.push(() => proxy.onclose?.(event))
        }
        real.onerror = event => {
          if (released) proxy.onerror?.(event); else queued.push(() => proxy.onerror?.(event))
        }
        state.__releaseHomeChatSocket = () => {
          if (released) return
          released = true
          state.__releaseHomeChatSocket = undefined
          for (const run of queued.splice(0)) run()
        }
        return proxy
      }
      Object.assign(HoldingWebSocket, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 })
      HoldingWebSocket.prototype = Native.prototype
      window.WebSocket = HoldingWebSocket as unknown as typeof WebSocket
    })
    await page.route('**/api/projects/alpha-general/chats', async route => {
      if (route.request().method() !== 'POST') return route.continue()
      await route.fulfill({ json: {
        chat_id: 'home-new-chat', project_id: 'alpha-general', title: 'New Chat',
        provider: 'claude', model: 'sonnet', mode: 'default', session_id: '',
        created_at: '2026-01-02T12:00:00Z', last_activity_at: '2026-01-02T12:00:00Z', archived: false,
      } })
    })

    await boot(page, '/', '#home-intake-prompt')
    await page.locator('#home-intake-prompt').fill('Check the images on the server')
    await page.locator('.home-intake').getByRole('button', { name: 'Send', exact: true }).click()

    await expect(page).toHaveURL(/\/chat\/home-new-chat$/)
    const transcript = page.locator('.chat-panel .messages')
    await expect(transcript.locator('.message-wrap.user')).toContainText('Check the images on the server')
    await expect(transcript.locator('.trace-block.live .trace-summary')).toContainText('Working')
    await expect(transcript.locator('.trace-block.live .live-preview-text')).toHaveText('Thinking…')
    await expect(page.locator('.chat-panel .send-btn.is-stop')).toBeVisible()
    await expect(page.locator('.chat-panel .voice-start')).toHaveCount(0)
    // This is the only working chat. The title counts activity in other chats.
    const current = page.locator('.chat-title-row .title-rail-item[aria-current="page"]')
    await expect(current).toBeVisible()
    await expect(current.getByText('1', { exact: true })).toHaveCount(0)
    await expect(page.locator('.chat-title-row .title-rail-track')).toHaveCount(0)
    await page.screenshot({ path: info.outputPath('home-first-message-starting-mobile.png') })

    // Once the socket opens the same Working row and Stop stay in place.
    await page.evaluate(() => (window as unknown as { __releaseHomeChatSocket?: () => void }).__releaseHomeChatSocket?.())
    await expect.poll(() => page.evaluate(() => (window as unknown as { __homeChatSocketSent?: number }).__homeChatSocketSent ?? 0)).toBe(1)
    await expect(transcript.locator('.trace-block.live .trace-summary')).toContainText('Working')
    await expect(page.locator('.chat-panel .send-btn.is-stop')).toBeVisible()
    await expect(transcript.locator('.message-wrap.user')).toHaveCount(1)
    await page.screenshot({ path: info.outputPath('home-first-message-connected-mobile.png') })
  })
})
