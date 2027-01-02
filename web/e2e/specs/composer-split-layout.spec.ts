import { snapshot, toolCall } from '../../src/test/agUiFixtures'
import { expect, test, type Locator, type Page } from '@playwright/test'
import { COMPOSER, attachComposerFile, boot, isolate, settled, spillingComposerChips } from '../support/app'

async function composerGeometry(bar: Locator) {
  return bar.evaluate(el => {
    const rect = (node: Element) => {
      const { left, right, width } = node.getBoundingClientRect()
      return { left, right, width }
    }
    const provider = el.querySelector('.composer-chip-provider')!
    const range = document.createRange()
    range.selectNodeContents(provider)
    const { left, right, width } = range.getBoundingClientRect()
    return {
      bar: rect(el),
      label: { left, right, width },
      chip: rect(el.querySelector('.composer-chip')!),
      attach: rect(el.querySelector('button[aria-label="Attach"]')!),
      send: rect(el.querySelector('.send-btn')!),
    }
  })
}

async function installMacBridge(page: Page) {
  await page.addInitScript(() => {
    // The installed Mac app has this bridge when connected to its local engine.
    Object.defineProperty(window, 'webkit', { value: {
      messageHandlers: { ciaobotNativeDrop: { postMessage: async () => null } },
    } })
  })
}

async function openSuggestedCommand(page: Page) {
  await page.setViewportSize({ width: 1078, height: 1835 })
  await installMacBridge(page)
  const command = 'echo ciao-terminal'
  const action = await page.request.post('/__fixture__/chat-action', { data: {
    chat_id: 'alpha-chat-1', kind: 'command', params: { command },
  } })
  expect(action.ok()).toBe(true)
  // Count the actual bytes sent to the fixture, including any duplicate Enter.
  const input: string[] = []
  page.on('websocket', socket => {
    if (!socket.url().includes('/ws/terminal/')) return
    socket.on('framesent', frame => {
      const event = JSON.parse(String(frame.payload))
      if (event.type === 'input') input.push(Buffer.from(event.data, 'base64').toString())
    })
  })
  await boot(page, '/chat/alpha-chat-1', COMPOSER)
  const sidebar = page.getByRole('button', { name: 'Collapse sidebar' })
  await expect(sidebar).toBeVisible()
  const card = page.locator('.needs-you-card')
  await card.getByRole('button', { name: 'Type it in a terminal', exact: true }).click()
  const pane = page.locator('.terminal-pane')
  const field = pane.locator('.tp-surface textarea')
  await expect(field).toBeEditable()
  await expect(card.getByText('I ran it', { exact: true })).toBeVisible()
  await settled(pane)
  expect(input.join('')).toBe(command)
  return { pane, field, input, command, sidebar }
}

test('a suggested command opens beside chat and the first Enter reaches the shell once', async ({ page }, info) => {
  await isolate(page, `command-split-${info.project.name}-${info.workerIndex}`)
  const { pane, field, input, command, sidebar } = await openSuggestedCommand(page)
  await page.screenshot({ path: info.outputPath('suggested-command.png'), animations: 'disabled' })
  const chat = (await page.locator('.chat-column').boundingBox())!
  const terminal = (await pane.boundingBox())!
  expect.soft(chat.x + chat.width).toBeLessThanOrEqual(terminal.x + 1)
  expect.soft(await field.evaluate(el => el === document.activeElement)).toBe(true)

  // A locator.press would focus the field and mask WebKit activating Close.
  await page.keyboard.press('Enter')
  await expect(pane).toBeVisible()
  await expect(pane.locator('.tp-surface')).toContainText('ciao-terminal')
  await page.screenshot({ path: info.outputPath('suggested-enter.png'), animations: 'disabled' })
  expect(input.join('')).toBe(`${command}\r`)
  await expect(sidebar).toBeVisible()
  await expect(page.locator('.chat-split-side .terminal-pane')).toBeVisible()
})

