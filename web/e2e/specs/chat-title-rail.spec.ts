import { expect, test, type Page } from '@playwright/test'
import { COMPOSER, boot, isolate, settled } from '../support/app'

/**
 * The chat title rail needs real browser geometry; jsdom has no box layout.
 * The fixture gives workspace alpha two
 * active chats with the same timestamps, both read, so the rail order is
 * [alpha-chat-1, alpha-chat-2].
 */

const switcher = (page: Page) => page.getByRole('dialog', { name: 'Chats in alpha' })

for (const width of [390, 1280]) {
  test(`chat activity counts other open workspace chats and filters without duplicates at ${width}px`, async ({ page }, info) => {
    await isolate(page, `chat-activity-${info.testId}`)
    await page.setViewportSize({ width, height: 800 })
    await page.addInitScript(() => {
      localStorage.setItem('ciao-recent-chats:alpha', JSON.stringify([
        'alpha-chat-1', 'alpha-chat-3', 'alpha-build', 'alpha-chat-2', 'alpha-review', 'alpha-plan',
      ]))
    })
    await page.route(/\/api\/chats(\?.*)?$/, async route => {
      const response = await route.fetch()
      const chats = await response.json() as Array<Record<string, unknown>>
      const base = chats.find(chat => chat.chat_id === 'alpha-chat-1')!
      const unread = { last_read_at: '', last_activity_at: '2026-01-02T09:05:00Z', last_snippet: 'Done' }
      await route.fulfill({ response, json: [
        ...chats,
        { ...base, chat_id: 'alpha-plan', title: 'Plan the release' },
        { ...base, chat_id: 'alpha-review', title: 'Review the draft', ...unread },
        { ...base, chat_id: 'alpha-build', title: 'Build the app' },
        { ...base, chat_id: 'alpha-check', title: 'Check the logs', ...unread },
        { ...base, chat_id: 'alpha-test', title: 'Run the tests', project_id: 'alpha-notes',
          last_activity_at: '2026-01-01T09:06:00Z', last_read_at: '2026-01-01T09:06:00Z' },
        { ...base, chat_id: 'alpha-ship', title: 'Ship the app' },
      ] })
    })
    // Leave the current, archived, memory-pass and other workspace chats running
    // throughout. None should contribute to either the header or the switcher.
    const excluded = ['alpha-chat-1', 'alpha-chat-3', 'alpha-chat-5', 'beta-chat-1']
    const streams = (ids: string[]) => page.request.post('/__fixture__/streams', {
      data: { chat_ids: [...excluded, ...ids] },
    })
    await streams(['alpha-build', 'alpha-test', 'alpha-ship'])
    await boot(page, '/chat/alpha-chat-1', COMPOSER)
    const title = page.locator('.chat-title-row .title-rail-item[aria-current="page"]')
    await expect(page.locator('.chat-title-row .title-rail-track, .chat-title-row .title-rail-seg')).toHaveCount(0)
    const project = title.locator('.title-rail-project')
    await expect(project).toContainText('General')
    for (const count of ['2', '3']) {
      const counter = title.getByText(count, { exact: true })
      await expect(counter).toBeVisible()
      const [label, badge] = await Promise.all([project.boundingBox(), counter.boundingBox()])
      expect(badge!.y + badge!.height / 2).toBeGreaterThanOrEqual(label!.y)
      expect(badge!.y + badge!.height / 2).toBeLessThanOrEqual(label!.y + label!.height)
    }
    await title.click()
    const menu = switcher(page)
    const rows = menu.locator('.recent-chat-title')
    const order = menu.locator('.recent-chat-heading, .recent-chat-title')
    const all = [
      'Recently opened', 'Build the app', 'alpha second conversation', 'Review the draft',
      'To read', 'Check the logs', 'Working', 'Run the tests', 'Ship the app', 'Earlier', 'Plan the release',
    ]
    await expect(order).toHaveText(all)
    await expect(menu.getByRole('img', { name: 'Working', exact: true })).toHaveCount(3)
    await expect(menu.getByRole('img', { name: 'Unread chat' })).toHaveCount(2)
    await settled(menu)
    await page.screenshot({ path: info.outputPath(`chat-activity-${width}.png`), animations: 'disabled' })

    const tab = (name: string) => menu.getByRole('tab', { name, exact: true })
    await expect(tab('All')).toHaveAttribute('aria-selected', 'true')
    await tab('To read (2)').click()
    await expect(rows).toHaveText(['Review the draft', 'Check the logs'])
    await tab('To read (2)').press('ArrowRight')
    await expect(tab('Working (3)')).toBeFocused()
    await expect(rows).toHaveText(['Run the tests', 'Build the app', 'Ship the app'])
    await tab('Earlier').click()
    await expect(rows).toHaveText(['alpha second conversation', 'Plan the release'])
    await tab('All').click()
    await expect(order).toHaveText(all)

    // A socket change must update the open list and the header together.
    await streams(['alpha-test'])
    await expect(tab('Working (1)')).toBeVisible()
    await expect(title.getByText('1', { exact: true })).toBeVisible()
    await expect(title.getByText('3', { exact: true })).toHaveCount(0)
    await expect(menu.getByRole('button', { name: /Run the tests/ }).getByRole('img', { name: 'Working' })).toBeVisible()
    await streams([])
    await expect(tab('Working (0)')).toBeVisible()
    await expect(title.getByText('1', { exact: true })).toHaveCount(0)
    await expect(title.getByText('2', { exact: true })).toBeVisible()
    await tab('Working (0)').click()
    await expect(menu.getByRole('status')).toHaveText('No matching active chats.')
  })

  test(`the chat title opens recently viewed chats with live status at ${width}px`, async ({ page }, testInfo) => {
    await isolate(page, `recent-chat-title-${width}-${testInfo.workerIndex}`)
    await page.setViewportSize({ width, height: 800 })
    let hasNewReply = false
    await page.route(/\/api\/chats(\?.*)?$/, async route => {
      const response = await route.fetch()
      const chats = await response.json() as Array<Record<string, unknown>>
      await route.fulfill({ response, json: chats.map(chat => chat.chat_id === 'alpha-chat-2' && hasNewReply
        ? { ...chat, last_read_at: '', last_activity_at: '2026-01-02T09:05:00Z' }
        : chat) })
    })

    await boot(page, '/chat/alpha-chat-2', COMPOSER)
    await boot(page, '/chat/beta-chat-1', COMPOSER)
    hasNewReply = true
    await boot(page, '/chat/alpha-chat-1', COMPOSER)

    const title = page.locator('.title-rail-item[aria-current="page"]')
    const recents = switcher(page)
    await title.click()
    await expect(title).toHaveAttribute('aria-expanded', 'true')
    const row = recents.getByRole('button', { name: /alpha second conversation/ })
    await expect(recents.locator('.recent-chat-row')).toHaveCount(1)
    await expect(recents.getByText('To read (1)', { exact: true })).toBeVisible()
    await expect(recents.getByRole('tab', { name: 'Working (0)' })).toBeVisible()
    if (width === 390) {
      await expect(recents.getByText('alpha first conversation')).toBeHidden()
      await expect(recents.locator('.current-chat-name')).toBeHidden()
    }
    await expect(row.getByRole('img', { name: 'Unread chat' })).toBeVisible()
    const box = (await row.boundingBox())!
    expect(box.x).toBeGreaterThanOrEqual(0)
    expect(box.x + box.width).toBeLessThanOrEqual(width)
    expect(box.height).toBeGreaterThanOrEqual(44)

    await page.keyboard.press('Escape')
    await expect(recents).toBeHidden()
    await expect(title).toBeFocused()
    await title.press('Enter')
    await row.press('Tab')
    await expect(recents).toBeHidden()
    await expect(title).not.toBeFocused()
    await title.press('Enter')
    await row.click()
    await expect(page).toHaveURL(/\/chat\/alpha-chat-2$/)
    await expect(recents).toBeHidden()
    await title.click()
    await expect(recents.getByRole('button', { name: /alpha first conversation/ })).toBeVisible()
    await settled(recents)
    const menu = (await recents.boundingBox())!
    await page.mouse.click(menu.x + menu.width / 2, menu.y + menu.height + 16)
    await expect(recents).toBeHidden()
    if (width > 768) {
      await title.dblclick()
      await expect(page.locator('.chat-title-row .title-input')).toBeFocused()
      await expect(recents).toBeHidden()
    }
  })
}

