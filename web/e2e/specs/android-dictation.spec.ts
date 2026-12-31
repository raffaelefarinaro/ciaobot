import { expect, test } from '@playwright/test'
import { boot, isolate } from '../support/app'

test('Android offers local Fluid and keeps playback separate', async ({ page }, info) => {
  await isolate(page, `android-fluid-${info.project.name}`)
  await page.setViewportSize({ width: 360, height: 800 })
  await page.addInitScript(() => {
    let state = 'absent'
    Object.assign(window, {
      ciaobotNative: { platform: 'android', phonon: true }, ciaoManualVoice: true,
      webkit: { messageHandlers: {
        ciaoVoice: { postMessage() {} },
        ciaobotDictationModel: { postMessage: async ({ op }: { op: string }) => {
          if (op === 'download') state = 'downloading'
          if (op === 'cancel') state = 'absent'
          return { state, engine: 'android', progress: 0.45 }
        } },
      } },
    })
  })
  await boot(page, '/settings/advanced#voice-models', '#dictation-picker')
  await expect(page.locator('#voice-output')).toHaveValue('phonon')
  await page.locator('#dictation-picker').click()
  const download = page.locator('[data-dictation-op="download"]')
  await expect(download).toContainText('801 MB')
  await expect(page.locator('#voice-models')).not.toContainText('Apple')
  await page.screenshot({ path: info.outputPath('fluid.png') })
  await download.click()
  await expect(page.locator('.transfer-status')).toContainText('45%')
  await page.locator('[data-dictation-op="cancel"]').click()
  await expect(page.locator('.transfer-status')).toHaveCount(0)
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360)
})