test('terminal focus follows the shell across the drawer threshold and back', async ({ page }, info) => {
  await isolate(page, `terminal-resize-${info.project.name}-${info.workerIndex}`)
  const { pane, field, input, command, sidebar } = await openSuggestedCommand(page)
  await expect(pane).toHaveClass(/terminal-pane--tile/)
  await expect(field).toBeFocused()

  // The expanded sidebar leaves 560px, then 738px, crossing the 704px dock threshold.
  await page.setViewportSize({ width: 900, height: 1835 })
  await expect(pane).toHaveClass(/terminal-pane--drawer/)
  await expect(field).toBeEditable()
  await expect(field).toBeFocused()
  await page.keyboard.type('-drawer')
  await expect.poll(() => input.join('')).toBe(`${command}-drawer`)

  await page.setViewportSize({ width: 1078, height: 1835 })
  await expect(pane).toHaveClass(/terminal-pane--tile/)
  await expect(field).toBeEditable()
  await expect(field).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(pane.locator('.tp-surface')).toContainText('ciao-terminal-drawer')
  expect(input.join('')).toBe(`${command}-drawer\r`)

  // At exactly 768px the expanded sidebar takes space; collapsing it frees a tile.
  await page.setViewportSize({ width: 768, height: 1000 })
  await expect(pane).toHaveClass(/terminal-pane--drawer/)
  const aside = page.locator('aside.sidebar')
  const expanded = (await aside.boundingBox())!
  expect((await pane.boundingBox())!.x).toBeGreaterThanOrEqual(expanded.x + expanded.width - 1)
  await sidebar.click()
  await expect(pane).toHaveClass(/terminal-pane--tile/)
  await settled(page.locator('.chat-layout'))
  const rail = (await aside.boundingBox())!
  const chat = (await page.locator('.chat-main > .chat-body').boundingBox())!
  const tile = (await page.locator('.chat-split-side').boundingBox())!
  expect(rail.width).toBe(48)
  expect(chat.x).toBeGreaterThanOrEqual(rail.x + rail.width - 1)
  expect(tile.x).toBeGreaterThanOrEqual(chat.x + chat.width - 1)
  expect(tile.x + tile.width).toBeLessThanOrEqual(768)
  expect(input.join('')).toBe(`${command}-drawer\r`)
})

test('a pinned note and sidebar leave room for the provider, Attach and Send', async ({ page }, info) => {
  await isolate(page, `composer-split-${info.project.name}-${info.workerIndex}`)
  await page.setViewportSize({ width: 990, height: 686 })
  await installMacBridge(page)
  // Match a draft whose provider has not reported a concrete default model.
  await page.route(/\/api\/chats(?:\/beta-chat-1)?(?:\?.*)?$/, async route => {
    if (route.request().method() !== 'GET') return route.fallback()
    const response = await route.fetch()
    const json = await response.json()
    const adjust = (chat: { chat_id: string }) => chat.chat_id === 'beta-chat-1'
      ? { ...chat, model: 'default' }
      : chat
    await route.fulfill({ response, json: Array.isArray(json) ? json.map(adjust) : adjust(json) })
  })
  await page.route('**/api/workspace-file?*', route =>
    route.fulfill({ body: '# Pinned release note', contentType: 'text/plain' }))
  await boot(page, '/chat/beta-chat-1', COMPOSER)

  await expect(page.getByRole('button', { name: 'Collapse sidebar' })).toBeVisible()
  await expect(page.locator('.pinned-file-panel')).toBeVisible()
  const draft = page.locator(COMPOSER)
  await draft.fill('Keep the draft in the chat composer')
  const bar = page.getByRole('group', { name: 'Message composer' })
  const chip = bar.getByRole('button', { name: 'Claude Code', exact: true })
  const attach = bar.getByRole('button', { name: 'Attach', exact: true })
  const send = bar.getByRole('button', { name: 'Send message' })
  await expect(chip).toBeVisible()
  await expect(attach).toBeVisible()
  await expect(send).toBeEnabled()
  await page.evaluate(() => document.fonts.ready.then(() => undefined))

  const narrow = await composerGeometry(bar)
  expect(narrow.bar.width).toBeLessThan(300)
  expect(narrow.label.width).toBeGreaterThan(0)
  expect(narrow.label.left).toBeGreaterThan(narrow.chip.left)
  expect(narrow.label.right).toBeLessThan(narrow.chip.right)
  expect(narrow.chip.right).toBeLessThan(narrow.attach.left)
  expect(narrow.attach.right).toBeLessThan(narrow.send.left)
  expect(narrow.send.right).toBeLessThanOrEqual(narrow.bar.right)
  await expect(bar.locator('.composer-kbd')).toBeHidden()
  await page.locator('.composer-surface').screenshot({ path: info.outputPath('composer-split-narrow.png') })

  await attach.focus()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('menuitem', { name: /Attach a copy/ })).toBeVisible()
  await expect(page.getByRole('menuitem', { name: /Use in place/ })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(attach).toBeFocused()
  await expect(draft).toHaveValue('Keep the draft in the chat composer')

  // Widen with both neighbours still open: the normal desktop controls return.
  await page.setViewportSize({ width: 1500, height: 686 })
  await expect(page.locator('.pinned-file-panel')).toBeVisible()
  await expect(bar.locator('.composer-kbd')).toBeVisible()
  const wide = await composerGeometry(bar)
  expect(wide.bar.width).toBeGreaterThan(narrow.bar.width)
  expect(wide.label.width).toBeCloseTo(narrow.label.width, 0)
  expect(wide.label.right).toBeLessThan(wide.chip.right)
  expect(wide.chip.right).toBeLessThan(wide.attach.left)
  await page.locator('.composer-surface').screenshot({ path: info.outputPath('composer-split-wide.png') })

  await page.setViewportSize({ width: 990, height: 686 })
  await send.click()
  await expect(draft).toHaveValue('')
  await expect(page.locator('.message.user')).toContainText('Keep the draft in the chat composer')
})

