// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { nextTick } from 'vue'
import QuickEntryView from '../QuickEntryView.vue'
import { takeArmedVoice } from '../../lib/voiceHandoff'
import { useProjectStore } from '../../stores/projects'
import { openNewChatPicker, pendingNewChat } from '../../lib/newChat'
import { pendingConfirm } from '../../lib/confirm'
import { pendingPrompt } from '../../lib/prompt'

const { replace, intake } = vi.hoisted(() => ({
  replace: vi.fn(),
  intake: {
    mounts: 0,
    focus: (() => {}) as (() => void),
    discardFailedSend: (() => {}) as (() => void),
    emit: null as null | ((event: 'sending' | 'sendFailed' | 'created', ...args: unknown[]) => void),
    state: null as null | { escapeTaken: { value: boolean }; layerOpen: { value: boolean }; sending: { value: boolean } },
  },
}))

vi.mock('vue-router', () => ({ useRouter: () => ({ replace }) }))
vi.mock('../../lib/api', () => ({ api: { get: vi.fn(() => Promise.resolve({})), post: vi.fn(), patch: vi.fn(), del: vi.fn() } }))
vi.mock('../HomeIntake.vue', async () => {
  const { defineComponent, h, ref } = await import('vue')
  const state = { escapeTaken: ref(false), layerOpen: ref(false), sending: ref(false) }
  intake.state = state
  return {
    default: defineComponent({
      name: 'HomeIntake',
      props: { variant: { type: String, default: 'home' } },
      emits: ['sending', 'sendFailed', 'created'],
      setup(_props, { emit, expose }) {
        intake.mounts++
        intake.emit = emit as typeof intake.emit
        expose({
          focus: () => intake.focus(),
          discardFailedSend: () => intake.discardFailedSend(),
          escapeTaken: state.escapeTaken,
          layerOpen: state.layerOpen,
          sending: state.sending,
        })
        return () => h('div', { class: 'intake-stub' })
      },
    }),
  }
})

type Message = { type: string; state?: string; height?: number; chatId?: string }
let messages: Message[]
let resizeCallback: (() => void) | null
const originalFetch = globalThis.fetch
const originalResizeObserver = (globalThis as { ResizeObserver?: unknown }).ResizeObserver
let fetchMock: ReturnType<typeof vi.fn>
let wrapper: VueWrapper | null = null

function installBridge(): void {
  Object.assign(globalThis, { webkit: { messageHandlers: { ciaobotQuickPanel: { postMessage: (m: Message) => messages.push(m) } } } })
}

function response(status: number, body: unknown = {}): Response {
  return new Response(JSON.stringify(body), { status })
}

const hellos = () => messages.filter(m => m.type === 'hello').map(m => m.state)
const types = () => messages.map(m => m.type)
const resizes = () => messages.filter(m => m.type === 'resize').map(m => m.height)

async function mountView(): Promise<VueWrapper> {
  wrapper = mount(QuickEntryView, { attachTo: document.body })
  await flushPromises()
  return wrapper
}

function escape(init: KeyboardEventInit = {}): void {
  document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, ...init }))
}

