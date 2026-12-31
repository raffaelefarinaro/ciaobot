import { snapshot } from '../../src/test/agUiFixtures'
import { expect, test, type Page } from '@playwright/test'
import { COMPOSER, boot, horizontalOverflow, isolate, quiesce, TOUCH_FLOOR } from '../support/app'

/**
 * A phone chat fits its screen. Three claims only a layout engine can settle,
 * at the two iPhone widths the iOS app and the installed PWA run at:
 *
 * - the chat column (transcript, turn footer, composer) can never be panned
 *   sideways as a whole, whatever the transcript holds; a wide table or code
 *   block scrolls inside its own box;
 * - the header is one row, menu button, title, Archive and ⋯, with the title in body
 *   size on one line, in a browser tab, in the iOS app, and in an older iOS app
 *   that still publishes the in-page server chip;
 * - the ⋯ menu stays inside the screen however long the page behind Back is
 *   named, and that label truncates on one line.
 */
const LONG_TITLE = 'Ciaobot codebase improvements from development review and follow-up fixes'
const OTHER_TITLE = 'A second conversation whose own title is also far too long for a phone header'

const token = 'unbrokenIdentifier'.repeat(30)
const TRANSCRIPT = [
  {
    role: 'user',
    content: 'Check `a_long_inline_code_span_in_a_user_message_that_has_no_break_points_abcdefghijklmnopqrstuvwxyz`.',
    sent_at: '2026-01-01T09:50:00Z',
    turn_index: 0,
  },
  {
    role: 'assistant',
    content: [
      'Remove `/api/agent/v1/some/really/long/path/that/keeps/going/and/going/without/any/space/at/all/whatsoever` and the CLI-token code.',
      '',
      '**`memory_learn_with_a_very_long_identifier_name_that_cannot_wrap_because_it_has_no_break_points_abcdefghijklmnopqrstuvwxyz`**: removed.',
      '',
      `A long unbroken string: ${token}`,
      '',
      `https://example.com/${'segment/'.repeat(40)}`,
      '',
      '| One | Two | Three | Four | Five | Six | Seven | Eight | Nine | Ten |',
      '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
      '| 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | Last column with more words |',
      '',
      '```bash',
      `curl -sS https://example.com/api/really/long/command/line --header "Authorization: Bearer ${'x'.repeat(80)}"`,
      '```',
    ].join('\n'),
    sent_at: '2026-01-01T09:51:23Z',
    duration_ms: 134000,
    effective_model: 'claude-opus-5-5-with-a-deliberately-long-model-name',
    usage: { input_tokens: 123456, output_tokens: 987654, context_pct: '99.9%' },
    turn_index: 0,
  },
]

type Shell = 'browser' | 'ios' | 'ios-legacy-chip' | 'android'

async function open(page: Page, session: string, shell: Shell = 'browser'): Promise<void> {
  await isolate(page, session)
  if (shell !== 'browser') {
    // Android and legacy iOS both publish server metadata before the page runs.
    await page.addInitScript((client) => {
      const w = window as unknown as Record<string, unknown>
      w.ciaobotNative = Object.freeze({ platform: client === 'android' ? 'android' : 'ios', haptic() {}, switchServer() {} })
      if (client !== 'ios') w.__ciaobotServer = { label: 'Home Mac', monogram: 'H', tint: '#FB923C', status: 'live', othersNeedYou: 0, serverCount: 2 }
      if (client === 'android') return
      // The app's script runs once the root element exists; an init script can run before it.
      document.addEventListener('DOMContentLoaded', () => document.documentElement.classList.add('ciaobot-ios'))
    }, shell)
  }
  // The status bar and the home indicator of a Dynamic Island iPhone.
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 59, bottom: 34 } })
  await page.route(/\/api\/chats(\/alpha-chat-[12])?(\?.*)?$/, async route => {
    const response = await route.fetch()
    const body = await response.json() as Record<string, unknown> | Array<Record<string, unknown>>
    const retitle = (c: Record<string, unknown>) => c.chat_id === 'alpha-chat-1'
      ? { ...c, title: LONG_TITLE }
      : c.chat_id === 'alpha-chat-2' ? { ...c, title: OTHER_TITLE } : c
    await route.fulfill({ response, json: Array.isArray(body) ? body.map(retitle) : retitle(body) })
  })
  await page.route('**/api/chats/*/messages*', route => route.fulfill({ json: snapshot(TRANSCRIPT) }))
  await boot(page, '/chat/alpha-chat-1', COMPOSER)
  await expect(page.locator('.message-content .markdown-table-scroll')).toBeVisible()
  await quiesce(page)
}

