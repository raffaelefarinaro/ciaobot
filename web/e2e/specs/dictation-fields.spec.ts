import { snapshot } from '../../src/test/agUiFixtures'
import { expect, test, type Locator, type Page } from '@playwright/test'
import { boot, COMPOSER, isolate, settled } from '../support/app'

// Only the native speech recognizer is simulated. The app owns selection,
// transcript merging, the painted textarea mirror and the recording controls.
async function installVoice(page: Page, theme: string, speech: string, partial = speech) {
  await page.addInitScript(({ theme, speech, partial }) => {
    localStorage.setItem('ciao-theme', theme)
    const postMessage = ({ op, id }: { op: string; id: string }) => {
      const emit = (detail: object) => window.dispatchEvent(new CustomEvent('ciao-voice', {
        detail: { id, ...detail },
      }))
      queueMicrotask(() => {
        if (op === 'listen') {
          emit({ type: 'partial', text: partial })
          for (const mic of [0.12, 0.25, 0.4, 0.75, 0.36, 0.24, 0.6, 0.95, 0.52, 0.2, 0.74, 0.3, 0.56, 0.9, 0.47]) {
            emit({ type: 'level', mic })
          }
        } else if (op === 'finish') {
          emit({ type: 'final', text: speech })
        }
      })
    }
    Object.defineProperty(window, 'webkit', { value: { messageHandlers: { ciaoVoice: { postMessage } } } })
  }, { theme, speech, partial })
}

test.describe('Send lift', () => {
  // WebKit can stall on Home if both page routes and the service worker intercept requests.
  test.use({ serviceWorkers: 'block', reducedMotion: 'no-preference' })
  for (const width of [390, 1280]) for (const scenario of ['Home typed', 'Home dictation', 'chat dictation']) {
    test(`${scenario} Send lifts the visible final draft at ${width}px`, async ({ page }, info) => {
      await isolate(page, `send-lift-${info.testId}`)
      await page.setViewportSize({ width, height: 844 })
      const home = scenario.startsWith('Home')
      const dictate = scenario.endsWith('dictation')
      const final = 'Book the early train'
      if (dictate) await installVoice(page, 'light', 'the early train', 'the late')
      const selector = home ? '#home-intake-prompt' : COMPOSER
      await boot(page, home ? '/' : '/chat/alpha-chat-1', selector)
      if (home) {
        await page.route('**/api/projects/*/chats', route => {
          if (route.request().method() !== 'POST') return route.fallback()
          return route.fulfill({ json: {
            chat_id: 'lift-chat', project_id: new URL(route.request().url()).pathname.split('/')[3],
            title: 'New Chat', archived: false, created_at: '2026-01-01T00:00:00Z', session_id: '',
          } })
        })
      }
      const input = page.locator(selector)
      await input.fill(dictate ? 'Book ' : final)
      if (dictate) {
        await page.getByRole('button', { name: 'Dictate', exact: true }).click()
        await expect(page.locator('.speech-caret')).toBeInViewport()
        await expect(input).toHaveValue('Book ')
      }
      // Home unmounts on send. Observe across the route change and sample the
      // textarea on animation frames so a transient JS assignment won't pass.
      const log = await input.evaluateHandle((field: HTMLTextAreaElement, expected) => {
        const events: string[] = []
        function sample() {
          if (!field.isConnected || events.length) return
          if (field.value === expected && field.offsetWidth) events.push('draft')
          else requestAnimationFrame(sample)
        }
        sample()
        new MutationObserver(records => {
          for (const record of records) for (const node of record.addedNodes) {
            if (!(node instanceof HTMLElement) || !node.matches('.send-lift')) continue
            const body = node.querySelector('.message-body')!
            if (body.getAnimations().length) events.push(`lift: ${body.textContent}`)
          }
        }).observe(document.body, { childList: true, subtree: true })
        return events
      }, final)
      await page.locator('.composer-bar .send-btn').click()
      const message = page.locator('.messages .message.user .message-body')
      await expect(message).toHaveText(final)
      await expect.poll(() => log.jsonValue()).toEqual(['draft', `lift: ${final}`])
      await expect(page.locator('.send-lift')).toHaveCount(0)
      await expect(message).toBeInViewport()
      await expect(page.locator(COMPOSER)).toHaveValue('')
    })
  }
})

