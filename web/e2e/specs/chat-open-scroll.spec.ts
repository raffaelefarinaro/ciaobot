import { sentRun, snapshot, toolCall } from '../../src/test/agUiFixtures'
import { devices, expect, test, type Locator, type Page } from '@playwright/test'
import { attachComposerFile, boot, COMPOSER, isolate, quiesce } from '../support/app'

test.describe('phone keyboard', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })
  test('a single Send tap activates before the keyboard can dismiss', async ({ page }, info) => {
    await isolate(page, `keyboard-send-${info.testId}`)
    await boot(page, '/chat/alpha-chat-1', COMPOSER)
    const editor = page.locator(COMPOSER)
    await editor.tap()
    await editor.fill('Take the early train')
    const events = await editor.evaluateHandle(input => {
      const order: string[] = []
      input.addEventListener('blur', () => order.push('blur'), { once: true })
      document.querySelector('.chat-panel .send-btn')!.addEventListener('click', () => order.push('send'), { capture: true })
      return order
    })
    await page.locator('.chat-panel .send-btn').tap()
    await expect(page.locator('.messages .message.user').last()).toContainText('Take the early train')
    expect((await events.jsonValue())[0]).toBe('send')
    await expect(page.locator('.chat-panel .composer-bar')).not.toBeFocused()
  })
})

for (const scenario of ['reduced motion', 'clipped tray', 'normal', 'reader scroll']) {
  test(`direct send lifts only visible drafts: ${scenario}`, async ({ page }, info) => {
    await isolate(page, `lift-${info.testId}`)
    await page.emulateMedia({ reducedMotion: scenario === 'reduced motion' ? 'reduce' : 'no-preference' })
    await page.setViewportSize({ width: 390, height: 844 })
    // Document uploads require a project folder, even with a mocked upload.
    await page.route('**/api/projects', async route => {
      const response = await route.fetch()
      const projects = await response.json()
      await route.fulfill({ response, json: projects.map((p: object) => ({ ...p, vault_folder: 'projects/active/trip' })) })
    })
    await page.route('**/api/chats/alpha-chat-1/images', route => route.fulfill({ json: [{ ref: 'upload-sample.png' }] }))
    await page.route('**/api/chats/alpha-chat-1/attachments?*', route => route.fulfill({
      json: { file_refs: [{ ref: `drop_${'a'.repeat(32)}`, name: 'Ticket.pdf' }] },
    }))
    await boot(page, '/chat/alpha-chat-1', COMPOSER)
    await attachComposerFile(page, { name: 'trip.png', mimeType: 'image/png',
      buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64') })
    await attachComposerFile(page, { name: 'Ticket.pdf', mimeType: 'application/pdf', buffer: Buffer.from('sample') })
    await expect(page.locator('.pending-attachments .comment-chip')).toHaveCount(2)
    await page.locator(COMPOSER).fill('Take the early train')
    if (scenario === 'clipped tray') await page.addStyleTag({ content: '.pending-attachments { max-height: 12px !important }' })
    // Record at insertion, even if the entire transition fits between assertions.
    const lifts = await page.locator('.chat-panel').evaluateHandle((panel, scroll) => {
      const flights: { part: string; start: number; end: number; target: number }[][] = []
      new MutationObserver(records => {
        for (const record of records) for (const node of record.addedNodes) {
          if (node instanceof HTMLElement && node.matches('.send-lift')) {
            flights.push(Array.from(node.querySelectorAll<HTMLElement>('.message-image-link,.message-file,.message-body'), el => {
              const motion = el.getAnimations().find(a => a.effect?.getTiming().duration === 230)!
              const target = panel.querySelectorAll(`.messages .user .${el.className}`)
              motion.currentTime = 0
              const start = el.getBoundingClientRect().top
              motion.currentTime = 229
              const end = el.getBoundingClientRect().top
              motion.currentTime = 0
              return { part: el.className, start, end, target: target[target.length - 1].getBoundingClientRect().top }
            }))
            if (scroll) {
              // Keep the animation running long enough to prove movement,
              // rather than normal completion, releases the real bubble.
              node.getAnimations().forEach(a => { a.playbackRate = .01 })
              const transcript = panel.querySelector<HTMLElement>('.messages')!
              transcript.style.height = '240px'
              transcript.style.flex = 'none'
              transcript.scrollTop = 0
            }
          }
        }
      }).observe(panel, { childList: true })
      return flights
    }, scenario === 'reader scroll')
    await page.locator('.chat-panel .send-btn').click()
    await expect(page.locator('.messages .message.user').last()).toContainText('Take the early train')
    await expect(page.locator(COMPOSER)).toHaveValue('')
    await expect(page.locator('.send-lift')).toHaveCount(0)
    const paths = await lifts.jsonValue()
    const skipped = scenario === 'reduced motion' || scenario === 'clipped tray'
    expect(paths.map(parts => parts.map(p => p.part))).toEqual(skipped ? [] : [['message-image-link', 'message-file', 'message-body']])
    for (const part of paths.flat()) {
      expect(part.start).toBeGreaterThan(part.end + 20)
      expect(Math.abs(part.end - part.target)).toBeLessThan(2)
    }
  })
}

test('a short cold open lands on the latest reply and pages back without gaps', async ({ page }, info) => {
  await isolate(page, `short-open-${info.testId}`)
  const chat = 'alpha-chat-1'
  const runs = Array.from({ length: 68 }, (_, i) => [
    { type: 'RUN_STARTED', threadId: chat, runId: String(i) },
    { type: 'CUSTOM', name: 'ciao.user_echo', value: { text: `Request ${i}`, turn_index: i } },
    { type: 'RUN_FINISHED', threadId: chat, runId: String(i), result: { text: `Answer ${i}` } },
  ])
  const requests: number[][] = []
  await page.route(`**/api/chats/${chat}/messages*`, route => {
    const params = new URL(route.request().url()).searchParams
    const limit = Number(params.get('limit'))
    const offset = Number(params.get('offset'))
    requests.push([offset, limit])
    const end = runs.length - offset
    const start = Math.max(0, end - limit)
    return route.fulfill({ json: {
      events: runs.slice(start, end).flat(), total: runs.length, offset, limit,
      hasMore: start > 0, nextOffset: start ? offset + limit : null,
    } })
  })
  await boot(page, `/chat/${chat}`, COMPOSER)
  const transcript = page.locator('.chat-panel .messages')
  const latest = transcript.getByText('Answer 67', { exact: true })
  await expect(latest).toBeInViewport()
  expect(requests).toEqual([[0, 12]])
  for (const [anchor, first] of [[56, 6], [6, 0]]) {
    await transcript.evaluate(el => {
      el.dispatchEvent(new WheelEvent('wheel', { deltaY: -10000 }))
      el.scrollTop = 0
      el.dispatchEvent(new Event('scroll'))
    })
    await expect(transcript.getByText(`Request ${first}`, { exact: true })).toBeAttached()
    await expect(transcript.getByText(`Request ${anchor}`, { exact: true })).toBeInViewport()
  }
  expect(requests).toEqual([[0, 12], [12, 50], [62, 50]])
  await expect(transcript.locator('.message.user .message-content')).toHaveText(runs.map((_, i) => `Request ${i}`))
  await expect(transcript.locator('.message.assistant')).toHaveText(runs.map((_, i) => `Answer ${i}`))
  await page.getByRole('button', { name: 'Scroll to bottom', exact: true }).click()
  await expect(latest).toBeInViewport()
})

test('Claude updates stay in collapsed Activity after replay', async ({ page }, info) => {
  await isolate(page, `claude-replay-${info.testId}`)
  const chat = 'alpha-chat-1'
  const progress = 'I’ll check the device inventory.'
  const answer = 'They use iPhones.'
  const events = [
    ...snapshot([{ role: 'user', content: 'Which phones does the team use?', turn_index: 0 }]),
    { type: 'RUN_STARTED', threadId: chat, runId: 'run' },
    { type: 'TEXT_MESSAGE_CONTENT', messageId: 'p', delta: progress },
    ...toolCall('Read', 'inventory.md', 'read'),
    { type: 'TEXT_MESSAGE_CONTENT', messageId: 'a', delta: answer },
    { type: 'RUN_FINISHED', threadId: chat, runId: 'run', result: { text: `${progress}\n\n${answer}` } },
  ]
  await page.route(`**/api/chats/${chat}/messages*`, route => route.fulfill({ json: events }))
  await boot(page, `/chat/${chat}`, COMPOSER)
  const transcript = page.locator('.chat-panel .messages')
  await expect(transcript.locator('.message.assistant')).toHaveText(answer)
  await expect(transcript.locator('.history-skeleton-stack')).toHaveCount(0)
  await expect(transcript.getByText(progress)).toBeHidden()
  await transcript.screenshot({ path: info.outputPath('claude-answer.png') })
  await transcript.locator('.trace-summary').click()
  await expect(transcript.getByText(progress)).toBeVisible()
})

test('switching between background work and a wake keeps the settled reply in place', async ({ page }, info) => {
  await isolate(page, `wake-${info.testId}`)
  const chat_id = 'alpha-chat-1'
  const rows = Array.from({ length: 20 }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user', content: `Message ${i}`, turn_index: Math.floor(i / 2),
  }))
  await page.route(`**/api/chats/${chat_id}/messages*`, route => route.fulfill({ json: snapshot(rows) }))
  await page.routeWebSocket('**/ws/events', ws => {
    const server = ws.connectToServer()
    server.onMessage(message => {
      const frame = JSON.parse(String(message))
      if (frame.type === 'snapshot') frame.running_agents = { [chat_id]: 1 }
      if (frame.type === 'chat_streaming_started') frame.background = true
      ws.send(JSON.stringify(frame))
    })
  })
  await boot(page, `/chat/${chat_id}`, COMPOSER)
  const reply = page.locator('.message.assistant').last()
  await expect(reply).toHaveText('Message 19')
  await expect(page.locator('.background-activity')).toBeInViewport()
  const position = () => reply.evaluate(el => el.getBoundingClientRect().top)
  const before = await position()
  for (const running of [true, false]) {
    await page.request.post('/__fixture__/streams', { data: { chat_ids: running ? [chat_id] : [] } })
    await expect(page.locator(running ? '.trace-block.live' : '.background-activity')).toBeInViewport()
    await expect(reply).toHaveText('Message 19')
    expect(Math.abs(await position() - before)).toBeLessThanOrEqual(1)
  }
})

