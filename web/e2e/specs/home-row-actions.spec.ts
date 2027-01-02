import { expect, test, type Page } from '@playwright/test'
import { boot, isolate, longPress, seedInbox, settled } from '../support/app'

/**
 * Home's chat rows offer Mark read/unread and Archive while hovered or focused
 * from the keyboard. Only a real layout shows that they replace the time
 * without moving the row, and only a real browser has the focus order.
 */
const ROW = '.home-chat-row'
const open = async (page: Page, id: string) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await isolate(page, `home-row-actions-${id}`)
  await boot(page, '/', '.home-chat-item')
}
const idle = (page: Page) => page.locator(`.home-tier:not(.home-tier--working) ${ROW}`)

const PHONE_TITLES: Record<string, string> = {
  'alpha-chat-1': 'Ciaobot codebase improvements from development review and follow-up fixes',
  'alpha-chat-2': 'A second conversation whose own title is also far too long for a phone',
}

async function openPhone(page: Page, id: string) {
  await isolate(page, `home-row-actions-${id}`)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  // Long titles force the row's ellipsis, and alpha-chat-1 is Working, so
  // both tiers from the phone feedback are on screen in one state.
  await page.route(/\/api\/chats(\/alpha-chat-[12])?(\?.*)?$/, async route => {
    const response = await route.fetch()
    const body = await response.json() as Record<string, unknown> | Array<Record<string, unknown>>
    const retitle = (chat: Record<string, unknown>) => {
      const title = PHONE_TITLES[String(chat.chat_id)]
      return title ? { ...chat, title } : chat
    }
    await route.fulfill({ response, json: Array.isArray(body) ? body.map(retitle) : retitle(body) })
  })
  await boot(page, '/', '.home-chat-item')
  await page.request.post('/__fixture__/streams', { data: { chat_ids: ['alpha-chat-1'] } })
  await expect(page.locator('.home-tier--working .home-chat-item')).toBeVisible()
  await expect(page.locator('.home-tier--quiet .home-chat-item')).toBeVisible()
  await settled(page.locator('.home-tier--working .home-chat-row').first())
}

