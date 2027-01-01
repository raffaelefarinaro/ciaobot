import { expect, test, type Locator, type Page } from '@playwright/test'
import { COMPOSER, activeWorkspaceButton, boot, isolate, openChatDetails, settled, TOUCH_FLOOR } from '../support/app'

/**
 * The browser terminal's pane, in a real browser.
 *
 * jsdom cannot answer most of what this pane does: it has no xterm, no
 * layout engine, no font metrics and no focus. A keystroke has to land on
 * the terminal's own hidden textarea, the shell's output has to be drawn by
 * a real renderer, and a resize has to be measured against real cells.
 *
 * The journey is the one a person takes: open the terminal from a chat,
 * start a shell, type at it, see the answer, resize the window, hide the
 * terminal and open it again — and find the shell still there.
 */
const CHAT_PATH = '/chat/alpha-chat-1'
/**
 * A chat whose project has no linked repository — the fixture's notes project.
 * The terminal is not a repository feature, so this chat has one too.
 */
const NO_REPO_CHAT_PATH = '/chat/alpha-chat-2'
const OUTPUT = 'ciao-terminal'

/** The window the slot's tile is drawn in: its chrome, measured. */
interface TileChrome {
  margin: string
  radius: string
  border: string
  background: string
  /** The shadow as a value, not as a yes: a frame of the terminal's own
   *  would be a different shadow, and a boolean would call it equal. */
  shadow: string
}

/** The computed chrome of the slot's tile. */
async function readTileChrome(tile: Locator): Promise<TileChrome> {
  return tile.evaluate(el => {
    const style = getComputedStyle(el)
    return {
      margin: style.margin,
      radius: style.borderRadius,
      border: style.borderTopWidth,
      background: style.backgroundColor,
      shadow: style.boxShadow,
    }
  })
}

/** What a design token resolves to on screen, so a tile can be compared to it. */
async function readTokenBackground(page: Page, token: string): Promise<string> {
  return page.evaluate((name) => {
    const probe = document.createElement('div')
    probe.style.background = `var(${name})`
    document.body.appendChild(probe)
    const value = getComputedStyle(probe).backgroundColor
    probe.remove()
    return value
  }, token)
}

/** Drag the slot's divider to an absolute x, the way a person drags it. */
async function dragDivider(page: Page, divider: Locator, toX: number): Promise<void> {
  const box = (await divider.boundingBox())!
  const y = box.y + box.height / 2
  await page.mouse.move(box.x + box.width / 2, y)
  await page.mouse.down()
  await page.mouse.move(toX, y, { steps: 8 })
  await page.mouse.up()
}

test.use({ viewport: { width: 1440, height: 900 } })

test.beforeEach(async ({ page }, testInfo) => {
  await isolate(page, `terminal-pane-${testInfo.workerIndex}`)
})

for (const kind of ['local', 'global'] as const) {
  for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }]) {
    test(`workspace capacity screenshots ${kind} ${viewport.width}`, async ({ page }, testInfo) => {
      await page.setViewportSize(viewport)
      let posts = 0
      let release!: () => void
      const gate = new Promise<void>(resolve => { release = resolve })
      await page.route('**/api/terminal/status', async route => {
        await gate
        await route.fulfill({ json: {
          available: true, reason: '', platform: 'fixture', host: 'fixture.local',
          unlock_expires_in: 900, detached_ttl_seconds: 900,
        } })
      })
      await page.route('**/api/terminal/unlock', route => route.fulfill({ json: { ok: true, expires_in: 900 } }))
      await page.route('**/api/terminal/sessions**', route => {
        if (route.request().method() === 'POST') {
          posts += 1
          return route.fulfill({ status: 409, json: { ok: false, reason: 'capacity', error: 'capacity' } })
        }
        const sessions = kind === 'local' ? Array.from({ length: 4 }, (_, i) => ({
          session_id: `s${i}`, folder: `/workspace/shell-${i}`, cols: 80, rows: 24,
          seq: 0, attached: false, exited: true, exit_code: 0,
        })) : []
        return route.fulfill({ json: { sessions, locations: [{ location: 'workspace', folder: '/workspace' }] } })
      })
      await page.goto('/__fixture__/harness/index.html?workspace-terminal=1')
      await expect(page.getByRole('heading', { name: 'Providers', exact: true })).toBeVisible()
      await page.getByRole('button', { name: 'Open workspace terminal' }).click()
      const pane = page.locator('.terminal-pane')
      try {
        await expect(pane.locator('.tp-loading')).toBeVisible()
        await expect(pane.locator('.tp-new, .tp-session-end, .tp-keys')).toHaveCount(0)
      } finally {
        release()
      }
      await expect(pane.locator('.tp-loading')).toBeHidden()
      await expect(pane.getByRole('alert')).toHaveText(kind === 'local'
        ? 'All four terminal slots are occupied. End a session in this workspace, then try again.'
        : 'All four terminal slots are occupied. End a terminal session in its chat, project, or workspace, then try again.')
      await expect(pane.getByRole('button', { name: 'Close' })).toBeFocused()
      if (kind === 'local') await expect(pane.getByRole('tab')).toHaveCount(4)
      expect(posts).toBe(kind === 'local' ? 0 : 1)
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true)
      await page.screenshot({ path: testInfo.outputPath(`workspace-${kind}-${viewport.width}.png`), animations: 'disabled' })
      await page.keyboard.press('Tab')
      if (kind === 'local') {
        await expect(pane.getByRole('tab').first()).toBeFocused()
        await expect(pane.locator('.tp-session-end')).toHaveCount(0)
      } else {
        await expect(pane.getByRole('button', { name: 'New terminal session' })).toBeFocused()
      }
      await page.evaluate(() => { document.body.style.zoom = '1.5' })
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true)
    })
  }
}