for (const input of ['hands off', 'wheel down']) test(`follows thinking, tools and reply over a long history (${input})`, async ({ page }, info) => {
  await isolate(page, `thinking-${info.testId}`)
  const chat_id = 'alpha-chat-1'
  const rows = Array.from({ length: 40 }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user', content: `Earlier message ${i}`, turn_index: Math.floor(i / 2),
  }))
  await page.route(`**/api/chats/${chat_id}/messages*`, route => route.fulfill({ json: snapshot(rows) }))
  await boot(page, `/chat/${chat_id}`, COMPOSER)
  const transcript = page.locator('.chat-panel .messages')
  await expect(transcript.getByText('Earlier message 39')).toBeInViewport()
  await expect(transcript.locator('.history-skeleton-stack')).toHaveCount(0)
  const send = (...frames: object[]) => page.request.post('/__fixture__/chat-frame', { data: { chat_id, frames } })
  await page.request.post('/__fixture__/streams', { data: { chat_ids: [chat_id] } })
  await send({ type: 'CUSTOM', name: 'ciao.user_echo', value: { text: 'Check this', turn_index: 20 } }, { type: 'REASONING_MESSAGE_CONTENT', messageId: 'm', delta: 'Checking the code.', ciao: {  } })
  await expect(transcript.locator('.trace-block.live')).toBeInViewport()
  await send(
    ...toolCall('Read', '/fixture/example.md', 'r'),
    { type: 'TOOL_CALL_RESULT', messageId: 'r', toolCallId: 'r', content: '', ciao: { tool_name: 'Read' } },
    { type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: 'Checking results. '.repeat(60), ciao: { phase: 'commentary' } },
  )
  const more = transcript.locator('.live-update-more')
  await expect(more).toBeInViewport()
  await send({ type: 'REASONING_MESSAGE_CONTENT', messageId: 'm', delta: 'Planning the reply.', ciao: {  } })
  // Scrolling down at the end is not leaving it. Both previews are clipped:
  // replacing one with the other must not drop the height of Show more.
  if (input === 'wheel down') {
    await more.focus()
    await transcript.hover()
    await page.mouse.wheel(0, 200)
  }
  const text = Array.from({ length: 35 }, (_, i) => `Result ${i}.`).join('\n\n')
  await send({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: text, ciao: { phase: 'final_answer' } })
  await expect(transcript.locator('.live-update-body')).toContainText('Result 34.')
  const gap = () => transcript.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)
  await expect.poll(gap).toBeLessThanOrEqual(4)
  if (input === 'wheel down') await expect(more).toBeFocused()
  rows.push({ role: 'user', content: 'Check this', turn_index: 20 }, { role: 'assistant', content: text, turn_index: 20 })
  await send({ type: 'RUN_FINISHED', threadId: 'chat', runId: 'run', result: { text, session_id: 's1' } })
  await page.request.post('/__fixture__/streams', { data: { chat_ids: [] } })
  await expect(transcript.locator('.trace-block.live')).toHaveCount(0)
  await expect(transcript.getByText('Result 34.', { exact: true })).toBeInViewport()
  await expect.poll(gap).toBeLessThanOrEqual(4)
  await page.screenshot({ path: info.outputPath('thinking-reply.png') })
})

