import { expect, test } from '@playwright/test'
import { boot, isolate } from '../support/app'

test.use({ hasTouch: true })

test('iPhone identifies where installed Fluid transcribes', async ({ page }, info) => {
  await isolate(page, `dictation-location-${info.project.name}`)
  await page.setViewportSize({ width: 430, height: 932 })
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'userAgent', { value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X)' })
    Object.assign(window, { ciaobotNative: { platform: 'ios' }, webkit: { messageHandlers: {
      ciaobotDictationModel: { postMessage: async () => ({ state: 'installed', engine: 'fluid', macSource: true, progress: 1 }) },
    } } })
  })
  await boot(page, '/settings/advanced#voice-models', '#dictation-title')
  const card = page.locator('[aria-labelledby="dictation-title"].card')
  await expect(card).toContainText('transcribes offline on your iPhone')
  await expect(card).not.toContainText('Download models')
  await card.screenshot({ path: info.outputPath('iphone-transcription.png') })
})

test('dictation switches locally without removing Fluid or changing playback', async ({ page }, info) => {
  await isolate(page, `dictation-choice-${info.project.name}`)
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.addInitScript(() => {
    let engine = 'fluid'
    Object.assign(window, { ciaobotSingleVoiceModel: true, webkit: { messageHandlers: {
      ciaobotDictationModel: { postMessage: async ({ op }: { op: string }) => {
        if (op === 'apple' || op === 'fluid') engine = op
        return { engine, state: 'installed', progress: 1 }
      } },
      ciaobotVoiceModels: { postMessage: async () => ({
        supportsVoicePicker: true, selectedModel: 'phonon-13.3m-en', models: [
          { id: 'phonon-31m-en', languages: ['en'], installed: true, bytes: 65000000 },
          { id: 'phonon-13.3m-en', languages: ['en'], installed: true, bytes: 23000000 },
        ],
      }) },
    } } })
  })
  await boot(page, '/settings/advanced#voice-models', '#voice-speaker-picker')
  const apple = page.locator('[data-dictation-op="apple"]')
  const fluid = page.locator('[data-dictation-op="fluid"]')
  await expect(fluid).toHaveAttribute('aria-pressed', 'true')
  await page.screenshot({ path: info.outputPath('dictation-settings.png') })
  await apple.focus()
  await apple.press('Space')
  await expect(apple).toHaveAttribute('aria-pressed', 'true')
  await page.setViewportSize({ width: 340, height: 820 })
  await page.emulateMedia({ colorScheme: 'light' })
  await page.addStyleTag({ content: ':root { --font-scale: 1.2 !important; }' })
  await fluid.tap()
  await expect(fluid).toHaveAttribute('aria-pressed', 'true')
  await expect(page.locator('#voice-model-picker')).toHaveValue('phonon-13.3m-en')
  const panel = page.locator('#voice-models')
  expect(await panel.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1)
  await panel.screenshot({ path: info.outputPath('dictation-narrow.png') })
})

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