test('workspace lazy pane does not steal focus moved during its download', async ({ page }) => {
  let release!: () => void
  let requested!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const chunkRequested = new Promise<void>(resolve => { requested = resolve })
  await page.route('**/TerminalPane-*.js', async route => {
    requested()
    await gate
    await route.continue()
  })
  await page.route('**/api/terminal/status', route => route.fulfill({ json: {
    available: true, reason: '', platform: 'fixture', host: 'fixture.local',
    unlock_expires_in: 900, detached_ttl_seconds: 900,
  } }))
  await page.route('**/api/terminal/sessions**', route => route.fulfill({ json: {
    sessions: Array.from({ length: 4 }, (_, i) => ({
      session_id: `s${i}`, folder: `/workspace/shell-${i}`, cols: 80, rows: 24,
      seq: 0, attached: false, exited: true, exit_code: 0,
    })),
  } }))
  await page.goto('/__fixture__/harness/index.html?workspace-terminal=1')
  const verify = page.getByRole('button', { name: 'Verify', exact: true })
  await expect(verify).toBeVisible()
  await page.getByRole('button', { name: 'Open workspace terminal' }).click()
  await chunkRequested
  await verify.focus()
  release()
  await expect(page.locator('.terminal-pane')).toBeVisible()
  await expect(verify).toBeFocused()
})

test('the terminal opens from a chat, takes a command, and keeps its session when closed', async ({ page }, testInfo) => {
  await boot(page, CHAT_PATH, COMPOSER)

  // The chat's own Terminal section is the way into the browser terminal: it
  // is outside the repository's, so a chat without one has it as well.
  const open = page.locator('.chat-rail-terminal').getByRole('button', { name: 'Open terminal' })
  await expect(open).toBeVisible()
  await open.click()

  const pane = page.locator('.terminal-pane')
  await expect(pane).toBeVisible()
  await expect(pane.locator('.tp-status')).toContainText('fixture.local')

  // No shell was running, so opening the terminal started one.
  await expect(pane.getByRole('tab')).toHaveCount(1)

  // The shell answers.
  const surface = pane.locator('.tp-surface')
  // The keystrokes only reach the shell once the session is live: xterm's
  // own field is read-only until the pane enables the input, so that is the
  // signal to wait for rather than a fixed delay.
  const field = pane.locator('.tp-surface textarea')
  await expect(field).toBeEditable()
  await expect(pane.locator('.tp-warning')).toBeHidden()
  await pane.locator('.tp-help').click()
  await expect(pane.locator('.tp-warning')).toBeVisible()
  await expect(pane.locator('.tp-warning')).toContainText('not a sandbox')
  await expect(pane.locator('.tp-hint')).toBeVisible()
  await pane.locator('.tp-help').click()
  await expect(pane.locator('.tp-warning')).toBeHidden()
  await surface.click()
  await page.keyboard.type(`echo ${OUTPUT}`)
  await page.keyboard.press('Enter')
  await expect(surface).toContainText(OUTPUT)
  await page.screenshot({ path: testInfo.outputPath('terminal.png'), animations: 'disabled' })

  // The keyboard belongs to the shell while it has the focus: a digit does
  // not switch the workspace, and Escape does not close the chat.
  await page.keyboard.press('2')
  await expect(activeWorkspaceButton(page)).toContainText('Alpha')
  await page.keyboard.press('Escape')
  await expect(page.locator(COMPOSER)).toBeVisible()
  await expect(page).toHaveURL(new RegExp(CHAT_PATH))

  // The documented way out: Shift+Tab hands the keyboard to the panel's own
  // controls, and the shell never sees the key.
  await page.keyboard.press('Shift+Tab')
  await expect(pane.getByRole('button', { name: 'Close' })).toBeFocused()

  // Closing detaches; it never ends. The shell keeps running on the engine.
  await pane.getByRole('button', { name: 'Close' }).click()
  await expect(pane).toBeHidden()
  // The slot goes back to the chat: no divider, and no tile beside it.
  await expect(page.locator('.chat-split-resizer')).toHaveCount(0)
  await expect(page.locator('.chat-split')).toHaveCount(0)
  await expect(page.locator('.chat-split-side')).toBeHidden()
  const sessions = await page.evaluate(async () => {
    const res = await fetch('/__fixture__/terminal')
    return (await res.json()).sessions.length
  })
  expect(sessions).toBe(1)

  // Opening it again finds the same shell, with what it printed still on
  // the screen.
  await open.click()
  await expect(pane).toBeVisible()
  await expect(pane.getByRole('tab')).toHaveCount(1)
  await expect(pane.locator('.tp-surface')).toContainText(OUTPUT)

  // A resize is measured against real cells and told to the engine.
  const readSession = async () => page.evaluate(async () => {
    const res = await fetch('/__fixture__/terminal')
    return (await res.json()).sessions[0] as { cols: number; rows: number }
  })
  const before = await readSession()
  await page.setViewportSize({ width: 1000, height: 700 })
  await expect.poll(async () => (await readSession()).cols).not.toBe(before.cols)
})

