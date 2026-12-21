import { expect, test } from '@playwright/test'
import { boot, COMPOSER, isolate, TOUCH_FLOOR } from '../support/app'

for (const phone of [false, true]) {
  test(`toggle Home pin from ${phone ? 'phone header' : 'desktop sidebar'} without leaving the draft`, async ({ page }, info) => {
    await isolate(page, `pin-menu-${info.workerIndex}`)
    await page.setViewportSize(phone ? { width: 390, height: 844 } : { width: 1440, height: 960 })
    await page.addInitScript(() => {
      localStorage.setItem('ciao-setup-card-dismissed', '1')
      localStorage.setItem('ciao-theme', innerWidth < 500 ? 'dark' : 'light')
      localStorage.setItem('ciao.home.beta.pins', '["chat:beta-chat-1"]')
    })
    const path = phone ? '/chat/alpha-chat-2' : '/'
    const input = phone ? COMPOSER : '.home-intake textarea'
    await boot(page, path, input)
    if (phone) await expect(page.locator('.messages')).toHaveAttribute('aria-busy', 'false')
    const draft = page.locator(input).first()
    await draft.fill('Keep this draft')
    const row = page.locator('.chat-item', { hasText: 'alpha second conversation' })
    const trigger = phone ? page.locator('.chat-more-btn') : row.getByRole('button', { name: 'Chat actions' })
    const first = page.getByRole('menuitem').first()
    for (const pin of [true, false]) {
      if (!phone) await row.hover()
      await trigger.press('Enter')
      await expect(first).toHaveText(pin ? 'Pin to Home' : 'Unpin from Home')
      await expect(first).toBeFocused()
      expect((await first.boundingBox())!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR)
      await page.screenshot({ path: info.outputPath(`${phone ? 'phone' : 'desktop'}-${pin ? 'pin' : 'unpin'}.png`) })
      await page.keyboard.press('Enter')
      await expect(trigger).toBeFocused()
      await expect(draft).toHaveValue('Keep this draft')
      expect(new URL(page.url()).pathname).toBe(path)
      expect(await page.evaluate(() => localStorage.getItem('ciao.home.alpha.pins'))).toBe(pin ? '["chat:alpha-chat-2"]' : '[]')
      expect(await page.evaluate(() => localStorage.getItem('ciao.home.beta.pins'))).toBe('["chat:beta-chat-1"]')
      if (!phone) await expect(page.locator('.home-pins article', { hasText: 'alpha second conversation' })).toHaveCount(pin ? 1 : 0)
    }
  })
}
