import { expect, test, type Page } from '@playwright/test'
import { boot, isolate, settled, TOUCH_FLOOR } from '../support/app'

test('Home has a 48px collapsed rail and no visible desktop header', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await isolate(page, 'home-collapsed-sidebar')
  await boot(page)
  await page.getByRole('button', { name: 'Collapse sidebar', exact: true }).click()
  const sidebar = page.locator('.sidebar.collapsed')
  await expect(sidebar).toBeVisible()
  await expect.poll(async () => (await sidebar.boundingBox())?.width).toBe(48)
  const controls = sidebar.locator('button.touch-hit')
  await expect(controls).toHaveCount(5)
  const targets = await controls.evaluateAll(buttons => buttons.map(button => {
    const { width, height, top, bottom } = button.getBoundingClientRect()
    return { width, height, top, bottom, radius: getComputedStyle(button, '::before').borderRadius }
  }))
  for (const [index, target] of targets.entries()) {
    expect(target.width).toBe(44)
    expect(target.height).toBe(44)
    expect(target.radius).toBe(targets[0].radius)
    if (index) expect(target.top).toBeGreaterThanOrEqual(targets[index - 1].bottom)
  }
  const header = page.locator('.empty-shell .pane-header').first()
  await expect.poll(async () => (await header.boundingBox())?.height).toBe(0)
  await expect(header.locator('h2')).toHaveText('Home')
})

test('Home highlights the whole chat row on hover and keyboard focus', async ({ page }) => {
  await isolate(page, 'home-chat-highlight')
  await boot(page)
  const line = page.locator('.home-tier--quiet .chat-line').first()
  const row = line.locator('.home-chat-item')
  await expect(line.locator('button:not(.home-chat-action, .item-menu-trigger)')).toHaveCount(1)
  await expect(line.locator('.item-menu-trigger')).toBeHidden()
  await line.scrollIntoViewIfNeeded()
  await settled(line)
  const positions = () => Promise.all([
    row.locator('.home-chat-title').boundingBox(), row.locator('.home-chat-time').boundingBox(),
  ])
  const before = await positions()
  const box = (await row.boundingBox())!
  const bounds = (await line.boundingBox())!
  expect(box.y).toBeGreaterThan(bounds.y)
  expect(box.y + box.height).toBeLessThan(bounds.y + bounds.height - 1)
  expect(before[0]!.x - box.x).toBeGreaterThanOrEqual(8)
  expect(box.x + box.width - before[1]!.x - before[1]!.width).toBeGreaterThanOrEqual(8)
  // The highlight extends into the page gutter, but the title keeps the same
  // 2px ListRow inset as every other tier rather than the quiet-row gutter.
  expect(Math.round(before[0]!.x - bounds.x)).toBe(2)
  expect(box.x).toBeLessThan(bounds.x)
  expect(box.x + box.width).toBeGreaterThan(bounds.x + bounds.width)
  expect(box.height).toBeGreaterThanOrEqual(TOUCH_FLOOR)
  const fill = () => row.evaluate(el => getComputedStyle(el).backgroundColor)
  const idle = await fill()
  await row.hover()
  await expect.poll(fill).not.toBe(idle)
  expect(await row.evaluate(el => parseFloat(getComputedStyle(el).borderRadius))).toBeGreaterThan(0)
  expect(await positions()).toEqual(before)
  await page.mouse.move(0, 0)
  await expect.poll(fill).toBe(idle)
  await row.focus()
  await page.keyboard.press('Shift+Tab')
  await page.keyboard.press('Tab')
  await expect(row).toBeFocused()
  await expect.poll(fill).not.toBe(idle)
  await expect(row).toHaveCSS('outline-style', 'solid')
  expect(await positions()).toEqual(before)
  // The row's own quick actions come before the next row.
  for (let i = 0; i < 3; i += 1) await page.keyboard.press('Tab')
  await expect(page.locator('.home-tier--quiet .home-chat-item').nth(1)).toBeFocused()
})