test('the terminal is the pinned file tile, with the same divider', async ({ page }) => {
  // 1280×900 with the sidebar open leaves the pane 940px: room for a chat
  // column and the tile, so the tile is the shape the terminal takes.
  await page.setViewportSize({ width: 1280, height: 900 })
  await boot(page, CHAT_PATH, COMPOSER)

  // At this width the chat details are a drawer, so the terminal's way in
  // is one click deeper.
  await page.locator('.work-inspector-trigger').click()
  const details = page.locator('#chat-work-rail')
  await expect(details).toBeVisible()
  await details.locator('.chat-rail-terminal').getByRole('button', { name: 'Open terminal' }).click()

  const pane = page.locator('.terminal-pane')
  await expect(pane).toBeVisible()
  // The terminal is in the slot: the same window the pinned file uses.
  await expect(pane).toHaveClass(/terminal-pane--tile/)

  // And the tile is that window: the same inset, radius and border the
  // file panel's tile has.
  const tile = page.locator('.chat-split-side')
  const chrome = await readTileChrome(tile)
  expect(chrome.margin).toBe('16px 16px 16px 0px')
  // The radius is the shared --radius-lg token.
  expect(chrome.radius).toBe('14px')
  expect(chrome.border).toBe('1px')
  // The tile carries the shadow — the window's own.
  expect(chrome.shadow).not.toBe('none')
  // And the tone is the tile's own --bg2, not a frame of the terminal's.
  expect(chrome.background).toBe(await readTokenBackground(page, '--bg2'))
  // The terminal inside it draws no shadow of its own: the window it sits
  // in already has one, and a second would be a frame of its own.
  expect(await pane.evaluate(el => getComputedStyle(el).boxShadow)).toBe('none')

  // The tile slides in (chat-tile-in); boxes read on different frames of it
  // disagree by up to the slide's 12px, so measure once it has settled.
  await settled(tile)
  // Close sits top right of the header, beside the title, as the pinned
  // file tile's does — not on a row of its own under it.
  const headBox = (await pane.locator('.tp-head').boundingBox())!
  const titleBox = (await pane.locator('.tp-title').boundingBox())!
  const closeBox = (await pane.locator('.tp-close').boundingBox())!
  expect(closeBox.x).toBeGreaterThan(titleBox.x + titleBox.width)
  expect(headBox.x + headBox.width - (closeBox.x + closeBox.width)).toBeLessThanOrEqual(16)
  expect(closeBox.y).toBeLessThan(titleBox.y + titleBox.height)
  await pane.locator('.tp-head').screenshot({ path: test.info().outputPath('terminal-head.png') })

  // The divider between the chat and the tile, and it is a separator.
  const divider = page.locator('.chat-split-resizer')
  await expect(divider).toBeVisible()
  expect(await divider.getAttribute('role')).toBe('separator')
  expect(await divider.getAttribute('aria-orientation')).toBe('vertical')

  // The tile stands to the right of the chat, and it is a window of its own.
  const column = page.locator('.chat-main > .chat-body')
  const columnBox = (await column.boundingBox())!
  const paneBox = (await pane.boundingBox())!
  const mainBox = (await page.locator('.chat-main').boundingBox())!
  expect(paneBox.x).toBeGreaterThanOrEqual(columnBox.x + columnBox.width - 1)
  expect(paneBox.height).toBeLessThan(mainBox.height)
  // The chat keeps a column worth reading.
  expect(columnBox.width).toBeGreaterThanOrEqual(360)

  // The divider drags: the chat gives up the room and the tile takes it.
  const dividerBox = (await divider.boundingBox())!
  await dragDivider(page, divider, dividerBox.x - 100)
  await settled(page.locator('.chat-main'))

  const columnAfter = (await column.boundingBox())!
  const paneAfter = (await pane.boundingBox())!
  expect(columnAfter.width).toBeLessThan(columnBox.width - 50)
  expect(paneAfter.width).toBeGreaterThan(paneBox.width + 50)
  // And the chat never goes below the floor the drag holds it to.
  expect(columnAfter.width).toBeGreaterThanOrEqual(360)

  // Dragged as far left as it goes, the chat column stops at its 360px
  // floor: the divider cannot squeeze the conversation to a sliver.
  await dragDivider(page, divider, 120)
  await settled(page.locator('.chat-main'))
  const columnLeft = (await column.boundingBox())!
  await expect(pane.locator('.tp-surface textarea')).toBeEditable()
  expect((await pane.boundingBox())!.width).toBeGreaterThan(540)
  await expect(pane.locator('.tp-keys')).toBeHidden()
  expect(columnLeft.width).toBeGreaterThanOrEqual(360)
  expect(columnLeft.width).toBeLessThanOrEqual(362)
  // And the drag stopped there: the remembered ratio is that split.
  const leftRatio = await page.evaluate(() => Number(localStorage.getItem('ciao:chat-split-ratio')))
  expect(leftRatio * mainBox.width).toBeCloseTo(columnLeft.width, 0)

  // Dragged as far right as it goes, the terminal tile stops at its 320px floor.
  await dragDivider(page, divider, 2000)
  await settled(page.locator('.chat-main'))
  const tileBox = (await tile.boundingBox())!
  expect(tileBox.width).toBeGreaterThanOrEqual(320)
  expect(tileBox.width).toBeLessThanOrEqual(322)
  await expect(pane.getByRole('toolbar', { name: 'Terminal keys' })).toBeVisible()
  // And it is inside the pane: the floor is a floor, not a clipping.
  expect(tileBox.x + tileBox.width).toBeLessThanOrEqual(mainBox.x + mainBox.width)
  // The drag stopped at that split and wrote it down: the remembered ratio
  // and the split on screen are the same one.
  const columnRight = (await column.boundingBox())!
  const ratio = await page.evaluate(() => Number(localStorage.getItem('ciao:chat-split-ratio')))
  expect(ratio * mainBox.width).toBeCloseTo(columnRight.width, 0)

  // The terminal's tile is the pinned file's tile: the same window, with the
  // same chrome, so a frame of the terminal's own cannot slip in.
  await pane.getByRole('button', { name: 'Close' }).click()
  await expect(pane).toBeHidden()
  await boot(page, '/chat/beta-chat-1', COMPOSER)
  const fileTile = page.locator('.chat-split-side')
  await expect(fileTile).toBeVisible()
  const fileChrome = await readTileChrome(fileTile)
  expect(fileChrome.radius).toBe(chrome.radius)
  expect(fileChrome.margin).toBe(chrome.margin)
  expect(fileChrome.border).toBe(chrome.border)
  // The shadow as a value: a shadow of the terminal's own would be a
  // different one, and a yes/no would call it the same.
  expect(fileChrome.shadow).toBe(chrome.shadow)
  expect(fileChrome.background).toBe(chrome.background)
})

