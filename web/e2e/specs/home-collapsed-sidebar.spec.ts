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
  const header = page.locator('.empty-shell .pane-header').first()
  await expect.poll(async () => (await header.boundingBox())?.height).toBe(0)
  await expect(header.locator('h2')).toHaveText('Home')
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

test('iOS server button opens its popover from the expanded sidebar', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await isolate(page, 'ios-sidebar-server')
  await boot(page)
  let switches = 0
  await page.exposeFunction('switchServerForTest', () => { switches++ })
  await page.evaluate(() => {
    Object.assign(window, {
      ciaobotNative: { platform: 'ios', switchServer: Reflect.get(window, 'switchServerForTest') },
      ciaobotSidebarLabel: 'Studio', webkit: { messageHandlers: { ciaobot: { postMessage() {} } } },
    })
  })
  await page.addScriptTag({ path: '../ios/App/SidebarServer.js' })
  await page.getByRole('button', { name: 'Open sidebar', exact: true }).filter({ visible: true }).click()
  const slot = page.locator('[data-ios-server-slot]')
  await expect(slot).toBeVisible()
  await slot.click()
  // Tab from the popover trigger to its single action, including across the native script's shadow root.
  await page.keyboard.press('Tab')
  await page.keyboard.press('Enter')
  await expect.poll(() => switches).toBe(1)
})