for (const activity of ['insert', 'update', 'shrink then insert']) test(`Working stays in view from send through echo and history refresh (${activity} previous Activity)`, async ({ page }, info) => {
  await isolate(page, `working-${info.testId}`)
  const chat_id = 'alpha-chat-1'
  const text = 'Check the messages.'
  const sent_at = '2026-12-01T12:00:17.000Z'
  const earlier = Array.from({ length: 46 }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user', content: `Earlier message ${i}`, turn_index: Math.floor(i / 2),
  }))
  let send_id = ''
  page.on('websocket', socket => {
    if (!socket.url().endsWith(`/ws/chat/${chat_id}`)) return
    socket.on('framesent', ({ payload }) => {
      const frame = JSON.parse(String(payload))
      if (frame.runId) send_id = sentRun(frame).send_id
    })
  })
  let refreshed = false
  await page.route(`**/api/chats/${chat_id}/messages*`, route => {
    const history: object[] = [...earlier, { role: 'user', content: 'Run the checks.', turn_index: 23 }]
    if (refreshed || activity === 'update') history.push({ role: 'system', tool_name: '_activity', content: 'Read checks.md' })
    history.push({
      role: 'assistant', content: 'The checks passed.', turn_index: 23, phase: 'final_answer',
      sent_at: '2026-12-01T12:00:00.000Z', duration_ms: refreshed ? 31000 : undefined,
    })
    if (refreshed) history.push({ role: 'user', content: text, turn_index: 24, sent_at, send_id })
    return route.fulfill({ json: {
      events: snapshot(history.map((row, i) => ({ ...row, i }))), total: history.length, limit: 50, offset: 0, hasMore: false, nextOffset: null,
    } })
  })
  await boot(page, `/chat/${chat_id}`, COMPOSER)
  const transcript = page.locator('.chat-panel .messages')
  await expect(transcript.getByText('The checks passed.')).toBeInViewport()
  if (activity === 'shrink then insert') {
    await transcript.evaluate(async el => {
      await document.fonts.ready
      const row = el.querySelector<HTMLElement>('.message')!
      row.style.paddingTop = `calc(${getComputedStyle(row).paddingTop} + 288px)`
    })
    await expect.poll(() => transcript.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThanOrEqual(4)
  }
  await page.locator(COMPOSER).fill(text)
  // A later text delta restores the bottom. Sample every frame from the first
  // Stop button so an offscreen Working row cannot pass by recovering later.
  await transcript.evaluate(el => {
    let started = false
    const sample = () => {
      if (el.querySelector('.live-update-body')) return
      if (!started && document.querySelector('.chat-panel .send-btn.is-stop')) {
        started = true
        el.setAttribute('data-sampled', 'true')
      }
      if (started) {
        const row = el.querySelector('.trace-block.live .trace-summary')?.getBoundingClientRect()
        const box = el.getBoundingClientRect()
        if (!row || !row.height || row.top < box.top - 1 || row.bottom > box.bottom + 1) {
          el.setAttribute('data-working-gap', String(el.scrollHeight - el.scrollTop - el.clientHeight))
          return
        }
      }
      requestAnimationFrame(sample)
    }
    requestAnimationFrame(sample)
  })
  await page.locator('.chat-panel .send-btn').click()
  await expect(transcript).toHaveAttribute('data-sampled', 'true')
  await expect.poll(() => send_id).toBeTruthy()
  const send = (...frames: object[]) => page.request.post('/__fixture__/chat-frame', { data: { chat_id, frames } })
  await page.request.post('/__fixture__/streams', { data: { chat_ids: [chat_id] } })
  await send({ type: 'RUN_STARTED', threadId: chat_id, runId: send_id },
    { type: 'CUSTOM', name: 'ciao.user_echo', value: { text, turn_index: 24, sent_at, send_id } })
  await expect(transcript.getByText(text)).toBeInViewport()
  await page.screenshot({ path: info.outputPath('echo.png') })
  expect(await transcript.getAttribute('data-working-gap')).toBeNull()
  // Refresh before the first tool or text. Replacing the optimistic user
  // bubble with its stamped copy can clamp WebKit even at unchanged height.
  if (activity === 'shrink then insert') {
    // Model a tall row settling just as history arrives. Force the clamp
    // before Vue inserts Activity, with no scroll/resize event in between.
    await transcript.evaluate(el => {
      const content = el.querySelector<HTMLElement>('.message')!
      const read = Response.prototype.text
      Response.prototype.text = async function () {
        const body = await read.call(this)
        if (this.url.includes('/messages?')) {
          Response.prototype.text = read
          const before = el.scrollTop
          content.style.paddingTop = ''
          el.setAttribute('data-clamp', String(before - el.scrollTop))
        }
        return body
      }
    })
  }
  refreshed = true
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await expect(transcript.locator('.trace-block:not(.live) .trace-label')).toHaveText('Worked for 31s')
  if (activity === 'shrink then insert') await expect(transcript).toHaveAttribute('data-clamp', '288')
  await expect(transcript.locator('.message.user').last()).toHaveAttribute('data-msg-id', `msg-${sent_at}`)
  await expect(page.locator('.chat-panel .send-btn.is-stop')).toBeVisible()
  await page.screenshot({ path: info.outputPath('working.png') })
  await send({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: 'Here is the answer.', ciao: { phase: 'final_answer' } })
  await expect(transcript.locator('.live-update-body')).toBeInViewport()
  expect(await transcript.getAttribute('data-working-gap')).toBeNull()
})

