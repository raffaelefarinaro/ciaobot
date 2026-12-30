import { expect, test } from '@playwright/test'
import { boot, horizontalOverflow, isolate, quiesce, seedInbox, TOUCH_FLOOR } from '../support/app'

test.use({ viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true })

test('Settings menu, Back and notifications have independent phone targets', async ({ page }, info) => {
  await isolate(page, `settings-header-${info.project.name}`)
  await seedInbox(page, { chats: { 'alpha-chat-2': {
    last_activity_at: '2026-01-02T10:00:00Z', last_read_at: '2026-01-01T09:05:00Z', last_snippet: 'Done',
  } } })
  await page.addInitScript(() => {
    Object.assign(window, { ciaobotNative: { platform: 'ios' } })
    localStorage.setItem('ciao-theme', 'dark')
  })
  await boot(page, '/', '.home-intake-form')
  await page.locator('.header-hamburger').tap()
  await page.locator('.nav-links a[href="/settings"]').tap()
  const header = page.locator('.settings-pane > .pane-header')
  const menu = header.locator('.header-hamburger')
  const back = header.locator('.header-back')
  const bell = header.locator('.header-bell')
  await expect(back).toBeVisible()
  const collapse = page.getByRole('button', { name: 'Collapse sidebar' })
  await quiesce(page)
  await expect(page.locator('.sidebar-backdrop')).toBeHidden()
  const badge = bell.locator('.notif-bell-count')
  await expect(badge).toBeVisible()
  for (const width of [375, 320]) {
    await page.setViewportSize({ width, height: 812 })
    await quiesce(page)
    await page.screenshot({ path: info.outputPath(`settings-${width}.png`), animations: 'disabled' })
    const [menuBox, backBox, bellBox] = await Promise.all([menu, back, bell].map(async button => {
      await expect(button).toBeInViewport({ ratio: 1 })
      const box = (await button.boundingBox())!
      expect(box.width).toBeGreaterThanOrEqual(TOUCH_FLOOR)
      expect(box.height).toBeGreaterThanOrEqual(TOUCH_FLOOR)
      const icon = (await button.locator('svg').boundingBox())!
      expect(icon.width).toBeGreaterThanOrEqual(22)
      expect(icon.height).toBeGreaterThanOrEqual(22)
      return box
    }))
    expect(menuBox.x + menuBox.width).toBeLessThanOrEqual(backBox.x)
    expect(backBox.x + backBox.width).toBeLessThanOrEqual(bellBox.x)
    await expect(badge).toBeInViewport({ ratio: 1 })
  }
  await bell.tap({ position: { x: 42, y: 22 } })
  await page.getByRole('button', { name: 'Close notifications' }).tap()
  await page.getByRole('link', { name: 'Appearance & language', exact: true }).tap()
  const index = page.locator('.settings-back')
  await expect(index).toBeVisible()
  await page.screenshot({ path: info.outputPath('settings-detail.png'), animations: 'disabled' })
  const indexBox = (await index.boundingBox())!
  expect(indexBox.width).toBeGreaterThanOrEqual(TOUCH_FLOOR)
  expect(indexBox.height).toBeGreaterThanOrEqual(TOUCH_FLOOR)
  expect(await index.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
  await index.tap()
  await expect(menu).toBeVisible()
  // Tap the facing edges: the old 44px boxes shared a 6px strip.
  await menu.tap({ position: { x: 42, y: 22 } })
  await expect(page.locator('.chat-layout')).toHaveClass(/sidebar-open/)
  await collapse.tap()
  await expect(page.locator('.sidebar-backdrop')).toBeHidden()
  await back.tap({ position: { x: 2, y: 22 } })
  await expect(page.locator('.home-intake-form')).toBeVisible()
})

test('iOS notifications reflect the native reply and refresh after system settings', async ({ page }, info) => {
  await isolate(page, 'ios-notification-settings')
  await page.addInitScript(() => {
    let state = 'notDetermined'
    Object.assign(window, { ciaobotNative: {
      platform: 'ios',
      notifications: async (action: string) => {
        if (action === 'enable') state = 'denied'
        if (action === 'disable') state = 'off'
        if (action === 'openSettings') {
          state = 'on'
          return 'denied'
        }
        return state
      },
    } })
  })
  await boot(page, '/settings#settings-notifications', '#settings-notifications')
  const card = page.locator('#settings-notifications')
  await expect(card).toContainText('health alerts enabled on your servers')
  const toggle = card.getByRole('switch', { name: 'Notifications', exact: true })
  await expect(toggle).not.toBeChecked()
  await toggle.tap()
  await expect(card.getByRole('status')).toContainText('Blocked by the system')
  await card.getByRole('button', { name: 'Open Settings' }).tap()
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
  await expect(toggle).toBeChecked()
  expect((await horizontalOverflow(page)).overflow).toBeLessThanOrEqual(0)
  await card.screenshot({ path: info.outputPath('ios-chat-notifications.png') })
  await toggle.tap()
  await expect(card.getByRole('status')).toContainText('Off on this device')
})