test.describe('phone rows', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })

  test('Search sits beside the bell and Working keeps its divider spacing when Needs you appears', async ({ page }, info) => {
    await page.addInitScript(() => {
      localStorage.setItem('ciao-setup-card-dismissed', '1')
      localStorage.setItem('ciao-theme', 'dark')
    })
    await openPhone(page, info.testId)
    const working = page.locator('.home-tier--working .home-tier-label')
    const gap = () => working.evaluate(el =>
      el.getBoundingClientRect().bottom - el.querySelector('span')!.getBoundingClientRect().bottom)
    const search = page.locator('.pane-header .header-actions button[aria-label="Search"]')
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 844 })
      const box = (await search.boundingBox())!
      const bell = (await page.locator('.pane-header .header-bell').boundingBox())!
      expect(box.y + box.height / 2).toBeCloseTo(bell.y + bell.height / 2, 0)
      expect(box.x + box.width).toBeLessThanOrEqual(bell.x + 1)
      expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44)
      await page.screenshot({ path: info.outputPath(`home-search-${width}.png`) })
    }
    await page.setViewportSize({ width: 390, height: 844 })
    await expect(page.locator('.home-tier-label').getByRole('button', { name: 'Search' })).toHaveCount(0)
    const before = await gap()
    const response = await page.request.post('/__fixture__/chat-action', {
      data: { chat_id: 'alpha-chat-2', kind: 'restart', params: {} },
    })
    expect(response.ok()).toBe(true)
    await expect(page.locator('.home-tier--needsYou')).toBeVisible()
    await expect(working.locator('button')).toHaveCount(0)
    expect(await gap()).toBeCloseTo(before, 0)
    await page.screenshot({ path: info.outputPath('working-spacing.png') })
  })

  test('ellipsised titles keep clear of signals and time with no trailing menu dots', async ({ page }, info) => {
    await openPhone(page, info.testId)
    for (const width of [393, 320, 820]) {
      await page.setViewportSize({ width, height: 852 })
      const rows = [
        page.locator('.home-tier--working .home-chat-row').first(),
        page.locator('.home-tier--quiet .home-chat-row').first(),
      ]
      for (const row of rows) {
        // The sidebar returns on the resize event, a frame after the viewport changes.
        await expect.poll(() => row.locator('.home-chat-title').evaluate(el => el.scrollWidth > el.clientWidth),
          { message: `title ellipsis at ${width}px` }).toBe(true)
        const metrics = await row.evaluate(el => {
          const box = (selector: string) => {
            const node = el.querySelector<HTMLElement>(selector)
            if (!node) return null
            const rect = node.getBoundingClientRect()
            return { left: rect.left, right: rect.right, width: rect.width }
          }
          const title = el.querySelector<HTMLElement>('.home-chat-title')!
          const trigger = el.querySelector<HTMLElement>('.item-menu-trigger')!
          const triggerStyle = getComputedStyle(trigger)
          return {
            titleOverflow: getComputedStyle(title).textOverflow,
            title: box('.home-chat-title'),
            row: box('.home-chat-item'),
            end: box('.list-row-end'),
            trigger: { ...box('.item-menu-trigger')!, opacity: triggerStyle.opacity, pointerEvents: triggerStyle.pointerEvents },
            time: box('.home-chat-time'),
            signals: box('.chat-signals'),
            viewport: window.innerWidth,
          }
        })
        expect(metrics.titleOverflow).toBe('ellipsis')
        expect(metrics.title!.right, `title clearance at ${width}px`).toBeLessThanOrEqual(metrics.end!.left)
        expect(metrics.end!.right, `row content stays on screen at ${width}px`).toBeLessThanOrEqual(metrics.viewport)
        expect(metrics.trigger.opacity, `trailing dots hidden at ${width}px`).toBe('0')
        expect(metrics.trigger.pointerEvents, `hidden trigger inert at ${width}px`).toBe('none')
        expect(await row.locator('.item-menu-trigger').getAttribute('aria-label')).toMatch(/^More actions for /)
        if (metrics.signals) expect(metrics.signals.right).toBeLessThanOrEqual(metrics.end!.right)
        if (metrics.time) expect(metrics.time.right).toBeLessThanOrEqual(metrics.end!.right)
      }
      await page.screenshot({ path: info.outputPath(`phone-${width}.png`) })
    }
  })

  test('long pressing a row opens its touch menu and leaves no hover fill behind', async ({ page }, info) => {
    await openPhone(page, info.testId)
    const background = (locator: ReturnType<Page['locator']>) => locator.evaluate(el => getComputedStyle(el).backgroundColor)
    const clear = 'rgba(0, 0, 0, 0)'
    const first = page.locator('.home-tier--quiet .home-chat-row').first()
    const trigger = first.locator('.item-menu-trigger')
    await expect(trigger).toHaveCSS('opacity', '0')
    await expect(trigger).toHaveCSS('pointer-events', 'none')
    expect(await background(first.locator('.home-chat-item'))).toBe(clear)
    expect(await background(trigger)).toBe(clear)

    await longPress(first.locator('.home-chat-item'))
    await expect(page.getByRole('menuitem', { name: /^Mark (un)?read/ }).first()).toBeVisible()
    await expect(page.getByRole('menuitem', { name: 'Archive' }).first()).toBeVisible()
    // Touch WebViews keep :hover on the tapped row; the phone must not paint
    // the desktop hover fill at all.
    await expect.poll(() => background(first.locator('.home-chat-item'))).toBe(clear)
    await page.screenshot({ path: info.outputPath('phone-menu-open.png') })

    await page.touchscreen.tap(195, 30)
    await expect(page.getByRole('menu')).toHaveCount(0)
    await expect.poll(() => background(first.locator('.home-chat-item'))).toBe(clear)

    // Open the chat from the row and return to Home: neither the row nor its
    // hidden menu trigger is left focused or highlighted.
    await first.locator('.home-chat-item').tap()
    await expect(page.locator('.chat-panel textarea.chat-input')).toBeVisible()
    await page.goBack()
    const returned = page.locator('.home-tier--quiet .home-chat-row').first()
    await expect(returned.locator('.home-chat-item')).toBeVisible()
    await settled(returned)
    const returnedTrigger = returned.locator('.item-menu-trigger')
    await expect(returnedTrigger).toHaveCSS('opacity', '0')
    expect(await background(returned.locator('.home-chat-item'))).toBe(clear)
    expect(await background(returnedTrigger)).toBe(clear)
    expect(await returned.locator('.home-chat-item').evaluate(el => el.matches(':focus-visible'))).toBe(false)
    expect(await returnedTrigger.evaluate(el => el.matches(':focus-visible'))).toBe(false)
    await page.screenshot({ path: info.outputPath('phone-returned.png') })
  })
})