test('closing Chat details after resizing the split focuses the visible header button in either direction', async ({ page }, info) => {
  await isolate(page, `details-resize-${info.project.name}-${info.workerIndex}`)
  await page.setViewportSize({ width: 990, height: 800 })
  await boot(page, '/chat/beta-chat-1', COMPOSER)
  await expect(page.locator('.pinned-file-panel')).toBeVisible()
  const more = page.getByRole('button', { name: /^More chat actions/ })
  await more.press('Enter')
  await page.getByRole('menuitem', { name: 'Chat details' }).press('Enter')
  await expect(page.getByRole('button', { name: 'Hide chat details' })).toBeFocused()
  await page.setViewportSize({ width: 1280, height: 800 })
  await expect(page.locator('.work-inspector-trigger--header')).toBeVisible()
  await expect(page.locator('.chat-more')).toBeHidden()
  await page.keyboard.press('Escape')
  const details = page.getByRole('button', { name: 'Show chat details' })
  await expect(details).toBeFocused()

  for (const closeWith of ['Escape', 'button']) {
    await details.press('Enter')
    const close = page.getByRole('button', { name: 'Hide chat details' })
    await expect(close).toBeFocused()
    await page.setViewportSize({ width: 990, height: 800 })
    await expect(page.locator('.work-inspector-trigger--header')).toBeHidden()
    await expect(page.locator('.chat-more')).toBeVisible()
    if (closeWith === 'Escape') await page.keyboard.press('Escape')
    else await close.click()
    await expect(more).toBeFocused()
    await page.setViewportSize({ width: 1280, height: 800 })
  }
})

async function resizeChat(page: Page, panel: Locator, phone: boolean, width: number) {
  if (phone) {
    await page.setViewportSize({ width, height: 932 })
  } else {
    const handle = (await page.locator('.chat-split-resizer').boundingBox())!
    const left = (await panel.boundingBox())!.x
    await page.mouse.move(handle.x + handle.width / 2, 300)
    await page.mouse.down()
    await page.mouse.move(left + width, 300)
    await page.mouse.up()
  }
  await expect.poll(async () => Math.round((await panel.boundingBox())!.width)).toBe(width)
}