describe('QuickEntryView', () => {
  let bootstrap: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    setActivePinia(createPinia())
    vi.restoreAllMocks()
    replace.mockReset()
    messages = []
    resizeCallback = null
    intake.mounts = 0
    intake.focus = vi.fn()
    intake.discardFailedSend = vi.fn()
    intake.emit = null
    if (intake.state) {
      intake.state.escapeTaken.value = false
      intake.state.layerOpen.value = false
      intake.state.sending.value = false
    }
    installBridge()
    fetchMock = vi.fn(async () => response(200, { authenticated: true }))
    globalThis.fetch = fetchMock as unknown as typeof fetch
    ;(globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
      constructor(callback: () => void) { resizeCallback = callback }
      observe(): void {}
      disconnect(): void {}
    }
    bootstrap = vi.spyOn(useProjectStore(), 'bootstrapQuickEntry').mockResolvedValue(undefined)
  })

  afterEach(() => {
    wrapper?.unmount()
    wrapper = null
    vi.useRealTimers()
    pendingNewChat.value?.resolve(null)
    pendingConfirm.value = null
    pendingPrompt.value = null
    globalThis.fetch = originalFetch
    ;(globalThis as { ResizeObserver?: unknown }).ResizeObserver = originalResizeObserver
    delete (globalThis as { webkit?: unknown }).webkit
  })

  it('posts hello checking on mount and hello ready after the check', async () => {
    await mountView()
    expect(messages[0]).toEqual({ type: 'hello', v: 1, state: 'checking' })
    expect(messages).toContainEqual({ type: 'hello', v: 1, state: 'ready' })
    expect(bootstrap).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledWith('/api/auth/check', expect.objectContaining({ redirect: 'manual', credentials: 'same-origin' }))
    expect(intake.focus).toHaveBeenCalled()
    expect(wrapper!.find('.intake-stub').exists()).toBe(true)
  })

  it('heads the panel with the Ciaobot wordmark: one accessible name, no focus stop', async () => {
    const view = await mountView()
    const header = view.get('.quick-entry-header')
    // It leads the page, before the composer.
    expect(view.get('main').element.firstElementChild).toBe(header.element)
    const imgs = header.findAll('img')
    expect(imgs).toHaveLength(1)
    expect(imgs[0].attributes('alt')).toBe('Ciaobot')
    expect(header.findAll('a, button, input, [tabindex]')).toHaveLength(0)
    expect(header.attributes('aria-hidden')).toBeUndefined()
    view.unmount()

    // The header stays when the composer cannot load, so the alert still reads as Ciaobot's.
    fetchMock.mockRejectedValueOnce(new TypeError('offline'))
    const offline = await mountView()
    expect(offline.find('.quick-entry-header img[alt="Ciaobot"]').exists()).toBe(true)
    expect(offline.get('[role="alert"]').text()).toMatch(/isn't reachable/)
  })

  it('keeps retry in place while checking and focuses one composer on recovery', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('offline'))
    const view = await mountView()
    let answer!: (response: Response) => void
    fetchMock.mockReturnValueOnce(new Promise<Response>(resolve => { answer = resolve }))
    const retry = view.get('.quick-entry-alert button')
    await retry.trigger('click')
    await retry.trigger('click')
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(retry.attributes('aria-busy')).toBe('true')
    expect(intake.mounts).toBe(0)
    answer(response(200))
    await flushPromises()
    expect(intake.mounts).toBe(1)
    expect(intake.focus).toHaveBeenCalledTimes(1)
    expect(hellos()).toEqual(['checking', 'unreachable', 'ready'])
  })

  it('posts hello in every state', async () => {
    fetchMock.mockResolvedValueOnce(response(401))
    let view = await mountView()
    expect(hellos()).toEqual(['checking', 'signIn'])
    expect(types().at(-1)).toBe('needsSignIn')
    expect(view.find('input[type=password]').exists()).toBe(false)
    expect(replace).not.toHaveBeenCalled()
    view.unmount()

    messages = []
    fetchMock.mockRejectedValueOnce(new TypeError('offline'))
    view = await mountView()
    expect(hellos().at(-1)).toBe('unreachable')
    expect(view.get('[role="alert"]').text()).toMatch(/isn't reachable/)
    view.unmount()

    messages = []
    bootstrap.mockRejectedValueOnce(new Error('boom'))
    view = await mountView()
    expect(hellos().at(-1)).toBe('loadFailed')
    expect(view.get('[role="alert"]').text()).toContain('Could not load your projects.')
    view.unmount()

    messages = []
    fetchMock.mockResolvedValueOnce(response(500))
    view = await mountView()
    expect(hellos().at(-1)).toBe('unreachable')
    view.unmount()

    messages = []
    fetchMock.mockResolvedValueOnce(response(401, { error: 'setup required' }))
    view = await mountView()
    expect(hellos().at(-1)).toBe('signIn')
  })

  it('treats a probe that never answers as unreachable', async () => {
    vi.useFakeTimers()
    fetchMock.mockImplementation((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
    }))
    wrapper = mount(QuickEntryView)
    await vi.advanceTimersByTimeAsync(3999)
    expect(hellos()).toEqual(['checking'])
    await vi.advanceTimersByTimeAsync(1)
    expect(hellos().at(-1)).toBe('unreachable')
  })

  it('treats a bootstrap that never settles as loadFailed', async () => {
    vi.useFakeTimers()
    bootstrap.mockReturnValue(new Promise(() => {}))
    wrapper = mount(QuickEntryView)
    await vi.advanceTimersByTimeAsync(9999)
    expect(hellos()).toEqual(['checking'])
    const loading = wrapper.get('[role="status"] .quick-composer-loading')
    expect(loading.find('.sk-block').exists()).toBe(true)
    expect(loading.find('.sk-btn').exists()).toBe(true)
    await vi.advanceTimersByTimeAsync(1)
    expect(hellos().at(-1)).toBe('loadFailed')
    expect(wrapper.find('.quick-composer-loading').exists()).toBe(false)
  })

  it('without the native bridge a refused session goes to sign-in and returns to /quick', async () => {
    delete (globalThis as { webkit?: unknown }).webkit
    fetchMock.mockResolvedValueOnce(response(401))
    await mountView()
    expect(replace).toHaveBeenCalledWith({ name: 'login', query: { returnTo: '/quick' } })
    expect(messages).toEqual([])
  })

  it('moves to sign-in on a later 401 without navigating', async () => {
    const view = await mountView()
    expect(view.find('.intake-stub').exists()).toBe(true)
    window.dispatchEvent(new Event('ciao:quick-sign-in-required'))
    await flushPromises()
    expect(hellos().at(-1)).toBe('signIn')
    expect(types()).toContain('needsSignIn')
    expect(view.find('.intake-stub').exists()).toBe(false)
    expect(replace).not.toHaveBeenCalled()
  })

  it('defers a sign-in signal until the send settles', async () => {
    const view = await mountView()
    intake.state!.sending.value = true
    await nextTick()
    window.dispatchEvent(new Event('ciao:quick-sign-in-required'))
    await flushPromises()
    expect(hellos().at(-1)).toBe('ready')
    expect(types()).not.toContain('needsSignIn')
    expect(view.find('.intake-stub').exists()).toBe(true)
    intake.state!.sending.value = false
    await flushPromises()
    expect(types()).toContain('needsSignIn')
    expect(hellos().at(-1)).toBe('signIn')
  })

  it('posts close on Escape only when nothing inside owns the key', async () => {
    await mountView()
    const closes = () => messages.filter(m => m.type === 'close').length
    escape()
    expect(closes()).toBe(1)

    intake.state!.escapeTaken.value = true
    escape()
    expect(closes()).toBe(1)
    intake.state!.escapeTaken.value = false

    void openNewChatPicker()
    escape()
    expect(closes()).toBe(1)
    pendingNewChat.value?.resolve(null)

    pendingConfirm.value = { message: 'Sure?' } as never
    escape()
    expect(closes()).toBe(1)
    pendingConfirm.value = null

    pendingPrompt.value = { message: 'Name?' } as never
    escape()
    expect(closes()).toBe(1)
    pendingPrompt.value = null

    escape({ isComposing: true })
    expect(closes()).toBe(1)

    delete (globalThis as { webkit?: unknown }).webkit
    escape()
    installBridge()
    expect(closes()).toBe(1)

    escape()
    expect(closes()).toBe(2)
  })

  it('never posts close while a send is in flight', async () => {
    await mountView()
    intake.state!.sending.value = true
    intake.state!.escapeTaken.value = true
    escape()
    expect(types()).not.toContain('close')
  })

  it('forwards sending, sendFailed and created', async () => {
    await mountView()
    intake.emit!('sending')
    intake.emit!('sendFailed')
    intake.emit!('created', 'chat-1')
    expect(messages.slice(-3)).toEqual([{ type: 'sending' }, { type: 'sendFailed' }, { type: 'created', chatId: 'chat-1' }])
    expect(replace).not.toHaveBeenCalled()
    wrapper!.unmount()

    delete (globalThis as { webkit?: unknown }).webkit
    await mountView()
    intake.emit!('created', 'chat-1')
    expect(replace).toHaveBeenCalledWith({ name: 'chat-detail', params: { chatId: 'chat-1' } })
  })

  it('hands a voice start to the main window, or opens the chat armed for voice without the panel', async () => {
    await mountView()
    intake.emit!('created', 'chat-voice', true)
    expect(messages.at(-1)).toEqual({ type: 'created', chatId: 'chat-voice', voice: true })
    // The main window, not this page, starts the conversation.
    expect(takeArmedVoice('chat-voice')).toBe(false)
    wrapper!.unmount()

    delete (globalThis as { webkit?: unknown }).webkit
    await mountView()
    intake.emit!('created', 'chat-voice', true)
    expect(takeArmedVoice('chat-voice')).toBe(true)
    expect(replace).toHaveBeenCalledWith({ name: 'chat-detail', params: { chatId: 'chat-voice' } })
  })

  it('asks for the layer height while a picker or dialog is open and its own height after', async () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ height: 132.4 } as DOMRect)
    await mountView()
    resizeCallback!()
    expect(resizes().at(-1)).toBe(133)

    intake.state!.layerOpen.value = true
    await flushPromises()
    expect(resizes().at(-1)).toBe(460)
    intake.state!.layerOpen.value = false
    await flushPromises()
    expect(resizes().at(-1)).toBe(133)

    pendingConfirm.value = { message: 'Sure?' } as never
    await flushPromises()
    expect(resizes().at(-1)).toBe(460)
    pendingConfirm.value = null
    await flushPromises()
    expect(resizes().at(-1)).toBe(133)
  })

  it('a re-show keeps the composer mounted, refocuses it and reports no smaller height', async () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ height: 140 } as DOMRect)
    const view = await mountView()
    resizeCallback!()
    const mounts = intake.mounts
    const stub = view.find('.intake-stub').element
    const lastResize = resizes().at(-1)!
    const focusCalls = (intake.focus as ReturnType<typeof vi.fn>).mock.calls.length
    const before = messages.length
    let answer!: (value: Response) => void
    fetchMock.mockReturnValueOnce(new Promise(resolve => { answer = resolve }))
    window.dispatchEvent(new Event('ciaobot-quick-show'))
    await flushPromises()
    expect(view.find('.intake-stub').element).toBe(stub)
    expect(intake.mounts).toBe(mounts)
    expect((intake.focus as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(focusCalls)
    const during = messages.slice(before)
    expect(during.filter(m => m.type === 'hello' && m.state === 'checking')).toEqual([])
    expect(during.filter(m => m.type === 'resize' && m.height! < lastResize)).toEqual([])
    answer(response(200))
    await flushPromises()
    expect(messages.slice(before).filter(m => m.type === 'hello').map(m => m.state)).toEqual(['ready'])
    expect(intake.mounts).toBe(mounts)
  })

  it('a re-show during a send does not re-check', async () => {
    const view = await mountView()
    intake.state!.sending.value = true
    const calls = fetchMock.mock.calls.length
    const before = messages.length
    window.dispatchEvent(new Event('ciaobot-quick-show'))
    await flushPromises()
    expect(fetchMock.mock.calls.length).toBe(calls)
    expect(messages.slice(before)).toContainEqual({ type: 'hello', v: 1, state: 'ready' })
    expect(view.find('.intake-stub').exists()).toBe(true)
  })

  it('only the latest check applies', async () => {
    await mountView()
    let first!: (value: Response) => void
    let second!: (value: Response) => void
    fetchMock
      .mockReturnValueOnce(new Promise(resolve => { first = resolve }))
      .mockReturnValueOnce(new Promise(resolve => { second = resolve }))
    window.dispatchEvent(new Event('ciaobot-quick-show'))
    window.dispatchEvent(new Event('ciaobot-quick-show'))
    second(response(200))
    await flushPromises()
    first(response(401))
    await flushPromises()
    expect(hellos().at(-1)).toBe('ready')
    expect(types()).not.toContain('needsSignIn')
  })

  it('a 401 during the bootstrap ends in sign-in, not loadFailed', async () => {
    bootstrap.mockImplementation(async () => {
      window.dispatchEvent(new Event('ciao:quick-sign-in-required'))
      throw new Error('unauthorized')
    })
    await mountView()
    expect(hellos().at(-1)).toBe('signIn')
    expect(hellos()).not.toContain('loadFailed')
    expect(types().filter(type => type === 'needsSignIn')).toHaveLength(1)
  })

  it('a late ok cannot override sign-in', async () => {
    let finish!: () => void
    bootstrap.mockReturnValue(new Promise<void>(resolve => { finish = resolve }))
    await mountView()
    window.dispatchEvent(new Event('ciao:quick-sign-in-required'))
    await flushPromises()
    finish()
    await flushPromises()
    expect(hellos().at(-1)).toBe('signIn')
    expect(hellos()).not.toContain('ready')
  })

  it('posts hello signIn and needsSignIn once for repeated sign-in signals', async () => {
    await mountView()
    window.dispatchEvent(new Event('ciao:quick-sign-in-required'))
    window.dispatchEvent(new Event('ciao:quick-sign-in-required'))
    await flushPromises()
    expect(hellos().filter(state => state === 'signIn')).toHaveLength(1)
    expect(types().filter(type => type === 'needsSignIn')).toHaveLength(1)
  })

  it('a re-check that answers 401 while signed out says hello once more and asks for sign-in once', async () => {
    fetchMock.mockResolvedValueOnce(response(401))
    await mountView()
    expect(hellos()).toEqual(['checking', 'signIn'])
    fetchMock.mockResolvedValueOnce(response(401))
    window.dispatchEvent(new Event('ciaobot-quick-show'))
    await flushPromises()
    expect(hellos()).toEqual(['checking', 'signIn', 'signIn'])
    expect(types().filter(type => type === 'needsSignIn')).toHaveLength(1)
  })

  it('a re-check whose bootstrap gets a 401 while signed out still says hello once', async () => {
    fetchMock.mockResolvedValueOnce(response(401))
    await mountView()
    const before = messages.length
    bootstrap.mockImplementation(async () => {
      window.dispatchEvent(new Event('ciao:quick-sign-in-required'))
      throw new Error('unauthorized')
    })
    window.dispatchEvent(new Event('ciaobot-quick-show'))
    await flushPromises()
    const after = messages.slice(before)
    expect(after.filter(m => m.type === 'hello').map(m => m.state)).toEqual(['signIn'])
    expect(after.filter(m => m.type === 'needsSignIn')).toEqual([])
  })

  it('leaves no timer behind after unmount', async () => {
    vi.useFakeTimers()
    fetchMock.mockImplementation(() => new Promise(() => {}))
    const view = mount(QuickEntryView)
    await vi.advanceTimersByTimeAsync(0)
    view.unmount()
    expect(vi.getTimerCount()).toBe(0)

    fetchMock.mockResolvedValue(response(200))
    bootstrap.mockReturnValue(new Promise(() => {}))
    const booting = mount(QuickEntryView)
    await vi.advanceTimersByTimeAsync(0)
    booting.unmount()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does nothing for a check that settles after unmount', async () => {
    let answer!: (value: Response) => void
    fetchMock.mockReturnValueOnce(new Promise(resolve => { answer = resolve }))
    const view = mount(QuickEntryView)
    await flushPromises()
    view.unmount()
    const before = messages.length
    answer(response(401))
    await flushPromises()
    expect(messages.slice(before)).toEqual([])

    delete (globalThis as { webkit?: unknown }).webkit
    fetchMock.mockReturnValueOnce(new Promise(resolve => { answer = resolve }))
    const browser = mount(QuickEntryView)
    await flushPromises()
    browser.unmount()
    answer(response(401))
    await flushPromises()
    expect(replace).not.toHaveBeenCalled()
  })

  it('discards a failed send when Escape closes the bar', async () => {
    await mountView()
    intake.state!.escapeTaken.value = true
    escape()
    expect(intake.discardFailedSend).not.toHaveBeenCalled()
    intake.state!.escapeTaken.value = false
    escape()
    expect(types()).toContain('close')
    expect(intake.discardFailedSend).toHaveBeenCalledTimes(1)
  })
})
