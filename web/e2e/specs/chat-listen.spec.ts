import { expect, test } from '@playwright/test'
import { boot, COMPOSER, isolate } from '../support/app'
import { snapshot, toolCall } from '../../src/test/agUiFixtures'

test('archived messages keep playback controls in the read-only footer', async ({ page, browserName }) => {
  await isolate(page, `listen-archive-${browserName}`)
  await page.addInitScript(() => {
    Object.assign(window, {
      ciaoVoicePause: true,
      webkit: { messageHandlers: { ciaoVoice: { postMessage() {} } } },
    })
  })
  await page.route('**/api/chats/alpha-chat-3/messages*', route => route.fulfill({ json: snapshot([
    { role: 'user', content: 'Read the notes.', turn_index: 0 },
    { role: 'assistant', content: 'Some archived notes.', turn_index: 0 },
  ]) }))
  await boot(page, '/chat/alpha-chat-3', '.archived-notice')
  await page.locator('.archived-notice').hover()
  await page.getByRole('button', { name: 'Listen to message' }).press('Enter')
  await expect(page.locator('.message-actions .voice-playing')).toHaveCSS('opacity', '1')
  const controls = page.locator('.archived-notice .listen-controls')
  await controls.getByRole('button', { name: 'Pause' }).click()
  await expect(controls.getByRole('button', { name: 'Play' })).toBeVisible()
  await controls.getByRole('button', { name: 'Stop reading' }).click()
  await expect(controls).toHaveCount(0)
  await expect(page.locator(COMPOSER)).toHaveCount(0)
})

test('Listen stays reachable above a draft while reading earlier paragraphs', async ({ page, browserName }) => {
  await page.setViewportSize({ width: 320, height: 700 })
  await isolate(page, `listen-long-${browserName}`)
  await page.addInitScript(() => {
    Object.assign(window, {
      ciaoVoicePause: true,
      webkit: { messageHandlers: { ciaoVoice: { postMessage() {} } } },
    })
  })
  const content = Array.from({ length: 52 }, (_, i) => `Read paragraph ${i}.`).join('\n\n')
  await page.route('**/api/chats/alpha-chat-1/messages*', route => route.fulfill({ json: snapshot([
    { role: 'user', content: 'Read the notes.', turn_index: 0 },
    { role: 'assistant', content, turn_index: 0 },
  ]) }))
  await boot(page, '/chat/alpha-chat-1', COMPOSER)
  await page.getByRole('button', { name: 'Listen to message' }).click()
  const controls = page.locator('.listen-controls')
  await page.locator(COMPOSER).fill('Keep this note')
  // Only reader input leaves the tail, so scroll with a real wheel. WebKit
  // drops one that lands while the loading placeholder is removed.
  await expect(page.locator('.history-skeleton-stack')).toHaveCount(0)
  await page.locator('.messages').hover()
  await page.mouse.wheel(0, -1200)
  await expect(page.locator('.message-row .voice-playing')).not.toBeInViewport()
  const pause = controls.getByRole('button', { name: 'Pause', exact: true })
  await expect(pause).toBeInViewport({ ratio: 1 })
  await pause.click()
  const stop = controls.getByRole('button', { name: 'Stop reading' })
  await expect(stop).toBeInViewport({ ratio: 1 })
  await stop.click()
  await expect(page.locator(COMPOSER)).toHaveValue('Keep this note')
  await expect(controls).toHaveCount(0)
})

test('Mac Listen badge centers the spoken passage and allows seeking', async ({ page, browserName }) => {
  await isolate(page, `listen-badge-${browserName}`)
  await page.addInitScript(() => {
    const postMessage = ({ op, id, phrases }: { op: string; id: string; phrases: string[] }) => {
      if (op !== 'speak') return
      const emit = (type: string, text = '') =>
        window.dispatchEvent(new CustomEvent('ciao-voice', { detail: { id, type, text } }))
      const first = phrases[0] === 'Read paragraph 0.'
      emit('phrase', first ? '9' : '0')
      if (first) window.addEventListener('badge-click', () => emit('revealReading'), { once: true })
    }
    Object.assign(window, { ciaoBackgroundVoice: true, ciaoVoicePhrases: true,
      webkit: { messageHandlers: { ciaoVoice: { postMessage } } } })
  })
  const content = Array.from({ length: 70 }, (_, i) => `Read paragraph ${i}.`).join('\n\n')
  await page.route('**/api/chats/alpha-chat-1/messages*', route => route.fulfill({ json: snapshot([
    { role: 'user', content: 'Read the notes.', turn_index: 0 },
    { role: 'assistant', content, turn_index: 0 },
  ]) }))
  await boot(page, '/chat/alpha-chat-1', COMPOSER)
  await page.getByRole('button', { name: 'Listen to message' }).click()
  const spoken = page.getByText('Read paragraph 9.', { exact: true })
  await expect(spoken).not.toBeInViewport()
  await page.evaluate(() => window.dispatchEvent(new Event('badge-click')))
  await expect(spoken).toBeInViewport({ ratio: 1 })
  await page.getByText('Read paragraph 8.', { exact: true }).click({ position: { x: 12, y: 12 } })
  await expect.poll(() => page.evaluate(() => [...CSS.highlights.get('ciao-listen')!][0].toString()))
    .toBe('Read paragraph 8.')
})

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