async function scrollUp(page: Page, transcript: Locator, distance: number) {
  await transcript.hover()
  // WebKit can continue scrolling after mouse.wheel resolves and the bottom
  // button appears. Measure the reader's position once the wheel scroll ends.
  await transcript.evaluate(el => {
    el.addEventListener('wheel', () => {
      el.addEventListener('scrollend', () => el.setAttribute('data-test-wheel-ended', 'true'), { once: true })
    }, { once: true, passive: true })
  })
  await page.mouse.wheel(0, -distance)
  await expect(transcript).toHaveAttribute('data-test-wheel-ended', 'true')
}

for (const scenario of ['replace Activity', 'insert Activity', 'scroll up']) test(`a delayed full history page preserves the reading position (${scenario})`, async ({ page }, info) => {
  await isolate(page, `late-trace-${info.testId}`)
  const chat_id = 'alpha-chat-1'
  const start = (runId: string) => ({ type: 'RUN_STARTED', threadId: chat_id, runId })
  const echo = (turn_index: number, text: string) => ({ type: 'CUSTOM', name: 'ciao.user_echo', value: { text, turn_index } })
  const finish = (runId: string, text: string) => ({ type: 'RUN_FINISHED', threadId: chat_id, runId, result: { text } })
  const runs: object[][] = Array.from({ length: 60 }, (_, i) => [
    start(`run-${i}`), echo(i, `Question ${i}`), finish(`run-${i}`, `Earlier reply ${i}`),
  ])
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  await page.route(`**/api/chats/${chat_id}/messages*`, async route => {
    if (runs.length > 60) await held
    await route.fulfill({ json: {
      events: runs.slice(-50).flat(), total: runs.length, limit: 50, offset: 0, hasMore: true, nextOffset: 50,
    } })
  })
  await boot(page, `/chat/${chat_id}`, COMPOSER)
  const transcript = page.locator('.chat-panel .messages')
  await expect(transcript.getByText('Earlier reply 59')).toBeInViewport()
  const send = (...frames: object[]) => page.request.post('/__fixture__/chat-frame', { data: { chat_id, frames } })
  const prompt = [start('latest'), echo(60, 'Check the messages.')]
  const tools = ['a', 'b', 'c'].flatMap(id => [
    ...toolCall('Read', `/fixture/${id}.md`, id),
    { type: 'TOOL_CALL_RESULT', messageId: id, toolCallId: id, content: '', ciao: { tool_name: 'Read' } },
  ])
  const text = 'The checks are complete.\n\nWhat did you see?\n\n- Duplicate messages\n- Missing replies\n- Messages in a different order\n- A delay after sending\n\nA screenshot would help.'
  const answer = [
    { type: 'TEXT_MESSAGE_START', messageId: 'm', role: 'assistant' },
    { type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: text, ciao: { phase: 'final_answer' } },
    { type: 'TEXT_MESSAGE_END', messageId: 'm' },
  ]
  await page.request.post('/__fixture__/streams', { data: { chat_ids: [chat_id] } })
  const lateTrace = scenario === 'insert Activity'
  await send(...prompt, ...(lateTrace ? [] : tools))
  await expect(transcript.locator('.trace-block.live')).toBeInViewport()
  await send(...answer)
  const gap = () => transcript.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)
  await expect(transcript.locator('.live-update-body')).toContainText('A screenshot would help.')
  await expect.poll(gap).toBeLessThanOrEqual(4)
  const result = finish('latest', text)
  // A new completion stamp replaces the keyed reply. Even when the new
  // Activity row is the same height, WebKit can clamp away the whole answer.
  runs.push([...prompt, ...tools, ...answer, {
    ...result, timestamp: Date.parse('2026-12-01T12:00:17Z'), result: { text, duration_ms: 17000 },
  }])
  await send(result)
  await page.request.post('/__fixture__/streams', { data: { chat_ids: [] } })
  const lastLine = transcript.locator('.message.assistant').last().getByText('A screenshot would help.')
  await expect(lastLine).toBeInViewport()
  await expect(transcript.locator('.trace-summary')).toHaveCount(lateTrace ? 0 : 1)
  await expect.poll(gap).toBeLessThanOrEqual(4)
  if (scenario === 'scroll up') await scrollUp(page, transcript, 360)
  const position = () => transcript.getByText('Earlier reply 59').evaluate(el => el.getBoundingClientRect().top)
  const before = await position()
  await page.screenshot({ path: info.outputPath('provisional.png') })
  release()
  await expect(transcript.locator('.trace-summary')).toContainText('Worked for 17s')
  await expect(transcript.locator('.trace-summary')).toContainText('3 tool calls')
  if (scenario === 'scroll up') {
    await expect(page.getByRole('button', { name: 'Scroll to bottom' })).toBeVisible()
    expect(Math.abs(await position() - before)).toBeLessThanOrEqual(2)
  } else {
    await expect.poll(gap).toBeLessThanOrEqual(4)
    await expect(lastLine).toBeInViewport()
  }
  await page.screenshot({ path: info.outputPath('persisted.png') })
})

