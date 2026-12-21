import { expect, test } from '@playwright/test'
import { boot, COMPOSER, isolate, TOUCH_FLOOR } from '../support/app'

for (const phone of [false, true]) {
  test(`toggle Home pin from ${phone ? 'phone header' : 'desktop sidebar'} without leaving the draft`, async ({ page }, info) => {
    await isolate(page, `pin-menu-${info.workerIndex}`)
    await page.setViewportSize(phone ? { width: 390, height: 844 } : { width: 1440, height: 960 })
    if (!phone) await page.route('**/api/artifacts?workspace=alpha', route => route.fulfill({ json: {
      artifacts: [{ id: 'weekly', title: 'Weekly orders', saved: true, updated_at: new Date().toISOString() }],
    } }))
    await page.addInitScript(() => {
      localStorage.setItem('ciao-setup-card-dismissed', '1')
      localStorage.setItem('ciao-theme', innerWidth < 500 ? 'dark' : 'light')
      localStorage.setItem('ciao.home.beta.pins', '["chat:beta-chat-1"]')
    })
    const path = phone ? '/chat/alpha-chat-2' : '/'
    const input = phone ? COMPOSER : '.home-intake textarea'
    await boot(page, path, input)
    if (phone) await expect(page.locator('.messages')).toHaveAttribute('aria-busy', 'false')
    else await expect(page.locator('.home-pins article strong')).toHaveText('Weekly orders')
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
      const expected = phone ? [] : ['artifact:weekly']
      if (pin) expected.push('chat:alpha-chat-2')
      await expect.poll(() => page.evaluate(() => localStorage.getItem('ciao.home.alpha.pins'))).toBe(JSON.stringify(expected))
      expect(await page.evaluate(() => localStorage.getItem('ciao.home.beta.pins'))).toBe('["chat:beta-chat-1"]')
      if (!phone) await expect(page.locator('.home-pins article', { hasText: 'alpha second conversation' })).toHaveCount(pin ? 1 : 0)
    }
  })
}

test('a cold direct chat appends after saved artifacts without a local rank', async ({ page }, info) => {
  await isolate(page, `pin-cold-${info.workerIndex}`)
  await page.setViewportSize({ width: 390, height: 844 })
  await page.route('**/api/artifacts?workspace=alpha', route => route.fulfill({ json: { artifacts: [
    { id: 'weekly', title: 'Weekly orders', saved: true, updated_at: new Date().toISOString() },
    { id: 'hidden', archived: true, saved: true },
    { id: 'unsaved', saved: false },
  ] } }))
  await page.addInitScript(() => {
    if (location.pathname.startsWith('/chat/')) localStorage.setItem('ciao.home.alpha.pins', '["task:missing","chat:alpha-chat-1"]')
  })
  await boot(page, '/chat/alpha-chat-2', COMPOSER)
  await page.locator('.chat-more-btn').click()
  await page.getByRole('menuitem', { name: 'Pin to Home' }).click()
  await expect.poll(() => page.evaluate(() => localStorage.getItem('ciao.home.alpha.pins')))
    .toBe('["task:missing","chat:alpha-chat-1","artifact:weekly","chat:alpha-chat-2"]')
  await page.setViewportSize({ width: 1440, height: 960 })
  await boot(page, '/', '.home-pins')
  await expect(page.locator('.home-pins article strong')).toHaveText([
    'alpha first conversation', 'Weekly orders', 'alpha second conversation',
  ])
})