for (const viewport of [{ width: 430, height: 932 }, { width: 390, height: 844 }]) {
  test.describe(`phone chat at ${viewport.width}px`, () => {
    test.use({ viewport, isMobile: true, hasTouch: true })

    test('the chat column cannot be panned sideways; a wide table and code block scroll in their own box', async ({ page }, testInfo) => {
      await open(page, `fit-column-${viewport.width}-${testInfo.workerIndex}`)

      const overflow = await horizontalOverflow(page)
      expect(overflow.overflow, JSON.stringify(overflow.culprits)).toBeLessThanOrEqual(0)

      // Every box from the page down to the transcript: nothing wider than
      // itself inside it, and it refuses a sideways scroll offset. `overflow:
      // hidden` alone would pass neither: it hides the excess but still scrolls
      // to it (on focus, on a selection, or under a finger where it is `auto`).
      const boxes = await page.evaluate(() => {
        const chain = ['html', 'body', '.chat-panel', '.chat-body', '.chat-column', '.chat-with-sidebar', '.messages', '.input-bar']
        return chain.map(selector => {
          const el = document.querySelector<HTMLElement>(selector)!
          el.scrollLeft = 200
          const moved = el.scrollLeft
          el.scrollLeft = 0
          const rect = el.getBoundingClientRect()
          return { selector, excess: el.scrollWidth - el.clientWidth, moved, left: rect.left, right: rect.right }
        })
      })
      for (const box of boxes) {
        expect(box.excess, `${box.selector} holds content wider than itself`).toBeLessThanOrEqual(0)
        expect(box.moved, `${box.selector} scrolls sideways`).toBe(0)
        expect(box.left, `${box.selector} starts left of the screen`).toBeGreaterThanOrEqual(0)
        expect(box.right, `${box.selector} ends right of the screen`).toBeLessThanOrEqual(viewport.width)
      }

      // The wide blocks are still all there: each scrolls inside its own box,
      // and that box sits inside the screen.
      for (const selector of ['.message-content .markdown-table-scroll', '.message-content pre']) {
        const region = await page.locator(selector).first().evaluate(el => {
          const rect = el.getBoundingClientRect()
          return { scrollable: el.scrollWidth > el.clientWidth, left: rect.left, right: rect.right }
        })
        expect(region.scrollable, `${selector} scrolls its own content`).toBe(true)
        expect(region.left).toBeGreaterThanOrEqual(0)
        expect(region.right).toBeLessThanOrEqual(viewport.width)
      }
      // Long inline code and the unbroken string wrap instead of widening the column.
      const widest = await page.evaluate(() => Math.max(...Array.from(
        document.querySelectorAll('.message-content code, .message-content p, .message-content a'),
      ).filter(el => !el.closest('pre')).map(el => el.getBoundingClientRect().right)))
      expect(widest).toBeLessThanOrEqual(viewport.width)
    })

    for (const shell of ['browser', 'ios', 'ios-legacy-chip', 'android'] as const) {
      test(`the header is one row with menu, title, Archive and ⋯ (${shell})`, async ({ page }, testInfo) => {
        await open(page, `fit-header-${shell}-${viewport.width}-${testInfo.workerIndex}`, shell)

        const m = await page.evaluate(() => {
          const box = (selector: string) => {
            const r = document.querySelector(selector)!.getBoundingClientRect()
            return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, height: r.height, centreY: r.top + r.height / 2 }
          }
          const title = document.querySelector<HTMLElement>('.chat-panel .title-rail-item[aria-current="page"] .chat-title')!
          const style = getComputedStyle(title)
          const probe = document.createElement('span')
          probe.style.cssText = 'position:absolute;visibility:hidden;font-size:var(--text-base)'
          document.body.append(probe)
          const body = parseFloat(getComputedStyle(probe).fontSize)
          probe.style.fontSize = 'var(--text-lg)'
          const large = parseFloat(getComputedStyle(probe).fontSize)
          probe.remove()
          return {
            header: box('.chat-panel .pane-header'),
            menu: box('.chat-panel .header-hamburger'),
            archive: box('.chat-panel .chat-archive-btn'),
            more: box('.chat-panel .chat-more-btn'),
            block: box('.chat-panel .title-rail-item[aria-current="page"]'),
            title: box('.chat-panel .title-rail-item[aria-current="page"] .chat-title'),
            project: box('.chat-panel .title-rail-item[aria-current="page"] .title-rail-project'),
            fontSize: parseFloat(style.fontSize),
            lineHeight: parseFloat(style.lineHeight),
            whiteSpace: style.whiteSpace,
            textOverflow: style.textOverflow,
            cut: title.scrollWidth > title.clientWidth,
            full: title.getAttribute('title'),
            body,
            large,
          }
        })

        // One row: the title sits between the sidebar and archive buttons.
        expect(m.title.left).toBeGreaterThanOrEqual(m.menu.right)
        expect(m.title.right).toBeLessThanOrEqual(m.archive.left)
        expect(m.archive.right).toBeLessThanOrEqual(m.more.left)
        expect(Math.abs(m.block.centreY - m.menu.centreY)).toBeLessThanOrEqual(2)
        expect(Math.abs(m.block.centreY - m.archive.centreY)).toBeLessThanOrEqual(2)
        expect(Math.abs(m.block.centreY - m.more.centreY)).toBeLessThanOrEqual(2)
        expect(m.title.top).toBeLessThan(m.menu.bottom)
        expect(m.title.bottom).toBeGreaterThan(m.menu.top)
        // Smaller than the desktop title, one line, cut with an ellipsis, the whole of it in the tooltip.
        expect(m.fontSize).toBeCloseTo(m.body, 1)
        expect(m.fontSize).toBeLessThan(m.large)
        expect(m.title.height).toBeLessThan(m.lineHeight * 1.5)
        expect(m.whiteSpace).toBe('nowrap')
        expect(m.textOverflow).toBe('ellipsis')
        expect(m.cut).toBe(true)
        expect(m.full).toBe(LONG_TITLE)
        // The project stays as the small second line of the same block, inside the header.
        expect(m.project.top).toBeGreaterThanOrEqual(m.title.bottom - 1)
        expect(m.project.bottom).toBeLessThanOrEqual(m.header.bottom)
        // Under the status bar, and no taller than one row of 44px targets with its insets.
        expect(m.menu.top).toBeGreaterThanOrEqual(59)
        expect(m.header.height).toBeLessThanOrEqual(59 + 72)
        expect(m.menu.height).toBeGreaterThanOrEqual(TOUCH_FLOOR)
        expect(m.archive.height).toBeGreaterThanOrEqual(TOUCH_FLOOR)
        expect(m.more.height).toBeGreaterThanOrEqual(TOUCH_FLOOR)
        if (shell === 'android') await expect(page.locator('.chat-panel .server-chip')).toHaveCount(0)
        if (shell === 'ios-legacy-chip') {
          // The older app's chip is the compact tile beside the menu button, not a row of its own.
          const tile = await page.locator('.chat-panel .header-lead .server-chip').evaluate(el => {
            const r = el.getBoundingClientRect()
            return { centreY: r.top + r.height / 2, right: r.right }
          })
          expect(Math.abs(tile.centreY - m.menu.centreY)).toBeLessThanOrEqual(2)
          expect(tile.right).toBeLessThanOrEqual(m.title.left)
          await expect(page.locator('.chat-panel .header-center')).toBeHidden()
        }
      })
    }

    test('the ⋯ menu stays inside the screen and truncates a long Back label', async ({ page }, testInfo) => {
      await open(page, `fit-menu-${viewport.width}-${testInfo.workerIndex}`)
      // Back needs in-app history: step to the next chat, so the page behind it
      // is the chat with the long title.
      await page.locator('.chat-panel .title-rail-item[aria-current="page"]').focus()
      await page.keyboard.press('ArrowRight')
      await expect(page).toHaveURL(/\/chat\/alpha-chat-2$/)
      await quiesce(page)

      await page.getByRole('button', { name: /^More chat actions/ }).click()
      const menu = page.getByRole('menu')
      await expect(menu).toBeVisible()
      const back = menu.getByRole('menuitem', { name: `Back to ${LONG_TITLE}` })
      await expect(back).toBeVisible()
      await expect(back).toHaveAttribute('title', `Back to ${LONG_TITLE}`)

      // The popper keeps 8px from each edge of the screen; poll, since it
      // places the menu a frame after it mounts.
      const MARGIN = 8
      await expect.poll(async () => menu.evaluate(el => el.getBoundingClientRect().left)).toBeGreaterThanOrEqual(MARGIN - 0.5)
      const geometry = await menu.evaluate(el => {
        const r = el.getBoundingClientRect()
        const items = Array.from(el.querySelectorAll<HTMLElement>('[role="menuitem"]')).map(item => {
          const b = item.getBoundingClientRect()
          const label = item.querySelector<HTMLElement>('.chat-more-label')!
          return { left: b.left, right: b.right, height: b.height, cut: label.scrollWidth > label.clientWidth, text: label.textContent ?? '' }
        })
        return { left: r.left, right: r.right, items }
      })
      expect(geometry.left).toBeGreaterThanOrEqual(MARGIN - 0.5)
      expect(geometry.right).toBeLessThanOrEqual(viewport.width - MARGIN + 0.5)
      for (const item of geometry.items) {
        expect(item.left, item.text).toBeGreaterThanOrEqual(geometry.left)
        expect(item.right, item.text).toBeLessThanOrEqual(geometry.right)
        // One line each: a wrapped label would make the row taller than a touch target.
        expect(item.height, item.text).toBeGreaterThanOrEqual(TOUCH_FLOOR)
        expect(item.height, item.text).toBeLessThan(TOUCH_FLOOR + 8)
      }
      expect(geometry.items.find(item => item.text.startsWith('Back to'))!.cut).toBe(true)
      expect(geometry.items.find(item => item.text === 'Chat details')!.cut).toBe(false)
      expect((await horizontalOverflow(page)).overflow).toBeLessThanOrEqual(0)
    })
  })
}