const fields = {
  comment: {
    prefix: 'Could we ',
    speech: 'add a short example here?',
    async open(page: Page) {
      await page.route('**/api/chats/alpha-chat-1/messages*', route => route.fulfill({ json: snapshot([
        { role: 'user', content: 'How does the preview work?', turn_index: 0 },
        { role: 'assistant', content: 'The preview updates as you type.', turn_index: 0 },
      ]) }))
      await boot(page, '/chat/alpha-chat-1', COMPOSER)
      const message = page.locator('.message .message-content').first()
      await message.click()
      await message.evaluate(el => {
        const range = document.createRange()
        range.selectNodeContents(el)
        window.getSelection()?.removeAllRanges()
        window.getSelection()?.addRange(range)
        document.dispatchEvent(new Event('selectionchange'))
      })
      await page.getByTitle('Comment on this selection', { exact: true }).click()
      const panel = page.getByRole('dialog', { name: 'Add comment', exact: true })
      return { panel, input: panel.locator('textarea') }
    },
  },
  delegate: {
    prefix: 'Draft a reply. ',
    speech: 'Keep it brief and suggest two times for a call.',
    async open(page: Page) {
      await boot(page, '/tasks', '.task-view')
      await page.locator('.task-card-head').first().click()
      await page.locator('.task-delegate-actions button', { hasText: 'Delegate to agent' }).click()
      return { panel: page.locator('.task-delegate-sheet'), input: page.locator('#task-delegate-instructions') }
    },
  },
  schedule: {
    prefix: 'Review open tasks ',
    speech: 'and flag anything due this week.',
    async open(page: Page, mobile: boolean) {
      await boot(page, '/schedules', '.overview-body a.ov-item')
      if (mobile) await page.getByRole('button', { name: 'Open sidebar' }).click()
      await page.getByRole('button', { name: 'New automation' }).first().click()
      if (mobile) await page.mouse.click(360, 600) // dismiss the sidebar via its scrim
      await page.locator('.nsf-details summary').click()
      await page.locator('#nsf-title').fill('Weekly task review')
      await page.locator('#nsf-description').fill('A Monday morning briefing')
      return { panel: page.locator('.nsf-sec').first(), input: page.locator('#nsf-prompt') }
    },
  },
}

test('Mac Delegate can cancel a missing final from the field', async ({ page }, info) => {
  await isolate(page, `mac-delegate-${info.testId}`)
  await page.addInitScript(() => {
    Object.assign(window, { __CIAOBOT_DESKTOP__: true, webkit: { messageHandlers: {
      ciaoVoice: { postMessage() {} },
    } } })
  })
  const { input, panel } = await fields.delegate.open(page)
  const field = panel.locator('.dictation-field').filter({ has: input })
  await input.fill('Only review the draft.')
  await field.getByRole('button', { name: 'Dictate', exact: true }).click()
  await field.getByRole('button', { name: 'Stop dictation' }).click()
  const cancel = field.getByTitle('Cancel dictation')
  await expect(cancel).toBeInViewport()
  await field.screenshot({ path: info.outputPath('mac-pending-field.png') })
  await cancel.click()
  await expect(input).toHaveValue('Only review the draft.')
  await expect(field.getByRole('button', { name: 'Dictate', exact: true })).toBeVisible()
  await expect(field.locator('.live-ink')).toHaveCount(0)
})