test('a pane too narrow for both columns gets the drawer, not a squeezed chat', async ({ page }) => {
  // 900×800 with the sidebar open leaves the pane 560px: too narrow for a
  // chat column and the terminal tile's 320px floor side by side.
  await page.setViewportSize({ width: 900, height: 800 })
  await boot(page, CHAT_PATH, COMPOSER)
  await page.locator('.work-inspector-trigger').click()
  const details = page.locator('#chat-work-rail')
  await expect(details).toBeVisible()
  await details.locator('.chat-rail-terminal').getByRole('button', { name: 'Open terminal' }).click()

  const pane = page.locator('.terminal-pane')
  await expect(pane).toBeVisible()
  // The drawer, not a tile in a pane that cannot hold it.
  await expect(pane).toHaveClass(/terminal-pane--drawer/)

  const main = page.locator('.chat-main')
  const column = page.locator('.chat-main > .chat-body')
  const mainBox = (await main.boundingBox())!
  const paneBox = (await pane.boundingBox())!
  const columnBox = (await column.boundingBox())!

  // The drawer covers exactly the pane it is in — its containing block — and
  // not the window: a drawer the size of the viewport would reach over the
  // sidebar too.
  expect(Math.abs(paneBox.x - mainBox.x)).toBeLessThanOrEqual(1)
  expect(Math.abs(paneBox.y - mainBox.y)).toBeLessThanOrEqual(1)
  expect(Math.abs(paneBox.width - mainBox.width)).toBeLessThanOrEqual(1)
  expect(Math.abs(paneBox.height - mainBox.height)).toBeLessThanOrEqual(1)
  // The chat keeps the width it had: the drawer is over the chat, not beside
  // it, so nothing is taken from the conversation.
  expect(columnBox.width).toBeGreaterThanOrEqual(mainBox.width - 1)

  // And hiding the terminal gives the chat back exactly what it had.
  await pane.getByRole('button', { name: 'Close' }).click()
  await expect(pane).toBeHidden()
  const after = (await column.boundingBox())!
  expect(Math.abs(after.width - columnBox.width)).toBeLessThanOrEqual(1)
})

