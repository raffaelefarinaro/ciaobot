import { expect, test } from '@playwright/test'
import { boot, horizontalOverflow, isolate } from '../support/app'

test.use({ viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true })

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
  const toggle = card.getByRole('switch', { name: 'Chat notifications' })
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
