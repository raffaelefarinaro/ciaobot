import { expect, test } from '@playwright/test'
import { boot, horizontalOverflow, isolate, TOUCH_MIN } from '../support/app'

const picker = '#interface-language'
test.use({ locale: 'it-CH' })

test('a translated setting can be found and focused from another page', async ({ page }) => {
  await isolate(page, 'interface-language-search')
  await boot(page, '/settings/devices', '#password')
  await expect(page.locator('html')).toHaveAttribute('lang', 'it')
  await page.getByRole('searchbox', { name: 'Cerca nelle impostazioni' }).fill('lingua dell’interfaccia')
  await page.getByRole('link', { name: /Lingua dell’interfaccia.*Preferenze.*Aspetto e lingua/ }).click()
  await expect(page.locator(picker)).toBeFocused()
  await expect(page.locator(picker)).toHaveClass(/settings-found/)
})

test('uses the device language, remembers a keyboard override and restores automatic selection', async ({ page }) => {
  await isolate(page, 'interface-language-keyboard')
  await boot(page, '/settings#interface-language', picker)
  const select = page.locator(picker)
  await expect(select).toHaveAccessibleName('Lingua dell’interfaccia')
  await expect(select).toHaveValue('auto')
  await select.focus()
  // Native select navigation keys vary by platform. Only Türkçe begins with T.
  await page.keyboard.press('t')
  await expect(select).toBeFocused()
  await expect(select).toHaveAccessibleName('Arayüz dili')
  await page.reload()
  await expect(select).toHaveValue('tr')
  await expect(select).toHaveAccessibleName('Arayüz dili')
  await select.selectOption('auto')
  await expect(select).toHaveAccessibleName('Lingua dell’interfaccia')
  await expect(page.locator('html')).toHaveAttribute('lang', 'it')
})

test.describe('narrow phone', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 360, height: 780 } })
  test('keeps the language selector inside the pane in every language', async ({ page }) => {
    await isolate(page, 'interface-language-touch')
    await boot(page, '/settings#interface-language', picker)
    const select = page.locator(picker)
    const labels = {
      de: 'Sprache der Benutzeroberfläche', fr: 'Langue de l’interface',
      es: 'Idioma de la interfaz', tr: 'Arayüz dili', en: 'Interface language', it: 'Lingua dell’interfaccia',
    }
    for (const [code, label] of Object.entries(labels)) {
      await select.selectOption(code)
      await expect(page.locator('html')).toHaveAttribute('lang', code)
      await expect(select).toHaveAccessibleName(label)
      const box = await select.boundingBox()
      expect(box!.height).toBeGreaterThanOrEqual(TOUCH_MIN)
      expect(box!.width).toBeGreaterThanOrEqual(TOUCH_MIN)
      expect(box!.x + box!.width).toBeLessThanOrEqual(360)
      expect((await horizontalOverflow(page)).overflow).toBeLessThanOrEqual(0)
    }
  })
})