for (const action of ['scroll up', 'Show more']) test(`${action} keeps the reader's place without opening Activity`, async ({ page }, info) => {
  await isolate(page, `activity-${info.testId}`)
  const chat_id = 'alpha-chat-1'
  const rows: object[] = [
    ...Array.from({ length: 16 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `Earlier message ${i}` })),
    { role: 'user', content: 'Check all the files.', turn_index: 8 },
  ]
  await page.route(`**/api/chats/${chat_id}/messages*`, route => route.fulfill({ json: snapshot(rows) }))
  await page.request.post('/__fixture__/streams', { data: { chat_ids: [chat_id] } })
  await boot(page, `/chat/${chat_id}`, COMPOSER)
  const transcript = page.locator('.chat-panel .messages')
  const prompt = transcript.getByText('Check all the files.', { exact: true })
  await expect(transcript.locator('.trace-block.live')).toBeVisible()
  await expect(transcript.locator('.history-skeleton-stack')).toHaveCount(0)
  const text = Array.from({ length: 35 }, (_, i) => `File ${i + 1} passed.`).join('\n\n')
  await page.request.post('/__fixture__/chat-frame', { data: { chat_id, frames: [
    ...toolCall('Read', '/fixture/check.md', 'r'),
    { type: 'TOOL_CALL_RESULT', messageId: 'r', toolCallId: 'r', content: '', ciao: { tool_name: 'Read' } },
    { type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: text, ciao: { phase: 'final_answer' } },
  ] } })
  const more = transcript.locator('.live-update-more')
  await expect(more).toBeInViewport()
  if (action === 'Show more') await more.click()
  else await scrollUp(page, transcript, 100)
  await expect(page.getByRole('button', { name: 'Scroll to bottom' })).toBeVisible()
  await expect(transcript.locator('.trace-summary')).toHaveAttribute('aria-expanded', 'false')
  const position = () => prompt.evaluate(el => el.getBoundingClientRect().top)
  const before = await position()
  rows.push({ role: 'system', tool_name: '_activity', content: 'Read check.md' },
    { role: 'assistant', content: text, phase: 'final_answer', turn_index: 8 })
  await page.request.post('/__fixture__/chat-frame', { data: { chat_id, frames: [{ type: 'RUN_FINISHED', threadId: 'chat', runId: 'run', result: { text, session_id: 's1' } }] } })
  await page.request.post('/__fixture__/streams', { data: { chat_ids: [] } })
  await expect(transcript.locator('.trace-block.live')).toHaveCount(0)
  await expect(transcript.locator('.message.assistant').last()).toContainText('File 35 passed.')
  await expect(transcript.locator('.trace-summary')).toHaveAttribute('aria-expanded', 'false')
  await expect.poll(async () => Math.abs(await position() - before)).toBeLessThanOrEqual(2)
  await page.screenshot({ path: info.outputPath('collapsed-activity.png') })
})