for (const layout of ['split', 'touch split', 'phone']) {
  const phone = layout === 'phone'
  const touch = layout !== 'split'
  test.describe(`active loop in a ${layout} chat`, () => {
    test.use({ isMobile: phone, hasTouch: touch })
    test('the title stays readable and five controls fit one row', async ({ page }, info) => {
      await isolate(page, `compact-${layout.replace(' ', '-')}-${info.project.name}-${info.workerIndex}`)
      await page.addInitScript(theme => {
        localStorage.setItem('ciao-theme', theme)
        if (theme === 'light') localStorage.setItem('ciao-font-scale', '1.5')
        Object.assign(window, { ciaoManualVoice: true, webkit: { messageHandlers: { ciaoVoice: { postMessage() {} } } } })
      }, layout === 'touch split' ? 'light' : 'dark')
      const title = 'Preparing the Ciaobot 2.3.0 release'
      await page.route(/\/api\/chats(?:\/beta-chat-1)?(?:\?.*)?$/, async route => {
        const response = await route.fetch()
        const json = await response.json()
        const adjust = (chat: { chat_id: string }) => chat.chat_id === 'beta-chat-1'
          ? { ...chat, title, model: 'GPT-6.3 Astra Fast with a very long model name' } : chat
        await route.fulfill({ response, json: Array.isArray(json) ? json.map(adjust) : adjust(json) })
      })
      await page.route('**/api/schedules*', route => route.fulfill({ json: [{
        schedule_id: 'release', title: 'Release', enabled: true, frequency: 'interval',
        owner_chat_id: 'beta-chat-1', web_chat_id: 'beta-chat-1', interval_minutes: 5,
      }] }))
      await page.setViewportSize({ width: phone ? 280 : 1600, height: 800 })
      await boot(page, '/chat/beta-chat-1', COMPOSER)
      const panel = page.locator('.chat-panel')
      const bar = panel.locator('.composer-bar')
      const more = panel.getByRole('button', { name: /More chat actions/ })
      const current = panel.locator('.title-rail-item[aria-current="page"]')
      await expect(bar.locator('.chat-loop-chip')).toBeVisible()
      for (const chip of await bar.locator('.composer-chip').all()) {
        const label = await chip.getAttribute('title')
        expect(label).toBeTruthy()
        await expect(chip).toHaveAccessibleName(label!)
      }
      await expect(bar.locator('.dictate')).toBeVisible()
      await expect(current.locator('.chat-title')).toHaveText(title)
      if (!phone) await expect(page.locator('.pinned-file-panel')).toBeVisible()
      await settled(panel)
      for (const width of [260, 280, 320, 360, 385, 386, 408, 430, 440, 480, 560, ...(phone ? [] : [820])]) {
        await resizeChat(page, panel, phone, width)
        if (width === 280 || width === 820 || (phone && width === 386)) {
          await expect(bar.locator('.compact-model')).toBeVisible({ visible: width !== 820 })
          await expect(bar.locator('.chat-loop-chip__label:visible')).toHaveCount(width === 280 ? 0 : 1)
          await panel.screenshot({ path: info.outputPath(`chat-${width}.png`), animations: 'disabled' })
        }
        if (!phone) {
          await expect(more).toBeVisible({ visible: width < 386 })
          await expect(panel.locator('.chat-archive-btn')).toBeVisible({ visible: width >= 386 })
          await expect(panel.locator('.close-btn')).toBeVisible()
          if (width === 280) {
            const name = current.locator('.chat-title')
            expect((await name.boundingBox())!.width).toBeGreaterThan(130)
            const lines = await name.evaluate(el => el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight))
            expect(lines).toBeCloseTo(2, 1)
            await expect(name).toHaveCSS('text-align', 'left')
            await current.press('Enter')
            await expect(page.locator('.current-chat-name strong')).toHaveText(title)
            await expect(page.locator('.current-chat-name')).toContainText('General')
            await page.screenshot({ path: info.outputPath('title.png'), animations: 'disabled' })
            await page.keyboard.press('Escape')
            await expect(current).toBeFocused()
            await more.press('Enter')
            await expect(page.getByRole('menuitem', { name: 'Chat details' })).toBeVisible()
            await expect(page.getByRole('menuitem', { name: 'Archive', exact: true })).toBeVisible()
            await panel.screenshot({ path: info.outputPath('chat-menu.png'), animations: 'disabled' })
            await page.screenshot({ path: info.outputPath('split.png'), animations: 'disabled' })
            await page.keyboard.press('Escape')
            await expect(more).toBeFocused()
            await more.press('Enter')
            await page.getByRole('menuitem', { name: 'Chat details' }).press('Enter')
            await expect(panel.getByRole('button', { name: 'Hide chat details' })).toBeFocused()
            await page.keyboard.press('Escape')
            await expect(more).toBeFocused()
            await current.dblclick()
            await expect(panel.locator('.title-input')).toBeFocused()
            await page.keyboard.press('Escape')
            await bar.locator('.model-picker-summary').press('Enter')
            await expect(page.locator('.model-selector')).toBeVisible()
            await page.keyboard.press('Escape')
            await bar.locator('.chat-loop-chip').press('Enter')
            await expect(page.getByRole('menuitem', { name: 'Stop loop' })).toBeVisible()
            await page.keyboard.press('Escape')
          }
        }
        for (const draft of ['', 'Ready to send']) {
          await page.locator(COMPOSER).fill(draft)
          await expect(bar.getByRole('button', { name: draft ? 'Send message' : 'Start voice mode' })).toBeVisible()
          const boxes = await bar.locator('button:visible').evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().toJSON()))
          expect(boxes, `${width}px`).toHaveLength(5)
          for (const box of boxes) {
            expect(box.y + box.height / 2).toBeCloseTo(boxes[0].y + boxes[0].height / 2, 0)
            if (touch) expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44)
          }
          expect(await spillingComposerChips(page)).toEqual([])
          expect(await bar.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
        }
        await page.locator(COMPOSER).fill('')
      }
    })
  })
}

