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
