import { expect, test } from '@playwright/test'
import { COMPOSER, boot, isolate, TOUCH_FLOOR } from '../support/app'

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })

test.describe('mobile chat model picker', () => {
  test.beforeEach(async ({ page }, testInfo) => {
    await isolate(page, `model-picker-mobile-${testInfo.workerIndex}`)
    await boot(page, '/chat/alpha-chat-1', COMPOSER)
  })

  async function openPicker(page: import('@playwright/test').Page) {
    await page.locator('.model-picker-wrap.composer-model .composer-chip').click()
    const picker = page.locator('.model-selector__popover')
    await expect(picker).toBeVisible()
    return picker
  }

  test('keeps the Options chevron inline in collapsed and expanded states', async ({ page }) => {
    await page.setViewportSize({ width: 393, height: 852 })
    const picker = await openPicker(page)
    const options = picker.getByRole('button', { name: 'Model options' })

    for (const expanded of [false, true]) {
      await expect(options).toHaveAttribute('aria-expanded', String(expanded))
      const footer = picker.locator('.model-selector__footer')
      if (expanded) await expect(footer).toBeVisible()
      else await expect(footer).toBeHidden()
      const geometry = await options.evaluate(el => {
        const icon = el.querySelector('svg')!
        const labelRange = document.createRange()
        labelRange.selectNodeContents(el)
        labelRange.setEndBefore(icon)
        const label = labelRange.getBoundingClientRect()
        const chevron = icon.getBoundingClientRect()
        const button = el.getBoundingClientRect()
        const close = el.parentElement!.querySelector('.model-selector__close')!.getBoundingClientRect()
        return {
          labelMiddle: label.top + label.height / 2,
          labelRight: label.right,
          chevronMiddle: chevron.top + chevron.height / 2,
          chevronLeft: chevron.left,
          buttonTop: button.top,
          closeTop: close.top,
        }
      })
      expect(Math.abs(geometry.labelMiddle - geometry.chevronMiddle)).toBeLessThan(1)
      expect(geometry.chevronLeft).toBeGreaterThanOrEqual(geometry.labelRight - 0.5)
      expect(Math.abs(geometry.buttonTop - geometry.closeTop)).toBeLessThan(1)
      if (!expanded) await options.tap()
    }
  })

  test('does not dismiss on an inside tap and closes from its visible 44px control', async ({ page }) => {
    const picker = await openPicker(page)
    await picker.locator('.model-selector__search').click()
    await expect(picker).toBeVisible()

    const close = picker.getByRole('button', { name: 'Close model picker' })
    const box = (await close.boundingBox())!
    expect(box.width).toBeGreaterThanOrEqual(TOUCH_FLOOR)
    expect(box.height).toBeGreaterThanOrEqual(TOUCH_FLOOR)
    await close.click()
    await expect(picker).toBeHidden()
    await expect(page.locator('.model-picker-wrap.composer-model .composer-chip')).toBeFocused()
  })

  test('closes when the phone top bar or backdrop is tapped', async ({ page }) => {
    let picker = await openPicker(page)
    await page.mouse.click(20, 24)
    await expect(picker).toBeHidden()
    await expect(page.getByRole('button', { name: 'Open sidebar', exact: true })).toBeVisible()

    picker = await openPicker(page)
    await page.touchscreen.tap(4, 400)
    await expect(picker).toBeHidden()
  })

  test('keeps the sheet within the keyboard-reduced visible viewport', async ({ page }) => {
    const picker = await openPicker(page)
    // The fixture browser has no native soft keyboard; shrink the layout
    // viewport and publish the measured height exactly as viewport.ts does.
    await page.setViewportSize({ width: 390, height: 420 })
    await page.evaluate(() => document.documentElement.style.setProperty('--app-h', '420px'))
    const box = (await picker.boundingBox())!

    expect(box.y).toBeGreaterThanOrEqual(61)
    expect(box.y + box.height).toBeLessThanOrEqual(420)
  })
})