test('a docked terminal hides the pinned file and closing it restores the same viewer', async ({ page }) => {
  // This chat's own file is pinned by the server, so the slot is taken
  // before the terminal is ever asked for.
  await page.setViewportSize({ width: 1280, height: 900 })
  await boot(page, '/chat/beta-chat-1', COMPOSER)

  const tile = page.locator('.chat-split-side')
  await expect(tile).toBeVisible()
  const file = tile.locator('.pinned-file-panel')
  await expect(file).toBeVisible()
  const original = await file.elementHandle()

  await page.locator('.work-inspector-trigger').click()
  const details = page.locator('#chat-work-rail')
  await expect(details).toBeVisible()
  await details.locator('.chat-rail-terminal').getByRole('button', { name: 'Open terminal' }).click()

  const pane = tile.locator('.terminal-pane')
  await expect(pane).toBeVisible()
  await expect(pane).toHaveClass(/terminal-pane--tile/)
  await expect(file).toBeHidden()
  expect(await original.evaluate(el => el.isConnected)).toBe(true)

  await pane.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(pane).toBeHidden()
  await expect(file).toBeVisible()
  expect(await file.evaluate((el, before) => el === before, original)).toBe(true)
})

test('a chat with no repository opens the terminal too', async ({ page }) => {
  // The engine is asked about this chat's own sessions, so the requests are
  // watched rather than the answer's shape.
  const scopeQueries: string[] = []
  page.on('request', request => {
    const url = new URL(request.url())
    if (url.pathname === '/api/terminal/sessions') scopeQueries.push(url.search)
  })

  await boot(page, NO_REPO_CHAT_PATH, COMPOSER)

  // The chat's project has no linked folder, so there is no Repository
  // section — and the terminal has a section of its own.
  await expect(page.locator('.chat-repo-section')).toHaveCount(0)
  const section = page.locator('.chat-rail-terminal')
  await expect(section).toBeVisible()
  const open = section.getByRole('button', { name: 'Open terminal' })
  await expect(open).toBeVisible()
  await open.click()

  const pane = page.locator('.terminal-pane')
  await expect(pane).toBeVisible()
  // The pane is scoped to this chat, not to another one.
  await expect.poll(() => scopeQueries.join(' ')).toContain('chat_id=alpha-chat-2')

  // A shell starts here like any other: opening the panel starts one.
  await expect(pane.getByRole('tab')).toHaveCount(1)
})

