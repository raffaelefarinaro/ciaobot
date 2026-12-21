import { toolCall } from '../../src/test/agUiFixtures'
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

for (const phone of [false, true]) {
  test.describe(phone ? 'phone with dictation' : 'desktop with pinned file', () => {
    test.use({ viewport: { width: phone ? 320 : 1246, height: 800 }, isMobile: phone, hasTouch: phone })

    test('a loop and background work leave the model and Send usable', async ({ page }, info) => {
      await isolate(page, `loop-${info.project.name}-${info.workerIndex}`)
      if (phone) await page.addInitScript(() => {
        Object.assign(window, { webkit: { messageHandlers: { ciaoVoice: { postMessage() {} } } } })
      })
      await page.route('**/api/schedules*', route => route.fulfill({ json: [{
        schedule_id: 'review', title: 'Review', enabled: true, frequency: 'interval',
        owner_chat_id: 'beta-chat-1', web_chat_id: 'beta-chat-1', interval_minutes: 15,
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
      if (phone) await expect(bar.locator('.dictate')).toBeVisible()
      await page.evaluate(() => document.fonts.ready.then(() => undefined))
      // The desktop viewport is wide, but the pin leaves a ~390px composer.
      if (!phone) {
        const width = await bar.evaluate(el => el.clientWidth)
        expect(width).toBeGreaterThan(320)
        expect(width).toBeLessThan(400)
      }
      expect(await bar.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
      expect(await spillingComposerChips(page)).toEqual([])
      await expect(bar.locator('.composer-kbd')).toBeHidden()
      await expect(bar.locator('.chat-loop-chip__label--short')).toBeVisible()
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
