// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { defineComponent, h, nextTick } from 'vue'
import { flushPromises, RouterLinkStub, shallowMount } from '@vue/test-utils'
import { api } from '../../lib/api'
import type { ChatInfo, ProjectInfo } from '../../lib/types'
import { useProjectStore } from '../../stores/projects'
import { useTaskStore } from '../../stores/tasks'
import QueuedMessageMenu from '../QueuedMessageMenu.vue'
import ChatPanel from '../ChatPanel.vue'

const PaneHeaderStub = defineComponent({
  name: 'PaneHeaderStub',
  setup(_, { slots }) {
    return () => h('header', { class: 'pane-header' }, [
      slots.title?.(),
      h('div', { class: 'header-actions' }, slots.actions?.()),
    ])
  },
})

const ChildStub = defineComponent({ name: 'ChildStub', setup: () => () => h('div') })

const ChatCommentPopoverStub = defineComponent({
  name: 'ChatCommentPopoverStub',
  setup(_, { expose }) {
    expose({
      openId: null,
      close: vi.fn(),
      clearPendingClose: vi.fn(),
      onTargetOver: vi.fn(),
      onTargetOut: vi.fn(),
      pinFromEvent: vi.fn(),
      show: vi.fn(),
    })
    return () => h('div')
  },
})

const MODELS_RESPONSE = {
  models: ['sonnet', 'opus'],
  default: 'sonnet',
  provider_models: {
    claude: ['sonnet', 'opus'],
    opencode: ['anthropic/claude-sonnet-4-6'],
  },
  provider_defaults: { claude: 'sonnet', opencode: 'anthropic/claude-sonnet-4-6' },
  thinking_levels: {},
  model_reasoning_levels: {},
  model_options: {},
  backends: { anthropic: true },
}

function makeProject(): ProjectInfo {
  return {
    project_id: 'project-1',
    name: 'Upwordo',
    workspace: 'personal',
    context: '',
    created_at: '',
    order: 0,
    vault_folder: '',
  } as unknown as ProjectInfo
}

function makeChat(chatId: string, extra: Partial<ChatInfo> = {}): ChatInfo {
  return {
    chat_id: chatId,
    project_id: 'project-1',
    title: chatId,
    model: 'sonnet',
    provider: 'claude',
    mode: 'normal',
    session_id: '',
    created_at: '2026-08-01T00:00:00Z',
    archived: false,
    local: true,
    ...extra,
  } as ChatInfo
}

class MemoryStorage {
  private values = new Map<string, string>()
  getItem(key: string) { return this.values.get(key) ?? null }
  setItem(key: string, value: string) { this.values.set(key, value) }
  removeItem(key: string) { this.values.delete(key) }
  clear() { this.values.clear() }
}

async function mountPanel(
  setup: (store: ReturnType<typeof useProjectStore>) => void = () => {},
) {
  const pinia = createPinia()
  setActivePinia(pinia)
  const store = useProjectStore()
  store.projects = [makeProject()]
  store.chats = [makeChat('chat-1')]
  store.activeChatId = 'chat-1'
  store.messages = { 'chat-1': [] }
  store.workspaces = [
    { name: 'personal', color: 'emerald' },
    { name: 'work', color: 'pink' },
  ] as unknown as typeof store.workspaces
  store.bootstrapped = true
  setup(store)

  const taskStore = useTaskStore()
  vi.spyOn(taskStore, 'fetchSchedules').mockResolvedValue()

  vi.spyOn(api, 'get').mockImplementation((path: string) => {
    if (path === '/api/models') return Promise.resolve(MODELS_RESPONSE) as never
    if (path === '/api/commands') return Promise.resolve({ commands: [] }) as never
    return Promise.resolve([]) as never
  })

  const wrapper = shallowMount(ChatPanel, {
      props: { chatId: 'chat-1' },
    attachTo: document.body,
    global: {
      plugins: [pinia],
      stubs: {
        ComposerSurface: false,
        QueuedMessageContent: false,
        PaneHeader: PaneHeaderStub,
        ModelSelector: ChildStub,
        ChatCommentPopover: ChatCommentPopoverStub,
        CommentComposePopover: ChildStub,
        RouterLink: RouterLinkStub,
      },
    },
  })
  await flushPromises()
  return { wrapper, store }
}