test('the terminal belongs to the chat: it hides on a switch and comes back with its shell', async ({ page }) => {
  await boot(page, NO_REPO_CHAT_PATH, COMPOSER)
  // The fixture's shells outlive a spec within one worker, and opening adopts
  // a shell an earlier spec left for this chat, so the count is taken once the
  // terminal is open: the claim is that coming back starts nothing.
  const countSessions = () => page.evaluate(async () => {
    const res = await fetch('/__fixture__/terminal')
    return (await res.json()).sessions.length as number
  })

  await page.locator('.chat-rail-terminal').getByRole('button', { name: 'Open terminal' }).click()
  const pane = page.locator('.terminal-pane')
  await expect(pane).toBeVisible()
  await expect(pane.getByRole('tab')).toHaveCount(1)
  const surface = pane.locator('.tp-surface')
  await expect(pane.locator('.tp-surface textarea')).toBeEditable()
  await surface.click()
  await page.keyboard.type(`echo ${OUTPUT}`)
  await page.keyboard.press('Enter')
  await expect(surface).toContainText(OUTPUT)
  const open = await countSessions()

  // Another chat: the terminal is hidden and the slot is the chat's again.
  await page.locator('.chat-item', { hasText: 'alpha first conversation' }).click()
  await expect(page).toHaveURL(new RegExp(CHAT_PATH))
  await expect(pane).toBeHidden()
  await expect(page.locator('.chat-split-resizer')).toHaveCount(0)

  // Back: the same shell, no new one, and the keyboard was not taken.
  await page.locator('.chat-item', { hasText: 'alpha second conversation' }).click()
  await expect(page).toHaveURL(new RegExp(NO_REPO_CHAT_PATH))
  await expect(pane).toBeVisible()
  await expect(pane.getByRole('tab')).toHaveCount(1)
  await expect(surface).toContainText(OUTPUT)
  expect(await countSessions()).toBe(open)
  const focusInPane = await page.evaluate(() => !!document.activeElement?.closest('.terminal-pane'))
  expect(focusInPane).toBe(false)

  // Closed there, it stays closed after a round trip.
  await pane.getByRole('button', { name: 'Close' }).click()
  await expect(pane).toBeHidden()
  await page.locator('.chat-item', { hasText: 'alpha first conversation' }).click()
  await expect(page).toHaveURL(new RegExp(CHAT_PATH))
  await page.locator('.chat-item', { hasText: 'alpha second conversation' }).click()
  await expect(page).toHaveURL(new RegExp(NO_REPO_CHAT_PATH))
  await expect(pane).toBeHidden()
})

test('a chat with a linked repository asks where to open the shell', async ({ page }, testInfo) => {
  // A fixture session of its own: the earlier journeys left shells running
  // for this chat, and a running shell is adopted rather than asked about.
  await isolate(page, `terminal-pane-repo-${testInfo.workerIndex}`)
  const linked = await page.request.post('/__fixture__/terminal-repo', { data: { chat_id: 'alpha-chat-1' } })
  expect(linked.ok(), 'the fixture refused the repository').toBe(true)
  await boot(page, CHAT_PATH, COMPOSER)

  await page.locator('.chat-rail-terminal').getByRole('button', { name: 'Open terminal' }).click()
  const pane = page.locator('.terminal-pane')
  await expect(pane).toBeVisible()

  // Nothing starts until the person picks a folder.
  const chooser = pane.getByRole('group', { name: 'Where to open the shell' })
  await expect(chooser).toBeVisible()
  await expect(pane.getByRole('tab')).toHaveCount(0)
  await expect(pane.locator('.tp-session-end')).toHaveCount(0)
  await expect(pane.locator('.tp-keys')).toBeHidden()
  await page.screenshot({ path: testInfo.outputPath('terminal-chooser.png'), animations: 'disabled' })

  await chooser.getByRole('button', { name: /Repository/ }).click()
  await expect(pane.getByRole('tab')).toHaveCount(1)
  await expect(pane.getByRole('tab')).toHaveAttribute('title', /\/synthetic\/repo/)
  await expect(chooser).toBeHidden()

  // A second shell asks again, and can go to the workspace.
  await pane.getByRole('button', { name: 'New terminal session' }).click()
  await chooser.getByRole('button', { name: /Workspace/ }).click()
  await expect(pane.getByRole('tab')).toHaveCount(2)
  await expect(pane.getByRole('tab').nth(1)).toHaveAttribute('title', /\/synthetic\/workspace/)
  const end = pane.locator('.tp-session-end')
  await expect(end).toHaveAccessibleName('End terminal session /synthetic/workspace')
  await end.click()
  await expect(pane.locator('.tp-confirm-end')).toBeVisible()
  await pane.locator('.tp-cancel').click()
  await expect(pane.locator('.tp-confirm-end')).toBeHidden()
  await expect(pane.getByRole('tab')).toHaveCount(2)
  await pane.getByRole('tab').first().click()
  await expect(end).toHaveAccessibleName('End terminal session /synthetic/repo')
  await end.click()
  await pane.locator('.tp-confirm-end').click()
  await expect(pane.getByRole('tab')).toHaveCount(1)
  await expect(pane.getByRole('tab')).toHaveAttribute('title', /\/synthetic\/workspace/)
})