for (const narrow of [false, true]) {
  test.describe(`Mac paused dictation ${narrow ? 'narrow' : 'desktop'}`, () => {
    test.use({ hasTouch: narrow, viewport: { width: narrow ? 640 : 1280, height: 800 } })
    test('keeps Resume and Stop accessible together', async ({ page, browserName }, info) => {
      await isolate(page, `paused-${info.testId}`)
      await page.addInitScript(narrow => {
        localStorage.setItem('ciao-theme', narrow ? 'dark' : 'light')
        if (narrow) localStorage.setItem('ciao-font-scale', '1.5')
        Object.assign(window, { ciaoBackgroundVoice: true, webkit: { messageHandlers: { ciaoVoice: {
          postMessage({ op, id }: { op: string; id: string }) {
            const emit = (type: string, text = '') => window.dispatchEvent(new CustomEvent('ciao-voice', { detail: { id, type, text } }))
            if (op === 'listen') {
              emit('recording')
              window.addEventListener('fixture-pause', () => emit('paused'))
            }
            if (op === 'resume') emit('resumed')
            if (op === 'finish') queueMicrotask(() => emit('final', 'tomorrow'))
          },
        } } } })
      }, narrow)
      await boot(page, '/chat/alpha-chat-1', COMPOSER)
      const input = page.locator(COMPOSER)
      const surface = page.locator('.chat-panel .composer-surface')
      await input.fill('Call Alex')
      await surface.getByRole('button', { name: 'Dictate', exact: true }).click()
      const pause = () => page.evaluate(() => window.dispatchEvent(new Event('fixture-pause')))
      await pause()
      if (narrow) await page.setViewportSize({ width: 320, height: 700 })
      const resume = surface.getByRole('button', { name: 'Resume', exact: true })
      const stop = surface.getByRole('button', { name: 'Stop dictation' })
      await expect(surface.locator('.waves, .speech-caret, .recording')).toHaveCount(0)
      await expect(input).toHaveValue('Call Alex')
      for (const control of [resume, stop]) {
        await expect(control).toBeInViewport({ ratio: 1 })
        await control.click({ trial: true })
        const rect = await box(control)
        if (narrow) expect(Math.min(rect.width, rect.height)).toBeGreaterThanOrEqual(44)
      }
      expect((await box(resume)).y).toBeCloseTo((await box(stop)).y, 0)
      await resume.focus()
      // Safari uses Option+Tab to include buttons in keyboard navigation.
      const tab = browserName === 'webkit' && process.platform === 'darwin' ? 'Alt+Tab' : 'Tab'
      await page.keyboard.press(tab)
      await expect(stop).toBeFocused()
      expect(await stop.evaluate(el => el.matches(':focus-visible') && getComputedStyle(el).outlineStyle !== 'none')).toBe(true)
      await surface.screenshot({ path: info.outputPath('paused.png') })
      await page.keyboard.press(`Shift+${tab}`)
      await expect(resume).toBeFocused()
      await page.keyboard.press('Enter')
      await expect(surface.locator('.speech-caret')).toBeVisible()
      await pause()
      await stop.click()
      await expect(input).toHaveValue('Call Alex tomorrow')
      await expect(resume).toHaveCount(0)
    })
  })
}

test('Mac Dictate marks the original insertion while typing elsewhere without partials', async ({ page }, info) => {
  await isolate(page, `mac-dictate-${info.testId}`)
  await page.addInitScript(() => {
    Object.assign(window, { __CIAOBOT_DESKTOP__: true, webkit: { messageHandlers: { ciaoVoice: {
      postMessage({ op, id }: { op: string; id: string }) {
        const emit = (detail: object) => window.dispatchEvent(new CustomEvent('ciao-voice', { detail: { id, ...detail } }))
        if (op === 'listen') {
          emit({ type: 'preparing' })
          window.addEventListener('fixture-recording', () => {
            emit({ type: 'recording' })
            for (const mic of [0.2, 0.56, 0.7, 0.3, 0.86, 0.35, 0.65, 0.4]) emit({ type: 'level', mic })
          }, { once: true })
        }
        if (op === 'finish') window.addEventListener('fixture-final', () => emit({ type: 'final', text: 'the new' }), { once: true })
      },
    } } } })
  })
  await boot(page, '/chat/alpha-chat-1', COMPOSER)
  const input = page.locator(COMPOSER)
  await input.fill('Review launch notes')
  await input.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(7, 7))
  await page.getByRole('button', { name: 'Dictate', exact: true }).click()
  const surface = page.locator('.chat-panel .composer-surface')
  await expect(surface.getByRole('status').filter({ hasText: 'Preparing dictation…' })).toBeVisible()
  await expect(surface.getByTitle('Cancel dictation')).toBeVisible()
  await expect(surface.locator('.waves, .speech-caret')).toHaveCount(0)
  await surface.screenshot({ path: info.outputPath('mac-preparing.png') })
  await page.evaluate(() => window.dispatchEvent(new Event('fixture-recording')))
  const marker = page.locator('.speech-caret')
  await expect(marker).toBeInViewport()
  const left = (await box(marker)).x
  await input.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(el.value.length, el.value.length))
  await page.keyboard.type(' tomorrow')
  await expect(input).toHaveValue('Review launch notes tomorrow')
  await expect(page.locator('.live-ink')).toHaveText('Review launch notes tomorrow')
  expect((await box(marker)).x).toBeCloseTo(left, 0)
  expect(await marker.evaluate(el => {
    const ref = document.createElement('span')
    ref.style.color = 'var(--accent)'
    el.append(ref)
    const accent = getComputedStyle(ref).color
    ref.remove()
    return accent === getComputedStyle(el).backgroundColor
  })).toBe(true)
  const signal = surface.locator('.dictation-wave')
  await expect(signal.locator('.recording-pill')).toHaveAttribute('data-elapsed', /^0:0[1-9]$/)
  expect((await box(signal.locator('.mic').nth(12))).height).toBeGreaterThan(10)
  const frame = await box(surface)
  await page.screenshot({
    path: info.outputPath('mac-dictation.png'),
    clip: { x: frame.x - 8, y: frame.y - 40, width: frame.width + 16, height: frame.height + 48 },
  })
  await page.getByRole('button', { name: 'Stop dictation' }).click()
  await expect(signal).toHaveClass(/processing/)
  await expect(surface.getByRole('status').filter({ hasText: 'Transcribing audio' })).toHaveClass(/sr-only/)
  await expect(surface.getByTitle('Cancel dictation')).toBeVisible()
  await expect(marker).toBeVisible()
  await page.screenshot({
    path: info.outputPath('mac-processing.png'),
    clip: { x: frame.x - 8, y: frame.y - 40, width: frame.width + 16, height: frame.height + 48 },
  })
  await page.evaluate(() => window.dispatchEvent(new Event('fixture-final')))
  await expect(input).toHaveValue('Review the new launch notes tomorrow')
  await expect(marker).toHaveCount(0)
  await page.keyboard.type('!')
  await expect(input).toHaveValue('Review the new launch notes tomorrow!')
})