const send = vi.fn()
let socket: FakeSocket

function queue(store: ReturnType<typeof useProjectStore>, entries: Array<Record<string, unknown>>) {
  store.queuedMessages['chat-1'] = entries.map(e => ({ ...e })) as never
}

class FakeSocket {
  // The test double records the instance it hands to the panel under test.
  // eslint-disable-next-line @typescript-eslint/no-this-alias
  constructor() { socket = this }
  static CONNECTING = 0
  static OPEN = 1
  static CLOSING = 2
  static CLOSED = 3
  readyState = 1
  onopen: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onclose: unknown = null
  onerror: unknown = null
  send = send
  close() {}
}

function openSocket(store: ReturnType<typeof useProjectStore>) {
  send.mockClear()
  vi.stubGlobal('WebSocket', FakeSocket)
  store.connectWs('chat-1')
}

describe('ChatPanel queued messages', () => {
  beforeEach(() => {
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: new MemoryStorage() })
  })
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

  it('moves a queued message and its images into the empty composer', async () => {
    const { wrapper, store } = await mountPanel((s) => {
      s.streaming['chat-1'] = true
      queue(s, [{ id: 'a', text: 'edit me', images: ['shot.png'] }])
    })
    openSocket(store)
    wrapper.getComponent(QueuedMessageMenu).vm.$emit('edit')
    await nextTick()
    expect((wrapper.get('.chat-input').element as HTMLTextAreaElement).value).toBe('')
    expect(wrapper.find('.queued-chip').exists()).toBe(true)
    const request = JSON.parse(send.mock.calls[0][0])
    expect(request).toMatchObject({ type: 'queue_take', entry_id: 'a' })
    socket.onmessage?.({ data: JSON.stringify({ type: 'CUSTOM', name: 'ciao.queue_take_result', value: { request_id: request.request_id, entry_id: 'a', ok: true, text: 'edit me', images: ['shot.png'] } }) })
    await flushPromises()
    expect((wrapper.get('.chat-input').element as HTMLTextAreaElement).value).toBe('edit me')
    expect(store.pendingImagesFor('chat-1')).toEqual(['shot.png'])
    expect(JSON.parse(send.mock.calls[1][0])).toEqual({ type: 'queue_take_ack', entry_id: 'a' })
    expect(wrapper.find('.queued-chip').exists()).toBe(false)
    wrapper.unmount()
  })

  it('keeps the chip when the server refuses the take', async () => {
    const { wrapper, store } = await mountPanel(s => queue(s, [{ id: 'a', text: 'queued' }]))
    openSocket(store)
    wrapper.getComponent(QueuedMessageMenu).vm.$emit('edit')
    await nextTick()
    const request = JSON.parse(send.mock.calls[0][0])
    socket.onmessage?.({ data: JSON.stringify({ type: 'CUSTOM', name: 'ciao.queue_take_result', value: { request_id: request.request_id, entry_id: 'a', ok: false, text: '', images: [] } }) })
    await flushPromises()
    expect(wrapper.get('.queued-chip').text()).toContain('queued')
    expect(wrapper.get('.queue-edit-notice').text()).toContain('Could not')
    wrapper.unmount()
  })

  it('does not overwrite a draft typed while a take is pending, and applies it once the draft clears', async () => {
    const { wrapper, store } = await mountPanel(s => queue(s, [{ id: 'a', text: 'queued' }]))
    openSocket(store)
    wrapper.getComponent(QueuedMessageMenu).vm.$emit('edit')
    await nextTick()
    const request = JSON.parse(send.mock.calls[0][0])
    await wrapper.get('.chat-input').setValue('new draft')
    socket.onmessage?.({ data: JSON.stringify({ type: 'CUSTOM', name: 'ciao.queue_take_result', value: { request_id: request.request_id, entry_id: 'a', ok: true, text: 'queued', images: [] } }) })
    await flushPromises()
    expect((wrapper.get('.chat-input').element as HTMLTextAreaElement).value).toBe('new draft')
    expect(wrapper.get('.queue-edit-notice').text()).toContain('was taken out of the queue')
    // The text is still only in the receipt, so nothing is acknowledged yet and
    // it cannot be lost: clearing the draft puts it in the composer.
    expect(send.mock.calls.map(c => JSON.parse(c[0]))).not.toContainEqual(expect.objectContaining({ type: 'queue_take_ack' }))
    await wrapper.get('.chat-input').setValue('')
    await flushPromises()
    expect((wrapper.get('.chat-input').element as HTMLTextAreaElement).value).toBe('queued')
    expect(send.mock.calls.map(c => JSON.parse(c[0]))).toContainEqual({ type: 'queue_take_ack', entry_id: 'a' })
    wrapper.unmount()
  })

  it('restores a pending take before the socket opens and acknowledges on connect', async () => {
    const { wrapper, store } = await mountPanel(s => {
      s.pendingQueueTakes['chat-1'] = [{ entry_id: 'a', text: 'recovered', images: ['shot.png'] }]
    })
    expect((wrapper.get('.chat-input').element as HTMLTextAreaElement).value).toBe('recovered')
    expect(store.pendingImagesFor('chat-1')).toEqual(['shot.png'])
    openSocket(store)
    socket.onopen?.()
    expect(send.mock.calls.map(call => JSON.parse(call[0]))).toContainEqual({ type: 'queue_take_ack', entry_id: 'a' })
    wrapper.unmount()
  })

  it('keeps the draft and queued message when the composer contains text', async () => {
    const { wrapper, store } = await mountPanel((s) => {
      s.streaming['chat-1'] = true
      queue(s, [{ id: 'a', text: 'queued' }])
    })
    openSocket(store)
    await wrapper.get('.chat-input').setValue('existing draft')
    wrapper.getComponent(QueuedMessageMenu).vm.$emit('edit')
    await nextTick()
    expect((wrapper.get('.chat-input').element as HTMLTextAreaElement).value).toBe('existing draft')
    expect(wrapper.get('.queued-chip').text()).toContain('queued')
    expect(wrapper.get('[role="status"].queue-edit-notice').text()).toContain('delete')
    expect(send).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('leaves the message queued if the chat is disconnected', async () => {
    const { wrapper } = await mountPanel((s) => {
      queue(s, [{ id: 'a', text: 'queued' }])
    })
    wrapper.getComponent(QueuedMessageMenu).vm.$emit('edit')
    await nextTick()
    expect((wrapper.get('.chat-input').element as HTMLTextAreaElement).value).toBe('')
    expect(wrapper.get('.queued-chip').text()).toContain('queued')
    expect(wrapper.get('.queue-edit-notice').text()).toContain('connection')
    wrapper.unmount()
  })

  it.each([
    { streaming: true, keys: {} },
    { streaming: true, keys: { metaKey: true } },
    { streaming: false, keys: { ctrlKey: true } },
    { streaming: false, keys: {} },
  ])('empty Enter sends only the first row (streaming=$streaming, keys=$keys)', async ({ streaming, keys }) => {
    const { wrapper, store } = await mountPanel(s => {
      s.streaming['chat-1'] = streaming
      queue(s, [{ id: 'b', text: 'first', waiting: !streaming }, { id: 'a', text: 'second', waiting: true }])
    })
    openSocket(store)
    const event = new KeyboardEvent('keydown', { key: 'Enter', cancelable: true, ...keys })
    wrapper.get('.chat-input').element.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(true)
    expect(send).toHaveBeenCalledOnce()
    expect(JSON.parse(send.mock.calls[0][0])).toEqual({
      type: 'queue_send_now', entry_ids: ['b'], ...(streaming ? { interrupt: true } : {}),
    })
    expect(store.queuedFor('chat-1').map(q => q.id)).toEqual(['b', 'a'])
    wrapper.unmount()
  })

  it('keeps composing, modified and repeated Enter from interrupting a reply', async () => {
    const { wrapper, store } = await mountPanel(s => {
      s.streaming['chat-1'] = true
      queue(s, [{ id: 'first', text: 'queued' }])
    })
    openSocket(store)
    const input = wrapper.get('.chat-input')
    for (const keys of [{ isComposing: true }, { shiftKey: true }, { altKey: true }, { repeat: true }]) {
      await input.trigger('keydown', { key: 'Enter', ...keys })
    }
    await input.setValue('draft')
    await input.trigger('keydown', { key: 'Enter' })
    await input.setValue('')
    store.pendingImages = ['draft.png']
    await input.trigger('keydown', { key: 'Enter' })
    expect(send).not.toHaveBeenCalled()
    expect(store.pendingImages).toEqual(['draft.png'])
    wrapper.unmount()
  })

  it('keeps a sole parked message manual across a running reply', async () => {
    const { wrapper, store } = await mountPanel(s => {
      s.streaming['chat-1'] = true
      queue(s, [{ id: 'a', text: 'one', waiting: true }])
    })
    openSocket(store)
    await wrapper.get('.chat-input').setValue('draft')
    expect(wrapper.find('.queued-send-now').exists()).toBe(false)
    expect(wrapper.get('.queued-state').text()).toBe('Waiting for you')
    const menu = wrapper.getComponent(QueuedMessageMenu)
    expect(menu.props('canSendNext')).toBe(true)
    store.streaming['chat-1'] = false
    await nextTick()
    expect(menu.props('canSendNext')).toBe(false)
    expect(wrapper.get('.queued-send-now').text()).toBe('Send now')
    store.streaming['chat-1'] = true
    await nextTick()
    expect(send).not.toHaveBeenCalled()
    menu.vm.$emit('next')
    expect(send).toHaveBeenCalledOnce()
    expect(JSON.parse(send.mock.calls[0][0])).toEqual({ type: 'queue_send_now', entry_ids: ['a'] })
    expect(store.queuedFor('chat-1')[0].waiting).toBe(true)
    expect((wrapper.get('.chat-input').element as HTMLTextAreaElement).value).toBe('draft')
    wrapper.unmount()
  })

  it('a running turn shows Send next inline only on waiting chips in a longer queue', async () => {
    const { wrapper, store } = await mountPanel((s) => {
      s.streaming['chat-1'] = true
      queue(s, [{ id: 'a', text: 'one' }, { id: 'b', text: 'two', waiting: true }])
    })
    openSocket(store)
    expect(wrapper.find('.queued-mode').exists()).toBe(false)
    expect(wrapper.find('.queued-send-all').exists()).toBe(false)
    const buttons = wrapper.findAll('.queued-send-now')
    expect(buttons.map(b => b.text())).toEqual(['Send next'])
    expect(buttons[0].attributes('title')).toBe('Run after this reply')
    await buttons[0].trigger('click')
    expect(JSON.parse(send.mock.calls[0][0])).toEqual({ type: 'queue_send_now', entry_ids: ['b'] })
    const labels = wrapper.findAll('.queued-chip .queued-state').map(l => l.text())
    expect(labels).toEqual(['Sends after this reply', 'Waiting'])
    wrapper.unmount()
  })

  it('folds a long queue behind the next message and says what still needs a decision', async () => {
    const { wrapper, store } = await mountPanel(s => {
      s.streaming['chat-1'] = true
      queue(s, ['one', 'two', 'three', 'four'].map((text, i) => ({ id: text, text, waiting: i < 2 })))
    })
    const texts = () => wrapper.findAll('.queued-chip .queued-text').map(row => row.text())
    expect(texts()).toEqual(['one'])
    expect(wrapper.findAll('.dock-pill').map(pill => pill.text())).toEqual(['3 more queued', '1 waiting for you'])
    await wrapper.get('.dock-strip').trigger('click')
    expect(texts()).toEqual(['one', 'two', 'three', 'four'])

    // Two rows fit without folding, and the next pile-up starts folded.
    queue(store, [{ id: 'three', text: 'three' }, { id: 'four', text: 'four' }])
    await nextTick()
    expect(texts()).toEqual(['three', 'four'])
    expect(wrapper.find('.dock-strip').exists()).toBe(false)
    queue(store, ['three', 'four', 'five'].map(text => ({ id: text, text })))
    await nextTick()
    expect(texts()).toEqual(['three'])
    wrapper.unmount()
  })

  it('can stop and send a single selected chip without editing the draft or queue locally', async () => {
    const { wrapper, store } = await mountPanel((s) => {
      s.streaming['chat-1'] = true
      queue(s, [{ id: 'a', text: 'one' }, { id: 'b', text: 'two', waiting: true }])
    })
    openSocket(store)
    await wrapper.get('.chat-input').setValue('unsent draft')
    const menus = wrapper.findAllComponents(QueuedMessageMenu)
    expect(menus.map(menu => menu.props())).toEqual([
      { streaming: true, canSendNext: false, canMoveUp: false, canMoveDown: false },
      { streaming: true, canSendNext: false, canMoveUp: false, canMoveDown: false },
    ])
    menus[1].vm.$emit('interrupt')
    expect(send).toHaveBeenCalledTimes(1)
    expect(JSON.parse(send.mock.calls[0][0])).toEqual({
      type: 'queue_send_now', entry_ids: ['b'], interrupt: true,
    })
    expect(wrapper.findAll('.queued-chip')).toHaveLength(2)
    expect((wrapper.get('.chat-input').element as HTMLTextAreaElement).value).toBe('unsent draft')
    wrapper.unmount()
  })

  it('reorders within each queue and never anchors a waiting move to a live entry', async () => {
    const { wrapper, store } = await mountPanel(s => {
      s.streaming['chat-1'] = true
      queue(s, [
        { id: 'w1', text: 'First waiting', waiting: true }, { id: 'w2', text: 'Second waiting', waiting: true },
        { id: 'l1', text: 'First live' }, { id: 'l2', text: 'Second live', waiting: false },
      ])
    })
    openSocket(store)
    await wrapper.get('.dock-strip').trigger('click')
    const menus = wrapper.findAllComponents(QueuedMessageMenu)
    expect(menus.map(menu => [menu.props('canMoveUp'), menu.props('canMoveDown')])).toEqual([
      [false, true], [true, false], [false, true], [true, false],
    ])
    store.reorderQueued('chat-1', 1, 2)
    expect(send).not.toHaveBeenCalled()
    menus[0].vm.$emit('down')
    expect(JSON.parse(send.mock.calls[0][0])).toEqual({ type: 'queue_reorder', entry_id: 'w1', before_id: null })
    menus[3].vm.$emit('up')
    expect(JSON.parse(send.mock.calls[1][0])).toEqual({ type: 'queue_reorder', entry_id: 'l2', before_id: 'l1' })
    expect(store.queuedFor('chat-1').map(q => q.id)).toEqual(['w2', 'w1', 'l2', 'l1'])
    wrapper.unmount()
  })

  it('explains a held follow-up, keeps manual actions separate and recovers on release', async () => {
    const manual = { id: 'a', text: 'manual', waiting: true }
    const held = { id: 'b', text: 'follow-up', waiting: true }
    const { wrapper, store } = await mountPanel(s => queue(s, [manual, { ...held, waiting: false }]))
    openSocket(store)
    socket.onmessage!({ data: JSON.stringify({ type: 'CUSTOM', name: 'ciao.queued', value: { ...held, settling: true } }) })
    await nextTick()
    const rows = wrapper.findAll('.queued-chip')
    expect(rows[1].get('.queued-state').text()).toBe('Waiting for the agent to finish replying')
    expect(rows[1].find('.queued-send-now').exists()).toBe(false)
    expect(rows[1].findComponent(QueuedMessageMenu).exists()).toBe(true)
    expect(rows[0].get('.queued-send-now').text()).toBe('Send now')
    expect(wrapper.find('.queued-send-all').exists()).toBe(false)
    store.sendQueuedNow('chat-1', ['a', 'b'])
    expect(send).not.toHaveBeenCalled()

    socket.onmessage!({ data: JSON.stringify({ type: 'CUSTOM', name: 'ciao.queue_state', value: { queue: [manual, held] } }) })
    await nextTick()
    await wrapper.get('.queued-send-all').trigger('click')
    expect(JSON.parse(send.mock.calls[0][0])).toEqual({ type: 'queue_send_now', entry_ids: ['a', 'b'] })
    wrapper.unmount()
  })

  it('restores a manual retry if a settling update never arrives', async () => {
    const { wrapper, store } = await mountPanel()
    openSocket(store)
    store.streaming['chat-1'] = true
    vi.useFakeTimers()
    try {
      socket.onmessage!({ data: JSON.stringify({ type: 'CUSTOM', name: 'ciao.queue_state', value: { queue: [{ id: 'b', text: 'follow-up', waiting: true, settling: true }] } }) })
      await nextTick()
      expect(wrapper.find('.queued-send-now').exists()).toBe(false)
      expect(wrapper.getComponent(QueuedMessageMenu).props('canSendNext')).toBe(false)
      store.streaming['chat-1'] = false
      await vi.advanceTimersByTimeAsync(30_000)
      expect(send).not.toHaveBeenCalled()
      await wrapper.get('.queued-send-now').trigger('click')
      expect(JSON.parse(send.mock.calls[0][0])).toEqual({ type: 'queue_send_now', entry_ids: ['b'] })
    } finally {
      vi.useRealTimers()
      wrapper.unmount()
    }
  })

  it('idle waiting chips offer Send now and Send all now', async () => {
    const { wrapper, store } = await mountPanel((s) => {
      queue(s, [{ id: 'a', text: 'one', waiting: true }, { id: 'b', text: 'two', waiting: true }])
    })
    openSocket(store)
    const all = wrapper.get('.queued-send-all')
    expect(all.text()).toBe('Send all now')
    await all.trigger('click')
    expect(JSON.parse(send.mock.calls[0][0])).toEqual({ type: 'queue_send_now', entry_ids: ['a', 'b'] })
    send.mockClear()
    const one = wrapper.findAll('.queued-send-now')
    expect(one.map(b => b.text())).toEqual(['Send now', 'Send now'])
    await one[1].trigger('click')
    expect(JSON.parse(send.mock.calls[0][0])).toEqual({ type: 'queue_send_now', entry_ids: ['b'] })
    wrapper.unmount()
  })

  it('Send all now is absent with a single waiting entry', async () => {
    const { wrapper } = await mountPanel((s) => {
      queue(s, [{ id: 'a', text: 'one', waiting: true }])
    })
    expect(wrapper.find('.queued-send-all').exists()).toBe(false)
    expect(wrapper.find('.queued-send-now').exists()).toBe(true)
    wrapper.unmount()
  })

  it('focus moves to the chip when its Send now is clicked and the chip stays', async () => {
    const { wrapper, store } = await mountPanel((s) => {
      queue(s, [{ id: 'a', text: 'one', waiting: true }])
    })
    openSocket(store)
    const sendNow = wrapper.get('.queued-send-now')
    ;(sendNow.element as HTMLElement).focus()
    await sendNow.trigger('click')
    await nextTick()
    expect(document.activeElement).toBe(wrapper.get('.queued-chip').element)
    wrapper.unmount()
  })

  it('re-focuses the composer when the focused chip unmounts', async () => {
    const { wrapper, store } = await mountPanel((s) => {
      s.streaming['chat-1'] = true
      queue(s, [{ id: 'a', text: 'one' }])
    })
    ;(wrapper.get('.queued-chip').element as HTMLElement).focus()
    expect(document.activeElement).toBe(wrapper.get('.queued-chip').element)
    store.queuedMessages['chat-1'] = []
    await nextTick()
    await nextTick()
    expect(document.activeElement).toBe(wrapper.get('.chat-input').element)
    wrapper.unmount()
  })

  it('focuses the composer bar instead of opening the keyboard on a narrow pane', async () => {
    const originalWidth = window.innerWidth
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 })
    try {
      const { wrapper, store } = await mountPanel((s) => {
        s.streaming['chat-1'] = true
        queue(s, [{ id: 'a', text: 'one' }])
      })
      ;(wrapper.get('.queued-chip').element as HTMLElement).focus()
      store.queuedMessages['chat-1'] = []
      await nextTick()
      await nextTick()
      expect(document.activeElement).toBe(wrapper.get('.composer-bar').element)
      wrapper.unmount()
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalWidth })
    }
  })
})
