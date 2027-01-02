import { toolCall } from '../../src/test/agUiFixtures'
import { expect, test, type Page } from '@playwright/test'
import { boot, COMPOSER, isolate, quiesce, TOUCH_FLOOR } from '../support/app'

/**
 * #2313: the queued-message chip above the composer carried hard-coded 10–12px
 * type, so it was the one composer control that ignored Settings → General → Appearance
 * → text size and read as fine print on a phone. jsdom applies no CSS, so only
 * a real engine under touch emulation can hold this.
 *
 * The chip follows `--text-base` rather than the textarea's own computed size:
 * at phone width the composer input is deliberately floored at 16px and scaled
 * off the body token (`max(16px, var(--text-base))` in ChatPanel's
 * `(pointer: coarse)` block), so iOS does not zoom the field on focus. The
 * chip's contract is the token the composer declares for its body text, which
 * is what the Appearance setting multiplies.
 */
const CHAT_ID = 'alpha-chat-1'

test.use({ viewport: { width: 430, height: 932 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3 })

type Control = { cls: string; width: number; height: number; glyph: number }

type Measurement = {
  queuedText: number
  waitingLabel: number | null
  sendNow: number | null
  controls: Control[]
  fontScale: number
}

async function measure(page: Page): Promise<Measurement> {
  // A lazy route's stylesheet can land after its elements are visible; the
  // coarse-pointer sizes only exist once it has applied.
  await quiesce(page)
  return page.evaluate(() => {
    const px = (el: Element | null) =>
      el ? Number.parseFloat(getComputedStyle(el as HTMLElement).fontSize) : null
    const box = (el: Element) => {
      const r = el.getBoundingClientRect()
      return { width: Math.round(r.width), height: Math.round(r.height) }
    }
    const q = <T extends Element>(sel: string) => document.querySelector<T>(sel)
    return {
      queuedText: px(q('.queued-text')) ?? 0,
      waitingLabel: px(q('.queued-state')),
      sendNow: px(q('.queued-send-now')),
      controls: Array.from(document.querySelectorAll<HTMLElement>('.queued-chip .queued-more'))
        .map((el) => {
          const svg = el.querySelector('svg')
          return {
            cls: el.className,
            ...box(el),
            glyph: svg ? Math.round(svg.getBoundingClientRect().width) : 0,
          }
        }),
      fontScale: Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--font-scale')) || 1.2,
    }
  })
}

/** The overflow trigger keeps a 44px target and an 18px glyph. */
function expectControlTargets(m: Measurement) {
  expect(m.controls.length, 'the queued chip has an overflow control to measure').toBeGreaterThan(0)
  for (const c of m.controls) {
    expect(c.width, `${c.cls} width`).toBeGreaterThanOrEqual(TOUCH_FLOOR)
    expect(c.height, `${c.cls} height`).toBeGreaterThanOrEqual(TOUCH_FLOOR)
    expect(c.glyph, `${c.cls} glyph`).toBeGreaterThanOrEqual(18)
  }
}

/** Setting the Appearance scale moves the chip instead of leaving it behind. */
async function expectFollowsScale(page: Page, before: Measurement) {
  const factor = 1.5 / before.fontScale
  await page.evaluate(() => document.documentElement.style.setProperty('--font-scale', '1.5'))
  const grown = await measure(page)
  const textGrowth = grown.queuedText / before.queuedText
  expect(textGrowth, 'queued text grows with --font-scale').toBeGreaterThan(factor - 0.1)
  expect(textGrowth, 'queued text grows with --font-scale').toBeLessThan(factor + 0.1)
}

test('a parked queued message is set in the composer type scale', async ({ page }, testInfo) => {
  await isolate(page, `queued-type-parked-${testInfo.workerIndex}`)
  await page.route('**/api/chats?active_only=1', async route => {
    const res = await route.fetch()
    const body = await res.json() as Array<Record<string, unknown>>
    for (const chat of body) {
      if (chat.chat_id === CHAT_ID) chat.pending_queue = [{ id: 'q1', text: 'second thing that has to wait' }]
    }
    await route.fulfill({ response: res, json: body })
  })

  await boot(page, `/chat/${CHAT_ID}`, COMPOSER)
  await expect(page.locator('.queued-chip')).toBeVisible()

  const m = await measure(page)
  // 14px × the Appearance scale, not a literal. This is the composer's
  // body token (`--text-base`); the phone composer field itself is floored
  // at 16px, so the chip is compared to the token, not the textarea.
  expect(m.queuedText).toBeCloseTo(14 * m.fontScale, 1)
  await expect(page.locator('.queued-state')).toHaveText('Waiting')
  expect(m.waitingLabel).toBeCloseTo(12 * m.fontScale, 1)
  // 12px × scale for "Send now".
  expect(m.sendNow, 'Send now is shown while the chat is idle').not.toBeNull()
  expect(m.sendNow!).toBeCloseTo(12 * m.fontScale, 1)
  expectControlTargets(m)
  await page.screenshot({ path: testInfo.outputPath('queued-parked.png') })

  await expectFollowsScale(page, m)
  await page.screenshot({ path: testInfo.outputPath('queued-parked-scaled.png') })
})

test('Send now targets one message and Send all now targets the whole queue', async ({ page }, testInfo) => {
  await isolate(page, `queued-send-${testInfo.workerIndex}`)
  const requests: string[][] = []
  await page.routeWebSocket(`**/ws/chat/${CHAT_ID}`, socket => {
    socket.send(JSON.stringify({ type: 'CUSTOM', name: 'ciao.queue_state', value: { queue: [
        { id: 'first', text: 'First queued message', waiting: true },
        { id: 'second', text: 'Second queued message', waiting: true },
      ] } }))
    socket.onMessage(raw => {
      const frame = JSON.parse(String(raw))
      if (frame.type !== 'queue_send_now') return
      requests.push(frame.entry_ids)
      if (frame.entry_ids.length === 1) {
        socket.send(JSON.stringify({ type: 'CUSTOM', name: 'ciao.queue_send_error', value: { message: 'Try again once the chat is ready.' } }))
      } else {
        socket.send(JSON.stringify({ type: 'CUSTOM', name: 'ciao.queue_state', value: { queue: [] } }))
      }
    })
  })
  await boot(page, `/chat/${CHAT_ID}`, COMPOSER)
  await page.locator(COMPOSER).fill('Keep this draft')
  await page.locator('.queued-toggle').tap()
  await page.getByRole('button', { name: 'Send now', exact: true }).last().tap()
  await expect(page.getByText('Queued messages not sent', { exact: true })).toBeVisible()
  await expect(page.locator('.queued-chip')).toHaveCount(2)
  await page.getByRole('button', { name: 'Send all now', exact: true }).tap()
  await expect(page.locator('.queued-chip')).toHaveCount(0)
  await expect(page.locator(COMPOSER)).toHaveValue('Keep this draft')
  expect(requests).toEqual([['second'], ['first', 'second']])
})

for (const mode of ['automatic', 'manual', 'reduce'] as const) {
  test(`queue lift follows only the entry that starts (${mode})`, async ({ page }, info) => {
    await isolate(page, `queue-lift-${info.testId}`)
    await page.emulateMedia({ reducedMotion: mode === 'reduce' ? 'reduce' : 'no-preference' })
    await boot(page, `/chat/${CHAT_ID}`, COMPOSER)
    const send = (name: string, value: object) => page.request.post('/__fixture__/chat-frame', {
      data: { chat_id: CHAT_ID, frames: [{ type: 'CUSTOM', name, value }] },
    })
    const text = 'Take the early train'
    const queue = ['one', 'two'].map(id => ({ id, text: mode === 'manual' && id === 'one' ? 'Wait here' : text, waiting: true }))
    await send('ciao.queue_state', { queue })
    await page.locator('.queued-toggle').click()
    await expect(page.locator('.queued-chip')).toHaveCount(2)
    await page.locator(COMPOSER).fill('Keep my draft')
    const lifts = await page.locator('.chat-panel').evaluateHandle(panel => {
      const origins: number[] = []
      new MutationObserver(records => {
        for (const record of records) for (const node of record.addedNodes) {
          if (!(node instanceof HTMLElement) || !node.matches('.send-lift')) continue
          const body = node.querySelector<HTMLElement>('.message-body')!
          body.getAnimations()[0].currentTime = 0
          origins.push(body.getBoundingClientRect().top)
        }
      }).observe(panel, { childList: true })
      return origins
    })
    const second = page.locator('[data-queue-id="two"] .queued-text')
    const origin = await second.evaluate(el => el.getBoundingClientRect().top)
    if (mode === 'manual') await page.locator('[data-queue-id="two"] .queued-send-now').click()
    await send('ciao.user_echo', { text, entry_id: mode === 'manual' ? undefined : 'two', turn_index: 33, sent_at: '2026-01-01T11:00:00Z' })
    await expect(second).toHaveCount(0)
    await expect(page.locator('.messages .message.user').last()).toContainText(text)
    await expect(page.locator('[data-queue-id="one"]')).toBeVisible()
    // The lift starts on the frame after the echo. A slow runner can reach the
    // checks below before that frame, when no lift looks the same as a finished one.
    if (mode !== 'reduce') await expect.poll(() => lifts.evaluate(origins => origins.length)).toBe(1)
    await send('ciao.queue_state', { queue: [] })
    await expect(page.locator('.queued-chip')).toHaveCount(0)
    await expect(page.locator(COMPOSER)).toHaveValue('Keep my draft')
    await expect(page.locator('.send-lift')).toHaveCount(0)
    const paths = await lifts.jsonValue()
    expect(paths).toHaveLength(mode === 'reduce' ? 0 : 1)
    if (paths.length) expect(Math.abs(paths[0] - origin)).toBeLessThan(2)
  })
}

test('a queued message keeps readable controls on a phone', async ({ page }, testInfo) => {
  await isolate(page, `queued-type-live-${testInfo.workerIndex}`)
  const sentFrames: unknown[] = []
  page.on('websocket', socket => {
    if (!socket.url().endsWith(`/ws/chat/${CHAT_ID}`)) return
    socket.on('framesent', ({ payload }) => sentFrames.push(JSON.parse(String(payload))))
  })
  await boot(page, `/chat/${CHAT_ID}`, COMPOSER)
  await page.request.post('/__fixture__/chat-frame', {
    data: { chat_id: CHAT_ID, frames: toolCall('shell', 'sleep 300', 't1') },
  })
  await expect(page.locator('.send-btn.is-stop')).toBeVisible({ timeout: 8_000 })

  await page.locator('textarea.chat-input').fill('second thing that has to wait')
  // Touch keyboards insert a newline on Enter; the button is the send path here.
  await page.locator('.send-btn').click()
  await expect(page.locator('.queued-chip')).toBeVisible()

  const m = await measure(page)
  // A live chip needs no ordinary send action; interrupt lives in More.
  expect(m.waitingLabel).toBeCloseTo(12 * m.fontScale, 1)
  expect(m.sendNow).toBeNull()
  expectControlTargets(m)
  await page.screenshot({ path: testInfo.outputPath('queued-live.png') })

  await expectFollowsScale(page, m)
  await page.screenshot({ path: testInfo.outputPath('queued-live-scaled.png') })

  const chip = page.locator('.queued-chip')
  const entryId = await chip.getAttribute('data-queue-id')
  expect(entryId).toBeTruthy()
  const trigger = chip.getByRole('button', { name: 'More queued message actions' })
  await trigger.tap()
  const menu = page.getByRole('menu')
  await expect(menu.getByRole('menuitem')).toHaveText(['Edit message', 'Stop reply & send now', 'Remove message'])
  await page.screenshot({ path: testInfo.outputPath('queued-menu.png') })
  await page.keyboard.press('Escape')
  await expect(trigger).toBeFocused()
  await page.locator(COMPOSER).fill('Keep this draft')
  await trigger.press('ArrowDown')
  await menu.getByRole('menuitem', { name: 'Edit message' }).press('Enter')
  await expect(page.locator('.queue-edit-notice')).toContainText('current draft')
  await expect(page.locator(COMPOSER)).toHaveValue('Keep this draft')
  await trigger.tap()
  const interrupt = menu.getByRole('menuitem', { name: 'Stop reply & send now' })
  const box = (await interrupt.boundingBox())!
  expect(box.height).toBeGreaterThanOrEqual(TOUCH_FLOOR)
  expect(box.x + box.width).toBeLessThanOrEqual(430)
  await interrupt.tap()
  await expect.poll(() => sentFrames).toContainEqual({
    type: 'queue_send_now', entry_ids: [entryId], interrupt: true,
  })
})

for (const width of [320, 1280]) {
  test.describe(`queue at ${width}px`, () => {
    test.use({ viewport: { width, height: 740 }, isMobile: width === 320, hasTouch: width === 320, serviceWorkers: 'block' })
    test('a queued message needs no send action during a reply', async ({ page }, testInfo) => {
      await isolate(page, `queued-single-${width}-${testInfo.workerIndex}`)
      const sends: unknown[] = []
      page.on('websocket', socket => socket.on('framesent', ({ payload }) => {
        const frame = JSON.parse(String(payload))
        if (frame.type === 'queue_send_now') sends.push(frame)
      }))
      await boot(page, `/chat/${CHAT_ID}`, COMPOSER)
      await page.request.post('/__fixture__/chat-frame', {
        data: { chat_id: CHAT_ID, frames: toolCall('shell', 'sleep 300', 't1') },
      })
      await expect(page.locator('.send-btn.is-stop')).toBeVisible()
      const trigger = page.getByRole('button', { name: 'More queued message actions' })
      for (const [name, state] of Object.entries({
        live: { waiting: false }, parked: { waiting: true }, held: { waiting: true, held: true },
      })) {
        const queue = [{ id: 'q1', text: 'Include the notes from Monday.', ...state }]
        await page.request.post('/__fixture__/chat-frame', { data: {
          chat_id: CHAT_ID, frames: [{ type: 'CUSTOM', name: 'ciao.queue_state', value: { queue } }],
        } })
        await expect(page.locator('.queued-state')).toHaveText(name === 'held' ? 'Waiting for you' : 'Sends after this reply')
        await expect(page.locator('.queued-send-now')).toHaveCount(0)
        await page.screenshot({ path: testInfo.outputPath(`${name}.png`), scale: 'css' })
      }
      await trigger.press('ArrowDown')
      await expect(page.getByRole('menuitem')).toHaveText(['Edit message', 'Stop reply & send now', 'Remove message'])
      await page.screenshot({ path: testInfo.outputPath('menu.png'), scale: 'css' })
      expect(sends).toEqual([])
    })

    test('keyboard reorders and removes the selected message', async ({ page }, testInfo) => {
      await isolate(page, `queued-order-${width}-${testInfo.workerIndex}`)
      await boot(page, `/chat/${CHAT_ID}`, COMPOSER)
      // A queue arriving after a deploy still needs all its controls when
      // the previous build's lazy chunks are no longer available.
      await page.route('**/assets/*.js', route => route.abort())
      const entries = ['First', 'Second'].map((text, index) => ({ id: `q${index}`, text, waiting: true }))
      await page.request.post('/__fixture__/chat-frame', { data: {
        chat_id: CHAT_ID, frames: [{ type: 'CUSTOM', name: 'ciao.queue_state', value: { queue: entries } }],
      } })
      const rows = page.locator('.queued-chip')
      await expect(rows.locator('.queued-text')).toHaveText(['First'])
      const toggle = page.getByRole('button', { name: '2 queued', expanded: false })
      await expect(toggle).toBeVisible()
      await expect(page.locator('.dock-strip')).toHaveCount(0)
      const body = (await rows.locator('.queued-body').boundingBox())!
      const actions = (await rows.locator('.queued-actions').boundingBox())!
      expect(actions.y).toBeLessThan(body.y + body.height)
      expect(actions.height).toBeGreaterThanOrEqual(TOUCH_FLOOR)
      await page.screenshot({ path: testInfo.outputPath('two-queued.png') })
      await toggle.press('Enter')
      await expect(page.getByRole('button', { name: '2 queued', expanded: true })).toBeFocused()
      await page.screenshot({ path: testInfo.outputPath('two-expanded.png') })
      const trigger = rows.first().getByRole('button', { name: 'More queued message actions' })
      await trigger.press('ArrowDown')
      const items = page.getByRole('menuitem')
      await expect(items).toHaveText(['Edit message', 'Move down', 'Remove message'])
      await expect(items.first()).toBeFocused()
      await page.keyboard.press('ArrowDown')
      await page.keyboard.press('Enter')
      await expect(rows.locator('.queued-text')).toHaveText(['Second', 'First'])
      const moved = rows.last().getByRole('button', { name: 'More queued message actions' })
      await expect(moved).toBeFocused()
      await moved.press('ArrowDown')
      await expect(items).toHaveText(['Edit message', 'Move up', 'Remove message'])
      await page.keyboard.press('End')
      await page.keyboard.press('Enter')
      await expect(rows.locator('.queued-text')).toHaveText(['Second'])
      if (width === 320) {
        await expect(page.locator('.composer-bar button:focus-visible')).toHaveCount(1)
      } else {
        await expect(page.locator(COMPOSER)).toBeFocused()
      }
    })
  })
}
