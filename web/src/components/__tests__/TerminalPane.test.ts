// @vitest-environment jsdom

/**
 * `components/TerminalPane.vue` — the browser terminal's pane.
 *
 * The pane is the part a person touches, so this file is about the parts a
 * person can get wrong: the pane never asks for a password, it obtains the
 * grant itself and lists the shells, opening one gives the session a screen
 * and a connection, closing the pane detaches without stopping the shell,
 * closing a session tab stops only that session,
 * and a takeover refusal is offered as something to do rather than a dead
 * end.
 *
 * The keyboard is the other half. The shell keeps Escape, Tab, the arrows,
 * Ctrl+C and Ctrl+D while it has the focus, and the app's own shortcuts must
 * not fire from inside the terminal — a workspace switch while someone is
 * typing a path is the bug this guards.
 *
 * Everything here is driven by fakes: a fake API, a fake WebSocket and a
 * fake screen. jsdom has no layout and no canvas, so the real xterm cannot
 * run here; the browser spec proves that half.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { flushPromises, mount } from '@vue/test-utils'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import TerminalPane from '../TerminalPane.vue'
import { applyKeyboardSettings } from '../../composables/useKeyboardSettings'
import { useTerminalStore } from '../../stores/terminal'

const apiGet = vi.hoisted(() => vi.fn())
const apiPost = vi.hoisted(() => vi.fn())
const apiDel = vi.hoisted(() => vi.fn())

describe('deferred terminal renderer module', () => {
  afterEach(() => {
    vi.doMock('../../lib/terminalRenderer', () => ({ TerminalRenderer: screen.FakeScreen }))
    vi.resetModules()
    vi.unstubAllGlobals()
    document.body.innerHTML = ''
  })

  it.each([
    ['workspace', 'owned'], ['workspace', 'moved'],
    ['chat', 'owned'], ['chat', 'moved'], ['chat', 'xterm'], ['chat', 'xterm-moved'],
    ['chat', 'xterm-reopen'],
    ['project', 'owned'], ['project', 'moved'],
    ['workspace', 'hidden'], ['chat', 'navigation'], ['project', 'superseded'],
  ] as const)('guards deferred renderer focus for %s (%s)', async (scope, scenario) => {
    vi.resetModules()
    let release!: () => void
    let started!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const loading = new Promise<void>(resolve => { started = resolve })
    let constructed = 0
    const slowXterm = scenario.startsWith('xterm')
    class DeferredScreen {
      private inputMounted = !slowXterm
      readonly ready = slowXterm ? gate.then(() => { this.inputMounted = true }) : Promise.resolve()
      readonly sessionId: string
      private element: HTMLElement
      constructor(options: { sessionId: string; element: HTMLElement }) {
        constructed += 1
        this.sessionId = options.sessionId
        this.element = options.element
      }
      setInputEnabled(): void {}
      write(): Promise<void> { return Promise.resolve() }
      reset(): void {}
      dispose(): void {}
      focus(): void {
        if (!this.inputMounted) return
        this.element.tabIndex = -1
        this.element.focus()
      }
    }
    vi.doMock('../../lib/terminalRenderer', async () => {
      started()
      if (!slowXterm) await gate
      return { TerminalRenderer: DeferredScreen }
    })
    const [{ createPinia: piniaFactory, setActivePinia: activate }, { mount: mountFresh, flushPromises: flushFresh },
      { default: Pane }, { useTerminalStore: terminalStore }] = await Promise.all([
      import('pinia'), import('@vue/test-utils'), import('../TerminalPane.vue'), import('../../stores/terminal'),
    ])
    activate(piniaFactory())
    vi.stubGlobal('WebSocket', FakeSocket)
    apiGet.mockImplementation((path: string) => Promise.resolve(path.endsWith('/status')
      ? statusPayload() : { sessions: [sessionInfo('deferred')] }))
    const opener = document.createElement('button')
    const other = document.createElement('button')
    document.body.append(opener, other)
    const wrapper = mountFresh(Pane, { attachTo: document.body })
    const store = terminalStore()
    let resolveStatus: ((value: unknown) => void) | undefined
    let newerOpen: Promise<void> | undefined
    opener.focus()
    const target = scope === 'workspace' ? { workspace: 'personal' }
      : scope === 'chat' ? { chatId: 'c1' } : { projectId: 'p1' }
    await store.open(target, { fromChatSwitch: scenario === 'navigation' })
    await loading
    await flushFresh()
    expect(document.activeElement).toBe(scenario === 'navigation' ? opener : wrapper.get('.tp-close').element)
    if (slowXterm) expect(constructed).toBe(1)
    if (scenario === 'moved' || scenario === 'xterm-moved') other.focus()
    if (scenario === 'hidden' || scenario === 'xterm-reopen') {
      store.hide()
      await flushFresh()
      expect(document.activeElement).toBe(opener)
      if (scenario === 'xterm-reopen') {
        await store.open(target)
        await flushFresh()
      }
    }
    if (scenario === 'superseded') {
      other.focus()
      apiGet.mockReturnValueOnce(new Promise(resolve => { resolveStatus = resolve }))
      newerOpen = store.open({ workspace: 'other' })
      opener.focus()
    }
    release()
    if (newerOpen) {
      await flushFresh()
      expect(document.activeElement).toBe(opener)
      resolveStatus?.(statusPayload())
      await newerOpen
    }
    await vi.waitFor(() => expect(constructed).toBe(1))
    await flushFresh()
    const expected = scenario === 'owned' || scenario === 'xterm' || scenario === 'xterm-reopen' ? wrapper.get('.tp-surface').element
      : scenario === 'moved' || scenario === 'xterm-moved' ? other : opener
    expect(document.activeElement).toBe(expected)
    wrapper.unmount()
    store.dispose()
  })
})

vi.mock('../../lib/api', () => ({
  api: { get: apiGet, post: apiPost, patch: vi.fn(), del: apiDel },
}))

// ── Fakes ────────────────────────────────────────────────────────────────

/**
 * The screen, stubbed.
 *
 * The real screen is an xterm, and xterm needs a canvas and a layout engine
 * that jsdom does not have. What the pane owes a screen is the contract this
 * file checks: one screen per session, input only while the session is live,
 * a reset when the engine's replay was truncated, and a disposal when the
 * pane gives the screen up.
 */