test('Phone dictation clamps the pill above a wrapped draft without moving text', async ({ page }, info) => {
  await page.setViewportSize({ width: 375, height: 812 })
  await isolate(page, `phone-dictate-${info.testId}`)
  await installVoice(page, 'light', 'at noon')
  await boot(page, '/chat/alpha-chat-1', COMPOSER)
  const input = page.locator(COMPOSER)
  const prefix = 'Let’s schedule the project meeting for the new team '
  await input.fill(prefix + 'tomorrow.')
  await input.evaluate((el: HTMLTextAreaElement, pos) => el.setSelectionRange(pos, pos), prefix.length)
  await page.getByRole('button', { name: 'Dictate', exact: true }).click()
  const marker = page.locator('.speech-caret')
  await expect(marker).toBeInViewport({ ratio: 1 })
  await expect(input).toHaveValue(prefix + 'tomorrow.')
  const area = await box(input)
  const caret = await box(marker)
  const pill = await box(page.locator('.dictation-wave'))
  expect(caret.y).toBeGreaterThan(area.y + 20)
  expect(pill.y + pill.height).toBeLessThanOrEqual(area.y)
  expect(pill.x).toBeGreaterThanOrEqual(area.x - 1)
  expect(pill.x + pill.width).toBeLessThanOrEqual(area.x + area.width + 1)
  expect((await box(page.locator('.dictation-stem'))).x).toBeCloseTo(caret.x, 0)
  const frame = await box(page.locator('.chat-panel .composer-surface'))
  await page.screenshot({
    path: info.outputPath('phone-dictation.png'),
    clip: { x: frame.x - 8, y: frame.y - 40, width: frame.width + 16, height: frame.height + 48 },
  })
  await page.mouse.click(caret.x + 1, caret.y + caret.height / 2)
  expect(await input.evaluate((el: HTMLTextAreaElement) => el.selectionStart)).toBe(prefix.length)
  await page.getByRole('button', { name: 'Stop dictation' }).click()
  await expect(input).toHaveValue(prefix + 'at noon tomorrow.')
})

async function box(locator: Locator) {
  await settled(locator)
  return (await locator.boundingBox())!
}