for (const first of ['result', 'done']) test(`a clipped live update gives way to the last line of a long reply (${first} first)`, async ({ page }, info) => {
  await isolate(page, `long-reply-${info.project.name}-${info.workerIndex}`)
  const chat_id = 'alpha-chat-1'
  const text = Array.from({ length: 40 }, (_, i) => `Finding ${i + 1}.`).join('\n\n')
  const rows = [{ role: 'user', content: 'Show all findings.', turn_index: 0 }]
  let delayHistory = false
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  await page.route(`**/api/chats/${chat_id}/messages*`, async route => {
    if (delayHistory) await held
    await route.fulfill({ json: snapshot(rows) })
  })
  await page.request.post('/__fixture__/streams', { data: { chat_ids: [chat_id] } })
  await boot(page, `/chat/${chat_id}`, COMPOSER)
  const transcript = page.locator('.chat-panel .messages')
  await expect(transcript.locator('.trace-block.live')).toBeVisible()
  await page.request.post('/__fixture__/chat-frame', { data: { chat_id, frames: [{ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: text, ciao: {  } }] } })
  await expect(transcript.getByText('Show more', { exact: true })).toBeInViewport()
  await page.screenshot({ path: info.outputPath('live-preview.png') })
  // The result and end-of-stream signals travel on separate sockets. Catch
  // even a single render that drops the preview before showing the answer.
  await transcript.evaluate(el => {
    const observer = new MutationObserver(() => {
      if (el.querySelector('.message.assistant')) {
        observer.disconnect()
        requestAnimationFrame(() => {
          el.setAttribute('data-first-gap', String(el.scrollHeight - el.clientHeight - el.scrollTop))
        })
      } else if (!el.querySelector('.trace-block.live .live-update')) {
        el.setAttribute('data-gap', 'true')
      }
    })
    observer.observe(el, { childList: true, subtree: true })
  })
  if (first === 'done') {
    delayHistory = true
    const read = page.waitForRequest(`**/api/chats/${chat_id}/messages*`)
    await page.request.post('/__fixture__/streams', { data: { chat_ids: [] } })
    await read
    await expect(transcript.locator('.trace-block.live .live-update')).toBeInViewport()
  }
  const final = { role: 'assistant', content: text, phase: 'final_answer', turn_index: 0, timestamp: '2026-08-30T13:23:10Z' }
  rows.push(final)
  await page.request.post('/__fixture__/chat-frame', { data: { chat_id, frames: [{ type: 'RUN_FINISHED', threadId: 'chat', runId: 'run', result: { text, session_id: 's1' } }] } })
  if (first === 'result') await page.request.post('/__fixture__/streams', { data: { chat_ids: [] } })
  release()
  await expect(transcript.locator('.trace-block.live')).toHaveCount(0)
  expect(await transcript.getAttribute('data-gap')).toBeNull()
  await expect(transcript).toHaveAttribute('data-first-gap', /.+/)
  expect(Number(await transcript.getAttribute('data-first-gap'))).toBeLessThanOrEqual(4)
  // Check the persisted row too: replacing the provisional reply can reset
  // WebKit's scroll offset without changing the transcript height.
  await expect(transcript.locator('.message.assistant')).toHaveAttribute('data-msg-id', `msg-${final.timestamp}`)
  await expect(transcript.locator('.message.assistant').getByText('Finding 40.', { exact: true })).toBeInViewport()
  await expect.poll(() => transcript.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThanOrEqual(4)
  await page.screenshot({ path: info.outputPath('long-reply.png') })
})

test('reopening a paged fork lands on the reply without paging from the loading skeleton', async ({ page }, info) => {
  await isolate(page, `fork-${info.project.name}-${info.workerIndex}`)
  const id = 'alpha-chat-1'
  const answer = 'Synthetic result. ' + 'The check passed. '.repeat(12) + 'OK'
  const steps = (n: number) => Array.from({ length: n }, (_, i) => ({
    role: 'system', tool_name: n === 4 || i % 2 ? '_shell' : '_activity', content: `Check ${i}`,
  }))
  const rows = [
    ...Array.from({ length: 74 }, (_, i) => [
      { role: 'user', content: i % 3 ? `Request ${i}` : 'yes', turn_index: i },
      { role: 'assistant', content: `Earlier answer ${i}`, phase: 'final_answer' },
    ]).flat(),
    { role: 'user', content: 'yes', turn_index: 74 },
    ...steps(4),
    { role: 'assistant', phase: 'commentary', content: 'Checking the remaining items.' },
    ...steps(6),
    { role: 'assistant', phase: 'final_answer', content: answer, sent_at: '2026-12-13T12:20:00Z' },
  ].map((row, i) => ({ ...row, i }))
  let total = 148
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  const offsets: number[] = []
  await page.route(`**/api/chats/${id}/messages*`, async route => {
    const params = new URL(route.request().url()).searchParams
    const offset = Number(params.get('offset'))
    const limit = Number(params.get('limit'))
    const start = Math.max(0, total - offset - limit)
    const json = { events: snapshot(rows.slice(start, total - offset)), total, offset, limit,
      hasMore: start > 0, nextOffset: start ? offset + limit : null }
    if (offset) offsets.push(offset)
    if (!offset && total === rows.length) await held
    await route.fulfill({ json })
  })
  await page.request.post('/__fixture__/inbox', { data: { chats: { [id]: { forked_from_chat_id: 'parent', fork_index: 1 } } } })
  await boot(page, `/chat/${id}`, COMPOSER)
  const transcript = page.locator('.chat-panel .messages')
  const last = transcript.locator('.message').last()
  await expect(last).toContainText('Earlier answer 73')
  await page.request.post('/__fixture__/streams', { data: { chat_ids: [id] } })
  await page.request.post('/__fixture__/chat-frame', { data: {
    chat_id: id, frames: [{ type: 'CUSTOM', name: 'ciao.user_echo', value: { text: 'yes', turn_index: 74 } }],
  } })
  await expect(last).toContainText('yes')
  await page.getByRole('link', { name: /alpha second conversation/ }).first().click()
  await expect(page).toHaveURL(/\/chat\/alpha-chat-2$/)
  total = rows.length
  await page.request.post('/__fixture__/streams', { data: { chat_ids: [] } })
  await page.getByRole('link', { name: /alpha first conversation/ }).first().click()
  await expect(transcript.locator('.history-skeleton-stack')).toBeVisible()
  // The empty viewport is at scrollTop 0 even though the reader never
  // scrolled up. Exercise the same check as the panel's ResizeObserver.
  await transcript.evaluate(el => el.dispatchEvent(new Event('scroll')))
  release()
  await expect(last).toContainText(answer)
  await expect(last).toBeInViewport()
  expect(offsets).toEqual([])
  await expect(transcript.locator('.trace-block.live')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Scroll to bottom' })).toHaveCount(0)
  await page.screenshot({ path: info.outputPath('reopened-fork.png') })
})

test.describe('on a phone', () => {
  test.use({ viewport: devices['iPhone 13'].viewport, isMobile: true, hasTouch: true })

  test('follows late transcript growth after switching chats until the reader scrolls up', async ({ page }, testInfo) => {
    await isolate(page, `chat-open-scroll-${testInfo.workerIndex}`)
    await page.route('**/api/chats/alpha-chat-2/messages*', route => route.fulfill({
      json: snapshot(Array.from({ length: 18 }, (_, index) => ({
        role: index % 2 ? 'assistant' : 'user',
        content: `Conversation message ${index + 1}`,
        timestamp: '2026-11-01T12:00:00Z',
      }))),
    }))
    await boot(page, '/chat/alpha-chat-1', COMPOSER)
    await page.getByRole('button', { name: 'Open sidebar', exact: true }).click()
    // Mid-slide, a tap aimed at the visible part of the row lands on its "…" button.
    await quiesce(page)
    await page.getByRole('link', { name: /alpha second conversation/ }).first().click()
    await expect(page).toHaveURL(/\/chat\/alpha-chat-2$/)
    const transcript = page.locator('.chat-panel .messages')
    await expect(transcript.getByText('Conversation message 18')).toBeVisible()
    await expect(transcript.locator('.history-skeleton-stack')).toHaveCount(0)
    const distanceFromBottom = () => transcript.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)
    await expect.poll(distanceFromBottom).toBeLessThanOrEqual(4)

    // Growing an already rendered row models a late image or rich preview.
    // Finish closing the drawer before simulating independent content growth.
    await expect(page.getByRole('button', { name: 'Open sidebar', exact: true })).toBeVisible()
    const earlierMessage = transcript.getByText('Conversation message 1', { exact: true })
    const previousHeight = await transcript.evaluate(el => el.scrollHeight)
    await earlierMessage.evaluate(el => { el.closest<HTMLElement>('[data-msg-role]')!.style.minHeight = '260px' })
    await expect.poll(() => transcript.evaluate(el => el.scrollHeight)).toBeGreaterThan(previousHeight + 100)
    await expect.poll(distanceFromBottom).toBeLessThanOrEqual(4)

    // The reader's own touch scroll is what lets them keep their place.
    await transcript.evaluate(el => {
      el.dispatchEvent(new Event('touchmove'))
      el.scrollTop -= 200
    })
    await expect(page.getByRole('button', { name: 'Scroll to bottom', exact: true })).toBeVisible()
    await transcript.getByText('Conversation message 18').evaluate(el => {
      el.closest<HTMLElement>('[data-msg-role]')!.style.minHeight = '300px'
    })
    await expect.poll(distanceFromBottom).toBeGreaterThan(100)
  })
})

test('a phone reconnect lands on the answer below a prompt older than the latest page', async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.emulateMedia({ colorScheme: 'dark' })
  await isolate(page, `long-turn-${info.project.name}-${info.workerIndex}`)
  const history = '**/api/chats/alpha-chat-1/messages*'
  const prompt = 'Check the mobile chat layout'
  const sentAt = '2026-12-11T19:36:07Z'
  const answer = 'The menu and composer both passed the browser checks.'
  const rows = [
    { role: 'user', content: 'What should we check?', turn_index: 0 },
    { role: 'assistant', content: 'The phone layout.', sent_at: '2026-12-11T16:57:24Z' },
    { role: 'user', content: prompt, turn_index: 1, sent_at: sentAt },
    ...Array.from({ length: 83 }, (_, n) => ({ role: 'system', tool_name: '_activity', content: `Check ${n}` })),
    { role: 'assistant', content: answer, sent_at: '2026-12-11T19:43:45Z' },
  ].map((row, i) => ({ ...row, i }))
  let total = 2
  await page.route(history, route => {
    const params = new URL(route.request().url()).searchParams
    const limit = Number(params.get('limit') ?? 50)
    const offset = Number(params.get('offset'))
    const end = total - offset
    const start = Math.max(0, end - limit)
    return route.fulfill({ json: {
      events: snapshot(rows.slice(start, end)), total, offset, limit, hasMore: start > 0, nextOffset: start ? offset + limit : null,
    } })
  })
  await boot(page, '/chat/alpha-chat-1', COMPOSER)
  const transcript = page.locator('.chat-panel .messages')
  await expect(transcript.getByText('The phone layout.')).toBeVisible()
  await page.request.post('/__fixture__/chat-frame', { data: {
    chat_id: 'alpha-chat-1',
    frames: [{ type: 'CUSTOM', name: 'ciao.user_echo', value: { text: prompt, turn_index: 1, sent_at: sentAt } }],
  } })
  await expect(transcript.getByText(prompt)).toBeVisible()
  total = rows.length
  await page.request.post('/__fixture__/drop-ws')
  await expect(transcript.getByText(answer)).toBeInViewport()
  await expect(transcript.getByText(prompt)).toHaveCount(1)
  await expect(transcript.locator('.message').last()).toContainText(answer)
  await page.screenshot({ path: info.outputPath('phone-reply-order.png') })
})

