import { expect, test } from '@playwright/test'
import { boot, COMPOSER, isolate, TOUCH_FLOOR } from '../support/app'

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
)

/**
 * The chat composer bar collapses only when its full controls do not fit on
 * one row: the primary action and a gear that opens the rest upward. Measured
 * from the controls themselves, so a wider bar keeps the normal toolbar.
 */
test.describe('compact chat composer', () => {
  test.use({ viewport: { width: 240, height: 650 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 })

  test.beforeEach(async ({ page }, info) => {
    await isolate(page, `composer-overflow-${info.workerIndex}-${info.parallelIndex}`)
    await page.addInitScript(() => {
      const w = window as unknown as { webkit: unknown }
      Object.assign(w, { ciaoManualVoice: true })
      w.webkit = { messageHandlers: { ciaoVoice: { postMessage: () => {} } } }
      localStorage.setItem('ciao-theme', 'dark')
    })
    await page.route(/\/api\/chats(?:\/alpha-chat-1)?(?:\?.*)?$/, async route => {
      const response = await route.fetch()
      const json = await response.json()
      const adjust = (chat: Record<string, unknown>) => chat.chat_id === 'alpha-chat-1'
        ? { ...chat, provider: 'opencode', model: 'DeepSeek V3.1' } : chat
      await route.fulfill({ response, json: Array.isArray(json) ? json.map(adjust) : adjust(json) })
    })
  })

  test('honors a gear click while the compact menu downloads', async ({ page }) => {
    let release!: () => void
    const ready = new Promise<void>(resolve => { release = resolve })
    const chunk = /\/assets\/ComposerOptionsMenu-.*\.js$/
    await page.route(chunk, async route => {
      await ready
      await route.continue()
    })
    const requested = page.waitForRequest(chunk)
    try {
      await boot(page, '/chat/alpha-chat-1', COMPOSER)
      await requested
      const gear = page.getByRole('button', { name: 'Composer options' })
      await gear.click()
      await expect(gear).toHaveAttribute('aria-expanded', 'true')
    } finally {
      release()
    }
    await expect(page.getByRole('menuitem', { name: /Model/ })).toBeVisible()
  })

  test('keeps the draft, opens options and the model picker, and restores the full bar when it fits', async ({ page }, info) => {
    await boot(page, '/chat/alpha-chat-1', COMPOSER)
    await expect(page.locator('.messages')).toHaveAttribute('aria-busy', 'false')
    const bar = page.locator('.chat-panel .composer-bar')
    const input = page.locator(COMPOSER)
    await input.fill('maybe linkedin cv and GitHub can do in')

    await expect(bar).toHaveClass(/composer-bar--compact/)
    const gear = bar.locator('.composer-more-btn')
    const send = bar.getByRole('button', { name: 'Send message' })
    await expect(gear).toBeVisible()
    await expect(send).toBeVisible()
    expect(await bar.locator('button:visible').count()).toBe(2)
    await expect(bar.locator('.composer-model button').first()).toBeHidden()
    await expect(bar.locator('.composer-attach')).toBeHidden()
    for (const control of [gear, send]) {
      expect((await control.boundingBox())!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR)
    }
    await page.locator('.composer-surface').screenshot({ path: info.outputPath('compact-bar.png') })

    await gear.click()
    const menu = page.getByRole('menu')
    await expect(menu).toBeVisible()
    await expect(menu.getByRole('menuitem', { name: /Model/ })).toContainText('DeepSeek V3.1')
    await expect(menu.getByRole('menuitem', { name: /Attach files/ })).toBeVisible()
    await expect(menu.getByRole('separator')).toBeVisible()
    await expect(menu.getByRole('menuitem', { name: /Dictate/ })).toBeVisible()
    await expect(menu.getByRole('menuitem', { name: /Start voice mode/ })).toHaveCount(0)
    await page.screenshot({ path: info.outputPath('compact-menu.png') })

    await menu.getByRole('menuitem', { name: /Model/ }).click()
    const picker = page.locator('.model-selector__popover')
    await expect(picker).toBeVisible()
    await expect(picker.getByPlaceholder('Search models')).toBeFocused()
    await page.screenshot({ path: info.outputPath('compact-model-picker.png') })
    await page.keyboard.press('Escape')
    await expect(picker).toHaveCount(0)
    await expect(page).toHaveURL(/\/chat\/alpha-chat-1$/)
    await expect(gear).toBeFocused()

    await gear.click()
    await expect(menu).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(menu).toHaveCount(0)
    await expect(gear).toBeFocused()

    await page.setViewportSize({ width: 430, height: 932 })
    await expect(bar).not.toHaveClass(/composer-bar--compact/)
    await expect(gear).toBeHidden()
    await expect(bar.locator('.composer-model button').first()).toBeVisible()
    await expect(bar.getByRole('button', { name: /^Attach( files)?$/ })).toBeVisible()
    await expect(bar.getByRole('button', { name: 'Dictate' })).toBeVisible()
    await expect(send).toBeVisible()
    await expect(input).toHaveValue('maybe linkedin cv and GitHub can do in')
  })

  test('keeps Start voice mode as the primary on an empty composer and attaches from the menu', async ({ page }, info) => {
    await boot(page, '/chat/alpha-chat-1', COMPOSER)
    await expect(page.locator('.messages')).toHaveAttribute('aria-busy', 'false')
    const bar = page.locator('.chat-panel .composer-bar')
    await expect(bar).toHaveClass(/composer-bar--compact/)
    const gear = bar.locator('.composer-more-btn')
    const startVoice = bar.getByRole('button', { name: 'Start voice mode' })
    await expect(gear).toBeVisible()
    await expect(startVoice).toBeVisible()
    await expect(startVoice).toHaveClass(/send-btn/)
    expect(await bar.locator('button:visible').count()).toBe(2)
    await page.locator('.composer-surface').screenshot({ path: info.outputPath('compact-empty-bar.png') })

    await gear.click()
    const menu = page.getByRole('menu')
    await expect(menu).toBeVisible()
    await expect(menu.getByRole('menuitem', { name: /Dictate/ })).toBeVisible()
    await expect(menu.getByRole('menuitem', { name: /Start voice mode/ })).toBeVisible()
    await page.route('**/api/chats/alpha-chat-1/images', route => route.fulfill({ json: [{ ref: 'menu-shot' }] }))
    await page.route('**/api/images/menu-shot', route => route.fulfill({ contentType: 'image/png', body: PNG_1X1 }))
    const chooserPromise = page.waitForEvent('filechooser')
    await menu.getByRole('menuitem', { name: /Attach files/ }).click()
    const chooser = await chooserPromise
    await chooser.setFiles({ name: 'shot.png', mimeType: 'image/png', buffer: PNG_1X1 })

    await expect(page.locator('.pending-attachments .image-preview')).toBeVisible()
    await expect(page.locator('.pending-attachments .image-ref-chip')).toHaveText('Image 1')
    await expect(bar).toHaveClass(/composer-bar--compact/)
    await expect(bar.getByRole('button', { name: 'Send message' })).toBeVisible()
    await expect(startVoice).toHaveCount(0)
  })
})
