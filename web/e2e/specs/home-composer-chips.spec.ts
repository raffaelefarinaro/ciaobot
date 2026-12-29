import { expect, test } from '@playwright/test'
import { boot, horizontalOverflow, isolate, spillingComposerChips, TOUCH_FLOOR } from '../support/app'

/**
 * Home's composer bar at phone widths: the project and model chips shrink by
 * ellipsising their labels, so each chip keeps its icon, label and dropdown
 * arrow inside its own border, stays a 44px touch target, and leaves Attach and
 * Send in view. A chip that cannot shrink below its label spills its content
 * past its border, which only a real layout engine can measure.
 */
for (const width of [320, 360, 390]) {
  test.describe(`Home composer chips at ${width}px`, () => {
    test.use({ viewport: { width, height: 740 }, isMobile: true, hasTouch: true })

    test('keep their content inside their border and the bar inside the screen', async ({ page }) => {
      await isolate(page, `home-composer-chips-${width}`)
      await boot(page, '/', '#home-intake-prompt')
      const prompt = page.locator('#home-intake-prompt')
      await prompt.fill('Draft the launch note for Friday')
      const model = page.locator('.model-picker-summary')
      await expect(model).toContainText('Synthetic Model')
      expect(await spillingComposerChips(page)).toEqual([])
      for (const chip of [page.locator('.home-intake-project'), model]) {
        expect((await chip.boundingBox())!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR)
        // Some of the label still shows: the chip shrinks it, never hides it.
        expect((await chip.locator('.composer-chip-label').first().boundingBox())!.width).toBeGreaterThan(16)
      }
      await expect(page.getByRole('button', { name: 'Attach files', exact: true })).toBeInViewport({ ratio: 1 })
      await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeInViewport({ ratio: 1 })
      await expect.poll(async () => (await horizontalOverflow(page)).overflow).toBeLessThanOrEqual(0)
    })
  })
}

/**
 * In Ciaobot for Mac and iPhone, Home's bar also carries the chat composer's
 * Dictate and, on an empty composer, Start voice mode in place of Send. The
 * bridge is a recorder installed before the page loads. With and without a
 * draft, the chips keep their content inside their border, every bar control
 * stays a 44px target in view, and nothing scrolls sideways.
 */
for (const width of [320, 360]) {
  test.describe(`Home composer with voice at ${width}px`, () => {
    test.use({ viewport: { width, height: 740 }, isMobile: true, hasTouch: true })

    test('keeps the chips and the voice controls inside the bar', async ({ page }) => {
      await isolate(page, `home-composer-voice-${width}`)
      await page.addInitScript(() => {
        const w = window as unknown as { webkit: unknown }
        Object.assign(w, { ciaoManualVoice: true })
        w.webkit = { messageHandlers: { ciaoVoice: { postMessage: () => {} } } }
      })
      await boot(page, '/', '#home-intake-prompt')
      const bar = page.locator('.home-intake .composer-bar')
      await expect(page.locator('.model-picker-summary')).toContainText('Synthetic Model')
      for (const draft of ['', 'Draft the launch note for Friday']) {
        await page.locator('#home-intake-prompt').fill(draft)
        await expect(bar.getByRole('button', { name: 'Dictate' })).toBeVisible()
        await expect(bar.getByRole('button', { name: 'Start voice mode' })).toHaveCount(draft ? 0 : 1)
        await expect(bar.getByRole('button', { name: 'Send', exact: true })).toHaveCount(draft ? 1 : 0)
        expect(await spillingComposerChips(page)).toEqual([])
        for (const chip of [page.locator('.home-intake-project'), page.locator('.model-picker-summary')]) {
          expect((await chip.locator('.composer-chip-label').first().boundingBox())!.width).toBeGreaterThan(16)
        }
        for (const control of await bar.locator('button:visible').all()) {
          await expect(control).toBeInViewport({ ratio: 1 })
          expect((await control.boundingBox())!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR)
        }
        await expect.poll(async () => (await horizontalOverflow(page)).overflow).toBeLessThanOrEqual(0)
      }
    })
  })
}