test('keeps the reader’s place when a shared file pin changes', async ({ page }, info) => {
  await isolate(page, `reader-pin-${info.testId}`)
  await page.setViewportSize({ width: 1600, height: 900 })
  const chat_id = 'alpha-chat-1'
  const path = 'notes/plan.md'
  const changePin = (path: string, revision: number) => page.request.post('/__fixture__/inbox', { data: {
    events: [{ type: 'chat_pin_changed', chat_id, path, revision, dismissed_paths: [] }],
  } })
  const rows = Array.from({ length: 40 }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user', content: `Transcript row ${i}`, turn_index: Math.floor(i / 2),
  }))
  await page.route(`**/api/chats/${chat_id}/messages*`, route => route.fulfill({ json: snapshot(rows) }))
  await boot(page, `/chat/${chat_id}`, COMPOSER)
  const side = page.locator('.chat-split-side')
  await changePin(path, 1)
  await expect(side).toBeVisible()
  const transcript = page.locator('.chat-panel .messages')
  await expect(transcript.getByText('Transcript row 39')).toBeInViewport()
  await scrollUp(page, transcript, 350)
  const position = () => transcript.evaluate(el => el.scrollTop)
  const before = await position()
  await changePin('', 2)
  await expect(side).toBeHidden()
  await expect.poll(position).toBe(before)
  await changePin(path, 3)
  await expect(side).toBeVisible()
  await expect.poll(position).toBe(before)
})

