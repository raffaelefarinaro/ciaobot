import { devices, expect, test, type Page } from '@playwright/test'
import { boot, horizontalOverflow, isolate, TOUCH_FLOOR } from '../support/app'

/**
 * Appearance is engine-wide: the engine holds the value, the browser keeps a
 * paint cache. jsdom has no CSS, so only a real engine can say what --fg
 * resolves to and how large a control is.
 */
const SETTINGS = '.settings-main'
const TOUCH_MIN = 44

const fg = (page: Page) =>
  page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--fg').trim())

const token = (page: Page, name: string) =>
  page.evaluate((n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim(), name)
const dialog = (page: Page) => page.getByRole('dialog', { name: 'Custom colours' })
const hexInput = (page: Page, label: string) => dialog(page).getByRole('textbox', { name: label })
const openCustomise = async (page: Page) => {
  await page.getByRole('button', { name: 'Customise…' }).click()
  await expect(dialog(page)).toBeVisible()
}

const contrastGroup = (page: Page) => page.getByRole('radiogroup', { name: 'Text contrast' })

test.describe('Settings › Appearance', () => {
  test.beforeEach(async ({ page }, testInfo) => {
    await isolate(page, `appearance-${testInfo.workerIndex}-${testInfo.title.length}`)
  })

  test('soft text contrast changes the body colour in both themes', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('ciao-theme', 'dark'))
    await boot(page, '/settings#appearance', SETTINGS)
    expect(await fg(page)).toBe('#e8e8f0')

    await contrastGroup(page).getByRole('radio', { name: 'Soft' }).click()
    await expect(page.locator('html')).toHaveAttribute('data-text-contrast', 'soft')
    await expect.poll(() => fg(page)).toBe('#d2d2de')

    await page.getByRole('radio', { name: 'Light', exact: true }).click()
    await expect(page.locator('html')).toHaveClass(/theme-light/)
    await expect.poll(() => fg(page)).toBe('#2e2f46')

    await contrastGroup(page).getByRole('radio', { name: 'Normal' }).click()
    await expect.poll(() => fg(page)).toBe('#1a1a2e')
    await page.getByRole('radio', { name: 'Dark', exact: true }).click()
    await expect.poll(() => fg(page)).toBe('#e8e8f0')
  })

  test('shows the vector brand mark with theme ink and accent dots', async ({ page }) => {
    await boot(page, '/settings#appearance', SETTINGS)
    const brand = page.locator('button.sidebar-brand')
    for (const [theme, color] of [['Light', 'rgb(26, 26, 46)'], ['Dark', 'rgb(232, 232, 240)']]) {
      await page.getByRole('radio', { name: theme, exact: true }).click()
      await expect(brand).toBeVisible()
      await expect(brand).toHaveAttribute('aria-label', 'Reload Ciaobot')
      await expect(brand.locator('svg')).toHaveCSS('width', '27px')
      await expect(brand.locator('svg')).toHaveCSS('height', '27px')
      await expect(brand.locator('svg path')).toHaveAttribute('stroke', 'currentColor')
      await expect(brand).toHaveCSS('color', color)
      await expect(brand.locator('svg circle').first()).toHaveAttribute('fill', 'var(--accent)')
      await expect(brand.locator('svg circle').last()).toHaveAttribute('fill', 'var(--accent)')
    }
  })

  test('body font follows the choice and code stays monospace', async ({ page }) => {
    await boot(page, '/settings#appearance', SETTINGS)
    const family = (selector: string) =>
      page.evaluate((sel) => getComputedStyle(document.querySelector(sel) as Element).fontFamily, selector)
    const token = (name: string) =>
      page.evaluate((n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim(), name)
    const group = page.getByRole('radiogroup', { name: 'Body font' })
    // Code-like surfaces keep --font-mono whatever the body font is. A probe
    // with the token gives the browser-normalised mono stack to compare with;
    // no .badge renders on this page, so one is attached to measure its rule.
    const monoSurfaces = () => page.evaluate(() => {
      const make = (cls: string, style = '') => {
        const el = document.createElement('span')
        el.className = cls
        el.style.cssText = style
        document.body.appendChild(el)
        const family = getComputedStyle(el).fontFamily
        el.remove()
        return family
      }
      return {
        probe: make('', 'font-family: var(--font-mono)'),
        badge: make('badge'),
      }
    })
    const expectMonoSurfaces = async () => {
      const found = await monoSurfaces()
      expect(found.badge).toBe(found.probe)
    }

    await group.getByRole('radio', { name: 'Serif' }).click()
    await expect(page.locator('html')).toHaveAttribute('data-body-font', 'serif')
    await expect.poll(() => family('body')).toMatch(/Charter|Georgia/)
    expect(await family('.settings-main .routine-name')).toBe(await family('body'))
    expect(await family('.settings-main .routine-detail')).toBe(await family('body'))
    await expectMonoSurfaces()

    await group.getByRole('radio', { name: 'Mono' }).click()
    await expect(page.locator('html')).toHaveAttribute('data-body-font', 'mono')
    await expect.poll(() => family('body')).toBe(await token('--font-mono'))
    await expectMonoSurfaces()

    await group.getByRole('radio', { name: 'System' }).click()
    await expect(page.locator('html')).not.toHaveAttribute('data-body-font', /.+/)
    // Chromium rewrites BlinkMacSystemFont, so compare the face, not the string.
    expect(await family('body')).toMatch(/sans-serif$/)
    expect(await family('body')).not.toMatch(/Charter|Georgia/)
  })

  test('body font survives a reload from the engine', async ({ page }) => {
    await boot(page, '/settings#appearance', SETTINGS)
    await page.getByRole('radiogroup', { name: 'Body font' }).getByRole('radio', { name: 'Serif' }).click()
    await expect(page.locator('html')).toHaveAttribute('data-body-font', 'serif')
    await page.evaluate(() => localStorage.removeItem('ciao-appearance'))
    await page.reload()
    await expect(page.locator(SETTINGS)).toBeVisible()
    await expect(page.locator('html')).toHaveAttribute('data-body-font', 'serif')
  })

  test('settings persist across reload from the engine', async ({ page }) => {
    await boot(page, '/settings#appearance', SETTINGS)
    await contrastGroup(page).getByRole('radio', { name: 'Soft' }).click()
    await expect(page.locator('html')).toHaveAttribute('data-text-contrast', 'soft')

    // The paint cache is gone, so only the engine can restore it.
    await page.evaluate(() => localStorage.removeItem('ciao-appearance'))
    await page.reload()
    await expect(page.locator(SETTINGS)).toBeVisible()
    await expect(page.locator('html')).toHaveAttribute('data-text-contrast', 'soft')
    await expect(contrastGroup(page).getByRole('radio', { name: 'Soft' })).toHaveAttribute('aria-checked', 'true')
  })

  test('a colour theme repaints both modes, follows Soft, and survives a reload from the engine', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('ciao-theme', 'dark'))
    await boot(page, '/settings#appearance', SETTINGS)
    const themes = page.getByRole('radiogroup', { name: 'Colour theme' })
    await expect(themes.getByRole('radio', { name: 'Ciaobot' })).toHaveAttribute('aria-checked', 'true')

    await themes.getByRole('radio', { name: 'Solarized' }).click()
    await expect(page.locator('html')).toHaveAttribute('data-color-theme', 'solarized')
    await expect.poll(() => token(page, '--bg')).toBe('#002b36')
    await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(0, 43, 54)')
    expect(await fg(page)).toBe('#eee8d5')

    await contrastGroup(page).getByRole('radio', { name: 'Soft' }).click()
    await expect.poll(() => fg(page)).not.toBe('#eee8d5')
    await contrastGroup(page).getByRole('radio', { name: 'Normal' }).click()
    await expect.poll(() => fg(page)).toBe('#eee8d5')

    await page.getByRole('radio', { name: 'Light', exact: true }).click()
    await expect.poll(() => token(page, '--bg')).toBe('#fdf6e3')
    expect(await fg(page)).toBe('#073642')

    // The paint cache is gone, so only the engine can restore it.
    await page.evaluate(() => localStorage.removeItem('ciao-appearance'))
    await page.reload()
    await expect(page.locator(SETTINGS)).toBeVisible()
    await expect(page.locator('html')).toHaveAttribute('data-color-theme', 'solarized')
    await expect.poll(() => token(page, '--bg')).toBe('#fdf6e3')
    const again = page.getByRole('radiogroup', { name: 'Colour theme' })
    await expect(again.getByRole('radio', { name: 'Solarized' })).toHaveAttribute('aria-checked', 'true')

    await again.getByRole('radio', { name: 'Ciaobot' }).click()
    await expect(page.locator('html')).not.toHaveAttribute('data-color-theme')
    await expect.poll(() => token(page, '--bg')).toBe('#f4f4fa')
  })

  test('a theme of your own is made from the selected one, worn at once, kept by the engine and deleted again', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('ciao-theme', 'dark'))
    await boot(page, '/settings#appearance', SETTINGS)
    const themes = page.getByRole('radiogroup', { name: 'Colour theme' })
    await themes.getByRole('radio', { name: 'Synthwave' }).click()
    await expect.poll(() => token(page, '--bg')).toBe('#241b2f')
    // A built-in theme gives each kind of information its own ink.
    const inks = await Promise.all(['--ink-heading', '--ink-code', '--ink-link', '--ink-project', '--ink-workspace']
      .map((name) => token(page, name)))
    expect(new Set(inks).size).toBe(inks.length)
    await expect(page.getByRole('button', { name: 'Edit theme…' })).toHaveCount(0)

    await page.getByRole('button', { name: 'New theme…' }).click()
    const editor = page.getByRole('dialog', { name: 'New theme' })
    await expect(editor).toBeVisible()
    await expect(editor.getByRole('textbox', { name: 'Dark theme background hex' })).toHaveValue('#241b2f')
    await editor.getByRole('textbox', { name: 'Theme name' }).fill('Night shift')
    await editor.getByRole('textbox', { name: 'Dark theme background hex' }).fill('#000000')
    await editor.getByRole('textbox', { name: 'Dark theme headings hex' }).fill('#00ff88')
    // Text the page could not show is refused until it is readable again.
    await editor.getByRole('textbox', { name: 'Dark theme text hex' }).fill('#222222')
    await expect(editor.getByRole('button', { name: 'Save theme' })).toBeDisabled()
    await editor.getByRole('textbox', { name: 'Dark theme text hex' }).fill('#f0f0f0')
    await editor.getByRole('button', { name: 'Save theme' }).click()
    await expect(editor).toBeHidden()

    await expect(page.locator('html')).toHaveAttribute('data-color-theme', 'custom-night-shift')
    await expect(themes.getByRole('radio', { name: 'Night shift' })).toHaveAttribute('aria-checked', 'true')
    await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(0, 0, 0)')
    expect(await token(page, '--ink-heading')).toBe('#00ff88')

    // The paint cache is gone, so only the engine can restore it.
    await page.evaluate(() => localStorage.removeItem('ciao-appearance'))
    await page.reload()
    await expect(page.locator(SETTINGS)).toBeVisible()
    await expect.poll(() => token(page, '--bg')).toBe('#000000')

    await page.getByRole('button', { name: 'Edit theme…' }).click()
    const edit = page.getByRole('dialog', { name: 'Edit theme' })
    await expect(edit.getByRole('textbox', { name: 'Theme name' })).toHaveValue('Night shift')
    await edit.getByRole('button', { name: 'Delete theme' }).click()
    await expect(edit).toBeHidden()
    await expect(page.getByRole('radio', { name: 'Night shift' })).toHaveCount(0)
    await expect(page.locator('html')).not.toHaveAttribute('data-color-theme')
    await expect.poll(() => token(page, '--bg')).toBe('#1a1a2e')
  })

  test('a refused custom pair keeps Apply disabled and says why, a passing one applies and Reset clears it', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('ciao-theme', 'dark'))
    await boot(page, '/settings#appearance', SETTINGS)
    await openCustomise(page)
    await hexInput(page, 'Dark theme text hex').fill('#5a5a70')
    await expect(dialog(page).getByRole('status').first()).toHaveText(/4\.5:1/)
    await expect(dialog(page).getByRole('button', { name: 'Apply' })).toBeDisabled()

    await hexInput(page, 'Dark theme text hex').fill('#e8e8f0')
    await hexInput(page, 'Dark theme background hex').fill('#101018')
    await expect(dialog(page).getByRole('status').first()).toHaveText(/Readable/)
    await expect(dialog(page).getByRole('button', { name: 'Apply' })).toBeEnabled()
    await dialog(page).getByRole('button', { name: 'Apply' }).click()
    await expect(dialog(page)).toBeHidden()
    await expect(page.locator('html')).toHaveAttribute('data-custom-colors', 'dark')
    expect(await token(page, '--bg')).toBe('#101018')

    // Light has no pair, so flipping Theme drops the dark tokens live.
    await page.getByRole('radio', { name: 'Light', exact: true }).click()
    await expect(page.locator('html')).toHaveClass(/theme-light/)
    await expect.poll(() => token(page, '--bg')).toBe('#f4f4fa')
    await page.getByRole('radio', { name: 'Dark', exact: true }).click()
    await expect.poll(() => token(page, '--bg')).toBe('#101018')

    await page.locator('.setting-row', { hasText: 'Custom colours' }).getByRole('button', { name: 'Reset' }).click()
    await expect(page.locator('html')).not.toHaveAttribute('data-custom-colors', /.+/)
    await expect.poll(() => token(page, '--bg')).toBe('#1a1a2e')
  })

  test('the dialog in the light theme', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('ciao-theme', 'light'))
    await boot(page, '/settings#appearance', SETTINGS)
    await openCustomise(page)
    await expect(hexInput(page, 'Light theme background hex')).toHaveValue('#f4f4fa')
    await dialog(page).getByRole('button', { name: 'Cancel' }).click()
    await expect(dialog(page)).toBeHidden()
  })

  test('theme is engine-wide: a browser with no local choice follows it', async ({ page }) => {
    await boot(page, '/settings#appearance', SETTINGS)
    await page.getByRole('radio', { name: 'Light', exact: true }).click()
    await expect(page.locator('html')).toHaveClass(/theme-light/)

    // A different device: nothing stored locally, so system (dark here) would win.
    await page.evaluate(() => localStorage.clear())
    await page.reload()
    await expect(page.locator(SETTINGS)).toBeVisible()
    await expect(page.locator('html')).toHaveClass(/theme-light/)
  })

  test('an upgraded browser with a stale 1.2 cache follows the default and Settings shows 100%', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('ciao-font-scale', '1.2'))
    await boot(page, '/settings#appearance', SETTINGS)
    await expect.poll(() => token(page, '--font-scale')).toBe('1.15')
    await expect(page.locator('.font-scale-display')).toHaveText('100%')
    await page.getByRole('button', { name: 'Increase', exact: true }).click()
    await expect(page.locator('.font-scale-display')).toHaveText('104%')
  })
})

