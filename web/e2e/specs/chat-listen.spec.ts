import { expect, test } from '@playwright/test'
import { boot, COMPOSER, isolate } from '../support/app'

for (const phone of [true, false]) {
  test.describe(phone ? 'Phone Listen' : 'Desktop Listen', () => {
    test.use({ viewport: phone ? { width: 375, height: 812 } : { width: 1280, height: 800 }, hasTouch: phone })
    test('native playback highlights across formatting without reflow', async ({ page, browserName }) => {
      await isolate(page, `listen-${browserName}-${phone}`)
      await page.request.post('/__fixture__/transcript', { data: { shape: 'listen' } })
      await page.addInitScript(() => {
        Object.defineProperty(window, 'ciaoVoicePhrases', { value: true })
        const postMessage = ({ op, id, phrases }: { op: string; id: string; phrases: string[] }) => {
          if (op !== 'speak') return
          const index = phrases.indexOf('Follow the river into the old town.')
          window.dispatchEvent(new CustomEvent('ciao-voice', { detail: { id, type: 'phrase', text: String(index) } }))
        }
        Object.defineProperty(window, 'webkit', { value: { messageHandlers: { ciaoVoice: { postMessage } } } })
      })
      await boot(page, '/chat/alpha-chat-1', COMPOSER)
      const row = page.locator('.message-wrap.assistant .message-row').last()
      const body = row.locator('.message-content')
      await expect(body.locator('strong')).toHaveText('the river')
      await page.evaluate(light => {
        document.documentElement.classList.toggle('theme-light', light)
        document.documentElement.style.setProperty('--font-scale', '1.4')
      }, phone)
      const before = await body.boundingBox()
      const listen = row.getByRole('button', { name: 'Listen to message' })
      if (phone) await listen.tap()
      else await listen.press('Enter')
      await expect(row.getByRole('button', { name: 'Stop reading' })).toBeVisible()
      expect(await page.evaluate(() => [...CSS.highlights.get('ciao-listen')!][0].toString()))
        .toBe('Follow the river into the old town.')
      expect(await body.boundingBox()).toEqual(before)
      await test.info().attach('playing', { body: await row.screenshot(), contentType: 'image/png' })
      await row.getByRole('button', { name: 'Stop reading' }).click()
      expect(await page.evaluate(() => CSS.highlights.has('ciao-listen'))).toBe(false)
    })
  })
}
