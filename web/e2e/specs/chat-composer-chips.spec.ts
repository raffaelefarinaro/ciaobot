import { expect, test } from '@playwright/test'
import { attachComposerFile, boot, COMPOSER, horizontalOverflow, isolate, settled, spillingComposerChips, TOUCH_FLOOR } from '../support/app'

test.describe('native New chat', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })

  test.beforeEach(async ({ page }, info) => {
    await isolate(page, `native-new-chat-${info.workerIndex}`)
    await page.addInitScript(() => {
      Object.assign(window, { ciaoManualVoice: true, webkit: { messageHandlers: { ciaoVoice: { postMessage() {} } } } })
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
        Object.assign(w, { ciaoManualVoice: true })
        w.webkit = { messageHandlers: { ciaoVoice: { postMessage: ({ op, id }: { op: string; id: string }) => {
          if (op === 'listen') setTimeout(() => window.dispatchEvent(new CustomEvent('ciao-voice', { detail: { id, type: 'recording' } })), 0)
        } } } }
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

      // Both recording modes keep secondary actions available in the gear.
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
      const voice = page.locator('.voice-dock .composer-bar--voice')
      const field = voice.locator('.voice-text .chat-input')
      await expect(field).toBeVisible()
      await expect(field.locator('.status')).toHaveText('Listening…')
      await expect(field).toHaveClass(/chat-input/)
      const waves = field.locator('svg.waves')
      const timer = voice.locator('.recording-pill')
      await expect(timer).toHaveAttribute('data-elapsed', /^\d+:\d\d$/)
      await expect(page.locator('.voice-dock .waves')).toHaveCount(1)
      const button = (name: string) => voice.getByRole('button', { name, exact: true })
      const options = button('Composer options')
      await settled(voice)
      const row = (await voice.boundingBox())!
      let right = row.x
      await expect(button('Mute')).toHaveCount(0)
      for (const control of [button('End voice mode'), waves, timer, options, button('Send')]) {
        await expect(control).toBeInViewport({ ratio: 1 })
        const box = (await control.boundingBox())!
        expect(box.x).toBeGreaterThanOrEqual(right - 1)
        expect(Math.abs(box.y + box.height / 2 - row.y - row.height / 2)).toBeLessThanOrEqual(2)
        if (control === waves) expect(box.width).toBeGreaterThanOrEqual(16)
        else if (control !== timer) expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(TOUCH_FLOOR)
        right = box.x + box.width
      }
      expect(right).toBeLessThanOrEqual(row.x + row.width + 1)
      expect(await originalModel!.evaluate(element => element.isConnected)).toBe(true)
      expect(await originalAttach!.evaluate(element => element.isConnected)).toBe(true)
      await options.click()
      await expect(page.getByRole('menuitem', { name: /Model/ })).toBeVisible()
      await expect(page.getByRole('menuitem', { name: /Attach files/ })).toBeVisible()
      await expect(page.getByRole('menuitem', { name: 'Voice settings' })).toHaveCount(0)
      await page.getByRole('menuitem', { name: /Mute.*Discards this recording/ }).click()
      await expect(button('Send')).toHaveCount(0)
      await button('Unmute').click()
      await expect(waves).toBeVisible()
      await expect(button('Send')).toBeVisible()
      await expect(page.getByRole('button', { name: 'Voice settings' })).toHaveCount(0)
      await expect(page.getByRole('dialog', { name: 'Voice' })).toHaveCount(0)
      for (const control of await bar.locator('button:visible').all()) {
        await expect(control).toBeInViewport({ ratio: 1 })
        expect((await control.boundingBox())!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR)
      }
      await expect.poll(async () => (await horizontalOverflow(page)).overflow).toBeLessThanOrEqual(0)
    })
  })
}
