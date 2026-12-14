import { expect, test } from '@playwright/test'
import { boot, COMPOSER, horizontalOverflow, isolate, spillingComposerChips, TOUCH_FLOOR } from '../support/app'

/**
 * The chat composer bar at phone widths in the native apps, where voice adds
 * Dictate and, on an empty composer, Start voice mode beside the model chip.
 * The bridge is a recorder installed before the page loads, which is all the
 * PWA checks to show those controls. With and without a draft, the model chip
 * keeps its content inside its border, every bar control stays a 44px target
 * in view, and nothing scrolls sideways.
 */
for (const width of [320, 360]) {
  test.describe(`chat composer with voice at ${width}px`, () => {
    test.use({ viewport: { width, height: 740 }, isMobile: true, hasTouch: true })

    test('keeps the model chip and the voice controls inside the bar', async ({ page }) => {
      await isolate(page, `chat-composer-chips-${width}`)
      await page.addInitScript(() => {
        const w = window as unknown as { webkit: unknown }
        w.webkit = { messageHandlers: { ciaoVoice: { postMessage: () => {} } } }
      })
      await boot(page, '/chat/alpha-chat-1', COMPOSER)
      await expect(page.locator('.messages')).toHaveAttribute('aria-busy', 'false')
      const bar = page.locator('.chat-panel .composer-bar')
      const dictate = bar.locator('button.dictate')
      await expect(dictate).toBeVisible()
      await expect(bar.getByRole('button', { name: 'Start voice mode' })).toBeVisible()
      for (const draft of ['', 'Draft the launch note for Friday']) {
        await page.locator(COMPOSER).fill(draft)
        if (draft) await expect(bar.getByRole('button', { name: 'Start voice mode' })).toHaveCount(0)
        expect(await spillingComposerChips(page)).toEqual([])
        for (const control of await bar.locator('button:visible').all()) {
          await expect(control).toBeInViewport({ ratio: 1 })
          expect((await control.boundingBox())!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR)
        }
        await expect.poll(async () => (await horizontalOverflow(page)).overflow).toBeLessThanOrEqual(0)
      }
    })
  })
}