test.describe('chat title rail, desktop', () => {
  test.use({ viewport: { width: 1280, height: 800 } })

  test.beforeEach(async ({ page }, testInfo) => {
    await isolate(page, `title-rail-desktop-${testInfo.workerIndex}`)
  })

  test('centres the title without a segment track and slides to the next chat with the arrow key', async ({ page }) => {
    await boot(page, '/chat/alpha-chat-1', COMPOSER)

    const current = page.locator('.title-rail-item[aria-current="page"]')
    await expect(current).toContainText('alpha first conversation')
    await expect(page.getByRole('button', { name: 'Next chat' })).toHaveCount(0)
    await expect(page.locator('.chat-code-badge')).toHaveCount(0)
    // Never a native scroller: iOS would blur the title under the status bar.
    expect(await page.locator('.title-rail-strip').evaluate(el => getComputedStyle(el).overflowX)).toBe('hidden')

    const header = page.locator('.chat-panel .pane-header')
    expect(await header.evaluate(el => el.getBoundingClientRect().height)).toBe(61)

    const box = (selector: string) => page.locator(selector).first().evaluate(el => {
      const b = el.getBoundingClientRect()
      return { left: b.left, right: b.right, top: b.top, bottom: b.bottom, centreX: b.left + b.width / 2, centreY: b.top + b.height / 2 }
    })
    const close = await box('.chat-title-row .close-btn')
    const title = await box('.title-rail-item[aria-current="page"] .chat-title')
    const block = await box('.title-rail-item[aria-current="page"]')
    const strip = await box('.title-rail-strip')
    // Centred on the chat's reading column (not the header, which also spans the
    // actions and Chat details), with close on the block's vertical centre.
    const column = await box('.messages-content')
    expect(Math.abs(title.centreX - column.centreX)).toBeLessThanOrEqual(2)
    expect(Math.abs(title.centreX - strip.centreX)).toBeLessThanOrEqual(2)
    expect(Math.abs(close.centreY - block.centreY)).toBeLessThanOrEqual(2)
    // The neighbour is off-screen until a swipe or step brings it in.
    const next = await box('.title-rail-item:not([aria-current]) .title-rail-title')
    expect(next.left).toBeGreaterThanOrEqual(strip.right - 1)
    await expect(header.locator('.title-rail-track, .title-rail-seg')).toHaveCount(0)

    await current.focus()
    await page.keyboard.press('ArrowRight')
    await expect(page).toHaveURL(/\/chat\/alpha-chat-2$/)
    await expect(page.locator('.title-rail-item[aria-current="page"]')).toContainText('alpha second conversation')
  })

  test('recentres the current title after the pane is resized mid-gesture', async ({ page }) => {
    await boot(page, '/chat/alpha-chat-2', COMPOSER)
    await page.locator('.title-rail-strip').evaluate(strip => {
      strip.scrollLeft += strip.clientWidth * 0.3
      strip.dispatchEvent(new Event('scroll'))
    })
    await page.setViewportSize({ width: 820, height: 800 })
    const title = page.locator('.title-rail-item[aria-current="page"] .title-rail-title')
    const column = page.locator('.messages-content')
    await expect.poll(async () => {
      const [titleBox, columnBox] = await Promise.all([title.boundingBox(), column.boundingBox()])
      return Math.abs((titleBox!.x + titleBox!.width / 2) - (columnBox!.x + columnBox!.width / 2))
    }).toBeLessThanOrEqual(2)
    await page.screenshot({ path: 'test-results/title-rail-resize-recenter.png' })

    // Crossing into the phone layout anchors the same title to the left.
    await page.setViewportSize({ width: 700, height: 800 })
    const strip = page.locator('.title-rail-strip')
    await expect.poll(async () => {
      const [titleBox, stripBox] = await Promise.all([title.boundingBox(), strip.boundingBox()])
      return Math.abs(titleBox!.x - stripBox!.x - 8)
    }).toBeLessThanOrEqual(2)
    await expect(page).toHaveURL(/\/chat\/alpha-chat-2$/)
  })

  test('a large wheel fling advances one chat and ignores momentum while it loads', async ({ page }) => {
    await page.route(/\/api\/chats(\?.*)?$/, async route => {
      const response = await route.fetch()
      const chats = await response.json() as Array<Record<string, unknown>>
      const base = chats.find(c => c.chat_id === 'alpha-chat-2')!
      const extra = Array.from({ length: 11 }, (_, i) => ({ ...base, chat_id: `alpha-extra-${i}`, title: `alpha extra ${i}` }))
      await route.fulfill({ response, json: [...chats, ...extra] })
    })
    await page.route('**/api/chats/alpha-chat-2/messages*', async route => {
      await new Promise(resolve => setTimeout(resolve, 600))
      await route.continue()
    })
    await boot(page, '/chat/alpha-chat-1', COMPOSER)

    const strip = page.locator('.title-rail-strip')
    await strip.evaluate(el => el.dispatchEvent(new WheelEvent('wheel', {
      deltaX: el.clientWidth * 10,
      deltaY: 0,
      bubbles: true,
      cancelable: true,
    })))
    await expect(page).toHaveURL(/\/chat\/alpha-chat-2$/)
    await strip.evaluate(el => el.dispatchEvent(new WheelEvent('wheel', {
      deltaX: el.clientWidth * 10,
      deltaY: 0,
      bubbles: true,
      cancelable: true,
    })))

    await expect(page.locator('.title-rail-item[aria-current="page"]')).toContainText('alpha second conversation')
    await expect(page.locator('.chat-panel')).not.toHaveClass(/rail-leaning/)
  })

  test('with 13 chats the header stays 61px and the keyboard reaches every other chat', async ({ page }) => {
    // Eleven more chats in alpha, copied from alpha-chat-2 so they share its
    // project. The fixture itself stays as it is for the other specs.
    await page.route(/\/api\/chats(\?.*)?$/, async route => {
      const response = await route.fetch()
      const chats = await response.json() as Array<Record<string, unknown>>
      const base = chats.find(c => c.chat_id === 'alpha-chat-2')!
      const extra = Array.from({ length: 11 }, (_, i) => ({ ...base, chat_id: `alpha-extra-${i}`, title: `alpha extra ${i}` }))
      await route.fulfill({ response, json: [...chats, ...extra] })
    })
    await boot(page, '/chat/alpha-chat-1', COMPOSER)

    await expect(page.locator('.chat-title-row .title-rail-track, .chat-title-row .title-rail-seg')).toHaveCount(0)
    expect(await page.locator('.chat-panel .pane-header').evaluate(el => el.getBoundingClientRect().height)).toBe(61)
    await page.locator(COMPOSER).press('Alt+KeyR')
    const rows = switcher(page).locator('.recent-chat-row')
    await expect(rows).toHaveCount(12)
    await expect(rows.first()).toBeFocused()
    await page.keyboard.press('ArrowUp')
    await expect(rows.last()).toBeFocused()
    await page.keyboard.press('ArrowDown')
    await expect(rows.first()).toBeFocused()
    await page.keyboard.press('End')
    await expect(rows.last()).toBeFocused()
    await page.keyboard.press('Home')
    await expect(rows.first()).toBeFocused()
    await page.keyboard.press('Alt+KeyR')
    await expect(rows.nth(1)).toBeFocused()
  })

  test('a chat still being named shows a title-sized shimmer in the rail, and the header stays 61px', async ({ page }) => {
    // The rail's items are flex columns: the shared shimmer's `flex-basis: 10rem`
    // once became a 10rem-tall block there.
    const naming = (c: Record<string, unknown>) => c.chat_id === 'alpha-chat-1' ? { ...c, title: 'New Chat', title_status: 'pending' } : c
    // The list and the open chat's own record both carry the title.
    await page.route(/\/api\/chats(\/alpha-chat-1)?(\?.*)?$/, async route => {
      const response = await route.fetch()
      const body = await response.json() as Record<string, unknown> | Array<Record<string, unknown>>
      await route.fulfill({ response, json: Array.isArray(body) ? body.map(naming) : naming(body) })
    })
    await boot(page, '/chat/alpha-chat-1', COMPOSER)

    const shimmer = page.locator('.title-rail-item[aria-current="page"] .chat-title-shimmer')
    await expect(shimmer).toBeVisible()
    const box = await shimmer.evaluate(el => { const b = el.getBoundingClientRect(); return { w: b.width, h: b.height } })
    expect(box.h).toBeLessThanOrEqual(14)
    expect(box.w).toBeGreaterThan(40)
    expect(await page.locator('.chat-panel .pane-header').evaluate(el => el.getBoundingClientRect().height)).toBe(61)
  })

  test('pulling the title down closes the chat to Home; a short pull springs back; a mouse drag sideways switches', async ({ page }) => {
    await boot(page, '/chat/alpha-chat-1', COMPOSER)
    const title = page.locator('.title-rail-item[aria-current="page"] .title-rail-title')
    const grab = async () => { const b = (await title.boundingBox())!; return { x: b.x + b.width / 2, y: b.y + 5 } }

    // A short pull: the Home hint shows, then the chat springs back.
    let at = await grab()
    await page.mouse.move(at.x, at.y)
    await page.mouse.down()
    await page.mouse.move(at.x, at.y + 60, { steps: 6 })
    await expect(page.locator('.chat-pull-home')).toBeVisible()
    await page.waitForTimeout(400)
    await page.mouse.up()
    await expect(page.locator('.chat-pull-home')).toHaveCount(0)
    await expect(page).toHaveURL(/\/chat\/alpha-chat-1$/)
    // Let the spring-back finish before the next grab: mid-transition the title is
    // still moving under the pointer.
    await expect.poll(() => page.locator('.chat-panel').evaluate(el => (el as HTMLElement).style.transform)).toBe('')

    // A mouse drag sideways switches to the next chat.
    at = await grab()
    await page.mouse.move(at.x, at.y)
    await page.mouse.down()
    await page.mouse.move(at.x - 260, at.y + 2, { steps: 10 })
    await page.mouse.up()
    await expect(page).toHaveURL(/\/chat\/alpha-chat-2$/)

    // A long pull closes the chat and lands on Home.
    at = await grab()
    await page.mouse.move(at.x, at.y)
    await page.mouse.down()
    await page.mouse.move(at.x, at.y + 180, { steps: 8 })
    await expect(page.locator('.chat-pull-home')).toContainText('Release for Home')
    await page.mouse.up()
    await expect(page).toHaveURL(/\/$/)
  })

  test('a mouse swipe carries straight on to the next chat, never flashing back to the old title first', async ({ page }) => {
    await boot(page, '/chat/alpha-chat-1', COMPOSER)
    // A slow engine stretches the gap between the release and the switch.
    await page.route(/\/api\//, async route => { await new Promise(r => setTimeout(r, 300)); await route.continue() })
    await page.evaluate(() => {
      const w = window as unknown as { __railPath: number[] }
      w.__railPath = []
      const t0 = performance.now()
      const tick = () => {
        const strip = document.querySelector('.title-rail-strip') as HTMLElement | null
        if (strip && location.pathname.endsWith('alpha-chat-1')) w.__railPath.push(strip.scrollLeft)
        if (performance.now() - t0 < 1500) requestAnimationFrame(tick)
      }
      requestAnimationFrame(tick)
    })
    const b = (await page.locator('.title-rail-item[aria-current="page"] .title-rail-title').boundingBox())!
    await page.mouse.move(b.x + b.width / 2, b.y + 5)
    await page.mouse.down()
    await page.mouse.move(b.x + b.width / 2 - 300, b.y + 6, { steps: 10 })
    await page.mouse.up()
    await expect(page).toHaveURL(/\/chat\/alpha-chat-2$/)
    const path = await page.evaluate(() => (window as unknown as { __railPath: number[] }).__railPath)
    // From the end of the drag on, the strip only moves forward until the switch.
    const from = path.findIndex(x => x >= 290)
    const after = path.slice(from)
    expect(from).toBeGreaterThanOrEqual(0)
    expect(after.every((x, i) => i === 0 || x >= after[i - 1] - 1), `strip path ${after.join(',')}`).toBe(true)
  })

  test('Option+arrows step the rail from the composer and preserve its draft', async ({ page }) => {
    await boot(page, '/chat/alpha-chat-1', COMPOSER)

    await page.locator(COMPOSER).fill('A draft to keep')
    await page.keyboard.press('Alt+ArrowRight')
    await expect(page).toHaveURL(/\/chat\/alpha-chat-2$/)
    await expect(page.locator(COMPOSER)).toBeFocused()
    await page.keyboard.press('Alt+ArrowLeft')
    await expect(page).toHaveURL(/\/chat\/alpha-chat-1$/)
    await expect(page.locator(COMPOSER)).toHaveValue('A draft to keep')
  })

  test('Option+R opens recently opened chats from the composer and the arrows and Enter work', async ({ page }) => {
    await boot(page, '/chat/alpha-chat-2', COMPOSER)
    await boot(page, '/chat/alpha-chat-1', COMPOSER)

    const composer = page.locator(COMPOSER)
    const title = page.locator('.title-rail-item[aria-current="page"]')
    const recents = switcher(page)
    const row = recents.getByRole('button', { name: /alpha second conversation/ })
    await composer.click()
    const draft = await composer.inputValue()

    await page.keyboard.press('Alt+KeyR')
    await expect(recents).toBeVisible()
    await expect(row).toBeFocused()
    await expect(composer).toHaveValue(draft)

    // One row: the arrows and the chord again wrap back onto it.
    await page.keyboard.press('ArrowDown')
    await expect(row).toBeFocused()
    await page.keyboard.press('Alt+KeyR')
    await expect(row).toBeFocused()
    await expect(recents).toBeVisible()

    await page.keyboard.press('Escape')
    await expect(recents).toBeHidden()
    await expect(title).toBeFocused()

    await page.keyboard.press('Alt+KeyR')
    await expect(row).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(page).toHaveURL(/\/chat\/alpha-chat-2$/)
    await expect(recents).toBeHidden()
  })
})

test.describe('chat title rail, phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })

  test.beforeEach(async ({ page }, testInfo) => {
    await isolate(page, `title-rail-phone-${testInfo.workerIndex}`)
  })

  test('has no arrow buttons, and the strip is not a native scroller', async ({ page }) => {
    await boot(page, '/chat/alpha-chat-1', COMPOSER)

    await expect(page.getByRole('button', { name: 'Next chat' })).toHaveCount(0)
    // Never a native scroller: iOS would blur the title under the status bar.
    expect(await page.locator('.title-rail-strip').evaluate(el => getComputedStyle(el).overflowX)).toBe('hidden')
  })

  test('an interrupted pull past Release for Home leaves the chat usable', async ({ page }) => {
    await boot(page, '/chat/alpha-chat-1', COMPOSER)
    const cdp = await page.context().newCDPSession(page)
    const hint = page.locator('.chat-pull-home')
    const pull = async () => {
      const box = (await page.locator('.title-rail-strip').boundingBox())!
      const point = (dy: number) => ({ x: box.x + box.width / 2, y: box.y + box.height / 2 + dy, id: 1 })
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point(0)] })
      for (const dy of [25, 60, 100, 160]) {
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [point(dy)] })
      }
      await expect(hint).toContainText('Release for Home')
    }
    try {
      await pull()
      // The app loses focus before WebKit delivers a release.
      await page.evaluate(() => window.dispatchEvent(new Event('blur')))
      await expect(hint).toHaveCount(0)
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      // Once the pane is back, the same rail must accept a fresh gesture.
      await expect(page.locator('.chat-panel')).toHaveCSS('transform', 'none')
      await expect(page).toHaveURL(/\/chat\/alpha-chat-1$/)
      await pull()
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      await expect(page).toHaveURL(/\/$/)
    } finally {
      await cdp.detach()
    }
  })

  test('a touch drag switches chats; a short one springs back', async ({ page }) => {
    await boot(page, '/chat/alpha-chat-1', COMPOSER)
    const strip = page.locator('.title-rail-strip')
    const recent = switcher(page)
    const box = (await strip.boundingBox())!
    const cdp = await page.context().newCDPSession(page)
    const y = box.y + box.height / 2
    const point = (x: number) => ({ x, y, id: 1 })
    // A real touch drag through CDP: the rail takes it on the pointer path, not a native pan.
    const drag = async (fromX: number, dx: number) => {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point(fromX)] })
      for (let i = 1; i <= 10; i++) {
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [point(fromX + dx * i / 10)] })
      }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    }
    // The strip is narrow on a phone and the touch slop is spent first, so a long pan is needed (see #2659).
    const offCentre = () => strip.evaluate(el => {
      const cur = el.querySelector<HTMLElement>('.title-rail-item[aria-current="page"]')!
      return Math.abs(el.scrollLeft - (cur.offsetLeft + cur.offsetWidth / 2 - el.clientWidth / 2))
    })
    try {
      await drag(box.x + box.width * 0.95, -box.width * 0.9)
      await expect(page).toHaveURL(/\/chat\/alpha-chat-2$/)
      await expect(page.locator('.title-rail-item[aria-current="page"]')).toContainText('alpha second conversation')
      await expect(recent).toBeHidden()

      // A short drag back toward the previous chat (about 20px) springs back to the current title.
      await drag(box.x + box.width * 0.5, 20)
      await expect.poll(offCentre).toBeLessThanOrEqual(2)
      await expect(page).toHaveURL(/\/chat\/alpha-chat-2$/)
      await expect(recent).toBeHidden()
      // The swipe never scrolls the document sideways.
      expect(await page.evaluate(() => document.scrollingElement!.scrollWidth <= window.innerWidth)).toBe(true)
      await page.locator('.title-rail-item[aria-current="page"]').tap()
      await expect(recent.getByRole('button', { name: /alpha first conversation/ })).toBeVisible()
    } finally { await cdp.detach() }
  })
})
