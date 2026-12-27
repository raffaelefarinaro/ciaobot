import { expect, test } from '@playwright/test'
import { attachComposerFile, boot, COMPOSER, horizontalOverflow, isolate, spillingComposerChips, TOUCH_FLOOR } from '../support/app'

test.describe('native New chat', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })

  test.beforeEach(async ({ page }, info) => {
    await isolate(page, `native-new-chat-${info.workerIndex}`)
    await page.addInitScript(() => {
      Object.assign(window, { webkit: { messageHandlers: { ciaoVoice: { postMessage() {} } } } })
    })
  })

  test('opens in place, preserving Home text and staged files; a failed next history stays unready', async ({ page }) => {
    await boot(page, '/', '#home-intake-prompt')
    const home = page.locator('#home-intake-prompt')
    await home.fill('Keep my draft')
    await attachComposerFile(page, { name: 'keep.txt', mimeType: 'text/plain', buffer: Buffer.from('keep') })
    const attachment = page.getByRole('group', { name: 'Attachments' })
    await expect(attachment).toContainText('keep.txt')
    const open = (id: string) => page.evaluate(id => window.__ciaobotOpenQuickChat!(id), id)
    expect(await open('../settings')).toBe(false)
    expect(await open('alpha-chat-1')).toBe(true)
    await expect(page).toHaveURL(/\/chat\/alpha-chat-1$/)
    await page.waitForFunction(() => window.__ciaobotQuickActionsReady === true)
    await page.route('**/api/chats/alpha-chat-2/messages?*', route => route.fulfill({ status: 500, json: {} }))
    const failed = page.waitForResponse(response => response.url().includes('/alpha-chat-2/messages?') && response.status() === 500)
    expect(await page.evaluate(async () => {
      const opening = window.__ciaobotOpenQuickChat!('alpha-chat-2')
      const stale = window.__ciaobotQuickActionsReady === true
      return { stale, routed: await opening }
    })).toEqual({ stale: false, routed: true })
    await expect(page).toHaveURL(/\/chat\/alpha-chat-2$/)
    await failed
    await expect(page.locator('.messages')).toHaveAttribute('aria-busy', 'false')
    expect(await page.evaluate(() => window.__ciaobotQuickActionsReady)).toBeUndefined()
    await page.goBack()
    await expect(page).toHaveURL(/\/chat\/alpha-chat-1$/)
    await page.goBack()
    await expect(home).toHaveValue('Keep my draft')
    await expect(attachment).toContainText('keep.txt')
  })

  test('the first typed character lands in the phone composer without a tap', async ({ page }) => {
    await boot(page, '/chat/alpha-chat-1', COMPOSER)
    await page.waitForFunction(() => window.__ciaobotQuickActionsReady === true)
    await page.evaluate(() => {
      window.dispatchEvent(new CustomEvent('ciaobot-quick-action', { detail: { action: 'chat' } }))
    })
    await expect(page.locator(COMPOSER)).toBeFocused()
    await page.keyboard.type('2')
    await expect(page.locator(COMPOSER)).toHaveValue('2')
  })
})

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

      // Dictation moves secondary actions into the gear without unmounting
      // them. Conversational voice restores the same toolbar controls.
      await page.locator(COMPOSER).fill('')
      const model = bar.locator('.composer-model button').first()
      const attach = bar.getByRole('button', { name: /^Attach( files)?$/ })
      const originalModel = await model.elementHandle()
      const originalAttach = await attach.elementHandle()
      await dictate.click()
      await expect(bar.getByRole('button', { name: 'Stop dictation' })).toBeVisible()
      await bar.getByRole('button', { name: 'Composer options' }).click()
      await expect(page.getByRole('menuitem', { name: /Model/ })).toBeVisible()
      await expect(page.getByRole('menuitem', { name: /Attach files/ })).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(page.getByRole('menu')).toBeHidden()
      await bar.getByRole('button', { name: 'Cancel', exact: true }).click()

      await bar.getByRole('button', { name: 'Start voice mode' }).click()
      await expect(page.getByText('Listening…', { exact: true })).toBeVisible()
      const dock = page.locator('.voice-dock')
      expect((await dock.locator('.waves').boundingBox())!.y + (await dock.locator('.waves').boundingBox())!.height)
        .toBeLessThanOrEqual((await dock.boundingBox())!.y + 1)
      // One row: close, status, options and Send. Model, attach and the voice
      // settings wait in the options menu, still mounted for the draft.
      const middle = async (locator: ReturnType<typeof page.locator>) => {
        const box = (await locator.boundingBox())!
        return box.y + box.height / 2
      }
      const close = dock.getByLabel('End voice mode')
      const send = bar.getByLabel('Send', { exact: true })
      const options = bar.getByRole('button', { name: 'Composer options' })
      for (const control of [close, send]) {
        await expect(control).toBeInViewport({ ratio: 1 })
        expect(Math.abs(await middle(control) - await middle(options))).toBeLessThanOrEqual(1)
      }
      expect((await dock.boundingBox())!.height).toBeLessThan(80)
      await expect(bar.getByLabel('Mute', { exact: true })).toHaveCount(0)
      expect(await originalModel!.evaluate(element => element.isConnected)).toBe(true)
      expect(await originalAttach!.evaluate(element => element.isConnected)).toBe(true)
      await options.click()
      await expect(page.getByRole('menuitem', { name: /Model/ })).toBeVisible()
      await expect(page.getByRole('menuitem', { name: /Attach files/ })).toBeVisible()
      await page.getByRole('menuitem', { name: 'Voice settings' }).click()
      await expect(page.getByRole('dialog', { name: 'Voice' })).toBeVisible()
      await page.getByRole('button', { name: 'Done' }).click()
      await expect(page.getByRole('dialog', { name: 'Voice' })).toBeHidden()
      for (const control of await bar.locator('button:visible').all()) {
        await expect(control).toBeInViewport({ ratio: 1 })
        expect((await control.boundingBox())!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR)
      }
      await expect.poll(async () => (await horizontalOverflow(page)).overflow).toBeLessThanOrEqual(0)
    })
  })
}
