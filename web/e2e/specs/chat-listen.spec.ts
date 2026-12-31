import { expect, test, type Page } from '@playwright/test'
import { boot, COMPOSER, isolate, settled } from '../support/app'
import { snapshot, toolCall } from '../../src/test/agUiFixtures'

test.describe('Home voice', () => {
  // WebKit can stall during Home startup with the fixture's service worker.
  test.use({ serviceWorkers: 'block' })

  test('keeps voice controls hidden without a native bridge', async ({ page }, info) => {
    await isolate(page, `home-browser-${info.testId}`)
    await boot(page, '/', '#home-intake-prompt')
    await expect(page.getByRole('button', { name: 'New chat', exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: /Start voice mode|Dictate/ })).toHaveCount(0)
  })

  test('starts listening once on the new chat route', async ({ page }, info) => {
    await isolate(page, `home-listen-${info.testId}`)
    await page.route('**/api/projects/alpha-general/chats', route => route.fulfill({ json: {
      chat_id: 'home-voice-chat', project_id: 'alpha-general', title: 'New Chat',
      provider: 'claude', model: 'sonnet', mode: 'default', session_id: '',
      created_at: '2026-01-02T12:00:00Z', last_activity_at: '2026-01-02T12:00:00Z', archived: false,
    } }))
    type Listen = { id: string; path: string }
    await page.addInitScript(() => {
      const listens: Listen[] = []
      const postMessage = ({ op, id }: { op: string; id: string }) => {
        if (op !== 'listen') return
        // Capture the URL at dispatch: a later URL assertion alone misses early starts.
        listens.push({ id, path: location.pathname })
        window.dispatchEvent(new CustomEvent('ciao-voice', { detail: { id, type: 'preparing' } }))
      }
      Object.assign(window, { listens, ciaoManualVoice: true, webkit: { messageHandlers: { ciaoVoice: { postMessage } } } })
    })
    await boot(page, '/', '#home-intake-prompt')
    await page.getByRole('button', { name: 'Start voice mode' }).click()
    await expect(page).toHaveURL(/\/chat\/home-voice-chat$/)
    const status = page.getByRole('group', { name: 'Voice mode' }).getByRole('status')
    await expect(status).toHaveText('Preparing dictation…')
    const listens = () => page.evaluate(() => (window as unknown as { listens: Listen[] }).listens)
    await expect.poll(listens).toEqual([{ id: expect.any(String), path: '/chat/home-voice-chat' }])
    const [request] = await listens()
    const recording = (id: string) => page.evaluate(id => {
      window.dispatchEvent(new CustomEvent('ciao-voice', { detail: { id, type: 'recording' } }))
    }, id)
    await recording('stale')
    await expect(status).toHaveText('Preparing dictation…')
    await recording(request.id)
    await expect(status).toHaveText('Listening…')
    expect(await listens()).toEqual([request])
  })
})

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

type MacVoiceOp = { op: string; id: string; focused?: boolean; background?: boolean }

async function captureVoice(page: Page, state: string) {
  const root = page.locator('html')
  const light = await root.evaluate(el => el.classList.contains('theme-light'))
  for (const theme of ['light', 'dark']) {
    await root.evaluate((el, enabled) => el.classList.toggle('theme-light', enabled), theme === 'light')
    const name = `${state}-${theme}`
    const path = test.info().outputPath(`${name}.png`)
    await page.screenshot({ path, animations: 'disabled' })
    await test.info().attach(name, { path, contentType: 'image/png' })
  }
  await root.evaluate((el, enabled) => el.classList.toggle('theme-light', enabled), light)
}