const screen = vi.hoisted(() => {
  interface Options {
    sessionId: string
    element: HTMLElement
    onInput?: (bytes: Uint8Array) => void
    onResize?: (cols: number, rows: number) => void
  }

  class FakeScreen {
    static instances: FakeScreen[] = []
    // The real screen keeps its session id in a private field, and a private
    // field is not readable through a reactive proxy. The fake does the same,
    // so a pane that wrapped the screen in a deep ref would fail here rather
    // than in a browser.
    readonly #sessionId: string
    #inputEnabled = false
    element: HTMLElement
    disposed = false
    focused = 0
    resets = 0
    // A plain public field, not a private one: the test flips it the way the
    // program on screen flips DECCKM, and the pane must read it from the screen.
    applicationCursorKeys = false
    pasted: string[] = []
    paste(text: string): void { this.pasted.push(text) }
    writes: Uint8Array[] = []
    onInput: ((bytes: Uint8Array) => void) | null
    onResize: ((cols: number, rows: number) => void) | null

    get sessionId(): string { return this.#sessionId }
    get inputEnabled(): boolean { return this.#inputEnabled }

    constructor(options: Options) {
      this.#sessionId = options.sessionId
      this.element = options.element
      this.onInput = options.onInput ?? null
      this.onResize = options.onResize ?? null
      FakeScreen.instances.push(this)
    }

    setInputEnabled(enabled: boolean): void { this.#inputEnabled = enabled }
    write(bytes: Uint8Array): Promise<void> { this.writes.push(bytes); return Promise.resolve() }
    reset(): void { this.resets += 1 }
    resize(): void {}
    focus(): void { this.focused += 1 }
    refreshTheme(): void {}
    dispose(): void { this.disposed = true }

    /** A keystroke, the way the terminal delivers one. */
    type(text: string): void {
      this.onInput?.(new TextEncoder().encode(text))
    }

    /** The size the screen measured, the way the fit addon reports it. */
    measure(cols: number, rows: number): void {
      this.onResize?.(cols, rows)
    }
  }

  return { FakeScreen, instances: FakeScreen.instances }
})

vi.mock('../../lib/terminalRenderer', () => ({ TerminalRenderer: screen.FakeScreen }))

let sockets: FakeSocket[] = []

class FakeSocket {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSING = 2
  static CLOSED = 3

  readyState = FakeSocket.CONNECTING
  bufferedAmount = 0
  sent: string[] = []
  closed = false

  #onopen: (() => void) | null = null
  get onopen() { return this.#onopen }
  set onopen(fn: (() => void) | null) {
    this.#onopen = fn
    if (fn) {
      this.readyState = FakeSocket.OPEN
      fn()
    }
  }

  onmessage: ((event: { data: string }) => void) | null = null
  onclose: ((event: CloseEvent) => void) | null = null
  onerror: (() => void) | null = null

  constructor(public url: string) {
    sockets.push(this)
  }

  send(data: string): void { this.sent.push(data) }

  close(code?: number): void {
    this.closed = true
    this.readyState = FakeSocket.CLOSED
    this.onclose?.({ code } as CloseEvent)
  }

  /** Deliver one server frame. */
  receive(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) })
  }

  frames(): Record<string, unknown>[] {
    return this.sent.map((raw) => JSON.parse(raw) as Record<string, unknown>)
  }

  ofType(type: string): Record<string, unknown>[] {
    return this.frames().filter((frame) => frame.type === type)
  }
}

function statusPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    available: true,
    reason: '',
    platform: 'macos',
    host: 'engine.local',
    unlock_expires_in: 900,
    detached_ttl_seconds: 600,
    ...overrides,
  }
}

function sessionInfo(sessionId: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    session_id: sessionId,
    folder: '/tmp/work',
    cols: 80,
    rows: 24,
    seq: 0,
    attached: false,
    exited: false,
    exit_code: null,
    ...overrides,
  }
}

/** The API the store talks to: a status, a session list, and nothing else. */
function serve(
  sessions: Record<string, unknown>[] = [],
  status: Record<string, unknown> = {},
  locations: Record<string, unknown>[] = [],
) {
  apiGet.mockImplementation((path: string) => {
    if (path === '/api/terminal/status') return Promise.resolve(statusPayload(status))
    if (path.startsWith('/api/terminal/sessions')) return Promise.resolve({ sessions, locations })
    return Promise.resolve({})
  })
}

async function mountPane(props: { inTile?: boolean } = {}) {
  const wrapper = mount(TerminalPane, { props, attachTo: document.body })
  await flushPromises()
  return wrapper
}

/** The width jsdom starts with, so a test that changes it can put it back. */
const DEFAULT_VIEWPORT_WIDTH = window.innerWidth

/**
 * The pane's shape follows the viewport, exactly as the layout's does: a
 * column beside the chat on a wide pane, a full-screen drawer on a phone.
 */
function setViewportWidth(width: number): void {
  Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: width })
  window.dispatchEvent(new Event('resize'))
}