test('Home keeps At a glance open when the pane stacks and drops its heading when docked', async ({ page }, info) => {
  await isolate(page, 'home-stacked-open')
  await page.setViewportSize({ width: 1100, height: 900 })
  await page.addInitScript(() => {
    localStorage.setItem('ciao-setup-card-dismissed', '1')
    localStorage.setItem('ciao.home.alpha.pins', '["chat:alpha-chat-1","chat:alpha-chat-2"]')
  })
  await boot(page, '/', '.home-rail .home-pins')
  const rail = page.locator('.home-rail')
  const pins = page.locator('.home-pins')
  const glance = page.getByRole('region', { name: 'At a glance' })
  const heading = glance.getByRole('heading', { name: 'At a glance', exact: true })
  const usage = glance.getByRole('link', { name: 'Usage' })
  const draft = page.locator('.home-intake textarea').first()

  await expect(pins).toBeVisible()
  await expect(heading).toBeVisible()
  await expect(glance.getByRole('button', { name: 'At a glance' })).toHaveCount(0)
  await expect(usage).toBeVisible()
  await expect(rail.getByRole('button', { name: 'Pinned', exact: true })).toHaveCount(0)
  // The stacked card sits below the main column.
  const main = (await page.locator('.home-main').boundingBox())!
  const railBox = (await rail.boundingBox())!
  expect(railBox.y).toBeGreaterThanOrEqual(main.y + main.height)

  await draft.fill('Keep this draft')
  await usage.scrollIntoViewIfNeeded()
  await expect(usage).toBeInViewport()
  await page.screenshot({ path: info.outputPath('home-stacked.png') })
  await draft.focus()

  await page.setViewportSize({ width: 1440, height: 900 })
  await expect(pins).toBeVisible()
  await expect(heading).toHaveCount(0)
  await expect(usage).toBeVisible()
  const arrows = glance.locator('.home-today .comparison')
  await expect(arrows).toHaveCount(5)
  const columns = await arrows.evaluateAll(nodes => nodes.map(node => Math.round(node.getBoundingClientRect().x)))
  expect(new Set(columns).size).toBe(1)
  await glance.screenshot({ path: info.outputPath('home-review-desktop.png') })
  await expect(draft).toBeFocused()
  await expect(draft).toHaveValue('Keep this draft')

  await page.setViewportSize({ width: 1100, height: 900 })
  await expect(heading).toBeVisible()
  await expect(usage).toBeVisible()
  await expect(draft).toHaveValue('Keep this draft')
})

test('Home keeps every chat tier aligned with the same padded rounded row', async ({ page }, info) => {
  await page.setViewportSize({ width: 1440, height: 960 })
  await isolate(page, 'home-row-alignment')
  await page.addInitScript(() => localStorage.setItem('ciao-setup-card-dismissed', '1'))
  await page.route(/\/api\/chats(?:\?.*)?$/, async route => {
    const response = await route.fetch()
    const rows = await response.json()
    const unread = rows.find((chat: { chat_id: string }) => chat.chat_id === 'alpha-chat-1')
    unread.last_read_at = '2026-01-01T09:00:00Z'
    unread.last_activity_at = '2026-01-01T09:05:00Z'
    const attention = rows.find((chat: { chat_id: string }) => chat.chat_id === 'alpha-chat-2')
    attention.pending_question = JSON.stringify({ questions: [{ question: 'Can you confirm the release date?' }] })
    rows.push({
      ...unread,
      chat_id: 'alpha-chat-quiet',
      title: 'Alpha quiet conversation',
      last_read_at: '2026-01-01T09:05:00Z',
      last_activity_at: '2026-01-01T09:05:00Z',
      pending_question: '',
      last_snippet: 'No new activity.',
    })
    await route.fulfill({ response, json: rows })
  })
  await boot(page, '/', '.home-tier--needsYou .home-chat-item')
  const unread = page.locator('.home-tier--unread .home-chat-item').first()
  const attention = page.locator('.home-tier--needsYou .home-chat-item').first()
  const recent = page.locator('.home-tier--quiet .home-chat-item').first()
  await expect(unread).toBeVisible()
  await expect(attention).toBeVisible()
  await expect(recent).toBeVisible()
  const titles = await Promise.all([unread, attention, recent].map(async row => (await row.locator('.home-chat-title').boundingBox())!.x))
  for (const x of titles) expect(Math.abs(x - titles[0])).toBeLessThanOrEqual(1)
  const styles = await Promise.all([unread, attention, recent].map(row => row.evaluate(el => {
    const style = getComputedStyle(el)
    return {
      radius: parseFloat(style.borderTopLeftRadius),
      paddingLeft: parseFloat(style.paddingLeft),
      paddingRight: parseFloat(style.paddingRight),
    }
  })))
  expect(styles.every(style => style.radius >= 8 && style.paddingLeft === 12 && style.paddingRight === 12)).toBe(true)
  for (const row of [unread, attention]) {
    const fill = () => row.evaluate(el => getComputedStyle(el).backgroundColor)
    const idle = await fill()
    await row.hover()
    await expect.poll(fill).not.toBe(idle)
    await page.mouse.move(0, 0)
  }
  await page.screenshot({ path: info.outputPath('home-tier-alignment.png') })
})

test('Home keeps its mobile drawer toggle', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await isolate(page, 'home-mobile-sidebar')
  await boot(page)
  const open = page.getByRole('button', { name: 'Open sidebar', exact: true }).filter({ visible: true })
  await expect(open).toBeVisible()
  await open.click()
  const close = page.getByRole('button', { name: 'Collapse sidebar', exact: true })
  await expect(close).toBeVisible()
  await close.click()
  await expect(open).toBeVisible()
})