async function macVoiceBridge(page: Page) {
  await page.addInitScript(() => {
    const voiceOps: MacVoiceOp[] = []
    const postMessage = (message: MacVoiceOp) => {
      voiceOps.push(message)
      if (message.op === 'listen') {
        window.dispatchEvent(new CustomEvent('ciao-voice', { detail: { id: message.id, type: 'recording' } }))
      }
    }
    Object.assign(window, {
      ciaoBackgroundVoice: true, ciaoVoiceSourceFocus: true, ciaoVoicePause: true, voiceOps,
      webkit: { messageHandlers: { ciaoVoice: { postMessage } } },
    })
  })
  const ops = () => page.evaluate(() => (window as unknown as { voiceOps: MacVoiceOp[] }).voiceOps)
  const emit = (id: string, type: 'showSource' | 'finishDraft' | 'final', text = '') =>
    page.evaluate(detail => { window.dispatchEvent(new CustomEvent('ciao-voice', { detail })) }, { id, type, text })
  async function switchAway(op: 'speak' | 'listen') {
    await expect.poll(ops).toContainEqual(expect.objectContaining({ op, background: true, id: expect.any(String) }))
    const { id } = (await ops()).find(message => message.op === op)!
    await page.locator('.chat-item', { hasText: 'alpha second conversation' }).click()
    await expect(page).toHaveURL(/\/chat\/alpha-chat-2$/)
    await expect(page.locator(COMPOSER)).toBeVisible()
    await expect.poll(async () => (await ops()).filter(m => m.op === 'sourceFocus' && m.id === id).at(-1))
      .toMatchObject({ focused: false })
    expect((await ops()).filter(m => m.id === id && ['cancel', 'stop', 'finish'].includes(m.op))).toEqual([])
    return id
  }
  return { ops, emit, switchAway }
}

test.describe('Mac cross-chat voice', () => {
  test.use({ viewport: { width: 1280, height: 800 } })

  test('clicking the playback badge restores inline controls without restarting speech', async ({ page, browserName }) => {
    await isolate(page, `listen-return-${browserName}`)
    const { ops, emit, switchAway } = await macVoiceBridge(page)
    await page.route('**/api/chats/alpha-chat-1/messages*', route => route.fulfill({ json: snapshot([
      { role: 'user', content: 'Read the notes.', turn_index: 0 },
      { role: 'assistant', content: 'Meet at the station.', turn_index: 0 },
    ]) }))
    await boot(page, '/chat/alpha-chat-1', COMPOSER)
    await page.getByRole('button', { name: 'Listen to message' }).click()
    const pause = page.locator('.composer-surface .listen-controls').getByRole('button', { name: 'Pause', exact: true })
    await expect(pause).toBeVisible()
    const id = await switchAway('speak')
    await expect(page.locator('.listen-controls')).toBeHidden()
    await emit(id, 'showSource')
    await expect(page).toHaveURL(/\/chat\/alpha-chat-1$/)
    await expect(pause).toBeVisible()
    await expect(page.locator('.message-row').getByRole('button', { name: 'Stop reading' })).toBeVisible()
    await expect.poll(async () => (await ops()).filter(m => m.op === 'sourceFocus' && m.id === id).at(-1))
      .toMatchObject({ focused: true })
    await pause.click()
    await expect.poll(ops).toContainEqual(expect.objectContaining({ op: 'pause', id }))
    expect((await ops()).filter(m => m.op === 'speak' || m.op === 'stop').map(m => m.op)).toEqual(['speak'])
  })

  test('dictation finished from the badge updates only the source draft', async ({ page, browserName }) => {
    await isolate(page, `dictate-away-${browserName}`)
    const { emit, switchAway } = await macVoiceBridge(page)
    await boot(page, '/chat/alpha-chat-1', COMPOSER)
    const composer = page.locator(COMPOSER)
    await composer.fill('Remember to')
    await composer.press('End')
    await page.getByRole('button', { name: 'Dictate', exact: true }).click()
    const stop = page.getByRole('button', { name: 'Stop dictation' })
    await expect(stop).toBeVisible()
    const id = await switchAway('listen')
    await expect(stop).toBeHidden()
    await expect(composer).toHaveValue('')
    await composer.fill('Unrelated draft')
    await emit(id, 'finishDraft')
    await emit(id, 'final', 'buy milk')
    await expect(page).toHaveURL(/\/chat\/alpha-chat-2$/)
    await expect(composer).toHaveValue('Unrelated draft')
    await page.locator('.chat-item', { hasText: 'alpha first conversation' }).click()
    await expect(page).toHaveURL(/\/chat\/alpha-chat-1$/)
    await expect(composer).toHaveValue('Remember to buy milk')
    await expect(stop).toBeHidden()
    await page.locator('.chat-item', { hasText: 'alpha second conversation' }).click()
    await expect(page).toHaveURL(/\/chat\/alpha-chat-2$/)
    await expect(composer).toHaveValue('Unrelated draft')
  })
})

