import { expect, test } from '@playwright/test'
import { boot, COMPOSER, isolate } from '../support/app'

test('Mac voice keeps keyboard control across recording and sending', async ({ page, browserName }) => {
  await isolate(page, `manual-voice-${browserName}`)
  await page.addInitScript(() => {
    const postMessage = ({ op, id, manual }: { op: string; id: string; manual?: boolean }) => {
      const emit = (type: string, text = '') => window.dispatchEvent(new CustomEvent('ciao-voice', { detail: { id, type, text } }))
      if (op === 'listen' && manual) {
        emit('recording')
        emit('partial', 'Unconfirmed speech')
      }
      if (op === 'finish') emit('final', 'Check the calendar')
    }
    Object.assign(window, { ciaoManualVoice: true, webkit: { messageHandlers: { ciaoVoice: { postMessage } } } })
  })
  await boot(page, '/chat/alpha-chat-1', COMPOSER)
  await page.getByRole('button', { name: 'Start voice mode' }).click()
  const dock = page.locator('.voice-text')
  await expect(dock).toContainText('Enter or Space to send')
  await expect(dock).not.toContainText('Unconfirmed speech')
  const path = test.info().outputPath('manual-recording.png')
  await page.screenshot({ path })
  await test.info().attach('manual-recording', { path, contentType: 'image/png' })
  await page.keyboard.press('Enter')
  await expect(dock).toContainText('Enter or Space to speak')
  await page.keyboard.press('Space')
  await expect(dock).toContainText('Enter or Space to send')
  await page.getByRole('button', { name: 'Voice settings' }).click()
  const toggle = page.getByRole('switch', { name: 'Hands-free mode for future conversations' })
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-checked', 'true')
})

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