test.describe('iPhone voice mode', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true })
  test('records without live words until Send and takes a follow-up by tap', async ({ page, browserName }) => {
    await isolate(page, `ios-manual-voice-${browserName}`)
    await page.addInitScript(() => {
      const postMessage = ({ op, id, manual }: { op: string; id: string; manual?: boolean }) => {
        const emit = (type: string, text = '') => window.dispatchEvent(new CustomEvent('ciao-voice', { detail: { id, type, text } }))
        if (op === 'listen' && manual) {
          emit('recording', 'fluid')
          emit('partial', 'Unconfirmed speech')
          emit('silence', '3350')
          for (const mic of [.2, .7, .4, .9, .5]) window.dispatchEvent(new CustomEvent('ciao-voice', { detail: { id, type: 'level', mic, output: 0 } }))
        }
        if (op === 'finish') emit('final', 'Check the calendar')
        if (op === 'speak') setTimeout(() => emit('end'))
      }
      Object.assign(window, {
        ciaoManualVoice: true, ciaobotNative: { platform: 'ios' },
        webkit: { messageHandlers: { ciaoVoice: { postMessage } } },
      })
    })
    await boot(page, '/chat/alpha-chat-1', COMPOSER)
    await page.getByRole('button', { name: 'Start voice mode' }).tap()
    const dock = page.locator('.voice-text')
    await expect(dock).toContainText('Tap Send when you finish')
    await expect(dock).not.toContainText(/Unconfirmed speech|Enter or Space/)
    await expect(dock.locator('.countdown')).toHaveCount(0)
    const timer = dock.locator('.recording-pill')
    await expect(timer).toHaveAttribute('data-elapsed', /^0:0[1-9]$/)
    await expect(timer).toBeInViewport({ ratio: 1 })
    await page.screenshot({ path: test.info().outputPath('ios-listening.png') })
    await page.getByRole('button', { name: 'Send', exact: true }).tap()
    await expect(dock).toContainText('Tap the microphone to speak')
    await expect(timer).toHaveCount(0)
    await page.getByRole('button', { name: 'Dictate follow-up' }).tap()
    await expect(dock).toContainText('Tap Send when you finish')
  })
})

for (const phone of [true, false]) {
  test.describe(phone ? 'Hold to talk on a phone' : 'Hold Space to talk', () => {
    test.use({ viewport: phone ? { width: 390, height: 844 } : { width: 1280, height: 800 }, hasTouch: phone })
    test('records while held and sends on release', async ({ page, browserName }) => {
      await isolate(page, `hold-voice-${browserName}-${phone}`)
      await page.addInitScript((phone) => {
        const ops: string[] = []
        const postMessage = ({ op, id }: { op: string; id: string }) => {
          const emit = (type: string, extra = {}) => window.dispatchEvent(new CustomEvent('ciao-voice', { detail: { id, type, text: '', ...extra } }))
          ops.push(op)
          if (op === 'listen') {
            emit('recording')
            for (const mic of [.2, .7, .4, .9, .5]) emit('level', { mic, output: 0 })
          }
          if (op === 'finish') emit('final', { text: 'Check the calendar' })
          if (op === 'speak') setTimeout(() => emit('end'))
        }
        Object.assign(window, {
          ciaoManualVoice: true, ciaoVoiceTurns: true, voiceOps: ops,
          ...(phone ? { ciaobotNative: { platform: 'ios' } } : {}),
          webkit: { messageHandlers: { ciaoVoice: { postMessage } } },
        })
      }, phone)
      await boot(page, '/chat/alpha-chat-1', COMPOSER)
      const ops = () => page.evaluate(() => (window as unknown as { voiceOps: string[] }).voiceOps.filter(op => op === 'listen' || op === 'finish'))
      await page.getByRole('button', { name: 'Start voice mode' }).click()
      await page.getByRole('button', { name: 'Send', exact: true }).click()
      await page.evaluate(async (frames) => {
        await fetch('/__fixture__/chat-frame', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ chat_id: 'alpha-chat-1', frames }),
        })
      }, toolCall('Read', '/fixture/first.md', 'read-1'))
      const dock = page.locator('.voice-text')
      const mic = page.getByRole('button', { name: 'Dictate follow-up' })
      await expect(dock).toContainText(phone ? 'Hold to talk' : 'Hold Space to talk')
      await page.screenshot({ path: test.info().outputPath('hold-ready.png') })
      const before = await mic.boundingBox()
      if (phone) {
        await mic.hover()
        await page.mouse.down()
      } else await page.keyboard.down('Space')
      await expect(dock).toContainText('Release to send')
      await expect(dock.locator('.recording-pill')).toHaveAttribute('data-elapsed', '0:01')
      if (phone) {
        // The button must not move from under the finger. The press shrinks it about its centre.
        const held = await mic.boundingBox()
        const centre = (box: typeof before) => [box!.x + box!.width / 2, box!.y + box!.height / 2]
        const [x, y] = centre(before)
        expect(Math.abs(centre(held)[0] - x)).toBeLessThanOrEqual(1)
        expect(Math.abs(centre(held)[1] - y)).toBeLessThanOrEqual(1)
      }
      await page.screenshot({ path: test.info().outputPath('hold-recording.png') })
      expect(await ops()).toEqual(['listen', 'finish', 'listen'])
      if (phone) await page.mouse.up()
      else await page.keyboard.up('Space')
      await expect.poll(ops).toEqual(['listen', 'finish', 'listen', 'finish'])
    })
  })
}