test('iPhone playback follows the chat switch and native controls without covering the composer', async ({ page, browserName }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await isolate(page, `ios-player-${browserName}`)
  await page.addInitScript(() => {
    const ops: { op: string; id: string; standalone?: boolean }[] = []
    Object.assign(window, {
      ciaobotNative: { platform: 'ios' }, ciaoVoicePause: true, ciaoBackgroundPlayback: true,
      ciaoIOSPlaybackControls: true, ops,
      webkit: { messageHandlers: { ciaoVoice: { postMessage: (message: typeof ops[number]) => ops.push(message) } } },
    })
  })
  const ops = () => page.evaluate(() => (window as unknown as {
    ops: { op: string; id: string; standalone?: boolean }[]
  }).ops)
  await page.route('**/api/chats/alpha-chat-1/messages*', route => route.fulfill({ json: snapshot([
    { role: 'user', content: 'Read the notes.', turn_index: 0 },
    { role: 'assistant', content: 'Meet at the station.', turn_index: 0 },
  ]) }))
  await boot(page, '/chat/alpha-chat-1', COMPOSER)
  await page.getByRole('button', { name: 'Listen to message' }).click()
  await expect.poll(ops).toContainEqual(expect.objectContaining({ op: 'speak', standalone: true }))
  const { id } = (await ops()).find(m => m.op === 'speak')!
  const remote = (type: string) => page.evaluate(detail => {
    window.dispatchEvent(new CustomEvent('ciao-voice', { detail }))
  }, { id, type })
  const player = page.getByTestId('ios-mini-player')
  await expect(player).toBeHidden()
  await page.locator('.title-rail-item[aria-current="page"]').focus()
  await page.keyboard.press('ArrowRight')
  await expect(page).toHaveURL(/\/chat\/alpha-chat-2$/)
  await expect(player).toBeInViewport({ ratio: 1 })
  await page.locator(COMPOSER).fill('Independent draft')
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 650 })
    await expect(player).toBeInViewport({ ratio: 1 })
    await expect(page.locator(COMPOSER)).toBeInViewport({ ratio: 1 })
    const box = (await player.boundingBox())!
    const input = (await page.locator(COMPOSER).boundingBox())!
    expect(box.y + box.height <= input.y || input.y + input.height <= box.y).toBeTruthy()
    for (const button of await player.getByRole('button').all()) {
      const target = (await button.boundingBox())!
      expect(Math.min(target.width, target.height)).toBeGreaterThanOrEqual(44)
    }
  }
  await remote('paused')
  await player.getByRole('button', { name: /^(Play|Resume)$/ }).click()
  await expect.poll(ops).toContainEqual(expect.objectContaining({ op: 'resume', id }))
  await remote('resumed')
  await expect(player.getByRole('button', { name: 'Pause', exact: true })).toBeVisible()
  await player.locator('button').first().click()
  await expect(page).toHaveURL(/\/chat\/alpha-chat-1$/)
  await expect(player).toBeHidden()
  await expect(page.locator('.listen-controls')).toBeVisible()
  expect((await ops()).filter(m => ['speak', 'stop'].includes(m.op))).toHaveLength(1)
  await remote('stopped')
  await expect(page.locator('.listen-controls')).toBeHidden()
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
  await expect(page.getByRole('button', { name: 'Voice settings' })).toHaveCount(0)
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
            for (let i = 0; i < 40; i++) emit('level', { mic: (1 + (i * 7) % 20) / 20, output: 0 })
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
      await expect(dock).toContainText('Thinking')
      await captureVoice(page, 'hold-ready')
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
      await captureVoice(page, 'hold-recording')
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
    test('automatic voice sending waits for a confirmed pause after Keep listening', async ({ page, browserName }) => {
      await isolate(page, `auto-voice-${browserName}-${phone}`)
      await page.addInitScript(phone => {
        const voiceOps: MacVoiceOp[] = []
        const postMessage = (message: MacVoiceOp) => {
          const { op, id } = message
          if (op !== 'listen' && op !== 'finish') return
          voiceOps.push(message)
          const detail = op === 'listen' ? { id, type: 'recording' } : { id, type: 'final', text: 'Check the calendar.' }
          window.dispatchEvent(new CustomEvent('ciao-voice', { detail }))
        }
        Object.assign(window, {
          ciaoManualVoice: true, ciaoVoiceTurns: true, ciaoVoiceAutoSend: true, voiceOps,
          ...(phone ? { ciaobotNative: { platform: 'ios' } } : {}),
          webkit: { messageHandlers: { ciaoVoice: { postMessage } } },
        })
      }, phone)
      await boot(page, '/settings/advanced#voice-models', '#voice-settings')
      const toggle = page.getByRole('switch', { name: 'Send automatically (experimental)' })
      await expect(toggle).not.toBeChecked()
      if (phone) await toggle.tap()
      else await toggle.click()
      await expect(toggle).toBeChecked()
      await expect(toggle).toBeInViewport({ ratio: 1 })
      await page.screenshot({ path: test.info().outputPath('auto-settings.png'), animations: 'disabled' })

      await page.clock.install()
      await boot(page, '/chat/alpha-chat-1', COMPOSER)
      await page.getByRole('button', { name: 'Start voice mode' }).click()
      const bar = page.locator('.voice-dock .composer-bar--voice')
      const dock = bar.locator('.voice-text')
      await expect(dock).toContainText('Sends after a pause')
      const ops = () => page.evaluate(() => (window as unknown as { voiceOps: MacVoiceOp[] }).voiceOps)
      const [listen] = await ops()
      expect(listen).toMatchObject({ op: 'listen', manual: true, autoSend: true })
      const waves = dock.locator('.chat-input svg.waves')
      const timer = bar.locator('.recording-pill')
      await expect(waves).toBeInViewport({ ratio: 1 })
      await expect(timer).toHaveAttribute('data-elapsed', /^\d+:\d\d$/)
      await settled(bar)
      // Each vertical stroke in the microphone path is one sample.
      const heights = () => waves.locator('path.mic').evaluate(path =>
        Array.from(path.getAttribute('d')!.matchAll(/v([\d.]+)/g), match => Number(match[1])))
      const silence = await heights()
      expect(silence.length).toBeGreaterThan(2)
      expect(Math.max(...silence)).toBeGreaterThan(0)
      expect(Math.max(...silence)).toBeLessThanOrEqual(5)
      const controls = ['End voice mode', 'Composer options', 'Send']
        .map(name => bar.getByRole('button', { name, exact: true }))
      for (const control of controls) await expect(control).toBeInViewport({ ratio: 1 })
      const geometry = () => Promise.all([bar, ...controls].map(control => control.boundingBox()))
      const before = await geometry()
      await page.evaluate(id => {
        for (let i = 0; i < 40; i++) {
          const mic = (1 + (i * 7) % 20) / 20
          window.dispatchEvent(new CustomEvent('ciao-voice', { detail: { id, type: 'level', mic, output: 0 } }))
        }
      }, listen.id)
      await expect.poll(async () => {
        const bars = (await heights()).filter(height => height > Math.max(...silence) + 1)
        return new Set(bars.map(height => Math.round(height))).size
      }).toBeGreaterThan(2)
      await captureVoice(page, 'auto-listening')
      expect(await geometry()).toEqual(before)
      const emit = (type: 'endpoint' | 'continued' | 'endpointConfirmed') =>
        page.evaluate(detail => { window.dispatchEvent(new CustomEvent('ciao-voice', { detail })) }, { id: listen.id, type })
      // Freeze the grace period across screenshots and pointer input, even on slow CI workers.
      await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now()) + 1000))
      await emit('endpoint')
      const keep = bar.getByRole('button', { name: 'Keep listening' })
      await expect(dock).toContainText('Sending soon…')
      await expect(keep).toBeInViewport({ ratio: 1 })
      await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeInViewport({ ratio: 1 })
      await expect(waves).toBeHidden()
      await expect(timer).toBeHidden()
      await captureVoice(page, 'auto-pending')
      await expect(bar.getByRole('button', { name: 'Mute', exact: true })).toHaveCount(0)
      expect(await geometry()).toEqual(before)
      const [, end, options] = before
      const center = (await keep.boundingBox())!
      expect(center.x).toBeGreaterThanOrEqual(end!.x + end!.width - 1)
      expect(center.x + center.width).toBeLessThanOrEqual(options!.x + 1)
      expect(Math.abs(center.y + center.height / 2 - end!.y - end!.height / 2)).toBeLessThanOrEqual(2)
      if (phone) await keep.tap()
      else await keep.click()
      await expect(keep).toBeHidden()
      await expect(waves).toBeVisible()
      await expect(timer).toBeVisible()
      await expect.poll(geometry).toEqual(before)
      await page.clock.runFor(900)
      await emit('endpointConfirmed')
      expect(await ops()).toEqual([listen])

      await emit('continued')
      await emit('endpoint')
      await page.clock.runFor(900)
      await expect(keep).toBeVisible()
      expect(await ops()).toEqual([listen])
      await emit('endpointConfirmed')
      await page.clock.resume()
      await expect.poll(ops).toEqual([listen, { op: 'finish', id: listen.id }])
      await expect(page.locator('.message-wrap.user')).toContainText(['Check the calendar.'])
    })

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