test.describe('phone recording with background work', () => {
  test.use({ viewport: { width: 430, height: 932 }, isMobile: true, hasTouch: true })

  test('keeps Cancel, Stop and Send on one row during dictation', async ({ page }, info) => {
    await isolate(page, `recording-${info.project.name}-${info.workerIndex}`)
    await page.addInitScript(() => {
      localStorage.setItem('ciao-theme', 'dark')
      Object.assign(window, { ciaoManualVoice: true, webkit: { messageHandlers: { ciaoVoice: { postMessage() {} } } } })
    })
    await page.routeWebSocket('**/ws/events', ws => {
      ws.connectToServer().onMessage(message => {
        const frame = JSON.parse(String(message))
        if (frame.type === 'snapshot') {
          frame.running_agents = { 'alpha-chat-1': 3 }
          frame.running_shells = { 'alpha-chat-1': 1 }
        }
        ws.send(JSON.stringify(frame))
      })
    })
    await page.route('**/api/chats/alpha-chat-1/messages*', route => route.fulfill({ json: {
      events: snapshot([{ role: 'system', content: 'npm test', tool_name: '_shell', i: 0,
        shell: { tool_use_id: 's1', command: 'npm test', background: true, state: 'running', exit_code: null, output_tail: '' } }]),
      total: 1, offset: 0, limit: 50, hasMore: false, nextOffset: null,
    } }))
    await boot(page, '/chat/alpha-chat-1', COMPOSER)
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')
    await page.route('**/api/chats/alpha-chat-1/images', route => route.fulfill({ json: [{ ref: 'shot' }] }))
    await page.route('**/api/images/shot', route => route.fulfill({ contentType: 'image/png', body: png }))
    await page.locator('.composer-attach-input').setInputFiles({ name: 'shot.png', mimeType: 'image/png', buffer: png })
    await expect(page.locator(COMPOSER)).toHaveValue(/\[Image 1\]/)
    const draft = await page.locator(COMPOSER).inputValue()
    const bar = page.locator('.chat-panel .composer-bar')
    await expect(bar.locator('.composer-activity-count')).toHaveText(['3', '1'])
    await bar.getByRole('button', { name: 'Dictate' }).click()
    const cancel = bar.getByRole('button', { name: 'Cancel', exact: true })
    const stop = bar.getByRole('button', { name: 'Stop dictation' })
    const send = bar.locator('.send-btn')
    for (const width of [430, 390, 320]) {
      await page.setViewportSize({ width, height: 932 })
      await settled(page.locator('.chat-panel'))
      await expect(stop).toBeVisible()
      const row = (await stop.boundingBox())!.y
      for (const control of [cancel, stop, send]) {
        await expect(control).toBeInViewport({ ratio: 1 })
        const box = (await control.boundingBox())!
        expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44)
        expect(box.y).toBeCloseTo(row, 0)
      }
      expect(await bar.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
      await page.locator('.composer-surface').screenshot({ path: info.outputPath(`recording-${width}.png`) })
    }
    await expect(bar.locator('.composer-more-btn')).toBeVisible()
    await page.setViewportSize({ width: 700, height: 932 })
    await expect(bar.locator('.composer-activity-segs')).toBeVisible()
    await cancel.click()
    await expect(page.locator(COMPOSER)).toHaveValue(draft)
  })
})

