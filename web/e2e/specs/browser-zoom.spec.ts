import { expect, test } from '@playwright/test'
import { BOOTED, COMPOSER, boot, horizontalOverflow, isolate, openChatDetails, TOUCH_FLOOR } from '../support/app'

/**
 * Why this is a browser test and not a vitest one.
 *
 * web/README.md is explicit that browser pinch/page zoom must stay enabled and
 * must not be worked around with `user-scalable=no` or `maximum-scale=1`, and
 * that the in-app font scale is an addition to it, not a replacement. Both
 * claims are about how a real engine reflows the page; jsdom applies no CSS,
 * so it can neither zoom nor notice that zooming broke the layout.
 */
test.describe('zoom and text scaling', () => {
  test.beforeEach(async ({ page }, testInfo) => {
    await isolate(page, `zoom-${testInfo.workerIndex}`)
  })

  test('the viewport meta does not disable pinch zoom', async ({ page }) => {
    await boot(page)
    const content = await page.locator('meta[name="viewport"]').getAttribute('content')
    expect(content).toBeTruthy()
    expect(content).not.toContain('user-scalable=no')
    expect(content).not.toMatch(/maximum-scale\s*=\s*1(\D|$)/)
  })

  test('page zoom at 200% does not break the layout', async ({ page }) => {
    await boot(page)

    // Chromium's page zoom is not scriptable, but it is indistinguishable from
    // halving the CSS viewport: at 200% a 780px-wide window lays out as 390
    // CSS px. Re-measuring after the resize is what makes this a zoom test
    // rather than a second narrow-viewport test — the app must reflow, not
    // merely have been born small.
    await page.setViewportSize({ width: 1280, height: 900 })
    await expect(page.locator(BOOTED).first()).toBeVisible()
    await page.setViewportSize({ width: 640, height: 450 })
    await expect(page.locator(BOOTED).first()).toBeVisible()

    const { overflow, culprits } = await horizontalOverflow(page)
    expect(
      overflow,
      `zoomed layout scrolls ${overflow}px sideways; widest unclipped: ${JSON.stringify(culprits)}`,
    ).toBeLessThanOrEqual(0)
  })

  test('the phone drawer shows the 27px vector brand mark', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await boot(page)
    await page.getByRole('button', { name: 'Open sidebar', exact: true }).click()
    const brand = page.locator('button.sidebar-brand')
    await expect(brand).toBeVisible()
    await expect(brand).toHaveAttribute('aria-label', 'Reload Ciaobot')
    await expect(brand.locator('svg path')).toHaveAttribute('stroke', 'currentColor')
    await expect(brand.locator('svg circle')).toHaveCount(2)
    await expect(brand.locator('svg')).toHaveCSS('width', '27px')
    await expect(brand.locator('svg')).toHaveCSS('height', '27px')
    await expect(brand).toHaveCSS('width', '30px')
    await expect(brand).toHaveCSS('height', '30px')
    const box = await brand.boundingBox()
    expect(box?.width).toBeGreaterThanOrEqual(TOUCH_FLOOR)
    expect(box?.height).toBeGreaterThanOrEqual(TOUCH_FLOOR)
    await page.getByRole('button', { name: 'Collapse sidebar', exact: true }).click()
    await expect(brand).toBeHidden()
  })

  test('the largest in-app font scale keeps the composer usable', async ({ page }) => {
    // 1.5 is the top of the range Settings > Appearance offers. The engine
    // holds the scale; localStorage only paints it before the engine value
    // loads, which is how a returning user's first frame looks.
    await page.addInitScript(() => {
      try { localStorage.setItem('ciao-font-scale', '1.5') } catch { /* blocked */ }
    })
    const appearance = await page.request.patch('/api/settings/appearance', { data: { font_scale: 1.5 } })
    expect(appearance.ok()).toBe(true)
    await boot(page, '/chat/alpha-chat-1', COMPOSER)
    const composer = page.locator(COMPOSER)

    // The composer must stay inside the viewport, not slide under it: a fixed
    // input bar that the enlarged type pushes off-screen is unreachable,
    // because scrolling does not move it.
    const box = await composer.boundingBox()
    const height = await page.evaluate(() => window.innerHeight)
    expect(box).not.toBeNull()
    expect(box!.y + box!.height).toBeLessThanOrEqual(height + 1)

    const { overflow, culprits } = await horizontalOverflow(page)
    expect(
      overflow,
      `scaled layout scrolls ${overflow}px sideways; widest unclipped: ${JSON.stringify(culprits)}`,
    ).toBeLessThanOrEqual(0)
  })

  test('the Repository section reflows at 200% zoom and the largest font scale', async ({ page }) => {
    await page.addInitScript(() => {
      try { localStorage.setItem('ciao-font-scale', '1.5') } catch { /* blocked */ }
    })
    const appearance = await page.request.patch('/api/settings/appearance', { data: { font_scale: 1.5 } })
    expect(appearance.ok()).toBe(true)
    await page.setViewportSize({ width: 640, height: 450 })
    await boot(page, '/chat/alpha-chat-1', COMPOSER)
    // 640px is a phone layout: the code badge is hidden, so open Chat details from ⓘ.
    await openChatDetails(page)
    await expect(page.locator('.chat-repo-section')).toBeVisible()
    const sideways = await page.locator('#chat-work-rail').evaluate((el) => el.scrollWidth - el.clientWidth)
    expect(sideways, 'Chat details scrolls sideways').toBeLessThanOrEqual(0)
    const { overflow, culprits } = await horizontalOverflow(page)
    expect(
      overflow,
      `scaled layout scrolls ${overflow}px sideways; widest unclipped: ${JSON.stringify(culprits)}`,
    ).toBeLessThanOrEqual(0)
  })

  test('Appearance page and the custom colours dialog reflow at 200% zoom and the largest font scale', async ({ page }) => {
    await page.addInitScript(() => {
      try { localStorage.setItem('ciao-font-scale', '1.5') } catch { /* blocked */ }
    })
    const appearance = await page.request.patch('/api/settings/appearance', { data: { font_scale: 1.5 } })
    expect(appearance.ok()).toBe(true)
    await page.setViewportSize({ width: 640, height: 450 })
    await boot(page, '/settings/appearance', '.settings-main')
    await page.getByRole('button', { name: 'Customise…' }).click()
    const dialog = page.getByRole('dialog', { name: 'Custom colours' })
    await expect(dialog).toBeVisible()
    const { overflow, culprits } = await horizontalOverflow(page)
    expect(
      overflow,
      `scaled layout scrolls ${overflow}px sideways; widest unclipped: ${JSON.stringify(culprits)}`,
    ).toBeLessThanOrEqual(0)
    // The dialog body scrolls, so its footer stays reachable inside the viewport.
    const viewport = page.viewportSize()!
    const box = await dialog.boundingBox()
    expect(box).not.toBeNull()
    expect(box!.y + box!.height).toBeLessThanOrEqual(viewport.height + 1)
    for (const name of ['Reset', 'Cancel', 'Apply']) {
      const button = dialog.getByRole('button', { name, exact: true })
      await button.scrollIntoViewIfNeeded()
      const b = await button.boundingBox()
      expect(b).not.toBeNull()
      expect(b!.x + b!.width).toBeLessThanOrEqual(viewport.width + 1)
      expect(b!.y + b!.height).toBeLessThanOrEqual(viewport.height + 1)
    }
  })
})