test('choosing a page closes the phone drawer, including the page already open', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await isolate(page, 'phone-drawer-pages')
  await boot(page)
  const open = page.getByRole('button', { name: 'Open sidebar', exact: true }).filter({ visible: true })
  const backdrop = page.locator('.sidebar-backdrop')
  for (const path of ['/schedules', '/memory', '/tasks', '/artifacts', '/stats', '/settings', '/', '/']) {
    await open.click()
    await expect(backdrop).toBeVisible()
    await page.locator(`.nav-links a[href="${path}"]`).click()
    await expect(backdrop).toHaveCount(0)
    await expect.poll(() => new URL(page.url()).pathname.startsWith(path)).toBe(true)
  }
  await open.click()
  await page.locator('.nav-links a[href="/memory"]').click()
  await expect(backdrop).toHaveCount(0)
  await open.click()
  await page.locator('.memory-nav-list a.memory-nav-item:not([target])').last().click()
  await expect(backdrop).toHaveCount(0)
})

test.describe('small touch drawer', () => {
  test.use({ hasTouch: true, viewport: { width: 320, height: 640 } })
  test('header controls have distinct 44px targets', async ({ page }) => {
    await isolate(page, 'small-touch-sidebar')
    await boot(page)
    await page.getByRole('button', { name: 'Open sidebar', exact: true }).filter({ visible: true }).tap()
    const buttons = page.locator('.sidebar-header--expanded .sidebar-brand-row button.touch-hit')
    await expect(buttons).toHaveCount(4)
    await expect.poll(async () => (await page.locator('aside.sidebar').boundingBox())?.x).toBe(0)
    const boxes = await buttons.evaluateAll(els => els.map(el => el.getBoundingClientRect().toJSON()))
    for (const [i, box] of boxes.entries()) {
      expect(box.width).toBe(44)
      expect(box.height).toBe(44)
      expect(box.top).toBe(boxes[0].top)
      if (i) expect(box.left).toBeGreaterThanOrEqual(boxes[i - 1].right)
    }
  })
})

for (const platform of ['ios', 'android']) {
  test(`${platform} Home centers the saved server name and keeps switching out of the sidebar`, async ({ page }) => {
    await checkHomeSwitcher(page, platform)
  })
}

async function checkHomeSwitcher(page: Page, platform: string) {
  await page.setViewportSize({ width: 390, height: 844 })
  await isolate(page, `${platform}-sidebar-server`)
  let switches = 0
  await page.exposeFunction('switchServerForTest', () => { switches++ })
  await page.addInitScript(platform => {
    Object.assign(window, {
      ...(platform === 'android' && { __ciaobotServer: { label: 'Studio', status: 'connecting', serverCount: 2 } }),
      ciaobotNative: {
        platform, serverLabel: async () => 'Studio',
        switchServer: () => Reflect.get(window, 'switchServerForTest')(),
      },
    })
  }, platform)
  await boot(page)
  const chip = page.locator('[data-ios-home-switcher][data-native-home-switcher] .header-center .server-chip')
  await expect(chip.locator('.server-name')).toHaveText('Studio')
  await expect(chip.locator('.server-tile')).toHaveCount(0)
  await expect(chip.locator('.server-chevron')).toBeVisible()
  if (platform === 'android') {
    await expect(chip.locator('.server-dot--connecting')).toBeVisible()
    await page.evaluate(() => {
      Object.assign(window, { __ciaobotServer: { label: 'Studio', status: 'live', serverCount: 2 } })
      window.dispatchEvent(new Event('ciaobot-native-server'))
    })
    await expect(chip.locator('.server-dot--live')).toBeVisible()
  }
  await expect.poll(() => chip.evaluate(el => {
    const box = el.getBoundingClientRect()
    return Math.abs(box.x + box.width / 2 - innerWidth / 2)
  })).toBeLessThan(1)
  await page.setViewportSize({ width: 320, height: 700 })
  const edges = await page.evaluate(() => ['.header-lead', '.header-center', '.header-trail'].map(part => {
    const box = document.querySelector(`.pane-header ${part}`)!.getBoundingClientRect()
    return [box.left, box.right]
  }))
  expect(edges[1][0]).toBeGreaterThanOrEqual(edges[0][1])
  expect(edges[2][0]).toBeGreaterThanOrEqual(edges[1][1])
  await chip.click()
  await expect.poll(() => switches).toBe(1)
  await page.getByRole('button', { name: 'Open sidebar', exact: true }).filter({ visible: true }).click()
  await expect(page.getByRole('button', { name: 'Collapse sidebar', exact: true })).toBeVisible()
  await expect(page.locator('[data-ios-server-slot]')).toBeHidden()
}