describe('TerminalPane', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    sockets = []
    screen.FakeScreen.instances.length = 0
    apiGet.mockReset()
    apiPost.mockReset()
    apiDel.mockReset()
    apiPost.mockResolvedValue({ session: sessionInfo('s-new') })
    apiDel.mockResolvedValue({ ok: true })
    vi.stubGlobal('WebSocket', FakeSocket)
  })

  afterEach(() => {
    useTerminalStore().dispose()
    document.body.innerHTML = ''
    setViewportWidth(DEFAULT_VIEWPORT_WIDTH)
    vi.unstubAllGlobals()
  })

  it('makes unselected workspace sessions reachable and restores the original opener', async () => {
    serve(Array.from({ length: 4 }, (_, i) => sessionInfo(`s${i}`, { exited: true })))
    const opener = document.createElement('button')
    document.body.appendChild(opener)
    opener.focus()
    const store = useTerminalStore()
    await store.openWorkspaceForSettings('personal')
    const wrapper = await mountPane()
    expect(wrapper.text()).toContain('No shell is open for this workspace yet.')
    expect(wrapper.get('[role="alert"]').text()).toContain('End a session in this workspace')
    const tabs = wrapper.findAll('[role="tab"]')
    expect(tabs.map(tab => tab.attributes('tabindex'))).toEqual(['0', '-1', '-1', '-1'])
    expect(tabs.every(tab => tab.attributes('aria-selected') === 'false')).toBe(true)
    expect(document.activeElement).toBe(wrapper.get('.tp-close').element)
    await wrapper.get('.tp-close').trigger('click')
    await flushPromises()
    expect(document.activeElement).toBe(opener)
    wrapper.unmount()
  })

  it('does not steal focus when it mounts after the user leaves the opener', async () => {
    serve([])
    const opener = document.createElement('button')
    const other = document.createElement('button')
    document.body.append(opener, other)
    opener.focus()
    const store = useTerminalStore()
    await store.open({ workspace: 'personal' })
    other.focus()
    const wrapper = await mountPane()
    expect(document.activeElement).toBe(other)
    wrapper.unmount()
  })

  it('moves focus from its own Close fallback to a later screen, but not from another control', async () => {
    const focus = vi.spyOn(screen.FakeScreen.prototype, 'focus').mockImplementation(function (this: InstanceType<typeof screen.FakeScreen>) {
      this.element.tabIndex = -1
      this.element.focus()
    })
    for (const moveAway of [false, true]) {
      setActivePinia(createPinia())
      serve([])
      const opener = document.createElement('button')
      const other = document.createElement('button')
      document.body.append(opener, other)
      opener.focus()
      const store = useTerminalStore()
      const wrapper = await mountPane()
      await store.open({ workspace: 'personal' })
      await flushPromises()
      expect(document.activeElement).toBe(wrapper.get('.tp-close').element)
      let resolve!: (value: unknown) => void
      apiPost.mockReturnValueOnce(new Promise((done) => { resolve = done }))
      const creating = store.createSession()
      if (moveAway) other.focus()
      resolve({ session: sessionInfo('late') })
      await creating
      await flushPromises()
      await vi.waitFor(() => expect(screen.FakeScreen.instances.length).toBeGreaterThan(0))
      expect(document.activeElement).toBe(moveAway ? other : wrapper.get('.tp-surface').element)
      wrapper.unmount()
      store.dispose()
      opener.remove()
      other.remove()
    }
    focus.mockRestore()
  })

  it('uses the latest opener when a visible pane is opened again', async () => {
    serve([])
    const first = document.createElement('button')
    const second = document.createElement('button')
    document.body.append(first, second)
    first.focus()
    const store = useTerminalStore()
    const wrapper = await mountPane()
    await store.open({ chatId: 'first' })
    await flushPromises()
    second.focus()
    await store.open({ projectId: 'second' })
    await flushPromises()
    expect(document.activeElement).toBe(wrapper.get('.tp-close').element)
    await wrapper.get('.tp-close').trigger('click')
    await flushPromises()
    expect(document.activeElement).toBe(second)
    wrapper.unmount()
  })

  it('does not restore an older opener after a newer open and close in the same tick', async () => {
    serve([])
    const first = document.createElement('button')
    const second = document.createElement('button')
    document.body.append(first, second)
    const store = useTerminalStore()
    const wrapper = await mountPane()
    first.focus()
    const firstFocus = vi.spyOn(first, 'focus')
    const openingFirst = store.open({ workspace: 'first' })
    store.hide()
    second.focus()
    const openingSecond = store.open({ workspace: 'second' })
    store.hide()
    await flushPromises()
    await Promise.all([openingFirst, openingSecond])
    expect(firstFocus).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(second)
    wrapper.unmount()
  })

  it('focuses the newly created screen when the user starts it from the plus button', async () => {
    serve([])
    const focus = vi.spyOn(screen.FakeScreen.prototype, 'focus').mockImplementation(function (this: InstanceType<typeof screen.FakeScreen>) {
      this.element.tabIndex = -1
      this.element.focus()
    })
    const opener = document.createElement('button')
    document.body.append(opener)
    opener.focus()
    const store = useTerminalStore()
    const wrapper = await mountPane()
    await store.open({ workspace: 'personal' })
    await flushPromises()
    const button = wrapper.get('.tp-new')
    ;(button.element as HTMLElement).focus()
    await button.trigger('click')
    await flushPromises()
    await vi.waitFor(() => expect(document.activeElement).toBe(wrapper.get('.tp-surface').element))
    focus.mockRestore()
    wrapper.unmount()
  })

  it('does not steal focus after the user moves away while a plus-button creation is pending', async () => {
    serve([])
    let resolve!: (value: unknown) => void
    apiPost.mockReturnValueOnce(new Promise(done => { resolve = done }))
    const opener = document.createElement('button')
    const other = document.createElement('button')
    document.body.append(opener, other)
    opener.focus()
    const store = useTerminalStore()
    const wrapper = await mountPane()
    await store.open({ workspace: 'personal' })
    await flushPromises()
    const button = wrapper.get('.tp-new')
    ;(button.element as HTMLElement).focus()
    await button.trigger('click')
    other.focus()
    resolve({ session: sessionInfo('late') })
    await vi.waitFor(() => expect(screen.FakeScreen.instances.length).toBeGreaterThan(0))
    expect(document.activeElement).toBe(other)
    wrapper.unmount()
  })

  it('keeps End failures separate from workspace capacity and selects exited tabs only on keyboard action', async () => {
    serve(Array.from({ length: 4 }, (_, i) => sessionInfo(`s${i}`, { exited: true })))
    apiDel.mockRejectedValue(new Error('failure'))
    const store = useTerminalStore()
    const wrapper = await mountPane()
    await store.openWorkspaceForSettings('personal')
    await flushPromises()
    const tabs = wrapper.findAll('[role="tab"]')
    ;(tabs[0].element as HTMLElement).focus()
    expect(store.activeSession).toBeNull()
    await wrapper.findAll('.tp-session-end')[0].trigger('click')
    expect(wrapper.findAll('[role="alert"]')).toHaveLength(2)
    await tabs[0].trigger('keydown', { key: 'ArrowRight' })
    expect(store.activeSession?.session_id).toBe('s1')
    expect(store.capacityError).toBe('')
    expect(sockets).toHaveLength(0)
    wrapper.unmount()
  })

  it('never renders a password field, not even when the terminal is locked', async () => {
    // The engine refuses the grant, so the pane really is locked — the
    // state the old unlock form used to live in.
    serve([], { unlock_expires_in: 0 })
    apiPost.mockRejectedValue(new Error('refused'))
    const store = useTerminalStore()
    const wrapper = await mountPane()
    await store.open({ chatId: 'c1' })
    await flushPromises()

    expect(store.phase).toBe('locked')
    // The locked body says what happened, so an empty pane cannot pass
    // for a locked one.
    expect(wrapper.text()).toContain('The terminal grant could not be obtained.')
    // There is no unlock form any more: the signed-in session is the
    // terminal's trust boundary, so the pane has nothing to ask for.
    expect(wrapper.find('.tp-unlock').exists()).toBe(false)
    expect(wrapper.find('input[type="password"]').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('Terminal password')
    expect(wrapper.text()).not.toContain('Unlock')
    wrapper.unmount()
  })

  it('fills the tile when the layout puts it in the slot', async () => {
    serve([sessionInfo('s1')])
    setViewportWidth(1280)
    const store = useTerminalStore()
    const wrapper = await mountPane({ inTile: true })
    await store.open({ chatId: 'c1' })
    await flushPromises()

    const pane = wrapper.get('.terminal-pane')
    expect(pane.classes()).toContain('terminal-pane--tile')
    expect(pane.classes()).not.toContain('terminal-pane--drawer')
    wrapper.unmount()
  })

  it('is a drawer when the layout did not give it the slot', async () => {
    // A tile in a pane that cannot hold it would squeeze the chat to a
    // sliver, so a pane that has no room gets the drawer instead.
    serve([sessionInfo('s1')])
    setViewportWidth(900)
    const store = useTerminalStore()
    const wrapper = await mountPane({ inTile: false })
    await store.open({ chatId: 'c1' })
    await flushPromises()

    const pane = wrapper.get('.terminal-pane')
    expect(pane.classes()).toContain('terminal-pane--drawer')
    expect(pane.classes()).not.toContain('terminal-pane--tile')
    wrapper.unmount()
  })

  it('is a drawer on a phone-sized pane, however much room it is told it has', async () => {
    // A shell on a phone wants the whole screen, whatever the layout says.
    serve([sessionInfo('s1')])
    setViewportWidth(375)
    const store = useTerminalStore()
    const wrapper = await mountPane({ inTile: true })
    await store.open({ chatId: 'c1' })
    await flushPromises()

    const pane = wrapper.get('.terminal-pane')
    expect(pane.classes()).toContain('terminal-pane--drawer')
    expect(pane.classes()).not.toContain('terminal-pane--tile')
    wrapper.unmount()
  })

  it('is a drawer until the layout says it can have the slot', async () => {
    serve([sessionInfo('s1')])
    setViewportWidth(1280)
    const store = useTerminalStore()
    const wrapper = await mountPane()
    await store.open({ chatId: 'c1' })
    await flushPromises()

    const pane = wrapper.get('.terminal-pane')
    expect(pane.classes()).toContain('terminal-pane--drawer')
    expect(pane.classes()).not.toContain('terminal-pane--tile')
    wrapper.unmount()
  })

  it('obtains the grant itself and lists the sessions', async () => {
    serve([sessionInfo('s1'), sessionInfo('s2', { folder: '/tmp/other', exited: true })], {
      unlock_expires_in: 0,
    })
    apiPost.mockResolvedValue({ ok: true, expires_in: 900 })
    const store = useTerminalStore()
    const wrapper = await mountPane()
    await store.open({ chatId: 'c1' })
    await flushPromises()

    // The pane asks the engine for the grant by itself, with an empty
    // body: there is no password to ask for.
    expect(apiPost).toHaveBeenCalledWith('/api/terminal/unlock')
    expect(store.unlocked).toBe(true)
    expect(store.phase).not.toBe('locked')
    const tabs = wrapper.findAll('[role="tab"]')
    expect(tabs).toHaveLength(2)
    expect(tabs[0].text()).toContain('work')
    expect(tabs[1].text()).toContain('ended')
    expect(wrapper.get('[role="tablist"]').attributes('aria-label')).toBe('Terminal sessions')
    expect(wrapper.find('button[aria-label="New terminal session"]').exists()).toBe(true)
    wrapper.unmount()
  })

  const BOTH_FOLDERS = [
    { location: 'repo', folder: '/src/ciaobot' },
    { location: 'workspace', folder: '/ciao/personal' },
  ]

  it('asks whether to open the shell in the workspace or the repository', async () => {
    serve([], {}, BOTH_FOLDERS)
    const store = useTerminalStore()
    const wrapper = await mountPane()
    await store.open({ chatId: 'c1' }, { ensureSession: true })
    await flushPromises()

    expect(apiPost).not.toHaveBeenCalled()
    const options = wrapper.findAll('.tp-chooser-option')
    expect(options.map((option) => option.text())).toEqual([
      expect.stringContaining('Repository'),
      expect.stringContaining('Workspace'),
    ])
    expect(options[1].text()).toContain('personal')

    await options[1].trigger('click')
    await flushPromises()

    expect(apiPost).toHaveBeenCalledWith('/api/terminal/sessions', { chat_id: 'c1', location: 'workspace' })
    expect(wrapper.find('.tp-chooser').exists()).toBe(false)
    wrapper.unmount()
  })

  it('asks again from the new-session control when a repository is linked', async () => {
    serve([sessionInfo('s1')], {}, BOTH_FOLDERS)
    const store = useTerminalStore()
    const wrapper = await mountPane()
    await store.open({ chatId: 'c1' })
    await flushPromises()
    expect(wrapper.find('.tp-chooser').exists()).toBe(false)

    await wrapper.get('button[aria-label="New terminal session"]').trigger('click')

    expect(apiPost).not.toHaveBeenCalledWith('/api/terminal/sessions', expect.anything())
    expect(wrapper.findAll('.tp-chooser-option')).toHaveLength(2)
    await wrapper.get('.tp-chooser-cancel').trigger('click')
    expect(wrapper.find('.tp-chooser').exists()).toBe(false)
    wrapper.unmount()
  })

  it('opens a screen for the session and connects it', async () => {
    serve([sessionInfo('s1')])
    const store = useTerminalStore()
    const wrapper = await mountPane()
    await store.open({ chatId: 'c1' })
    await flushPromises()

    expect(screen.FakeScreen.instances).toHaveLength(1)
    expect(screen.FakeScreen.instances[0].sessionId).toBe('s1')
    expect(sockets).toHaveLength(1)
    expect(sockets[0].url).toContain('/ws/terminal/s1')
    expect(sockets[0].ofType('attach')).toHaveLength(1)
    wrapper.unmount()
  })

  it('sends a keystroke to the shell and keeps the app out of it', async () => {
    serve([sessionInfo('s1')])
    const store = useTerminalStore()
    const wrapper = await mountPane()
    await store.open({ chatId: 'c1' })
    await flushPromises()

    sockets[0].receive({
      type: 'ready', session_id: 's1', folder: '/tmp/work', cols: 80, rows: 24,
      seq: 0, replay_start: 0, truncated: false,
    })
    await flushPromises()
    expect(store.phase).toBe('live')

    screen.FakeScreen.instances[0].type('ls\n')
    const inputs = sockets[0].ofType('input')
    expect(inputs).toHaveLength(1)
    expect(inputs[0].data).toBe('bHMK')
    wrapper.unmount()
  })

  it('offers on-screen keys once a screen is open, and each sends the bytes a hardware key would', async () => {
    serve([sessionInfo('s1')])
    const store = useTerminalStore()
    const wrapper = await mountPane()
    await store.open({ chatId: 'c1' })
    await flushPromises()
    sockets[0].receive({
      type: 'ready', session_id: 's1', folder: '/tmp/work', cols: 80, rows: 24,
      seq: 0, replay_start: 0, truncated: false,
    })
    await flushPromises()
    expect(store.phase).toBe('live')

    const row = wrapper.get('[role="toolbar"][aria-label="Terminal keys"]')
    const expected: Array<[string, string]> = [
      ['Escape', '\x1b'],
      ['Tab', '\t'],
      ['Control C', '\x03'],
      ['Control D', '\x04'],
      ['Up arrow', '\x1b[A'],
      ['Down arrow', '\x1b[B'],
      ['Left arrow', '\x1b[D'],
      ['Right arrow', '\x1b[C'],
      ['Enter', '\r'],
    ]
    const [paste, ...keys] = row.findAll('button')
    expect(paste.text()).toBe('Paste')
    expect(keys.map((k) => k.attributes('aria-label'))).toEqual(expected.map(([name]) => name))
    for (const [name, bytes] of expected) {
      const key = keys.find((k) => k.attributes('aria-label') === name)!
      expect(key.attributes('disabled')).toBeUndefined()
      await key.trigger('click')
      const inputs = sockets[0].ofType('input')
      expect(inputs.at(-1)?.data, name).toBe(btoa(bytes))
    }
    // The same path a keystroke takes: nine keys, nine input frames.
    expect(sockets[0].ofType('input')).toHaveLength(expected.length)
    wrapper.unmount()
  })

  it('renders no key row without a screen, and disables the keys until the session is live', async () => {
    serve([])
    const store = useTerminalStore()
    const wrapper = await mountPane()
    await store.open({ chatId: 'c1' })
    await flushPromises()
    expect(wrapper.find('.tp-keys').exists()).toBe(false)

    // A session with a screen but no live connection yet: the row is there
    // for the layout, and the keys wait.
    await store.createSession()
    await flushPromises()
    expect(wrapper.find('.tp-keys').exists()).toBe(true)
    expect(store.phase).not.toBe('live')
    const key = wrapper.get('.tp-key')
    expect(key.attributes('disabled')).toBeDefined()
    await key.trigger('click')
    expect(sockets.at(-1)?.ofType('input') ?? []).toHaveLength(0)
    wrapper.unmount()
  })

  it('does not take the focus from the shell when a key is tapped', async () => {
    serve([sessionInfo('s1')])
    const store = useTerminalStore()
    const wrapper = await mountPane()
    await store.open({ chatId: 'c1' })
    await flushPromises()

    const key = wrapper.get('.tp-key').element
    const down = new Event('pointerdown', { bubbles: true, cancelable: true })
    key.dispatchEvent(down)
    expect(down.defaultPrevented).toBe(true)
    const mouseDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
    key.dispatchEvent(mouseDown)
    expect(mouseDown.defaultPrevented).toBe(true)
    wrapper.unmount()
  })

  it('gives the focus back to the screen when a tap left it on a key', async () => {
    serve([sessionInfo('s1')])
    const store = useTerminalStore()
    const wrapper = await mountPane()
    await store.open({ chatId: 'c1' })
    await flushPromises()
    sockets[0].receive({
      type: 'ready', session_id: 's1', folder: '/tmp/work', cols: 80, rows: 24,
      seq: 0, replay_start: 0, truncated: false,
    })
    await flushPromises()
    expect(store.phase).toBe('live')

    const key = wrapper.get('[aria-label="Enter"]').element as HTMLButtonElement
    key.focus()
    const before = screen.FakeScreen.instances.at(-1)!.focused
    key.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }))
    await flushPromises()

    expect(screen.FakeScreen.instances.at(-1)!.focused).toBe(before + 1)
    expect(sockets[0].ofType('input').at(-1)?.data).toBe(btoa('\r'))
    wrapper.unmount()
  })

  it('leaves the focus alone for a keyboard press and for a tap that did not move it', async () => {
    serve([sessionInfo('s1')])
    const store = useTerminalStore()
    const wrapper = await mountPane()
    await store.open({ chatId: 'c1' })
    await flushPromises()
    sockets[0].receive({
      type: 'ready', session_id: 's1', folder: '/tmp/work', cols: 80, rows: 24,
      seq: 0, replay_start: 0, truncated: false,
    })
    await flushPromises()

    const key = wrapper.get('[aria-label="Enter"]').element as HTMLButtonElement
    const fake = () => screen.FakeScreen.instances.at(-1)!

    // (a) Enter or Space on the focused key: detail 0, the focus stays on the key.
    key.focus()
    const beforeKeyboard = fake().focused
    key.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 0 }))
    await flushPromises()
    expect(fake().focused).toBe(beforeKeyboard)
    expect(document.activeElement).toBe(key)

    // (b) A tap that did not move the focus: the screen keeps it.
    ;(document.activeElement as HTMLElement | null)?.blur()
    const beforeTap = fake().focused
    key.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }))
    await flushPromises()
    expect(fake().focused).toBe(beforeTap)

    const frames = sockets[0].ofType('input').map((f) => f.data)
    expect(frames.slice(-2)).toEqual([btoa('\r'), btoa('\r')])
    wrapper.unmount()
  })

  it('sends application-mode arrows when the screen is in application cursor mode', async () => {
    serve([sessionInfo('s1')])
    const store = useTerminalStore()
    const wrapper = await mountPane()
    await store.open({ chatId: 'c1' })
    await flushPromises()
    sockets[0].receive({
      type: 'ready', session_id: 's1', folder: '/tmp/work', cols: 80, rows: 24,
      seq: 0, replay_start: 0, truncated: false,
    })
    await flushPromises()
    expect(store.phase).toBe('live')

    screen.FakeScreen.instances.at(-1)!.applicationCursorKeys = true
    await wrapper.get('[aria-label="Up arrow"]').trigger('click')
    expect(sockets[0].ofType('input').at(-1)?.data).toBe(btoa('\x1bOA'))
    await wrapper.get('[aria-label="Left arrow"]').trigger('click')
    expect(sockets[0].ofType('input').at(-1)?.data).toBe(btoa('\x1bOD'))
    await wrapper.get('[aria-label="Escape"]').trigger('click')
    expect(sockets[0].ofType('input').at(-1)?.data).toBe(btoa('\x1b'))
    wrapper.unmount()
  })

  async function livePane() {
    serve([sessionInfo('s1')])
    const store = useTerminalStore()
    const wrapper = await mountPane()
    await store.open({ chatId: 'c1' })
    await flushPromises()
    sockets[0].receive({
      type: 'ready', session_id: 's1', folder: '/tmp/work', cols: 80, rows: 24,
      seq: 0, replay_start: 0, truncated: false,
    })
    await flushPromises()
    expect(store.phase).toBe('live')
    return wrapper
  }

  it('pastes the clipboard from the key row', async () => {
    vi.stubGlobal('navigator', { platform: navigator.platform, userAgent: navigator.userAgent, clipboard: { readText: async () => 'https://a.test/?code=1' } })
    const wrapper = await livePane()
    await wrapper.findAll('.tp-key').find(key => key.text() === 'Paste')!.trigger('click')
    await flushPromises()
    expect(screen.FakeScreen.instances.at(-1)!.pasted).toEqual(['https://a.test/?code=1'])
    expect(wrapper.find('.tp-paste').exists()).toBe(false)
    wrapper.unmount()
  })

  it('takes the paste in a field when the clipboard cannot be read', async () => {
    vi.stubGlobal('navigator', { platform: navigator.platform, userAgent: navigator.userAgent, clipboard: undefined })
    const wrapper = await livePane()
    await wrapper.findAll('.tp-key').find(key => key.text() === 'Paste')!.trigger('click')
    await flushPromises()
    await wrapper.get('.tp-paste-field').trigger('paste', { clipboardData: { getData: () => 'pasted by hand' } })
    expect(screen.FakeScreen.instances.at(-1)!.pasted).toEqual(['pasted by hand'])
    expect(wrapper.find('.tp-paste').exists()).toBe(false)
    wrapper.unmount()
  })

  it('shows the key row only under a coarse pointer, with 44px keys', () => {
    // jsdom has no layout engine, so the rules are asserted from the sheet
    // the pane ships: hidden by default, shown for a coarse pointer, and each
    // key at the shared touch size.
    const row = readFileSync(join(__dirname, '..', 'TerminalKeyRow.vue'), 'utf8')
    expect(row).toMatch(/\.tp-keys \{[^}]*display:\s*none/)
    expect(row).toMatch(/@media \(pointer: coarse\) \{\s*\.tp-keys \{ display: flex; \}/)
    expect(row).toMatch(/\.tp-key \{[^}]*min-width:\s*var\(--touch\)[^}]*min-height:\s*var\(--touch\)/)

    // The pane shows its touch sentence only under the same coarse pointer.
    const pane = readFileSync(join(__dirname, '..', 'TerminalPane.vue'), 'utf8')
    expect(pane).toMatch(/\.tp-hint-touch \{ display: none; \}/)
    expect(pane).toMatch(/@media \(pointer: coarse\) \{[^}]*\.tp-hint-touch \{ display: inline; \}/s)
  })

  it('tells a touch user where the shell\'s keys are', async () => {
    serve([sessionInfo('s1')])
    const store = useTerminalStore()
    const wrapper = await mountPane()
    await store.open({ chatId: 'c1' })
    await flushPromises()
    sockets[0].receive({
      type: 'ready', session_id: 's1', folder: '/tmp/work', cols: 80, rows: 24,
      seq: 0, replay_start: 0, truncated: false,
    })
    await flushPromises()

    expect(wrapper.get('.tp-hint .tp-hint-touch').text())
      .toBe('On a touch screen, the keys under the terminal send them.')
    wrapper.unmount()
  })

  it('closes the pane without ending its sessions', async () => {
    serve([sessionInfo('s1')])
    const store = useTerminalStore()
    const wrapper = await mountPane()
    await store.open({ chatId: 'c1' })
    await flushPromises()

    await wrapper.get('.tp-close').trigger('click')
    await flushPromises()

    expect(store.visible).toBe(false)
    // The shell keeps running on the engine: the session is still there, and
    // nothing was asked to end it.
    expect(store.sessions.map((s) => s.session_id)).toEqual(['s1'])
    expect(store.activeSession?.session_id).toBe('s1')
    expect(apiDel).not.toHaveBeenCalled()
    expect(sockets[0].closed).toBe(true)
    wrapper.unmount()
  })

  it('returns focus to the opener after closing the pane', async () => {
    serve([sessionInfo('s1')])
    const store = useTerminalStore()
    const opener = document.createElement('button')
    document.body.appendChild(opener)
    opener.focus()
    const wrapper = await mountPane()
    await store.open({ chatId: 'c1' })
    await flushPromises()

    await wrapper.get('.tp-close').trigger('click')
    await flushPromises()

    expect(document.activeElement).toBe(opener)
    wrapper.unmount()
  })

  it('ends a session from its tab close control', async () => {
    serve([sessionInfo('s1')])
    const store = useTerminalStore()
    const wrapper = await mountPane()
    await store.open({ chatId: 'c1' })
    await flushPromises()

    await wrapper.get('.tp-session-end').trigger('click')
    await flushPromises()

    expect(apiDel).toHaveBeenCalledWith('/api/terminal/sessions/s1')
    expect(store.sessions).toHaveLength(0)
    expect(store.activeSession).toBeNull()
    wrapper.unmount()
  })

  it('switches tabs and ends only the session whose tab was closed', async () => {
    serve([sessionInfo('s1'), sessionInfo('s2', { folder: '/tmp/other' })])
    const store = useTerminalStore()
    const wrapper = await mountPane()
    await store.open({ chatId: 'c1' })
    await flushPromises()

    const tabs = wrapper.findAll('[role="tab"]')
    await tabs[1].trigger('click')
    expect(store.activeSession?.session_id).toBe('s2')
    await wrapper.get('button[aria-label="End terminal session /tmp/work"]').trigger('click')
    await flushPromises()

    expect(apiDel).toHaveBeenCalledWith('/api/terminal/sessions/s1')
    expect(store.sessions.map((session) => session.session_id)).toEqual(['s2'])
    expect(store.activeSession?.session_id).toBe('s2')
    wrapper.unmount()
  })

  it('moves between session tabs with the arrow keys', async () => {
    serve([sessionInfo('s1'), sessionInfo('s2', { folder: '/tmp/other' })])
    const store = useTerminalStore()
    const wrapper = await mountPane()
    await store.open({ chatId: 'c1' })
    await flushPromises()

    const tabs = wrapper.findAll('[role="tab"]')
    await tabs[0].trigger('keydown', { key: 'ArrowRight' })

    expect(store.activeSession?.session_id).toBe('s2')
    expect(document.activeElement).toBe(tabs[1].element)
    wrapper.unmount()
  })

  it('offers a takeover when another connection took the session', async () => {
    serve([sessionInfo('s1')])
    const store = useTerminalStore()
    const wrapper = await mountPane()
    await store.open({ chatId: 'c1' })
    await flushPromises()

    sockets[0].close(4409)
    await flushPromises()

    expect(store.phase).toBe('takeover')
    const panel = wrapper.get('.tp-takeover')
    expect(wrapper.find('.tp-takeover').exists()).toBe(true)
    expect(panel.text()).toContain('Another connection took over')

    await wrapper.get('.tp-takeover-button').trigger('click')
    await flushPromises()

    // The takeover is asked for explicitly, on a new connection.
    expect(sockets).toHaveLength(2)
    const attach = sockets[1].ofType('attach')
    expect(attach).toHaveLength(1)
    expect(attach[0].takeover).toBe(true)
    wrapper.unmount()
  })

  it('offers Apple Quick actions before xterm consumes a custom chord, keeping Ctrl+K in the shell', async () => {
    vi.stubGlobal('__CIAOBOT_DESKTOP__', true)
    serve([sessionInfo('s1')])
    const store = useTerminalStore()
    const onQuickActions = vi.fn((event: KeyboardEvent) => event.preventDefault())
    const wrapper = mount(TerminalPane, { props: { onQuickActions }, attachTo: document.body })
    try {
      await store.open({ chatId: 'c1' })
      await flushPromises()
      const surface = wrapper.get('.tp-surface').element
      const shell = vi.fn()
      surface.addEventListener('keydown', shell)
      const press = (code: string, metaKey = true) => surface.dispatchEvent(new KeyboardEvent('keydown', {
        code, metaKey, ctrlKey: !metaKey, bubbles: true, cancelable: true,
      }))
      press('KeyK', false)
      press('KeyN')
      expect(onQuickActions).not.toHaveBeenCalled()
      expect(press('KeyK')).toBe(false)
      applyKeyboardSettings({ keyboard_shortcuts: { quickActions: 'Mod+ArrowRight' } })
      expect(press('KeyK')).toBe(true)
      expect(press('ArrowRight')).toBe(false)
      expect(onQuickActions).toHaveBeenCalledTimes(2)
      expect(shell).toHaveBeenCalledTimes(3)
      onQuickActions.mockImplementationOnce(() => {})
      expect(press('ArrowRight')).toBe(true)
      expect(shell).toHaveBeenCalledTimes(4)
    } finally {
      applyKeyboardSettings({ keyboard_shortcuts: {} })
      vi.unstubAllGlobals()
      wrapper.unmount()
    }
  })

  it('keeps the digits and the IME out of the app, and lets the terminal have them', async () => {
    serve([sessionInfo('s1')])
    const store = useTerminalStore()
    const wrapper = await mountPane()
    await store.open({ chatId: 'c1' })
    await flushPromises()

    const appSaw: string[] = []
    const terminalSaw: string[] = []
    const app = (event: KeyboardEvent) => { appSaw.push(event.key) }
    const terminal = (event: KeyboardEvent) => { terminalSaw.push(event.key) }
    window.addEventListener('keydown', app)
    const surface = wrapper.get('.tp-surface').element as HTMLElement
    surface.addEventListener('keydown', terminal)

    surface.dispatchEvent(new KeyboardEvent('keydown', { key: '1', bubbles: true }))
    surface.dispatchEvent(new KeyboardEvent('keydown', { key: '2', bubbles: true, isComposing: true }))

    // The terminal's own listener ran first, so the shell still gets the key.
    expect(terminalSaw).toEqual(['1', '2'])
    // The app's window listener never saw either of them.
    expect(appSaw).toEqual([])

    window.removeEventListener('keydown', app)
    surface.removeEventListener('keydown', terminal)
    wrapper.unmount()
  })

  it('hands the keyboard back to the pane on Shift+Tab, without sending a byte', async () => {
    serve([sessionInfo('s1')])
    const store = useTerminalStore()
    const wrapper = await mountPane()
    await store.open({ chatId: 'c1' })
    await flushPromises()

    // The terminal holds the keyboard through its own hidden field, the way
    // xterm does.
    const surface = wrapper.get('.tp-surface').element as HTMLElement
    const field = document.createElement('textarea')
    surface.appendChild(field)
    field.focus()

    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true }))
    await flushPromises()

    expect(document.activeElement).toBe(wrapper.get('.tp-close').element)
    // The shell never saw it, so nothing was sent.
    expect(sockets[0].ofType('input')).toHaveLength(0)
    wrapper.unmount()
  })

  it('resets the screen and says so when the replay was truncated', async () => {
    serve([sessionInfo('s1')])
    const store = useTerminalStore()
    const wrapper = await mountPane()
    await store.open({ chatId: 'c1' })
    await flushPromises()

    // The engine kept only the tail of its output ring: the screen cannot be
    // rebuilt from what is left.
    sockets[0].receive({
      type: 'ready', session_id: 's1', folder: '/tmp/work', cols: 80, rows: 24,
      seq: 120, replay_start: 40, truncated: true,
    })
    sockets[0].receive({ type: 'output', start: 40, end: 44, data: 'dG91dA==' })
    await flushPromises()

    expect(screen.FakeScreen.instances[0].resets).toBe(1)
    const notice = wrapper.get('.tp-truncated')
    expect(wrapper.find('.tp-truncated').exists()).toBe(true)
    expect(notice.text()).toContain('truncated')
    expect(notice.text()).toContain('cannot rebuild the full screen')
    wrapper.unmount()
  })

  it('says what the terminal is: a shell on the engine, not a sandbox', async () => {
    serve([sessionInfo('s1')])
    const store = useTerminalStore()
    const wrapper = await mountPane()
    await store.open({ chatId: 'c1' })
    await flushPromises()

    expect(wrapper.get('.tp-warning').text()).toContain('not a sandbox')
    // The status line names the engine, the folder and the platform.
    const status = wrapper.get('.tp-status').text()
    expect(status).toContain('engine.local')
    expect(status).toContain('/tmp/work')
    expect(status).toContain('macos')
    wrapper.unmount()
  })

  it('keeps its controls at 44px on touch', () => {
    // jsdom has no layout engine, so the floor is asserted from the rule the
    // pane ships — and from the shared token, so it cannot drift from the
    // 44px App.vue defines.
    const source = readFileSync(join(__dirname, '..', 'TerminalPane.vue'), 'utf8')
    expect(source).toMatch(/@media \(pointer: coarse\)/)
    expect(source).toMatch(/min-height:\s*var\(--touch\)/)
    expect(source).toMatch(/\.tp-tab-wrap \{[^}]*min-height:\s*var\(--touch\)/)
  })

  it('draws no frame of its own in the tile: the tile is the window', () => {
    // The slot is the same window the pinned file uses — inset, rounded,
    // shadowed — so the terminal inside it must not draw a second frame.
    // jsdom has no layout engine, so the rule is asserted from the sheet the
    // pane ships.
    const source = readFileSync(join(__dirname, '..', 'TerminalPane.vue'), 'utf8')
    const tile = source.match(/\.terminal-pane--tile\.terminal-pane--open \{([^}]*)\}/)
    expect(tile).not.toBeNull()
    const rules = tile![1]
    expect(rules).toMatch(/height:\s*100%/)
    expect(rules).toMatch(/background:\s*transparent/)
    expect(rules).not.toMatch(/border/)
    expect(rules).not.toMatch(/border-radius/)
    expect(rules).not.toMatch(/margin:/)
    // No shadow of its own either: the window it sits in already has one.
    expect(rules).not.toMatch(/box-shadow/)
    // The flush dock is gone: the tile is the only column shape.
    expect(source).not.toMatch(/terminal-pane--dock/)
  })

  it('binds a screen to the session that is already open when it mounts again', async () => {
    // The pane moves between the slot and the drawer, so it unmounts and
    // mounts again while the shell is still running. The session is still
    // the one the screen belongs to, and the new pane must draw it — a
    // second screen for the same session would be two histories at once.
    serve([sessionInfo('s1')])
    const store = useTerminalStore()
    const first = await mountPane({ inTile: true })
    await store.open({ chatId: 'c1' })
    await flushPromises()

    expect(screen.FakeScreen.instances).toHaveLength(1)
    expect(screen.FakeScreen.instances[0].sessionId).toBe('s1')
    expect(screen.FakeScreen.instances[0].disposed).toBe(false)
    const firstElement = screen.FakeScreen.instances[0].element

    first.unmount()
    await flushPromises()
    // The old screen goes with the old pane.
    expect(screen.FakeScreen.instances[0].disposed).toBe(true)
    expect(firstElement.isConnected).toBe(false)

    const second = await mountPane({ inTile: false })
    await flushPromises()

    // The new pane made its own screen, and it is bound to the same
    // session the old one drew.
    expect(screen.FakeScreen.instances).toHaveLength(2)
    expect(screen.FakeScreen.instances[1].sessionId).toBe('s1')
    expect(screen.FakeScreen.instances[1].disposed).toBe(false)
    // It is a live screen in the live DOM, not a dead pane.
    expect(screen.FakeScreen.instances[1].element.isConnected).toBe(true)
    expect(screen.FakeScreen.instances[1].element).not.toBe(firstElement)
    // And the store is drawing on it again: the session is attached, so the
    // pane reconnects to it.
    expect(store.activeSession?.session_id).toBe('s1')
    expect(sockets).toHaveLength(2)
    expect(sockets[1].closed).toBe(false)
    second.unmount()
  })

  describe('following the chat on screen', () => {
    async function mountFor(chatId: string) {
      const wrapper = mount(TerminalPane, { props: { chatId }, attachTo: document.body })
      await flushPromises()
      return wrapper
    }

    it('reports the chat on screen to the store, and again when it changes', async () => {
      serve([])
      const store = useTerminalStore()
      const follow = vi.spyOn(store, 'followChat')
      const wrapper = await mountFor('chat-a')
      expect(follow).toHaveBeenCalledWith('chat-a')

      await wrapper.setProps({ chatId: 'chat-b' })
      expect(follow).toHaveBeenCalledWith('chat-b')
      wrapper.unmount()
    })

    it('does not focus the screen when a chat switch shows the terminal', async () => {
      serve([sessionInfo('s1')])
      const store = useTerminalStore()
      const wrapper = await mountFor('chat-a')
      await store.open({ chatId: 'chat-a' })
      await flushPromises()
      const focusedAfterOpen = screen.FakeScreen.instances[0].focused
      expect(focusedAfterOpen).toBeGreaterThan(0)

      await wrapper.setProps({ chatId: 'chat-b' })
      await flushPromises()
      expect(store.visible).toBe(false)
      await wrapper.setProps({ chatId: 'chat-a' })
      await flushPromises()

      expect(store.visible).toBe(true)
      const focused = screen.FakeScreen.instances.reduce((sum, instance) => sum + instance.focused, 0)
      expect(focused).toBe(focusedAfterOpen)

      store.hide()
      await flushPromises()
      await store.open({ chatId: 'chat-a' })
      await flushPromises()
      const afterPlainOpen = screen.FakeScreen.instances.reduce((sum, instance) => sum + instance.focused, 0)
      expect(afterPlainOpen).toBeGreaterThan(focused)
      wrapper.unmount()
    })

    /** Chat A open, chat B opened by hand, then back to A: a restore that changes scope. */
    async function restoreAcrossScopes() {
      serve([sessionInfo('s1')])
      const store = useTerminalStore()
      const wrapper = await mountFor('chat-a')
      await store.open({ chatId: 'chat-a' })
      await flushPromises()
      await wrapper.setProps({ chatId: 'chat-b' })
      await store.open({ chatId: 'chat-b' })
      await flushPromises()
      await wrapper.setProps({ chatId: 'chat-a' })
      await flushPromises()
      return { store, wrapper }
    }
    const focusTotal = () => screen.FakeScreen.instances.reduce((sum, instance) => sum + instance.focused, 0)

    it('does not focus a new screen when a restore changes scope', async () => {
      serve([sessionInfo('s1')])
      const store = useTerminalStore()
      const wrapper = await mountFor('chat-a')
      await store.open({ chatId: 'chat-a' })
      await flushPromises()
      await wrapper.setProps({ chatId: 'chat-b' })
      await store.open({ chatId: 'chat-b' })
      await flushPromises()
      const before = focusTotal()
      await wrapper.setProps({ chatId: 'chat-a' })
      await flushPromises()
      expect(store.visible).toBe(true)
      expect(store.chatSwitch).toBe(true)
      expect(focusTotal()).toBe(before)
      wrapper.unmount()
    })

    it('focuses the new screen of a session the person starts after a restore', async () => {
      const { store, wrapper } = await restoreAcrossScopes()
      const before = focusTotal()
      serve([sessionInfo('s1'), sessionInfo('s-new')])
      await store.createSession()
      await flushPromises()
      expect(store.chatSwitch).toBe(false)
      expect(focusTotal()).toBeGreaterThan(before)
      wrapper.unmount()
    })

    it('does not move focus to the opener when a chat switch hides the terminal', async () => {
      serve([sessionInfo('s1')])
      const store = useTerminalStore()
      const opener = document.createElement('button')
      document.body.appendChild(opener)
      const wrapper = await mountFor('chat-a')
      opener.focus()
      await store.open({ chatId: 'chat-a' })
      await flushPromises()
      const elsewhere = document.createElement('input')
      document.body.appendChild(elsewhere)
      elsewhere.focus()

      await wrapper.setProps({ chatId: 'chat-b' })
      await flushPromises()

      expect(store.visible).toBe(false)
      expect(document.activeElement).toBe(elsewhere)
      wrapper.unmount()
    })
  })
})