for (const mobile of [false, true]) {
  for (const theme of ['light', 'dark'] as const) {
    const viewport = mobile ? { width: 390, height: 844 } : { width: 1280, height: 900 }
    test.describe(`${theme} at ${viewport.width}px`, () => {
      test.use({ viewport, isMobile: mobile, hasTouch: mobile, colorScheme: theme, deviceScaleFactor: 2 })

      for (const [name, field] of Object.entries(fields)) {
        test(`${name} keeps dictation aligned and restores editable text`, async ({ page }, info) => {
          await isolate(page, `dictation-${info.testId}`)
          await page.route('**/api/workspaces', async route => {
            const response = await route.fetch()
            const json = await response.json()
            for (const workspace of json.workspaces) {
              if (workspace.name === 'alpha') workspace.color = 'cyan'
            }
            await route.fulfill({ response, json })
          })
          await installVoice(page, theme, field.speech)
          const { panel, input } = await field.open(page, mobile)
          await expect(input.locator('xpath=ancestor::*[@data-workspace-color][1]')).toHaveAttribute('data-workspace-color', 'cyan')
          const capture = async (state: string) => {
            await page.mouse.move(0, 0)
            const frame = await box(name === 'delegate' ? panel.locator('.form-group').filter({ has: input }) : panel)
            const x = Math.max(0, frame.x - 12)
            const y = Math.max(0, frame.y - (name === 'comment' ? 50 : 10))
            const bottom = name === 'schedule' ? await box(input) : frame
            await page.screenshot({
              path: info.outputPath(`preview-${name}-${theme}-${viewport.width}-${state}.png`),
              animations: 'disabled',
              clip: {
                x, y, width: Math.min(viewport.width, frame.x + frame.width + 12) - x,
                height: Math.min(viewport.height, bottom.y + bottom.height + 12) - y,
              },
            })
          }
          await input.fill(field.prefix)
          const controls = name === 'comment' ? panel : panel.locator('.dictation-field').filter({ has: input })
          const start = controls.getByRole('button', { name: 'Dictate', exact: true })
          await expect(start).toBeVisible()
          await panel.scrollIntoViewIfNeeded()
          const idle = await box(start)
          const idleArea = await box(input)
          if (name === 'delegate') await capture('idle')
          await start.click()
          const text = field.prefix + field.speech
          const ink = panel.locator('.live-ink')
          const stop = panel.getByRole('button', { name: 'Stop dictation' })
          await expect(input).toHaveValue(field.prefix)
          await expect(ink).toHaveText(field.prefix)
          await expect(ink.locator(':scope > span').first()).toHaveText(field.prefix)
          await expect(ink.locator('.speech-caret')).toBeInViewport({ ratio: 1 })
          const wave = panel.locator('.waves')
          await expect(wave).toBeInViewport()
          const trace = wave.locator('path.mic').nth(12)
          await expect.poll(() => trace.evaluate(path => path.getBoundingClientRect().height)).toBeGreaterThan(0)
          await expect(input).toHaveValue(field.prefix)
          await expect(ink).toHaveText(field.prefix)
          await expect(stop).toBeVisible()
          await capture('recording')

          // Keep the whole pill clear of labels and editable text.
          const above = name === 'delegate' ? panel.locator('label[for="task-delegate-instructions"]')
            : name === 'schedule' ? panel.locator('#nsf-prompt-hint') : null
          const boundary = await box(above ?? panel)
          const pill = await box(wave)
          expect.soft(pill.y).toBeGreaterThanOrEqual(boundary.y + (above ? boundary.height : 0))
          const active = await box(stop)
          const area = await box(input)
          expect(pill.y + pill.height).toBeLessThanOrEqual(area.y)
          const mirror = await box(ink)
          // The comment toolbar inserts Cancel before Stop in the original mic slot.
          const slot = name === 'comment' ? await box(panel.getByTitle('Cancel dictation')) : active
          expect(Math.abs((active.y - area.y) - (idle.y - idleArea.y))).toBeLessThanOrEqual(2)
          if (name === 'comment') expect(active.x).toBeGreaterThanOrEqual(slot.x + slot.width)
          for (const axis of ['x', 'y'] as const) {
            expect(Math.abs(slot[axis] - idle[axis])).toBeLessThanOrEqual(2)
            expect(Math.abs(mirror[axis] - area[axis])).toBeLessThanOrEqual(2)
          }
          await stop.click()
          await expect(start).toBeVisible()
          await expect(panel.locator('.live-ink, .waves')).toHaveCount(0)
          await expect(input).toHaveValue(text)
          await expect(input).toBeEditable()
          await capture('stopped')
        })
      }
    })
  }
}