test('keeps the reader’s place while a lost connection recovers', async ({ page }, testInfo) => {
  await isolate(page, `reader-reconnect-${testInfo.workerIndex}`)
  const transcript = page.locator('.chat-panel .messages')
  const rows = Array.from({ length: 50 }, (_, index) => ({
    i: index,
    role: index % 2 ? 'assistant' : 'user',
    content: `Transcript row ${index + 1}`,
    timestamp: '2026-11-01T12:00:00Z',
  }))
  const historyPath = '**/api/chats/alpha-chat-1/messages*'
  await page.route(historyPath, route => route.fulfill({
    json: { events: snapshot(rows), total: rows.length, offset: 0, limit: 50, hasMore: false, nextOffset: null },
  }))
  const [events] = await Promise.all([
    page.waitForEvent('websocket', { predicate: socket => new URL(socket.url()).pathname === '/ws/events', timeout: 7000 }),
    boot(page, '/chat/alpha-chat-1', COMPOSER),
  ])
  await expect(transcript.getByText('Transcript row 50', { exact: true })).toBeVisible()
  await expect(transcript).toHaveAttribute('aria-busy', 'false')
  // The desktop composer focuses after its assets load. Let that happen
  // before taking the reader's position, since focus can scroll the page.
  await expect(page.locator(COMPOSER)).toBeFocused()
  await page.evaluate(() => document.fonts.ready.then(() => undefined))
  // Keep the simulated PageUp and its movement in one browser task so a
  // slow Playwright round trip cannot outlast the reader-input window.
  await transcript.evaluate(el => {
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'PageUp', bubbles: true, cancelable: true, composed: true }))
    el.scrollTop = el.scrollHeight / 2
  })
  await expect(page.getByRole('button', { name: 'Scroll to bottom', exact: true })).toBeVisible()

  await page.context().setOffline(true)
  await page.request.post('/__fixture__/drop-ws')
  await expect.poll(() => events.isClosed()).toBe(true)
  const readerText = await transcript.getByText(/^Transcript row \d+$/).evaluateAll(elements => {
    const viewport = elements[0]?.closest('.messages')?.getBoundingClientRect()
    return elements.find(el => {
      const row = el.getBoundingClientRect()
      return viewport && row.top >= viewport.top && row.bottom <= viewport.bottom
    })?.textContent
  })
  if (!readerText) throw new Error('No transcript row is visible before reconnect')
  const readerRow = transcript.getByText(readerText, { exact: true })
  const position = () => readerRow.evaluate(row =>
    row.getBoundingClientRect().top - row.closest('.messages')!.getBoundingClientRect().top)
  const before = await position()
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  const updatedRows = rows.map((row, index) =>
    index === rows.length - 1 ? { ...row, content: 'Latest reply after reconnect' } : row)
  await page.route(historyPath, async route => {
    await held
    await route.fulfill({
      json: { events: snapshot(updatedRows), total: rows.length, offset: 0, limit: 50, hasMore: false, nextOffset: null },
    })
  })
  try {
    await Promise.all([
      page.waitForRequest(historyPath, { timeout: 7000 }),
      page.context().setOffline(false),
    ])
    await expect(transcript.getByText('Transcript row 50', { exact: true })).toHaveCount(1)
    expect(Math.abs(await position() - before)).toBeLessThanOrEqual(2)
  } finally {
    release()
  }
  await expect(transcript.getByText('Latest reply after reconnect', { exact: true })).toHaveCount(1)
  expect(Math.abs(await position() - before)).toBeLessThanOrEqual(2)
})

test('keeps a running chat opened from Home at its newest message through a layout shift', async ({ page, browserName }, testInfo) => {
  // Headless WebKit stops answering on Home while a chat runs, so Playwright
  // cannot reach the sidebar row there. The transcript logic is the same.
  test.skip(browserName === 'webkit', 'Home with a running chat stalls headless WebKit')
  await page.setViewportSize({ width: 1280, height: 800 })
  await isolate(page, `chat-open-running-${testInfo.workerIndex}`)
  const NEWEST = 'Newest message, sent while Ciao works'
  await page.route('**/api/chats/alpha-chat-1/messages*', route => route.fulfill({
    json: snapshot([
      ...Array.from({ length: 12 }, (_, index) => ({
        role: index % 2 ? 'assistant' : 'user',
        content: `Conversation message ${index + 1}`,
        timestamp: '2026-11-01T12:00:00Z',
        ...(index % 2 ? {} : { turn_index: index / 2 }),
      })),
      { role: 'user', content: NEWEST, timestamp: '2026-11-01T12:10:00Z', turn_index: 6 },
    ]),
  }))
  // The turn is running when the chat opens: the events snapshot says so and
  // the chat socket replays its prompt and first step.
  await page.request.post('/__fixture__/streams', { data: { chat_ids: ['alpha-chat-1'] } })
  await boot(page, '/')
  await page.request.post('/__fixture__/chat-frame', { data: { chat_id: 'alpha-chat-1', frames: [
    { type: 'CUSTOM', name: 'ciao.user_echo', value: { text: NEWEST, turn_index: 6 } },
    ...toolCall('Read', '/fixture/first.md', 'read-1'),
  ] } })
  await page.getByRole('link', { name: /alpha first conversation/ }).first().click()
  await expect(page).toHaveURL(/\/chat\/alpha-chat-1$/)
  const transcript = page.locator('.chat-panel .messages')
  await expect(transcript.getByText(NEWEST)).toBeVisible()
  await expect(transcript.locator('.trace-block.live')).toBeVisible()
  const distanceFromBottom = () => transcript.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)
  await expect.poll(distanceFromBottom).toBeLessThanOrEqual(4)

  // A row above shrinks and the live turn grows before the next frame: the
  // shrink clamps the offset down, the growth leaves the view short of the
  // end. Neither is the reader scrolling, so the newest message stays in view.
  const earlier = transcript.getByText('Conversation message 1', { exact: true })
  await earlier.evaluate(el => { el.closest<HTMLElement>('[data-msg-role]')!.style.minHeight = '400px' })
  await expect.poll(distanceFromBottom).toBeLessThanOrEqual(4)
  await transcript.evaluate(el => {
    el.querySelector<HTMLElement>('[data-msg-role]')!.style.minHeight = ''
    void el.scrollHeight
    el.querySelector<HTMLElement>('.trace-block.live')!.style.paddingBottom = '360px'
  })
  await expect.poll(distanceFromBottom).toBeLessThanOrEqual(4)
  await expect(page.getByRole('button', { name: 'Scroll to bottom', exact: true })).toHaveCount(0)
  await expect(transcript.getByText(NEWEST)).toBeInViewport()

  // The reader scrolling up with the wheel keeps their place as the turn grows.
  await transcript.hover()
  await page.mouse.wheel(0, -300)
  await expect(page.getByRole('button', { name: 'Scroll to bottom', exact: true })).toBeVisible()
  await transcript.evaluate(el => { el.querySelector<HTMLElement>('.trace-block.live')!.style.paddingBottom = '700px' })
  await expect.poll(distanceFromBottom).toBeGreaterThan(600)
})