test('failed Home rows offer Retry on hover and keyboard focus at larger text sizes', async ({ page }, info) => {
  await isolate(page, info.testId)
  await seedInbox(page, { chats: { 'alpha-chat-1': {
    failure_id: 'failed', last_error: 'Provider authentication failed.', resend_eligible: true, session_id: '',
  } } })
  await boot(page, '/', '.home-chat-row')
  await page.addStyleTag({ content: ':root { font-size: 150% !important }' })
  const row = page.locator('[data-chat-id="alpha-chat-1"] .home-chat-row')
  const item = row.locator('.home-chat-item')
  await item.hover()
  await expect(row.locator('.home-chat-actions')).toHaveCSS('opacity', '1')
  const retry = row.getByRole('button', { name: /^Retry ·/ })
  await expect(retry).toBeVisible()
  await page.mouse.move(0, 0)
  await item.focus()
  await page.keyboard.press('Tab')
  await expect(retry).toBeFocused()
  await expect(row.locator('.home-chat-actions')).toHaveCSS('opacity', '1')
  await page.screenshot({ path: info.outputPath('retry-focus.png') })
})

test('hovering a row swaps the time for its actions without moving anything', async ({ page }, info) => {
  await open(page, info.testId)
  const row = idle(page).first()
  const title = row.locator('.home-chat-title')
  const before = [await row.boundingBox(), await title.boundingBox()]
  await expect(row.locator('.home-chat-actions')).toHaveCSS('opacity', '0')
  await row.locator('.home-chat-item').hover()
  await expect(row.locator('.home-chat-actions')).toHaveCSS('opacity', '1')
  await expect(row.getByRole('button', { name: /^Mark (un)?read/ })).toBeVisible()
  await expect(row.getByRole('button', { name: /^Archive/ })).toBeVisible()
  await expect(row.locator('.home-chat-time')).toBeHidden()
  expect([await row.boundingBox(), await title.boundingBox()]).toEqual(before)
  const [actions, main] = [await row.locator('.home-chat-actions').boundingBox(), await row.locator('.list-row-main').boundingBox()]
  expect(actions!.x).toBeGreaterThanOrEqual(main!.x + main!.width)
  await page.screenshot({ path: info.outputPath('hover.png') })
})

test('arrows select a row, Tab reaches its actions and arrows go on from there', async ({ page }, info) => {
  await open(page, info.testId)
  const rows = page.locator('.home-chat-item:not([disabled])')
  await rows.first().focus()
  await page.keyboard.press('ArrowDown')
  await expect(rows.nth(1)).toBeFocused()
  await expect(page.locator(ROW).nth(1).locator('.home-chat-actions')).toHaveCSS('opacity', '1')
  await page.screenshot({ path: info.outputPath('keyboard.png') })
  await page.keyboard.press('Tab')
  await expect(page.locator(ROW).nth(1).locator('.home-chat-action').first()).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(rows.nth(2)).toBeFocused()
})

test('keyboard archive moves focus to the next chat and offers Undo', async ({ page }, info) => {
  await open(page, info.testId)
  await page.route('**/api/chats/*/archive', route => route.fulfill({ json: { ok: true } }))
  const count = await idle(page).count()
  expect(count).toBeGreaterThan(1)
  const target = idle(page).first()
  const title = await target.locator('.home-chat-title').innerText()
  const next = await idle(page).nth(1).locator('.home-chat-title').innerText()
  await target.locator('.home-chat-item').focus()
  await page.keyboard.press('Tab')
  await page.keyboard.press('Tab')
  await page.keyboard.press('Enter')
  const undo = page.locator('.toast').getByRole('button', { name: 'Undo' })
  await expect(undo).toBeVisible()
  await expect(page.getByRole('dialog', { name: 'Archive chat' })).toHaveCount(0)
  await expect(page.locator('.home-chat-title', { hasText: title })).toHaveCount(0)
  await expect(page.locator(`${ROW}:has(:focus) .home-chat-title`)).toHaveText(next)
  await undo.press('Enter')
  await expect(idle(page)).toHaveCount(count)
  await expect(page.locator('.home-chat-title', { hasText: title })).toBeVisible()
})
