import { snapshot } from '../../src/test/agUiFixtures'
import { expect, test } from '@playwright/test'
import { boot, COMPOSER, isolate } from '../support/app'

test('a chat link brings Voice models into view in the same window', async ({ page }) => {
  await isolate(page, 'voice-link')
  // A missing standalone navigation asset used to leave only a reload button.
  await page.route(/\/assets\/SettingsSidebarNav-.*\.js$/, route => route.abort())
  await page.addInitScript(() => {
    Object.assign(window, { ciaobotSingleVoiceModel: true, webkit: { messageHandlers: { ciaobotVoiceModels: {
      postMessage: async () => ({ cli: 'ready', selectedModel: 'apple', models: [] }),
    } } } })
  })
  await page.route('**/api/chats/alpha-chat-1/messages*', route => route.fulfill({ json: snapshot([
    { role: 'user', content: 'Where are voices?', turn_index: 0 },
    { role: 'assistant', content: '[Voice models](/settings/advanced#voice-models)', turn_index: 0 },
  ]) }))
  await boot(page, '/chat/alpha-chat-1', COMPOSER)
  await page.getByRole('link', { name: 'Voice models' }).click()
  await expect(page).toHaveURL(/\/settings\/advanced#voice-models$/)
  await expect(page.locator('#voice-models-title')).toBeInViewport()
  await expect(page.getByRole('navigation', { name: 'Settings sections' })
    .getByRole('link', { name: 'Voice', exact: true })).toBeVisible()
  expect(page.context().pages()).toHaveLength(1)
})

test('the model picker applies Apple and installed models without a second action', async ({ page }, info) => {
  await isolate(page, 'voice-picker')
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.addInitScript(() => {
    let selectedModel = 'phonon-31m-en'
    Object.assign(window, { ciaobotSingleVoiceModel: true, webkit: { messageHandlers: { ciaobotVoiceModels: {
      postMessage: async ({ action, model }: { action: string; model: string }) => {
        if (action === 'choose') selectedModel = model
        return { cli: 'ready', selectedModel, models: [
          { id: 'phonon-31m-en', languages: ['en'], bytes: 65000000, installed: true },
        ] }
      },
    } } } })
  })
  await boot(page, '/settings/advanced#voice-models', '#voice-model-picker')
  const panel = page.locator('#voice-models')
  const picker = panel.getByRole('combobox', { name: 'Model' })
  await expect(picker).toHaveValue('phonon-31m-en')
  await panel.screenshot({ path: info.outputPath('voice-picker.png') })
  await picker.press('a')
  await expect(picker).toHaveValue('apple')
  await expect(panel.getByRole('button', { name: 'Preview' })).toHaveCount(0)
  await picker.selectOption('phonon-31m-en')
  await expect(panel.getByRole('button', { name: 'Preview' })).toBeVisible()
})

test('the model setup guide keeps commands and access links reachable at narrow widths', async ({ page }) => {
  await isolate(page, 'voice-library')
  await page.addInitScript(() => {
    let checks = 0
    Object.assign(window, { ciaobotSingleVoiceModel: true, webkit: { messageHandlers: { ciaobotVoiceModels: {
      postMessage: async () => ({ supportsVoicePicker: true, cli: ++checks === 1 ? 'missing' : 'ready', selectedModel: 'phonon-31m-en', models: [
        { id: 'phonon-31m-en', languages: ['en'], bytes: 65000000, installed: true },
        { id: 'phonon-40m-multilingual', languages: ['en', 'fr', 'de', 'es', 'pt'], bytes: 81000000, installed: false },
      ] }),
    } } } })
  })
  await page.setViewportSize({ width: 1280, height: 1050 })
  await boot(page, '/settings/advanced#voice-models', '#voice-models')
  const panel = page.locator('#voice-models')
  await expect(panel.locator('#voice-speaker-picker')).toBeDisabled()
  await panel.locator('#voice-model-picker').selectOption('phonon-40m-multilingual')
  await expect(panel.locator('#voice-speaker-picker')).toHaveCount(0)
  await expect(panel.getByText('~/.hf-cli/bin/hf auth login')).toBeVisible()
  await expect(panel.getByRole('link', { name: /Open phonon/ })).toHaveAttribute('href', 'https://huggingface.co/gradium/phonon-40m-multilingual')
  await expect(panel.getByRole('button', { name: 'Download and use', exact: true })).toHaveCount(0)
  await expect(panel.getByRole('button', { name: 'Recheck' })).toBeEnabled()
  await page.setViewportSize({ width: 360, height: 780 })
  for (const name of ['Open Terminal', 'Copy install command', 'Copy login command']) {
    const button = panel.getByRole('button', { name })
    await button.scrollIntoViewIfNeeded()
    await expect(button).toBeInViewport({ ratio: 1 })
  }
  expect(await panel.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await panel.getByRole('button', { name: 'Recheck' }).click()
  await expect(panel.getByRole('button', { name: 'Download and use', exact: true })).toBeEnabled()
  await expect(panel.getByRole('button', { name: 'Open Terminal' })).toHaveCount(0)
})

test('Voice stays within the chosen model and keeps preview reachable', async ({ page }, info) => {
  await isolate(page, 'voice-speakers')
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.addInitScript(() => {
    let selectedModel = 'phonon-13.3m-en'
    let selectedVoice = 'Voice 1'
    Object.assign(window, { ciaobotSingleVoiceModel: true, webkit: { messageHandlers: { ciaobotVoiceModels: {
      postMessage: async ({ action, model, voice }: { action: string; model: string; voice?: string }) => {
        if (action === 'choose') {
          selectedModel = model
          if (voice) selectedVoice = voice
        }
        return { cli: 'ready', supportsVoicePicker: true, selectedModel, models: [
          { id: 'phonon-31m-en', languages: ['en'], bytes: 65000000, installed: true },
          { id: 'phonon-13.3m-en', languages: ['en'], bytes: 23000000, installed: true },
          { id: 'phonon-4.5m-en-9voices', languages: ['en'], bytes: 12000000, installed: true,
            voices: Array.from({ length: 9 }, (_, i) => i === 1 ? 'Second' : `Voice ${i + 1}`), selectedVoice },
        ] }
      },
    } } } })
  })
  await boot(page, '/settings/advanced#voice-models', '#voice-speaker-picker')
  const panel = page.locator('#voice-models')
  const voice = panel.getByRole('combobox', { name: 'Voice', exact: true })
  await expect(voice).toBeDisabled()
  await expect(voice.locator('option')).toHaveText(['Default'])
  await expect(panel.locator('.voice-hint')).toContainText('Phonon 4.5M · English · 9 voices')
  await panel.screenshot({ path: info.outputPath('initial.png') })
  await panel.locator('#voice-model-picker').selectOption('phonon-4.5m-en-9voices')
  await expect(voice.locator('option')).toHaveCount(9)
  await expect(panel.locator('.voice-hint')).toHaveCount(0)
  await expect(voice.locator('option:checked')).toContainText('Voice 1')
  await voice.focus()
  await voice.press('s')
  await expect(voice.locator('option:checked')).toHaveText('Second')
  await voice.selectOption({ index: 8 })
  await expect(panel.locator('#voice-model-picker')).toHaveValue('phonon-4.5m-en-9voices')
  await expect(voice.locator('option:checked')).toContainText('Voice 9')
  await panel.screenshot({ path: info.outputPath('selected.png') })
  await page.emulateMedia({ colorScheme: 'light' })
  await page.setViewportSize({ width: 320, height: 780 })
  await page.addStyleTag({ content: ':root { --font-scale: 1.2 !important; }' })
  await expect(panel.getByRole('button', { name: 'Preview' })).toBeEnabled()
  expect(await panel.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await panel.screenshot({ path: info.outputPath('narrow.png') })
})
