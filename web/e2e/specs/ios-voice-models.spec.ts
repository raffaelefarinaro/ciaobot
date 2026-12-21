import { expect, test } from '@playwright/test'
import { boot, isolate } from '../support/app'

test.use({ hasTouch: true })

test('iOS keeps missing and installed models usable at phone widths', async ({ page }, info) => {
  await isolate(page, 'ios-voice-models')
  await page.setViewportSize({ width: 320, height: 780 })
  await page.addInitScript(() => {
    let checks = 0
    let installed = false
    const model = 'phonon-40m-multilingual'
    Object.assign(window, {
      ciaobotNative: { platform: 'ios' }, ciaobotSingleVoiceModel: true,
      webkit: { messageHandlers: {
        ciaobotDictationModel: { postMessage: async () => ({ state: 'absent', progress: 0, macSource: true, available: false }) },
        ciaobotVoiceModels: { postMessage: async ({ action }: { action: string }) => {
          if (action === 'list') checks++
          if (action === 'download' && checks > 1) installed = true
          return { macSource: true, selectedModel: installed ? model : 'apple',
            models: [{ id: model, languages: ['en', 'fr'], bytes: 81000000, installed, available: checks > 1 }] }
        } },
      } },
    })
  })
  await boot(page, '/settings/advanced#voice-models', '#voice-model-picker')
  const panel = page.locator('#voice-output-models')
  const download = panel.getByRole('button', { name: 'Download and use' })
  await panel.getByRole('combobox').selectOption('phonon-40m-multilingual')
  await expect(download).toBeDisabled()
  await expect(download).toHaveAttribute('data-model', 'phonon-40m-multilingual')
  await expect(page.locator('[data-dictation-op="download"]')).toBeDisabled()
  await expect(panel.getByRole('link')).toHaveCount(0)
  await expect(panel.locator('.model-info p')).toContainText('81 MB · CC BY-NC')
  for (const card of [panel, page.locator('#voice-models')]) {
    expect(await card.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
    await card.screenshot({ path: info.outputPath(`${await card.getAttribute('id')}.png`) })
  }
  await panel.getByRole('button', { name: 'Recheck' }).tap()
  await expect(download).toBeEnabled()
  await download.tap()
  await expect(panel.getByRole('button', { name: 'Remove' })).toHaveAttribute('data-voice-op', 'remove')
  await expect(panel.getByRole('button', { name: 'Preview' })).toHaveCount(0)
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.setViewportSize({ width: 390, height: 844 })
  await panel.screenshot({ path: info.outputPath('installed.png') })
})