for (const phone of [true, false]) {
  test.describe(phone ? 'Phone Listen' : 'Desktop Listen', () => {
    test.use({ viewport: phone ? { width: 375, height: 812 } : { width: 1280, height: 800 }, hasTouch: phone })
    test('native playback highlights across formatting without reflow', async ({ page, browserName }) => {
      await isolate(page, `listen-${browserName}-${phone}`)
      await page.request.post('/__fixture__/transcript', { data: { shape: 'listen' } })
      await page.addInitScript(() => {
        Object.defineProperty(window, 'ciaoVoicePhrases', { value: true })
        Object.defineProperty(window, 'ciaoVoicePause', { value: true })
        const postMessage = ({ op, id, phrases }: { op: string; id: string; phrases: string[] }) => {
          if (op !== 'speak') return
          const index = phrases.findIndex(part => part.includes('Follow the river into the old town.'))
          window.addEventListener('test-next-cell', () => window.dispatchEvent(new CustomEvent('ciao-voice', {
            detail: { id, type: 'phrase', text: String(phrases.lastIndexOf('Turn left')) },
          })), { once: true })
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
      else {
        await body.hover()
        await listen.click()
      }
      const inlineStop = row.getByRole('button', { name: 'Stop reading' })
      await expect(inlineStop).toBeVisible()
      if (!phone) await page.locator('.composer-surface').hover()
      await expect(inlineStop).toHaveCSS('opacity', phone ? '1' : '0')
      expect(await page.evaluate(() => [...CSS.highlights.get('ciao-listen')!][0].toString()))
        .toBe('Start at the main station. Follow the river into the old town. Cross the bridge and walk down to the lake.')
      expect(await body.boundingBox()).toMatchObject({ width: before!.width, height: before!.height })
      await test.info().attach('playing', { body: await row.screenshot(), contentType: 'image/png' })
      await page.evaluate(() => window.dispatchEvent(new Event('test-next-cell')))
      expect(await body.evaluate(el => [...CSS.highlights.get('ciao-listen')!][0].startContainer.parentElement ===
        el.querySelector('tbody tr:last-child td:last-child'))).toBe(true)
      await test.info().attach('table', { body: await row.screenshot(), contentType: 'image/png' })
      const controls = page.locator('.composer-surface .listen-controls')
      const pause = controls.getByRole('button', { name: 'Pause', exact: true })
      await expect(pause).toBeInViewport()
      await test.info().attach('controls', { body: await page.locator('.composer-surface').screenshot(), contentType: 'image/png' })
      await pause.click()
      await expect(controls.getByRole('status')).toHaveText('Paused')
      expect(await page.evaluate(() => [...CSS.highlights.get('ciao-listen')!][0].toString())).toBe('Turn left')
      await controls.getByRole('button', { name: 'Play', exact: true }).click()
      await expect(pause).toBeVisible()
      if (!phone) {
        const target = body.locator('strong')
        await target.hover()
        await expect(inlineStop).toHaveCSS('opacity', '1')
        await expect.poll(() => page.evaluate(() => CSS.highlights.has('ciao-listen-preview'))).toBe(true)
        await row.screenshot({ path: test.info().outputPath('reading-preview.png') })
        await target.click()
        await expect.poll(() => page.evaluate(() => [...CSS.highlights.get('ciao-listen')!][0].toString()))
          .toContain('Follow the river')
      }
      await controls.getByRole('button', { name: 'Stop reading' }).click()
      await expect(controls).toHaveCount(0)
      expect(await page.evaluate(() => CSS.highlights.has('ciao-listen'))).toBe(false)
    })
  })
}