test('Font size search focuses Increase at the minimum without changing the size', async ({ page }) => {
  await isolate(page, 'appearance-minimum-search')
  await page.request.patch('/api/settings/appearance', { data: { font_scale: 0.8 } })
  await boot(page, '/settings#appearance', '.font-scale-row')
  const row = page.locator('#font-size')
  await expect(row.getByRole('button', { name: 'Decrease' })).toBeDisabled()
  await page.getByRole('searchbox').fill('Font size')
  await page.getByRole('link', { name: /Font size.*Appearance/ }).press('Enter')
  await expect(row.getByRole('button', { name: 'Increase' })).toBeFocused()
  await expect(row).toHaveClass(/settings-found/)
  await expect(row.getByRole('button', { name: 'Decrease' })).toBeDisabled()
})

test('font controls stay within the screen at enlarged text on a small phone', async ({ page }) => {
  await isolate(page, 'appearance-large-text')
  await page.setViewportSize({ width: 320, height: 700 })
  await page.request.patch('/api/settings/appearance', { data: { font_scale: 1.5 } })
  await boot(page, '/settings#appearance', '.font-scale-row')
  await expect(page.locator('.font-scale-display')).toHaveText('130%')
  for (const button of await page.locator('.font-scale-row button').all()) {
    const box = await button.boundingBox()
    expect(box!.x).toBeGreaterThanOrEqual(0)
    expect(box!.x + box!.width).toBeLessThanOrEqual(320)
  }
})