for (const layout of ['desktop with pinned file', 'phone with dictation', 'touch split with dictation']) {
  const phone = layout === 'phone with dictation'
  const touch = layout !== 'desktop with pinned file'
  test.describe(layout, () => {
    test.use({ viewport: { width: phone ? 430 : touch ? 1600 : 1246, height: 932 }, isMobile: phone, hasTouch: touch })

    test('a loop and background work leave the model and Send usable', async ({ page }, info) => {
      await isolate(page, `loop-${info.project.name}-${info.workerIndex}`)
      if (touch) await page.addInitScript(() => {
        localStorage.setItem('ciao-theme', 'dark')
        Object.assign(window, { ciaoManualVoice: true, webkit: { messageHandlers: { ciaoVoice: { postMessage() {} } } } })
      })
      if (touch) await page.route(/\/api\/chats(?:\/beta-chat-1)?(?:\?.*)?$/, async route => {
        const response = await route.fetch()
        const json = await response.json()
        const adjust = (chat: { chat_id: string }) => chat.chat_id === 'beta-chat-1'
          ? { ...chat, provider: 'opencode', model: 'GPT-6.3 Astra Fast' } : chat
        await route.fulfill({ response, json: Array.isArray(json) ? json.map(adjust) : adjust(json) })
      })
      await page.route('**/api/schedules*', route => route.fulfill({ json: [{
        schedule_id: 'review', title: 'Review', enabled: true, frequency: 'interval',
        owner_chat_id: 'beta-chat-1', web_chat_id: 'beta-chat-1', interval_minutes: 5,
        expires_at: new Date(new Date().setHours(18, 1)).toISOString(), max_runs: 10, run_count: 1,
      }] }))
      await page.routeWebSocket('**/ws/events', ws => {
        ws.connectToServer().onMessage(message => {
          const frame = JSON.parse(String(message))
          if (frame.type === 'snapshot') frame.running_agents = { 'beta-chat-1': 2 }
          ws.send(JSON.stringify(frame))
        })
      })
      await boot(page, '/chat/beta-chat-1', COMPOSER)
      if (!phone) await expect(page.locator('.pinned-file-panel')).toBeVisible()
      await page.locator(COMPOSER).fill('Review the release notes')
      const bar = page.locator('.chat-panel .composer-bar')
      await expect(bar.locator('.composer-activity-count')).toHaveText('2')
      await expect(bar.locator('.chat-loop-chip')).toBeVisible()
      await expect(bar.getByRole('button', { name: /^Attach( files)?$/ })).toBeVisible()
      if (touch) await expect(bar.locator('.dictate')).toBeVisible()
      await page.evaluate(() => document.fonts.ready.then(() => undefined))
      if (touch) {
        const activity = bar.getByRole('button', { name: '2 agents running' })
        await expect(bar.locator('.model-picker-summary')).toHaveAccessibleName(/GPT-6.3 Astra Fast/)
        await expect(bar.locator('.chat-loop-chip__label--short')).toHaveText('Loop · 5m')
        const oneRowWidths = layout === 'touch split with dictation'
          ? [430, 410, 390, 360]
          : [430, 410, 390, 360, 320]
        for (const width of oneRowWidths) {
          await resizeChat(page, page.locator('.chat-panel'), phone, width)
          await settled(page.locator('.chat-panel'))
          for (const draft of ['', 'Review the release notes']) {
            await page.locator(COMPOSER).fill(draft)
            await expect(bar.getByRole('button', { name: draft ? 'Send message' : 'Start voice mode' })).toBeVisible()
            if (!draft) await page.screenshot({ path: info.outputPath(`six-${width}.png`), animations: 'disabled' })
            const boxes = await bar.locator('button:visible').evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().toJSON()))
            expect(boxes).toHaveLength(6)
            for (const box of boxes) {
              expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44)
              expect(box.y, `${width}px: ${draft}`).toBeCloseTo(boxes[0].y, 0)
            }
            expect(await spillingComposerChips(page)).toEqual([])
            expect(await bar.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
          }
        }
        if (layout === 'touch split with dictation') {
          // At 320 the six controls can no longer share a row, so the bar
          // switches to the compact primary action plus options gear.
          await resizeChat(page, page.locator('.chat-panel'), phone, 320)
          await settled(page.locator('.chat-panel'))
          await expect(bar).toHaveClass(/composer-bar--compact/)
          for (const draft of ['', 'Review the release notes']) {
            await page.locator(COMPOSER).fill(draft)
            const boxes = await bar.locator('button:visible').evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().toJSON()))
            expect(boxes).toHaveLength(2)
            for (const box of boxes) expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44)
            expect(await spillingComposerChips(page)).toEqual([])
            expect(await bar.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
          }
          await bar.locator('.composer-more-btn').click()
          const menu = page.getByRole('menu')
          await expect(menu.getByRole('menuitem', { name: /Model/ })).toBeVisible()
          await expect(menu.getByRole('menuitem', { name: /Loop/ })).toBeVisible()
          await expect(menu.locator('.composer-option-status')).toContainText('Running work')
          await expect(menu.locator('.composer-option-status')).toContainText('2 agents')
          await page.keyboard.press('Escape')
          await resizeChat(page, page.locator('.chat-panel'), phone, 360)
          await settled(page.locator('.chat-panel'))
        }
        await activity.press('Enter')
        await expect(activity).toHaveAttribute('aria-expanded', 'true')
        await page.keyboard.press('Escape')
        await expect(activity).toBeFocused()
      }
      // The desktop viewport is wide, but the pin leaves a ~390px composer.
      if (!touch) {
        const width = await bar.evaluate(el => el.clientWidth)
        expect(width).toBeGreaterThan(320)
        expect(width).toBeLessThan(400)
      }
      expect(await bar.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
      expect(await spillingComposerChips(page)).toEqual([])
      await expect(bar.locator('.composer-kbd')).toBeHidden()
      await expect(bar.locator('.chat-loop-chip__label--short')).toBeVisible({ visible: !touch })
      for (const button of await bar.locator('button:visible').all()) {
        await expect(button).toBeInViewport({ ratio: 1 })
        await button.click({ trial: true })
      }
      await bar.locator('.composer-model button').first().click()
      await expect(page.locator('.model-selector')).toBeVisible()
      await page.keyboard.press('Escape')
      await bar.getByRole('button', { name: 'Send message' }).click()
      await expect(page.locator(COMPOSER)).toHaveValue('')
    })
  })
}

