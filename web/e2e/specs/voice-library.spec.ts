import { expect, test } from '@playwright/test'
import { boot, isolate } from '../support/app'

test('the model setup guide keeps commands and access links reachable at narrow widths', async ({ page }) => {
  await isolate(page, 'voice-library')
  await page.addInitScript(() => {
    let checks = 0
    Object.assign(window, { webkit: { messageHandlers: { ciaobotVoiceModels: {
      postMessage: async () => ({ cli: ++checks === 1 ? 'missing' : 'ready', selections: {}, models: [
        { id: 'phonon-31m-en', languages: ['en'], bytes: 65000000, installed: true },
        { id: 'phonon-40m-multilingual', languages: ['en', 'fr', 'de', 'es', 'pt'], bytes: 81000000, installed: false },
      ] }),
    } } } })
  })
  await page.setViewportSize({ width: 1280, height: 1050 })
  await boot(page, '/settings/advanced#voice-models', '#voice-models')
  const panel = page.locator('#voice-models')
  await panel.getByLabel('Filter by language').selectOption('fr')
  await expect(panel.getByText('~/.hf-cli/bin/hf auth login')).toBeVisible()
  await expect(panel.getByRole('link', { name: /Open phonon/ })).toHaveAttribute('href', 'https://huggingface.co/gradium/phonon-40m-multilingual')
  await expect(panel.getByRole('button', { name: 'Download', exact: true })).toHaveCount(0)
  await expect(panel.getByRole('button', { name: 'Recheck' })).toBeEnabled()
  await page.setViewportSize({ width: 360, height: 780 })
  for (const name of ['Open Terminal', 'Copy install command', 'Copy login command']) {
    const button = panel.getByRole('button', { name })
    await button.scrollIntoViewIfNeeded()
    await expect(button).toBeInViewport({ ratio: 1 })
  }
  expect(await panel.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await panel.getByRole('button', { name: 'Recheck' }).click()
  await expect(panel.getByRole('button', { name: 'Download', exact: true })).toBeEnabled()
  await expect(panel.getByRole('button', { name: 'Open Terminal' })).toHaveCount(0)
})
