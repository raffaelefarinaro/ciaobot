import { expect, test } from '@playwright/test'
import { snapshot } from '../../src/test/agUiFixtures'
import { boot, COMPOSER, isolate, settled } from '../support/app'

const reply = 'The preview is ready. The release is scheduled for Friday.'
const warning = 'Warning: claude reported an error after the answer had finished streaming. The answer is kept. The provider reported a server error.'
const events = snapshot([
  { role: 'user', content: 'Summarize the release notes.', turn_index: 0, i: 0 },
  { role: 'assistant', content: reply, i: 1 },
  { role: 'system', content: warning, i: 2 },
])

test.describe('phone model switch', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })
  test('shows a live provider warning without a retry action', async ({ page }, info) => {
    await isolate(page, `model-switch-${info.project.name}`)
    const chat = 'alpha-chat-1'
    const status = 'opencode could not set model.'
    await page.route(`**/api/chats/${chat}/messages*`, route => route.fulfill({ json: {
      events: snapshot([
        { role: 'user', content: 'Summarize the release notes.', turn_index: 0, i: 0 },
      ]),
      total: 1, offset: 0, limit: 50, hasMore: false, nextOffset: null,
    } }))
    await boot(page, `/chat/${chat}`, COMPOSER)
    await page.request.post('/__fixture__/streams', { data: { chat_ids: [chat] } })
    await page.request.post('/__fixture__/chat-frame', { data: { chat_id: chat, frames: [
      { type: 'RUN_STARTED', threadId: chat, runId: 'model-switch' },
      { type: 'CUSTOM', name: 'ciao.status', value: { message: status } },
    ] } })
    const notice = page.locator('details.reply-warning')
    await expect(notice.locator('summary')).toContainText('Could not switch model')
    await expect(notice.locator('summary')).toContainText('OpenCode')
    await expect(page.locator('.trace-block.live')).toBeVisible()
    await expect(page.locator('.retry-btn')).toHaveCount(0)
    await notice.locator('summary').tap()
    await expect(notice.getByText(status, { exact: true })).toBeVisible()
    await expect(notice).toBeInViewport({ ratio: 1 })
    await page.screenshot({ path: info.outputPath('model-switch.png') })
  })
})

for (const [layout, width, height] of [
  ['split', 970, 840], // 340px sidebar and two 315px panes
  ['phone', 390, 844],
  ['wide', 1440, 900],
] as const) {
  test.describe(layout, () => {
    const phone = layout === 'phone'
    test.use({ viewport: { width, height }, isMobile: phone, hasTouch: phone })

    for (const theme of ['dark', 'light'] as const) {
      test(`kept reply and expandable provider warning in ${theme} mode`, async ({ page }, info) => {
        const id = `reply-warning-${layout}-${theme}`
        await isolate(page, `${id}-${info.project.name}-${info.workerIndex}`)
        await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' })
        await page.addInitScript(value => localStorage.setItem('ciao-theme', value), theme)
        const chat = layout === 'split' ? 'beta-chat-1' : 'alpha-chat-1'
        await page.routeWebSocket('**/ws/events', ws => {
          ws.connectToServer().onMessage(message => {
            const frame = JSON.parse(String(message))
            if (frame.type === 'snapshot') {
              frame.running_agents = { [chat]: 2 }
              frame.running_shells = { [chat]: 1 }
            }
            ws.send(JSON.stringify(frame))
          })
        })
        await page.route(`**/api/chats/${chat}/messages*`, route => route.fulfill({ json: {
          events, total: 3, offset: 0, limit: 50, hasMore: false, nextOffset: null,
        } }))
        await page.route('**/api/workspace-file?*', route => route.fulfill({
          contentType: 'text/plain', body: '# Release notes\n\nPreview ready. Release scheduled for Friday.',
        }))
        await boot(page, `/chat/${chat}`, COMPOSER)
        const column = page.locator('.chat-column')
        const answer = column.getByText(reply, { exact: true })
        const details = column.locator('details.reply-warning')
        const summary = details.locator('summary')
        const status = column.locator('.background-activity')
        await expect(status.locator(':scope > span')).toHaveText(['2 subagents running', '1 shell running'])
        await expect(answer).toBeVisible()
        await expect(summary).toContainText('Reply kept')
        await expect(summary).toContainText('Error from Claude Code')
        await expect(page.locator('html')).toHaveClass(theme === 'light' ? /theme-light/ : /^(?!.*theme-light)/)
        if (layout === 'split') await expect(page.locator('.pinned-file-panel')).toBeVisible()
        await page.evaluate(() => document.fonts.ready.then(() => undefined))
        await settled(page.locator('.chat-layout'))
        expect((await summary.boundingBox())!.height).toBeGreaterThanOrEqual(44)
        if (layout === 'split') {
          const pane = page.locator('.chat-main > .chat-body')
          expect((await pane.boundingBox())!.width).toBeCloseTo(315, 0)
        }

        for (const state of ['closed', 'open'] as const) {
          if (state === 'open') {
            if (phone) await summary.tap()
            else await summary.press('Enter')
            await expect(details.getByText(warning, { exact: true })).toBeVisible()
          }
          await expect(details).toHaveJSProperty('open', state === 'open')
          await settled(column)
          await expect(details).toBeInViewport({ ratio: 1 })
          await expect(answer).toBeInViewport()
          for (const el of [column, details, summary, status]) {
            expect(await el.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1)
          }
          await page.screenshot({ path: info.outputPath(`${id}-${state}.png`), animations: 'disabled' })
        }
        await summary.click()
        await expect(details).toHaveJSProperty('open', false)
        await page.addStyleTag({ content: ':root { --font-scale: 1.5 !important; zoom: 1.2; }' })
        await settled(column)
        for (const el of [summary, status]) {
          expect(await el.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1)
        }
      })
    }
  })
}