test.describe('short touch viewport', () => {
  test.use({ viewport: { width: 844, height: 390 }, isMobile: true, hasTouch: true })

  test('the chat header offers the conversation actions on a phone', async ({ page }, info) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.emulateMedia({ colorScheme: 'dark' })
    await isolate(page, `chat-header-actions-${info.project.name}-${info.workerIndex}`)
    await boot(page, '/chat/alpha-chat-1', COMPOSER)
    const more = page.getByRole('button', { name: /More chat actions/ })
    await more.tap()
    const menu = page.getByRole('menu').filter({ has: page.getByRole('menuitem', { name: 'Chat details' }) })
    for (const name of ['Copy chat ID', 'Rename', 'Move to...', 'Schedule literal rerun…', 'Mark unread', 'Archive', 'Delete']) {
      await expect(menu.getByRole('menuitem', { name, exact: true })).toBeVisible()
    }
    await page.screenshot({ path: info.outputPath('chat-header-actions.png') })
    await menu.getByRole('menuitem', { name: 'Move to...' }).tap()
    const move = page.getByRole('menu', { name: 'Move to...' })
    await expect(move.getByRole('menuitem', { name: /^alpha-notes/ })).toBeInViewport({ ratio: 1 })
    await expect(move.getByRole('menuitem', { name: /beta-notes|General|Memory/ })).toHaveCount(0)
    await move.getByRole('menuitem', { name: 'Back', exact: true }).tap()
    await expect(menu.getByRole('menuitem', { name: 'Move to...' })).toBeFocused()
    await menu.getByRole('menuitem', { name: 'Delete', exact: true }).tap()
    const confirm = page.getByRole('dialog', { name: 'Delete chat' })
    await expect(confirm).toBeVisible()
    await confirm.getByRole('button', { name: 'Cancel' }).tap()
    await more.tap()
    await menu.getByRole('menuitem', { name: 'Rename', exact: true }).tap()
    await expect(page.locator('.title-input')).toBeFocused()
  })

  test('a two-line draft stays inside the composer above the keyboard and restart card', async ({ page }, info) => {
    // Keep portrait orientation when shrinking the viewport so WebKit does
    // not mistake the emulated keyboard for a rotation.
    await page.setViewportSize({ width: 280, height: 844 })
    await page.emulateMedia({ colorScheme: 'dark' })
    await isolate(page, `composer-restart-${info.project.name}-${info.workerIndex}`)
    await boot(page, '/chat/alpha-chat-1', COMPOSER)
    const response = await page.request.post('/__fixture__/chat-action', { data: {
      chat_id: 'alpha-chat-1',
      kind: 'restart',
      params: { reason: 'update', note: 'An update is on disk. Apply the update when the active evaluation can be interrupted.' },
    } })
    expect(response.ok()).toBe(true)
    await expect(page.locator('.needs-you-card')).toBeVisible()
    const draft = page.locator(COMPOSER)
    await draft.focus()
    await page.setViewportSize({ width: 280, height: 285 })
    await expect(page.locator('html')).toHaveClass(/keyboard-open/)
    await draft.fill('OK\nAll')
    const send = page.getByRole('button', { name: 'Send message' })
    await expect(send).toBeInViewport({ ratio: 1 })
    expect(await draft.evaluate(el => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1)
    await expect(draft).toBeFocused()
    await page.screenshot({ path: info.outputPath('composer-restart.png') })
  })

  test('Home returns to its compact height after clearing a draft in a narrow layout', async ({ page }, info) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await isolate(page, `home-composer-height-${info.project.name}-${info.workerIndex}`)
    const prompt = page.getByRole('textbox', { name: 'Ask Ciao to do something' })
    await boot(page, '/', '#home-intake-prompt')
    const height = () => prompt.evaluate(input => input.getBoundingClientRect().height)
    const compact = await height()
    await prompt.fill('A draft with enough lines to grow\n'.repeat(12))
    expect(await height()).toBeGreaterThan(compact)

    // Simulate a transient width where WebKit wraps the placeholder into many
    // lines. Widening again must not leave the empty field at its draft height.
    const narrow = await page.addStyleTag({ content: '#home-intake-prompt { width: 40px; }' })
    await prompt.fill('')
    await narrow.evaluate(style => { style.parentNode?.removeChild(style) })
    await page.locator('.home-intake-form').screenshot({ path: info.outputPath('home-composer-cleared.png') })
    expect(await height()).toBe(compact)
  })

  test('a growing draft with an image keeps Send above the phone keyboard', async ({ page }, info) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await isolate(page, `composer-keyboard-${info.project.name}-${info.workerIndex}`)
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')
    await page.route('**/api/chats/beta-chat-1/images', route => route.fulfill({ json: [{ ref: 'img_draft' }] }))
    await page.route('**/api/images/img_draft', route => route.fulfill({ contentType: 'image/png', body: png }))
    await boot(page, '/chat/beta-chat-1', COMPOSER)
    await attachComposerFile(page, { name: 'example.png', mimeType: 'image/png', buffer: png })
    const draft = page.locator(COMPOSER)
    await expect(draft).toHaveValue('[Image 1] ')
    await draft.focus()
    await page.setViewportSize({ width: 390, height: 405 })
    await expect(page.locator('html')).toHaveClass(/keyboard-open/)
    await draft.fill('[Image 1] ' + 'Please keep this draft and its attachment together. '.repeat(16))
    const send = page.getByRole('button', { name: 'Send message' })
    await expect(send).toBeInViewport({ ratio: 1 })
    await expect(page.locator('.image-ref-chip')).toBeInViewport({ ratio: 1 })
    await expect(draft).toBeFocused()
    await page.screenshot({ path: info.outputPath('composer-keyboard.png') })
  })

  test('a live question folds the composer and leaves its primary action tappable', async ({ page }, info) => {
    await isolate(page, `composer-fold-${info.project.name}-${info.workerIndex}`)
    let stopSent = false
    page.on('websocket', socket => {
      if (!socket.url().endsWith('/ws/chat/alpha-chat-1')) return
      socket.on('framesent', ({ payload }) => {
        if (payload === JSON.stringify({ type: 'stop' })) stopSent = true
      })
    })
    await boot(page, '/chat/alpha-chat-1', COMPOSER)
    const bar = page.getByRole('group', { name: 'Message composer' })
    await bar.locator('.composer-chip').tap()
    await expect(page.locator('.model-selector')).toBeVisible()

    const response = await page.request.post('/__fixture__/chat-frame', { data: {
      chat_id: 'alpha-chat-1',
      frames: [...toolCall('AskUserQuestion', JSON.stringify({
          questions: [{
            id: 'rollout',
            question: 'Which rollout should we choose?',
            options: [{ label: 'Staged' }, { label: 'All at once' }],
          }],
        }), undefined, { request_id: 'folded-composer-question', session_id: 'folded-composer-session' })],
    } })
    expect(response.ok()).toBe(true)
    await expect(page.locator('.question-form-card')).toBeVisible()
    await expect(page.locator('.model-selector')).toHaveCount(0)
    await expect(bar.locator('.composer-chip')).toBeHidden()
    await expect(bar.locator('.image-btn')).toBeHidden()

    const stop = bar.getByRole('button', { name: 'Stop generation' })
    await expect(stop).toBeInViewport({ ratio: 1 })
    await page.locator('.composer-surface--question').screenshot({ path: info.outputPath('composer-folded.png') })
    await stop.tap()
    await expect.poll(() => stopSent).toBe(true)

    const draft = page.locator(COMPOSER)
    await draft.fill('Follow up on the rollout')
    const queue = bar.getByRole('button', { name: 'Queue message' })
    await expect(queue).toBeInViewport({ ratio: 1 })
    await queue.tap()
    // The native question still owns the turn; a reachable button shows why it cannot send.
    await expect(page.getByText('Answer the open question first', { exact: true })).toBeVisible()
    await expect(draft).toHaveValue('Follow up on the rollout')
  })
})