test.describe('on a touch screen wide enough for the tile', () => {
  test.use({ viewport: { width: 1280, height: 900 }, hasTouch: true })

  test('the key row sits under the screen in the tile', async ({ page }) => {
    await isolate(page, 'terminal-pane-touch-tile')
    await boot(page, CHAT_PATH, COMPOSER)
    // A coarse pointer keeps the row available even in a wide tile.
    expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true)

    await page.locator('.work-inspector-trigger').click()
    const details = page.locator('#chat-work-rail')
    await expect(details).toBeVisible()
    await details.locator('.chat-rail-terminal').getByRole('button', { name: 'Open terminal' }).click()

    const pane = page.locator('.terminal-pane')
    await expect(pane).toBeVisible()
    await expect(pane).toHaveClass(/terminal-pane--tile/)

    // A shell starts with the pane, and the row follows the screen.
    const keys = pane.getByRole('toolbar', { name: 'Terminal keys' })
    await expect(keys).toBeVisible()
    await expect(keys.getByRole('button')).toHaveCount(7)
    await expect(keys.getByRole('button', { name: 'More keys' })).toBeVisible()
    await expect(keys.getByRole('button', { name: 'Enter' })).toBeEnabled()

    // The row is under the screen, not beside it or above it. The tile slides
    // in with chat-tile-in, which starts at scale(0.985): a key read before the
    // tile (not just the pane) settles measures 44 * 0.985 = 43.34px (#2391).
    const surface = pane.locator('.tp-surface')
    await settled(page.locator('.chat-split-side'))
    await settled(pane)
    const surfaceBox = (await surface.boundingBox())!
    const rowBox = (await keys.boundingBox())!
    expect(rowBox.y).toBeGreaterThanOrEqual(surfaceBox.y + surfaceBox.height - 0.5)

    // Every key is a 44px target.
    for (let i = 0; i < 7; i += 1) {
      const box = (await keys.getByRole('button').nth(i).boundingBox())!
      expect(box.height, `key ${i} is ${box.height}px tall`).toBeGreaterThanOrEqual(TOUCH_FLOOR)
      expect(box.width, `key ${i} is ${box.width}px wide`).toBeGreaterThanOrEqual(TOUCH_FLOOR)
    }
  })
})

