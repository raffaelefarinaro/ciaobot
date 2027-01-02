import { expect, test } from '@playwright/test'
import { boot, isolate } from '../support/app'

test.use({ hasTouch: true })

test('Fluid downloads from the dropdown with attachment progress and native cancellation', async ({ page }, info) => {
  await isolate(page, `fluid-card-${info.project.name}`)
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'no-preference' })
  await page.addInitScript(() => {
    let active = false
    const actions: string[] = []
    Object.assign(window, { actions, ciaobotNative: { platform: 'ios' }, ciaobotSingleVoiceModel: true, webkit: { messageHandlers: {
      ciaobotDictationModel: { postMessage: async ({ op }: { op: string }) => {
        if (op !== 'status') actions.push(op)
        if (op === 'download') active = true
        if (op === 'cancel') active = false
        return { engine: 'apple', macSource: true, available: true, state: active ? 'downloading' : 'absent', progress: active ? 0.42 : 0 }
      } },
      ciaobotVoiceModels: { postMessage: async () => ({
        supportsVoicePicker: true, selectedModel: 'phonon-4.5m-en-9voices', models: [
          { id: 'phonon-4.5m-en-9voices', languages: ['en'], installed: true, bytes: 12000000,
            voices: Array.from({ length: 9 }, (_, i) => `Voice ${i + 1}`), selectedVoice: 'Voice 3' },
        ],
      }) },
    } } })
  })
  await boot(page, '/settings/advanced#voice-models', '#voice-speaker-picker')
  const panel = page.locator('#voice-models')
  const download = panel.locator('.dictation-choices [data-dictation-op="download"]')
  await panel.locator('#dictation-picker').click()
  await expect(download).toBeEnabled()
  await panel.screenshot({ path: info.outputPath('fluid-ready.png') })
  await download.focus()
  await download.press('Space')
  const water = panel.locator('.upload-water')
  await expect(water).toHaveCSS('--fill', '42%')
  await expect(water.locator('svg').first()).not.toHaveCSS('animation-name', 'none')
  await expect(panel.locator('[data-dictation-op="apple"]')).toHaveAttribute('aria-pressed', 'true')
  await panel.screenshot({ path: info.outputPath('fluid-progress.png') })
  await page.setViewportSize({ width: 320, height: 800 })
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' })
  await page.addStyleTag({ content: ':root { --font-scale: 1.2 !important; }' })
  await expect(water.locator('svg').first()).toHaveCSS('animation-name', 'none')
  expect(await panel.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1)
  await panel.screenshot({ path: info.outputPath('fluid-phone.png') })
  await panel.locator('[data-dictation-op="cancel"]').tap()
  await panel.locator('#dictation-picker').click()
  await expect(download).toBeEnabled()
  expect(await page.evaluate(() => Reflect.get(window, 'actions'))).toEqual(['download', 'cancel'])
  expect((await download.boundingBox())!.height).toBeGreaterThanOrEqual(44)
})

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
  const picker = page.locator('#dictation-picker')
  await expect(picker).toHaveText('Fluid Speech Pro · 25 languages · On this Mac')
  await picker.press('ArrowDown')
  await expect(apple).toBeFocused()
  await expect(apple).toBeInViewport()
  for (const control of [picker, apple, fluid]) {
    expect((await control.boundingBox())!.height).toBeGreaterThanOrEqual(44)
  }
  await page.screenshot({ path: info.outputPath('dictation-open.png') })
  await apple.press('Escape')
  await expect(picker).toBeFocused()
  await expect(apple).toBeHidden()
  await picker.click()
  await expect(apple).toBeVisible()
  await page.locator('#dictation-title').click()
  await expect(apple).toBeHidden()
  await picker.press('ArrowDown')
  await apple.press('Space')
  await expect(apple).toHaveAttribute('aria-pressed', 'true')
  await page.setViewportSize({ width: 340, height: 820 })
  await page.emulateMedia({ colorScheme: 'light' })
  await page.addStyleTag({ content: ':root { --font-scale: 1.2 !important; }' })
  await expect(picker).toHaveText('Apple Dictation · Built in')
  await picker.tap()
  await expect(fluid).toBeInViewport()
  await fluid.tap()
  await expect(fluid).toHaveAttribute('aria-pressed', 'true')
  await expect(page.locator('#voice-model-picker')).toHaveValue('phonon-13.3m-en')
  const panel = page.locator('#voice-models')
  expect(await panel.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1)
  await page.screenshot({ path: info.outputPath('dictation-narrow.png') })
})

test('Cohere Nano downloads and switches beside Fluid at phone widths', async ({ page }, info) => {
  await isolate(page, `nano-${info.project.name}`)
  await page.setViewportSize({ width: 390, height: 844 })
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'userAgent', { value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X)' })
    let engine = 'fluid'
    let nano = { state: 'absent', progress: 0, available: true }
    Object.assign(window, { ciaobotNative: { platform: 'ios' }, finishNano: () => {
      nano = { ...nano, state: 'installed', progress: 1 }
      engine = 'nano'
    }, webkit: { messageHandlers: {
      ciaobotDictationModel: { postMessage: async ({ op }: { op: string }) => {
        if (op === 'download-nano') nano = { ...nano, state: 'downloading', progress: 0.42 }
        if (op === 'fluid' || op === 'nano') engine = op
        return { engine, state: 'installed', progress: 1, macSource: true, nano }
      } },
    } } })
  })
  await boot(page, '/settings/advanced#voice-models', '#dictation-picker')
  const card = page.locator('[aria-labelledby="dictation-title"].card')
  const picker = page.locator('#dictation-picker')
  await picker.tap()
  const nano = card.locator('.dictation-choices button').nth(2)
  await expect(nano).toContainText('Cohere Nano · 14 languages · 532 MB')
  await page.screenshot({ path: info.outputPath('nano-choices.png') })
  await nano.tap()
  await expect(card.locator('.transfer')).toContainText('Cohere Nano')
  await card.screenshot({ path: info.outputPath('nano-progress.png') })
  await page.evaluate(() => (Reflect.get(window, 'finishNano') as () => void)())
  await expect(picker).toContainText('Cohere Nano')
  await expect(card.locator('[data-dictation-op="remove"]')).toBeVisible()
  await expect(card.locator('[data-dictation-op="remove-nano"]')).toBeVisible()
  await card.screenshot({ path: info.outputPath('nano-installed.png') })
  await page.setViewportSize({ width: 320, height: 800 })
  await page.addStyleTag({ content: ':root { --font-scale: 1.2 !important; }' })
  expect(await card.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1)
  await picker.tap()
  await card.locator('[data-dictation-op="fluid"]').tap()
  await expect(picker).toContainText('Fluid Speech Pro')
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