test('on a touch device every control is at least 44px and the page does not scroll sideways', async ({ browser }, testInfo) => {
  const context = await browser.newContext({ ...devices['Pixel 5'], baseURL: testInfo.project.use.baseURL })
  const page = await context.newPage()
  try {
    await isolate(page, `appearance-touch-${testInfo.workerIndex}`)
    await boot(page, '/settings#appearance', SETTINGS)
    await expect(contrastGroup(page)).toBeVisible()
    const small = await page.evaluate((min) => {
      const card = document.querySelector('.settings-main .card')
      const bad: string[] = []
      card?.querySelectorAll('button, input, [role=radio]').forEach((el) => {
        const r = el.getBoundingClientRect()
        if (r.width === 0 || r.height === 0) return
        if (r.width < min - 0.5 || r.height < min - 0.5) {
          bad.push(`${el.tagName} ${(el.textContent || '').trim().slice(0, 20)} ${Math.round(r.width)}x${Math.round(r.height)}`)
        }
      })
      return bad
    }, TOUCH_MIN)
    expect(small).toEqual([])
    expect((await horizontalOverflow(page)).overflow).toBeLessThanOrEqual(0)

    await page.getByRole('radiogroup', { name: 'Body font' }).getByRole('radio', { name: 'Mono' }).click()
    await expect(page.locator('html')).toHaveAttribute('data-body-font', 'mono')
    expect((await horizontalOverflow(page)).overflow).toBeLessThanOrEqual(0)

    await page.getByRole('button', { name: 'New theme…' }).click()
    const editor = page.getByRole('dialog', { name: 'New theme' })
    await expect(editor).toBeVisible()
    const editorSmall = await page.evaluate((min) => {
      const bad: string[] = []
      document.querySelectorAll('[role=dialog] button, [role=dialog] input').forEach((el) => {
        const r = el.getBoundingClientRect()
        if (r.width === 0 || r.height === 0) return
        if (r.width < min - 0.5 || r.height < min - 0.5) {
          bad.push(`${el.tagName} ${(el.getAttribute('aria-label') || el.textContent || '').trim().slice(0, 30)} ${Math.round(r.width)}x${Math.round(r.height)}`)
        }
      })
      return bad
    }, TOUCH_MIN)
    expect(editorSmall).toEqual([])
    expect((await horizontalOverflow(page)).overflow).toBeLessThanOrEqual(0)
    await editor.getByRole('button', { name: 'Cancel' }).click()
    await expect(editor).toBeHidden()

    await page.getByRole('button', { name: 'Customise…' }).click()
    await expect(dialog(page)).toBeVisible()
    const dialogSmall = await page.evaluate((min) => {
      const bad: string[] = []
      document.querySelectorAll('[role=dialog] button, [role=dialog] input').forEach((el) => {
        const r = el.getBoundingClientRect()
        if (r.width === 0 || r.height === 0) return
        if (r.width < min - 0.5 || r.height < min - 0.5) {
          bad.push(`${el.tagName} ${(el.textContent || '').trim().slice(0, 20)} ${Math.round(r.width)}x${Math.round(r.height)}`)
        }
      })
      return bad
    }, TOUCH_MIN)
    expect(dialogSmall).toEqual([])
    expect((await horizontalOverflow(page)).overflow).toBeLessThanOrEqual(0)
    await hexInput(page, 'Dark theme text hex').fill('#5a5a70')
  } finally {
    await context.close()
  }
})