test.describe('on a phone', () => {
  test.use({ viewport: { width: 375, height: 667 }, hasTouch: true, isMobile: true })

  test('the drawer keeps the last row and keys above the home indicator or keyboard', async ({ page }) => {
    await isolate(page, 'terminal-pane-insets')
    await boot(page, CHAT_PATH, COMPOSER)
    await page.addStyleTag({ content: ':root { --safe-top: 47px; --safe-bottom: 34px; }' })
    await openChatDetails(page)
    await page.locator('.chat-rail-terminal').getByRole('button', { name: 'Open terminal' }).click()
    const pane = page.locator('.terminal-pane')
    await expect(pane.locator('.tp-keys')).toBeVisible()
    await expect(pane.locator('.xterm-rows > :last-child')).toBeVisible()
    await pane.locator('.tp-surface').click()
    await page.keyboard.type('echo Ready')
    await page.keyboard.press('Enter')
    await expect(pane.locator('.xterm-rows')).toContainText('Ready')

    for (const height of [667, 350, 260, 667]) {
      // WKWebView can keep reporting the home inset as the visual viewport shrinks.
      await page.evaluate(h => {
        const viewport = window.visualViewport!
        Object.defineProperty(viewport, 'height', { configurable: true, value: h })
        viewport.dispatchEvent(new Event('resize'))
      }, height)
      await expect.poll(() => pane.evaluate((el, short) => {
        const rect = (selector: string) => el.querySelector(selector)!.getBoundingClientRect()
        // When even the PTY's five rows cannot fit, the prompt must still be reachable.
        const host = el.querySelector('.tp-surface')!
        if (short) host.scrollTop = host.scrollHeight
        const last = rect('.xterm-rows > :last-child')
        const surface = rect('.tp-surface')
        const keys = rect('.tp-keys')
        return {
          top: rect('.tp-head').top,
          bottom: keys.bottom,
          fitted: (!short || getComputedStyle(host).overflowY === 'auto')
            && last.top >= surface.top - 1 && last.bottom <= surface.bottom + 1
            && surface.bottom - last.bottom < last.height + 1,
          aboveKeys: surface.bottom <= keys.top,
        }
      }, height === 260)).toEqual({ top: 47, bottom: height === 667 ? 633 : height, fitted: true, aboveKeys: true })
      await page.screenshot({ path: test.info().outputPath(`terminal-phone-${height}.png`) })
    }
    await page.addStyleTag({ content: ':root { --safe-bottom: 0px; }' })
    await expect(pane).toHaveCSS('padding-bottom', '12px')
  })

  test('the terminal is a full-height drawer with 44px controls', async ({ page }) => {
    await isolate(page, 'terminal-pane-phone')
    await boot(page, CHAT_PATH, COMPOSER)

    // On a narrow pane the chat details are a drawer, and the terminal's
    // button lives in it.
    await openChatDetails(page)
    const details = page.locator('#chat-work-rail')
    await expect(details).toBeVisible()
    await details.locator('.chat-rail-terminal').getByRole('button', { name: 'Open terminal' }).click()

    const pane = page.locator('.terminal-pane')
    await expect(pane).toBeVisible()
    // The chat details step aside: the terminal is the whole screen now, and
    // a modal drawer on top of it would be a dead, inert pane.
    await expect(details).toHaveCount(0)
    // The keyboard goes back to the control that opened the drawer — the
    // chat details tab — because the button that was pressed left with it.
    // The terminal takes the keyboard only once it has a screen, which is
    // when a session starts; the desktop journey covers that.
    await expect(page.getByRole('button', { name: /^More chat actions/ })).toBeFocused()
    // A drawer, not a strip: the pane covers the page it is on.
    const box = (await pane.boundingBox())!
    expect(box.height).toBeGreaterThanOrEqual(600)
    expect(box.width).toBeGreaterThanOrEqual(360)

    // A shell is started, and with it the keys a soft keyboard cannot
    // produce appear under the screen. Enter is tapped rather than typed, so
    // the byte provably came from the row.
    const keys = pane.getByRole('toolbar', { name: 'Terminal keys' })
    await expect(keys).toBeVisible()
    await expect(keys.getByRole('button')).toHaveCount(7)
    await keys.getByRole('button', { name: 'More keys' }).click()
    await expect(keys.getByRole('button', { name: 'Control D' })).toBeVisible()
    await keys.getByRole('button', { name: /Back/ }).click()
    const field = pane.locator('.tp-surface textarea')
    await expect(field).toBeEditable()
    await expect(keys.getByRole('button', { name: 'Enter' })).toBeEnabled()
    await pane.locator('.tp-surface').click()
    await page.keyboard.type(`echo ${OUTPUT}-keys`)
    await keys.getByRole('button', { name: 'Enter' }).click()
    await expect(pane.locator('.tp-surface')).toContainText(`${OUTPUT}-keys`)
    // The tap left the keyboard on the shell.
    await expect(field).toBeFocused()
    // A hung command is interruptible from the row: Ctrl+C ends `sleep` and
    // the prompt answers again.
    await page.keyboard.type('sleep 30')
    await keys.getByRole('button', { name: 'Enter' }).click()
    await keys.getByRole('button', { name: 'Control C' }).click()
    await page.keyboard.type(`echo ${OUTPUT}-after`)
    await keys.getByRole('button', { name: 'Enter' }).click()
    await expect(pane.locator('.tp-surface')).toContainText(`${OUTPUT}-after`)

    // Clipboard access prefills a draft. Only the reviewed edit reaches the shell.
    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', {
      value: { readText: async () => 'echo unreviewed' }, configurable: true,
    }))
    await keys.getByRole('button', { name: 'Paste' }).click()
    const paste = pane.getByRole('textbox', { name: 'Paste into the terminal' })
    await expect(paste).toHaveValue('echo unreviewed')
    await expect(paste).toBeEditable()
    await page.screenshot({ path: test.info().outputPath('paste.png') })
    await paste.fill(`echo ${OUTPUT}-pasted`)
    await expect(pane.locator('.tp-surface')).not.toContainText(`${OUTPUT}-pasted`)
    await pane.getByRole('button', { name: 'Insert', exact: true }).click()
    await expect(paste).toHaveCount(0)
    await expect(field).toBeFocused()
    await keys.getByRole('button', { name: 'Enter' }).click()
    await expect(pane.locator('.tp-surface')).toContainText(`${OUTPUT}-pasted`)
    await expect(pane.locator('.tp-surface')).not.toContainText('unreviewed')

    // Without clipboard permission, manual entry and cancellation still work.
    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true }))
    await keys.getByRole('button', { name: 'Paste' }).click()
    await expect(paste).toHaveValue('')
    await expect(pane.locator('.tp-insert')).toBeDisabled()
    await paste.fill('echo cancelled')
    await pane.locator('.tp-paste-cancel').click()
    await expect(paste).toHaveCount(0)
    await expect(pane.locator('.tp-surface')).not.toContainText('cancelled')

    // Every control in it is a 44px target, the key row included.
    const controls = pane.locator('button:visible')
    const count = await controls.count()
    expect(count).toBeGreaterThan(0)
    for (let i = 0; i < count; i += 1) {
      const size = (await controls.nth(i).boundingBox())!
      expect(size.height, `control ${i} is ${size.height}px tall`).toBeGreaterThanOrEqual(TOUCH_FLOOR)
      expect(size.width, `control ${i} is ${size.width}px wide`).toBeGreaterThanOrEqual(TOUCH_FLOOR)
    }
  })
})
