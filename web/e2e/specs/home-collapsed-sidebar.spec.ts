import { expect, test } from '@playwright/test'
import { boot, isolate } from '../support/app'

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
  const row = page.locator('.home-chat-item:not(.home-chat-item--insight)').first()
  const fill = () => row.evaluate(el => getComputedStyle(el).backgroundColor)
  const idle = await fill()
  await row.hover()
  await expect.poll(fill).not.toBe(idle)
  await page.mouse.move(0, 0)
  await expect.poll(fill).toBe(idle)
  await row.focus()
  await page.keyboard.press('Shift+Tab')
  await page.keyboard.press('Tab')
  await expect(row).toBeFocused()
  await expect.poll(fill).not.toBe(idle)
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

test('iOS Home centers the saved server name and keeps switching out of the sidebar', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await isolate(page, 'ios-sidebar-server')
  let switches = 0
  await page.exposeFunction('switchServerForTest', () => { switches++ })
  await page.addInitScript(() => {
    Object.assign(window, {
      ciaobotNative: {
        platform: 'ios', serverLabel: async () => 'Studio',
        switchServer: () => Reflect.get(window, 'switchServerForTest')(),
      },
    })
  })
  await boot(page)
  const chip = page.locator('[data-ios-home-switcher] .header-center .server-chip')
  await expect(chip.locator('.server-name')).toHaveText('Studio')
  await expect.poll(() => chip.evaluate(el => {
    const box = el.getBoundingClientRect()
    return Math.abs(box.x + box.width / 2 - innerWidth / 2)
  })).toBeLessThan(1)
  await chip.click()
  await expect.poll(() => switches).toBe(1)
  await page.getByRole('button', { name: 'Open sidebar', exact: true }).filter({ visible: true }).click()
  await expect(page.getByRole('button', { name: 'Collapse sidebar', exact: true })).toBeVisible()
  await expect(page.locator('[data-ios-server-slot]')).toBeHidden()
})