test('the more-colours swatch reveals the extra accent presets', async ({ page }, testInfo) => {
  await isolate(page, `accent-more-${testInfo.workerIndex}`)
  await boot(page, '/settings/workspace#settings-all-workspaces', '.workspace-row')
  await page.getByRole('button', { name: 'New workspace' }).click()
  const swatches = page.locator('#new-workspace .workspace-color-swatch[role=radio]')
  await expect(swatches).toHaveCount(5)
  await page.locator('#new-workspace').getByRole('button', { name: 'More colours' }).click()
  await expect(swatches).toHaveCount(9)
  await page.locator('#new-workspace').getByRole('radio', { name: 'Deep Teal' }).click()
  await expect(page.locator('#new-workspace').getByRole('radio', { name: 'Deep Teal' })).toHaveAttribute('aria-checked', 'true')
  await expect(page.locator('#new-workspace').getByRole('button', { name: 'Show fewer colours' })).toHaveAttribute('aria-expanded', 'true')
})

test('on a touch device every accent swatch, including the plus, is at least 44px', async ({ browser }, testInfo) => {
  const context = await browser.newContext({ ...devices['Pixel 5'], baseURL: testInfo.project.use.baseURL })
  const page = await context.newPage()
  try {
    await isolate(page, `accent-touch-${testInfo.workerIndex}`)
    await boot(page, '/settings/workspace#settings-all-workspaces', '.workspace-row')
    await page.getByRole('button', { name: 'New workspace' }).click()
    await page.locator('#new-workspace').getByRole('button', { name: 'More colours' }).click()
    const sizes = await page.$$eval('#new-workspace .workspace-color-swatch', (els) =>
      els.map((el) => { const r = el.getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height)] }),
    )
    expect(sizes).toHaveLength(10)
    for (const [w, h] of sizes) {
      expect(w).toBeGreaterThanOrEqual(TOUCH_FLOOR)
      expect(h).toBeGreaterThanOrEqual(TOUCH_FLOOR)
    }
    expect((await horizontalOverflow(page)).overflow).toBeLessThanOrEqual(0)
  } finally {
    await context.close()
  }
})
