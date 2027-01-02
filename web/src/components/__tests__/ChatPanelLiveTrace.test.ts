// @vitest-environment jsdom

import { toolCall, snapshot } from '../../test/agUiFixtures'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { defineComponent, h } from 'vue'
import { flushPromises, shallowMount, type VueWrapper } from '@vue/test-utils'
import { api } from '../../lib/api'
import { historyWindow, type ChatEvent } from '../../lib/agUi'
import { expandForkActivity } from '../../lib/runActivity'
import * as markdown from '../../lib/safeMarkdown'
import type { ChatInfo, ProjectInfo } from '../../lib/types'
import { useProjectStore } from '../../stores/projects'
import { useTaskStore } from '../../stores/tasks'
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

const ChildStub = defineComponent({
  name: 'ChildStub',
  setup() {
    return () => h('div')
  },
})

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
  models: ['haiku', 'sonnet', 'opus', 'fable'],
  default: 'sonnet',
  provider_models: { claude: ['haiku', 'sonnet', 'opus', 'fable'] },
  provider_defaults: { claude: 'sonnet' },
  thinking_levels: {},
  model_reasoning_levels: {},
  model_options: {},
  backends: { anthropic: true },
}

function makeProject(): ProjectInfo {
  return {
    project_id: 'project-1',
    name: 'General',
    workspace: 'personal',
    context: '',
    created_at: '',
    order: 0,
    vault_folder: '',
  }
}

function makeChat(chatId: string): ChatInfo {
  return {
    chat_id: chatId,
    project_id: 'project-1',
    title: chatId,
    model: 'sonnet',
    provider: 'opencode',
    mode: 'normal',
    session_id: '',
    created_at: '',
    archived: false,
  }
}

class MemoryStorage {
  private values = new Map<string, string>()
  getItem(key: string): string | null { return this.values.get(key) ?? null }
  setItem(key: string, value: string): void { this.values.set(key, value) }
  removeItem(key: string): void { this.values.delete(key) }
  clear(): void { this.values.clear() }
}

async function mountPanel(): Promise<{
  wrapper: VueWrapper
  store: ReturnType<typeof useProjectStore>
}> {
  const pinia = createPinia()
  setActivePinia(pinia)
  const store = useProjectStore()
  store.projects = [makeProject()]
  store.chats = [makeChat('chat-1')]
  store.activeChatId = 'chat-1'
  store.messages = { 'chat-1': [] }
  store.bootstrapped = true

  const taskStore = useTaskStore()
  vi.spyOn(taskStore, 'fetchSchedules').mockResolvedValue()

  vi.spyOn(api, 'get').mockImplementation((path: string) => {
    if (path === '/api/models') return Promise.resolve(MODELS_RESPONSE) as never
    if (path.startsWith('/api/commands')) return Promise.resolve({ commands: [], skills: [] }) as never
    return Promise.resolve([]) as never
  })

  const wrapper = shallowMount(ChatPanel, {
      props: { chatId: 'chat-1' },
    global: {
      plugins: [pinia],
      stubs: {
        ComposerSurface: false,
        PaneHeader: PaneHeaderStub,
        ModelSelector: ChildStub,
        ChatCommentPopover: ChatCommentPopoverStub,
        CommentComposePopover: ChildStub,
        RouterLink: ChildStub,
        ChatTurnActivity: false,
        AsyncComponentWrapper: false,
        SubagentCard: false,
      },
    },
  })
  await flushPromises()
  return { wrapper, store }
}

// Matches the constant of the same name in ChatPanel.vue.
const LIVE_UPDATE_RENDER_MS = 100
const MID = 'Mid-turn update that is long enough to once have been its own bubble. '.repeat(4)

function livePreviewKey(wrapper: VueWrapper): string {
  const transition = wrapper.findAllComponents({ name: 'Transition' })
    .find(candidate => candidate.attributes('name') === 'live-step')
  const slot = transition?.vm.$slots.default?.() as Array<{ key?: string | number | null; props?: { class?: string | string[] } }> | undefined
  const child = slot?.find(node => String(node.props?.class).includes('live-preview-text'))
  return String(child?.key)
}

function turnMessages() {
  return [
    { role: 'user' as const, content: 'do it', timestamp: '2026-08-30T13:23:00Z', turn_index: 0 },
    { role: 'assistant' as const, content: MID, timestamp: '2026-08-30T13:23:05Z' },
    { role: 'system' as const, content: '· read a.md', timestamp: '2026-08-30T13:23:06Z', tool_name: '_activity' },
    { role: 'assistant' as const, content: 'All done, final reply.', timestamp: '2026-08-30T13:23:10Z' },
  ]
}

function stubMetrics(el: Element, m: { scrollHeight: number; clientHeight: number; scrollTop: number }) {
  for (const [k, v] of Object.entries(m)) {
    Object.defineProperty(el, k, { configurable: true, writable: true, value: v })
  }
}

describe('ChatPanel live trace', () => {
  const scrollProto = Element.prototype as unknown as { scrollTo?: unknown }
  const originalScrollTo = scrollProto.scrollTo

  beforeEach(() => {
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: new MemoryStorage(),
    })
    localStorage.clear()
    scrollProto.scrollTo = function scrollTo() {}
  })

  afterEach(() => {
    // Mocks first: a spy on a fake timer would otherwise put the fake back.
    vi.restoreAllMocks()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    scrollProto.scrollTo = originalScrollTo
    localStorage.clear()
  })

  function activityPage(revision: string, full = false) {
    const events = [
      { type: 'RUN_STARTED', runId: 'one', threadId: 'chat-1', ciao: full ? {} : { activity_revision: revision } },
      { type: 'CUSTOM', name: 'ciao.user_echo', value: { text: 'Check the records', turn_index: 0 } },
      { type: 'TEXT_MESSAGE_CONTENT', messageId: 'p', delta: 'Checking.' },
      ...(full ? toolCall('Read', `${revision}.md`) : toolCall('Activity', '', 'tool', { activity_count: 3 })),
      { type: 'TEXT_MESSAGE_CONTENT', messageId: 'a', delta: 'Done.' },
      { type: 'RUN_FINISHED', runId: 'one', threadId: 'chat-1', timestamp: 10000,
        result: { text: 'Checking.Done.', usage: { input_tokens: '300' } } },
    ] as ChatEvent[]
    return { events, revision, total: 11, offset: 0, limit: 1, hasMore: true, nextOffset: 1 }
  }

  it('loads only the opened run, retries failures and caches detail without replacing the answer', async () => {
    const { wrapper, store } = await mountPanel()
    const get = vi.mocked(api.get).mockClear()
    get.mockResolvedValueOnce(activityPage('current'))
    await store.loadMessages('chat-1')
    await flushPromises()
    const summary = wrapper.get('.trace-summary')
    expect(summary.text()).toContain('3 tool calls')
    expect(wrapper.text()).toContain('Done.')
    expect(wrapper.text()).not.toContain('Checking.')
    const path = '/api/chats/chat-1/messages?activity_slot=10&revision=current'
    expect(get).not.toHaveBeenCalledWith(path)
    get.mockRejectedValueOnce(new Error('offline'))
    await summary.trigger('click')
    await flushPromises()
    expect(get).toHaveBeenCalledWith(path)
    get.mockResolvedValueOnce(activityPage('current', true))
    await wrapper.get('.trace-body [role=alert] button').trigger('click')
    await flushPromises()
    expect(wrapper.get('.trace-body').text()).toContain('current.md')
    await summary.trigger('click')
    await summary.trigger('click')
    await flushPromises()
    expect(get.mock.calls.filter(([url]) => url === path)).toHaveLength(2)
    expect(wrapper.text().match(/Done\./g)).toHaveLength(1)
    expect(store.messages['chat-1'].at(-1)?.usage?.input_tokens).toBe('300')
    wrapper.unmount()
  })

  it('refreshes a stale Activity slot beyond the latest page on Retry', async () => {
    const { wrapper, store } = await mountPanel()
    const older = { ...activityPage('before'), total: 51, offset: 50, nextOffset: null, hasMore: false }
    const recent = { ...activityPage('latest'), total: 51, limit: 50, nextOffset: 50 }
    store.messages['chat-1'] = [...historyWindow(older).rows, ...historyWindow(recent).rows]
    await flushPromises()
    const get = vi.mocked(api.get).mockClear()
    get.mockRejectedValueOnce(Object.assign(new Error('changed'), { status: 409 }))
    await wrapper.get('.trace-summary').trigger('click')
    await vi.dynamicImportSettled()
    await flushPromises()
    get.mockResolvedValueOnce(recent)
      .mockResolvedValueOnce({ ...older, events: activityPage('updated').events })
      .mockResolvedValueOnce(activityPage('updated', true))
    await wrapper.get('.trace-body [role=alert] button').trigger('click')
    await flushPromises()
    expect(get).toHaveBeenCalledWith('/api/chats/chat-1/messages?limit=1&activity=summary&offset=50')
    expect(get).toHaveBeenCalledWith('/api/chats/chat-1/messages?activity_slot=0&revision=updated')
    expect(wrapper.get('.trace-body').text()).toContain('updated.md')
    wrapper.unmount()
  })

  it('discards slow detail when a reconnect replaces the same slot', async () => {
    const { wrapper, store } = await mountPanel()
    store.messages['chat-1'] = historyWindow(activityPage('before')).rows
    await flushPromises()
    let release!: (value: unknown) => void
    vi.mocked(api.get).mockReturnValueOnce(new Promise(resolve => { release = resolve }))
      .mockResolvedValueOnce(activityPage('after', true))
    await wrapper.get('.trace-summary').trigger('click')
    expect(wrapper.find('.trace-loading').exists()).toBe(true)
    store.messages['chat-1'] = historyWindow(activityPage('after')).rows
    await flushPromises()
    release(activityPage('before', true))
    await flushPromises()
    expect(wrapper.get('.trace-body').text()).toContain('after.md')
    expect(wrapper.text()).not.toContain('before.md')
    wrapper.unmount()
  })

  it('copies resolved steps into a fork without copying the source chat revision', async () => {
    const { wrapper } = await mountPanel()
    const rows = historyWindow(activityPage('source')).rows
    vi.mocked(api.get).mockResolvedValueOnce(activityPage('source', true))
    const fork = await expandForkActivity('chat-1', rows)
    expect(fork.find(row => row.tool_name === '_activity')?.content).toContain('source.md')
    expect(fork.some(row => row.activity)).toBe(false)
    expect(rows.some(row => row.activity)).toBe(true)
    wrapper.unmount()
  })

  it('shows background work without changing foreground send and wake behavior', async () => {
    const { wrapper, store } = await mountPanel()
    store.runningAgents = { 'chat-1': 1, other: 2 }
    store.streaming['chat-1'] = true
    await flushPromises()
    expect(wrapper.find('.trace-block.live').exists()).toBe(true)
    expect(wrapper.find('.background-activity').exists()).toBe(false)
    store.streaming['chat-1'] = false
    await flushPromises()
    expect(wrapper.get('.background-activity').text()).toBe('1 subagent running')
    await wrapper.get('textarea').setValue('hello')
    expect(wrapper.get('.send-btn').attributes('aria-label')).toBe('Send message')
    expect(wrapper.get('.send-btn').attributes('disabled')).toBeUndefined()
    store.streaming['chat-1'] = true
    store.wakeStreaming['chat-1'] = true
    await flushPromises()
    expect(wrapper.find('.trace-block.live').exists()).toBe(true)
    expect(wrapper.find('.background-activity').exists()).toBe(false)
    store.streaming['chat-1'] = false
    store.wakeStreaming['chat-1'] = false
    store.runningAgents = { other: 2 }
    await flushPromises()
    expect(wrapper.find('.background-activity').exists()).toBe(false)
    wrapper.unmount()
  })

  it('shows live counts even before shell cards load', async () => {
    const { wrapper, store } = await mountPanel()
    store.runningAgents = { 'chat-1': 2 }
    store.runningShells = { 'chat-1': 1, other: 3 }
    await flushPromises()
    expect(wrapper.findAll('.background-activity > span').map(row => row.text())).toEqual(['2 subagents running', '1 shell running'])
    store.runningAgents = {}
    store.runningShells['chat-1'] = 2
    await flushPromises()
    expect(wrapper.get('.background-activity').text()).toBe('2 shells running')
    wrapper.unmount()
  })

  it('keeps the settled turn drawn while a wake streams after it', async () => {
    const { wrapper, store } = await mountPanel()
    store.messages['chat-1'] = turnMessages()
    store.projectStreaming['chat-1'] = true
    await flushPromises()
    // A user turn in flight: its buffer belongs to the live trace.
    expect(wrapper.findAll('.message-wrap.assistant')).toHaveLength(0)

    store.wakeStreaming['chat-1'] = true
    await flushPromises()
    const bubbles = wrapper.findAll('.message-wrap.assistant')
    expect(bubbles).toHaveLength(1)
    expect(bubbles[0].text()).toContain('All done, final reply.')
    expect(wrapper.find('.trace-block.live').exists()).toBe(true)
  })

  it('keeps the live trace collapsed by default while streaming', async () => {
    const { wrapper, store } = await mountPanel()
    store.messages['chat-1'] = turnMessages().slice(0, 1)
    store.streaming['chat-1'] = true
    await flushPromises()
    expect(wrapper.get('.trace-block.live').classes()).not.toContain('open')
    expect(wrapper.get('.trace-block.live .trace-summary').attributes('aria-expanded')).toBe('false')
    expect(wrapper.find('.trace-block.live .trace-body:not(.live-update)').exists()).toBe(false)
    expect(wrapper.get('.trace-block.live .live-preview').text()).toBe('Thinking…')
  })

  it('summarizes streamed text in the Working line without restarting per token', async () => {
    const { wrapper, store } = await mountPanel()
    store.messages['chat-1'] = turnMessages().slice(0, 1)
    store.streaming['chat-1'] = true
    store.streamingText['chat-1'] = 'private partial answer'
    await flushPromises()

    expect(wrapper.get('.trace-block.live .live-preview').text()).toBe('Writing response…')
    store.streamingText['chat-1'] = 'private partial answer, more tokens'
    await flushPromises()
    expect(wrapper.get('.trace-block.live .live-preview').text()).toBe('Writing response…')
    expect(wrapper.find('.trace-block.live .trace-body:not(.live-update)').exists()).toBe(false)
  })

  it('shows Working, Thinking… and Stop at once when a first message waits for its socket', async () => {
    const sockets: Array<{ onopen: (() => void) | null; open: () => void }> = []
    class LateWebSocket {
      static CONNECTING = 0
      static OPEN = 1
      static CLOSING = 2
      static CLOSED = 3
      readyState = LateWebSocket.CONNECTING
      onopen: (() => void) | null = null
      onmessage: ((event: { data: string }) => void) | null = null
      onclose: ((event: CloseEvent) => void) | null = null
      onerror: (() => void) | null = null
      send = vi.fn()
      close() { this.readyState = LateWebSocket.CLOSED; this.onclose?.({ code: 1000 } as CloseEvent) }
      constructor(public url: string) { sockets.push(this) }
      open() { this.readyState = LateWebSocket.OPEN; this.onopen?.() }
    }
    vi.stubGlobal('WebSocket', LateWebSocket)
    vi.useFakeTimers()
    const { wrapper, store } = await mountPanel()
    store.messages['chat-1'] = []

    // Home's first send happens before the new chat's socket is open.
    store.sendMessage('chat-1', 'First message')
    await flushPromises()

    expect(wrapper.get('.message-wrap.user').text()).toContain('First message')
    expect(wrapper.get('.trace-block.live .trace-summary').text()).toContain('Working')
    expect(wrapper.get('.live-preview-text').text()).toBe('Thinking…')
    expect(wrapper.find('.send-btn.is-stop').exists()).toBe(true)

    sockets[0].open()
    await vi.advanceTimersByTimeAsync(600)
    await flushPromises()
    expect(wrapper.get('.trace-block.live .trace-summary').text()).toContain('Working')
    expect(wrapper.find('.send-btn.is-stop').exists()).toBe(true)
    wrapper.unmount()
  })

  it('keeps Working mounted from the initial wait through tool results until the reply settles', async () => {
    vi.useFakeTimers()
    const { wrapper, send } = await mountWithSocket()
    const row = wrapper.get('.trace-block.live .trace-summary').element
    function expectStep(text: string) {
      expect(wrapper.get('.trace-block.live .trace-summary').element).toBe(row)
      expect(wrapper.get('.live-preview-text').text()).toBe(text)
      expect(wrapper.find('.send-btn.is-stop').exists()).toBe(true)
    }
    await vi.advanceTimersByTimeAsync(1200)
    send({ type: 'RUN_STARTED', threadId: 'chat', runId: 'run' })
    await flushPromises()
    expectStep('Thinking…')
    toolCall('Read', 'a.py', 'a').forEach(part => send(part))
    toolCall('Read', 'b.py', 'b').forEach(part => send(part))
    send({ type: 'TOOL_CALL_RESULT', messageId: 'r1', toolCallId: 'a', content: '' })
    await flushPromises()
    expectStep('Reading b.py')
    send({ type: 'TOOL_CALL_RESULT', messageId: 'r2', toolCallId: 'b', content: '' })
    await flushPromises()
    expectStep('Thinking…')
    const key = livePreviewKey(wrapper)
    await vi.advanceTimersByTimeAsync(5000)
    send({ type: 'REASONING_MESSAGE_CONTENT', messageId: 'm', delta: 'private marker' })
    await flushPromises()
    expectStep('Thinking…')
    expect(livePreviewKey(wrapper)).toBe(key)
    expect(wrapper.text()).not.toContain('private marker')
    send({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm2', delta: 'Done.' })
    await flushPromises()
    expectStep('Writing response…')
    send({ type: 'RUN_FINISHED', threadId: 'chat', runId: 'run', result: { text: 'Done.', session_id: 's1' } })
    await flushPromises()
    expect(wrapper.find('.trace-block.live').exists()).toBe(false)
    expect(wrapper.get('.message-wrap.assistant').text()).toContain('Done.')
    wrapper.unmount()
  })

  it('returns to the newest unfinished tool when parallel calls finish in reverse order', async () => {
    const { wrapper, send } = await mountWithSocket()
    toolCall('Read', 'a.py', 'a').forEach(part => send(part))
    await flushPromises()
    const first = livePreviewKey(wrapper)
    toolCall('Read', 'b.py', 'b').forEach(part => send(part))
    await flushPromises()
    expect(wrapper.get('.live-preview-text').text()).toBe('Reading b.py')
    send({ type: 'TOOL_CALL_RESULT', messageId: 'r2', toolCallId: 'b', content: '' })
    await flushPromises()
    expect(wrapper.get('.live-preview-text').text()).toBe('Reading a.py')
    expect(livePreviewKey(wrapper)).toBe(first)
    send({ type: 'TOOL_CALL_RESULT', messageId: 'r1', toolCallId: 'a', content: '' })
    await flushPromises()
    expect(wrapper.get('.live-preview-text').text()).toBe('Thinking…')
    wrapper.unmount()
  })

  it('keeps a completed call settled through a fuller summary until a new ID arrives', async () => {
    const { wrapper, send, store } = await mountWithSocket()
    toolCall('Read', '', 'a').forEach(part => send(part))
    send({ type: 'TOOL_CALL_RESULT', messageId: 'r', toolCallId: 'a', content: '' })
    await flushPromises()
    expect(wrapper.get('.live-preview-text').text()).toBe('Thinking…')
    toolCall('Read', 'a.py', 'a').forEach(part => send(part))
    await flushPromises()
    expect(store.currentTimeline[0]).toMatchObject({ content: expect.stringContaining('a.py') })
    expect(wrapper.get('.live-preview-text').text()).toBe('Thinking…')
    toolCall('Read', 'a.py', 'b').forEach(part => send(part))
    await flushPromises()
    expect(wrapper.get('.live-preview-text').text()).toBe('Reading a.py')
    wrapper.unmount()
  })

  it('keeps a pending permission visible after the preceding call finishes', async () => {
    const { wrapper, send } = await mountWithSocket()
    toolCall('Read', 'a.py', 'a').forEach(part => send(part))
    send({ type: 'TOOL_CALL_RESULT', messageId: 'r', toolCallId: 'a', content: '' })
    send({ type: 'CUSTOM', name: 'ciao.permission_request', value: { request_id: 'b', tool_name: 'shell', message: 'Approve shell?' } })
    await flushPromises()
    expect(wrapper.get('.live-preview-text').text()).toBe('Permission: shell - Approve shell?')
    send({ type: 'CUSTOM', name: 'ciao.permission_resolved', value: { request_id: 'b' } })
    await flushPromises()
    expect(wrapper.get('.live-preview-text').text()).toBe('Thinking…')
    wrapper.unmount()
  })

  it.each([
    ['Edit', { file_touch: { file_path: 'a.py', action: 'edit' } }],
    ['Bash', { shell: true }],
    ['Read', {}],
  ] as const)('stops naming %s when its call fails', async (tool, details) => {
    const { wrapper, send } = await mountWithSocket()
    toolCall(tool, 'a.py', 'call', details).forEach(part => send(part))
    send({ type: 'TOOL_CALL_RESULT', messageId: 'r', toolCallId: 'call', content: '', ciao: { is_error: true } })
    await flushPromises()
    expect(wrapper.get('.live-preview-text').text()).toBe('Thinking…')
    wrapper.unmount()
  })

  it('keys the preview to its selected phase and logical tool activity', async () => {
    const { wrapper, store, send } = await mountWithSocket()
    toolCall('shell', 'ls', 'tool-a').forEach(part => send(part))
    await flushPromises()
    const toolKey = livePreviewKey(wrapper)
    expect(wrapper.get('.live-preview-text').text()).toBe('shell ls')
    const timelineHistory = JSON.stringify(store.currentTimeline)

    store.streamingText['chat-1'] = 'first response token'
    await flushPromises()
    const responseKey = livePreviewKey(wrapper)
    expect(responseKey).not.toBe(toolKey)
    expect(wrapper.get('.live-preview-text').text()).toBe('Writing response…')
    store.streamingText['chat-1'] = 'first response token plus more'
    await flushPromises()
    expect(livePreviewKey(wrapper)).toBe(responseKey)

    store.streamingText['chat-1'] = ''
    store.streamingThinking['chat-1'] = 'private reasoning'
    await flushPromises()
    const thinkingKey = livePreviewKey(wrapper)
    expect(thinkingKey).not.toBe(responseKey)
    expect(wrapper.get('.live-preview-text').text()).toBe('Thinking…')
    store.streamingThinking['chat-1'] = ''
    store.streamingText['chat-1'] = 'next answer token'
    await flushPromises()
    expect(livePreviewKey(wrapper)).not.toBe(thinkingKey)
    expect(wrapper.get('.live-preview-text').text()).toBe('Writing response…')
    expect(JSON.stringify(store.currentTimeline)).toBe(timelineHistory)

    store.streamingText['chat-1'] = ''
    toolCall('shell', 'ls', 'tool-b').forEach(part => send(part))
    await flushPromises()
    const repeatedToolKey = livePreviewKey(wrapper)
    expect(repeatedToolKey).not.toBe(toolKey)
    expect(wrapper.get('.live-preview-text').text()).toBe('shell ls')
    expect(store.currentTimeline).toHaveLength(1)
    const [entry] = store.currentTimeline
    expect(entry.kind).toBe('tool')
    expect(entry.kind === 'tool' ? entry.content.match(/shell ls/g) : null).toHaveLength(2)
  })

  it('shows what a resumed subagent is doing once the main update has ended', async () => {
    // chat-73e4e000: a Claude background Agent's launch ack settles its card,
    // SendMessage resumes it, the main agent writes an update and goes quiet
    // while the subagent's own calls stream under the settled card.
    const { wrapper, store, send } = await mountWithSocket()
    toolCall('Agent', '[general-purpose] Fix the retry', 'agent').forEach(part => send(part))
    send({ type: 'TOOL_CALL_RESULT', messageId: 'r', toolCallId: 'agent', content: '' })
    toolCall('SendMessage', 'aee6a279', 'send').forEach(part => send(part))
    send({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: "I've sent the original agent back to fix these." })
    await flushPromises()
    expect(wrapper.get('.live-preview-text').text()).toBe('Writing response…')
    const responseKey = livePreviewKey(wrapper)

    toolCall('Bash', 'pytest -n auto tests/', 'child', { parent_tool_use_id: 'agent' }).forEach(part => send(part))
    await flushPromises()
    expect(store.currentStreamingText).toBe("I've sent the original agent back to fix these.")
    expect(wrapper.get('.live-preview-text').text()).toBe('Subagent · pytest -n auto tests/')
    expect(livePreviewKey(wrapper)).not.toBe(responseKey)
    expect(wrapper.text()).not.toContain('Sharing an update')
    // The trace stays one line until the reader opens it.
    expect(wrapper.find('.trace-block.live .trace-body:not(.live-update)').exists()).toBe(false)

    toolCall('Edit', 'web/src/components/ChatPanel.vue', 'child-2', { parent_tool_use_id: 'agent', file_touch: { file_path: 'web/src/components/ChatPanel.vue', action: 'edit' } }).forEach(part => send(part))
    await flushPromises()
    expect(wrapper.get('.live-preview-text').text()).toBe('Subagent · Editing ChatPanel.vue')

    // Opening the trace shows the settled card working again, its steps inside, newest last.
    await wrapper.get('.trace-block.live .trace-summary').trigger('click')
    await vi.dynamicImportSettled()
    const card = wrapper.get('.trace-step--subagent .subagent-card')
    expect(card.get('.subagent-card-state-label').text()).toBe('Running')
    expect(card.get('.subagent-card-toggle').attributes('aria-expanded')).toBe('true')
    const body = card.get('.subagent-card-body').text()
    expect(body.indexOf('pytest -n auto tests/')).toBeLessThan(body.indexOf('ChatPanel.vue'))

    // The main agent speaks again: its own step is the current one.
    toolCall('shell', 'ls', 'main').forEach(part => send(part))
    await flushPromises()
    expect(wrapper.get('.live-preview-text').text()).toBe('shell ls')
    expect(card.get('.subagent-card-state-label').text()).toBe('Done')
  })

  it('says waiting for a subagent when its latest event names no step', async () => {
    const { wrapper, send } = await mountWithSocket()
    toolCall('Agent', '[general] Look around', 'agent').forEach(part => send(part))
    send({ type: 'TOOL_CALL_RESULT', messageId: 'r', toolCallId: 'agent', content: '' })
    send({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: 'Back soon.' })
    toolCall('Read', 'a.py', 'nested', { parent_tool_use_id: 'agent' }).forEach(part => send(part))
    send({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: 'thinking aloud', ciao: { parent_tool_use_id: 'nested-agent' } })
    await flushPromises()
    expect(wrapper.get('.live-preview-text').text()).toBe('Waiting for subagent…')
  })

  it('names the background work a finished update is waiting on', async () => {
    const { wrapper, store, send } = await mountWithSocket()
    // OpenCode shape: the launch ack keeps the card running and the engine counts it.
    toolCall('subagent', '[general] Check', 'agent').forEach(part => send(part))
    send({ type: 'TOOL_CALL_RESULT', messageId: 'r', toolCallId: 'agent', content: '', ciao: { background: true } })
    send({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: 'Started the check; I will report back.' })
    toolCall('read', 'a.py', 'child', { parent_tool_use_id: 'agent' }).forEach(part => send(part))
    await flushPromises()
    expect(wrapper.get('.live-preview-text').text()).toBe('Subagent · Reading a.py')

    // With two subagents in the turn, the description says which one.
    toolCall('subagent', '[general] Check more', 'agent-2').forEach(part => send(part))
    send({ type: 'TOOL_CALL_RESULT', messageId: 'r', toolCallId: 'agent-2', content: '', ciao: { background: true } })
    toolCall('read', 'b.py', 'child-2', { parent_tool_use_id: 'agent-2' }).forEach(part => send(part))
    await flushPromises()
    expect(wrapper.get('.live-preview-text').text()).toBe('Check more · Reading b.py')

    // The main agent's update ends while both still run.
    send({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: 'Both are running.' })
    store.streamingText['chat-1'] = ''
    store.timelineFor('chat-1').push({ kind: 'text', content: 'Both are running.' })
    await flushPromises()
    expect(wrapper.get('.live-preview-text').text()).toBe('Waiting for 2 background agents…')

    // Finished text with no live evidence of what follows: the plain word.
    send({ type: 'TOOL_CALL_RESULT', messageId: 'r', toolCallId: 'agent', content: '', ciao: { subagent_status: 'completed' } })
    send({ type: 'TOOL_CALL_RESULT', messageId: 'r', toolCallId: 'agent-2', content: '', ciao: { subagent_status: 'completed' } })
    await flushPromises()
    expect(wrapper.get('.live-preview-text').text()).toBe('Waiting…')
  })

  it('does not change the preview key when elapsed time advances', async () => {
    vi.useFakeTimers()
    const { wrapper, send } = await mountWithSocket()
    toolCall('shell', 'ls', 'tool-a').forEach(part => send(part))
    await flushPromises()
    const initialKey = livePreviewKey(wrapper)
    const initialMeta = wrapper.get('.trace-meta').text()

    await vi.advanceTimersByTimeAsync(1100)
    await flushPromises()

    expect(wrapper.get('.trace-meta').text()).not.toBe(initialMeta)
    expect(livePreviewKey(wrapper)).toBe(initialKey)
    vi.useRealTimers()
  })

  it('marks a failed tool call on its own activity line', async () => {
    const sockets: FakeWebSocket[] = []
    class FakeWebSocket {
      static CONNECTING = 0
      static OPEN = 1
      static CLOSING = 2
      static CLOSED = 3
      readyState = FakeWebSocket.OPEN
      onmessage: ((event: { data: string }) => void) | null = null
      onclose: ((event: CloseEvent) => void) | null = null
      onerror: (() => void) | null = null
      #onopen: (() => void) | null = null
      get onopen() { return this.#onopen }
      set onopen(fn: (() => void) | null) {
        this.#onopen = fn
        fn?.()
      }
      constructor(public url: string) { sockets.push(this) }
      send = vi.fn()
      close(code?: number) {
        this.readyState = FakeWebSocket.CLOSED
        this.onclose?.({ code } as CloseEvent)
      }
    }
    vi.stubGlobal('WebSocket', FakeWebSocket)
    try {
      const { wrapper, store } = await mountPanel()
      store.messages['chat-1'] = turnMessages().slice(0, 1)
      store.streaming['chat-1'] = true
      store.connectWs('chat-1')
      await flushPromises()
      const socket = sockets[sockets.length - 1]
      const send = (event: Record<string, unknown>) => socket.onmessage?.({ data: JSON.stringify(event) })
      toolCall('shell', 'ls', 'c1').forEach(part => send(part))
      toolCall('shell', 'exit 1', 'c2').forEach(part => send(part))
      send({ type: 'TOOL_CALL_RESULT', messageId: 'r', toolCallId: 'c2', content: '', ciao: { tool_name: 'shell', is_error: true } })
      await flushPromises()
      await wrapper.get('.trace-block.live .trace-summary').trigger('click')
      const lines = wrapper.findAll('.trace-step--tool .activity-line')
      expect(lines).toHaveLength(2)
      expect(lines[1].classes()).toContain('failed')
      expect(lines[0].classes()).not.toContain('failed')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  async function mountWithSocket() {
    const sockets: Array<{ onmessage: ((event: { data: string }) => void) | null }> = []
    class FakeWebSocket {
      static CONNECTING = 0
      static OPEN = 1
      static CLOSING = 2
      static CLOSED = 3
      readyState = FakeWebSocket.OPEN
      onmessage: ((event: { data: string }) => void) | null = null
      onclose: ((event: CloseEvent) => void) | null = null
      onerror: (() => void) | null = null
      #onopen: (() => void) | null = null
      get onopen() { return this.#onopen }
      set onopen(fn: (() => void) | null) {
        this.#onopen = fn
        fn?.()
      }
      constructor(public url: string) { sockets.push(this) }
      send = vi.fn()
      close(code?: number) {
        this.readyState = FakeWebSocket.CLOSED
        this.onclose?.({ code } as CloseEvent)
      }
    }
    vi.stubGlobal('WebSocket', FakeWebSocket)
    const { wrapper, store } = await mountPanel()
    store.messages['chat-1'] = turnMessages().slice(0, 1)
    store.streaming['chat-1'] = true
    store.connectWs('chat-1')
    await flushPromises()
    const socket = sockets[sockets.length - 1]
    const send = (event: Record<string, unknown>) => socket.onmessage?.({ data: JSON.stringify(event) })
    return { wrapper, store, send }
  }

  describe('latest interim update', () => {
    const FIRST = 'The independent review found no serious bugs. I have sent the original agent back to fix these:\n\n1. one\n2. two'
    const SECOND = 'All six fixes are in; running the full suite again.'

    function liveUpdate(wrapper: VueWrapper) {
      return wrapper.find('.trace-block.live .live-update')
    }
    function announcement(wrapper: VueWrapper): string {
      return wrapper.get('.trace-block.live > .sr-only[aria-live="polite"]').text()
    }

    it('shows streaming text under the collapsed Working line from its first words', async () => {
      const { wrapper, send } = await mountWithSocket()
      toolCall('Agent', '[general-purpose] Fix the review', 'agent').forEach(part => send(part))
      send({ type: 'TOOL_CALL_RESULT', messageId: 'r', toolCallId: 'agent', content: '' })
      send({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: 'The independent review' })
      await flushPromises()
      // Visible while it streams; the Working line still names the phase.
      expect(wrapper.get('.live-preview-text').text()).toBe('Writing response…')
      expect(liveUpdate(wrapper).text()).toBe('The independent review')
      const key = liveUpdate(wrapper).attributes('data-update-key')
      // Not announced per token: only a finished step is announced.
      expect(announcement(wrapper)).toBe('')

      send({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: FIRST.slice('The independent review'.length) })
      await new Promise(resolve => setTimeout(resolve, 150))
      await flushPromises()
      expect(liveUpdate(wrapper).text()).toContain('The independent review found no serious bugs.')
      expect(announcement(wrapper)).toBe('')

      toolCall('Bash', 'pytest', 'child', { parent_tool_use_id: 'agent' }).forEach(part => send(part))
      await flushPromises()
      expect(wrapper.find('.trace-block.live .trace-body:not(.live-update)').exists()).toBe(false)
      const update = liveUpdate(wrapper)
      // The parent text can still grow while the child runs: no remount
      // or announcement of a potentially incomplete sentence.
      expect(update.attributes('data-update-key')).toBe(key)
      // Rendered as trace text (markdown), not as a one-line summary.
      expect(update.get('.live-update-body').classes()).toContain('trace-text')
      expect(update.findAll('.live-update-body li')).toHaveLength(2)
      expect(wrapper.get('.live-preview-text').text()).toBe('Subagent · pytest')
      expect(announcement(wrapper)).toBe('')
      // A short update fits: no Show more (jsdom reports no overflow).
      expect(update.find('.live-update-more').exists()).toBe(false)

      // Only the parent's next tool commits and announces the update.
      toolCall('Edit', 'a.py', 'child-2', { parent_tool_use_id: 'agent' }).forEach(part => send(part))
      await flushPromises()
      expect(announcement(wrapper)).toBe('')
      toolCall('shell', 'ls', 'main').forEach(part => send(part))
      await flushPromises()
      expect(wrapper.get('.live-preview-text').text()).toBe('shell ls')
      expect(liveUpdate(wrapper).text()).toContain('The independent review found no serious bugs.')
      expect(announcement(wrapper)).toBe('Update: The independent review found no serious bugs. I have sent the original agent back to fix these: one two')
    })

    it('shows an update followed by nothing', async () => {
      // A Claude background agent can run silently after the update: no event
      // ever commits the text, and it used to stay invisible.
      const { wrapper, send } = await mountWithSocket()
      toolCall('Agent', '[general-purpose] Fix the review', 'agent').forEach(part => send(part))
      send({ type: 'TOOL_CALL_RESULT', messageId: 'r', toolCallId: 'agent', content: '' })
      send({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: FIRST })
      await flushPromises()
      expect(liveUpdate(wrapper).text()).toContain('The independent review found no serious bugs.')
      expect(liveUpdate(wrapper).findAll('li')).toHaveLength(2)
    })

    it('replaces the update with the next one as soon as it starts, and announces each once', async () => {
      const { wrapper, send } = await mountWithSocket()
      send({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: FIRST })
      toolCall('shell', 'ls', 'a').forEach(part => send(part))
      await flushPromises()
      const firstKey = liveUpdate(wrapper).attributes('data-update-key')
      expect(announcement(wrapper)).toContain('The independent review')

      send({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: SECOND })
      await flushPromises()
      expect(wrapper.findAll('.trace-block.live .live-update')).toHaveLength(1)
      expect(liveUpdate(wrapper).text()).toBe(SECOND)
      expect(liveUpdate(wrapper).attributes('data-update-key')).not.toBe(firstKey)
      // Still streaming: the previous announcement stands.
      expect(announcement(wrapper)).toContain('The independent review')

      toolCall('shell', 'pytest', 'b').forEach(part => send(part))
      await flushPromises()
      expect(liveUpdate(wrapper).text()).toBe(SECOND)
      expect(liveUpdate(wrapper).text()).not.toContain('independent review')
      expect(announcement(wrapper)).toBe(`Update: ${SECOND}`)
    })

    it('offers Show more only when the update is clipped, and resets it for the next update', async () => {
      const { wrapper, send } = await mountWithSocket()
      const height = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
        return this.classList.contains('live-update-body') ? 400 : 0
      })
      const client = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
        return this.classList.contains('live-update-body') ? 217 : 0
      })
      send({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: `${FIRST}\n\n${'More detail. '.repeat(80)}` })
      toolCall('shell', 'ls', 'a').forEach(part => send(part))
      await flushPromises()
      const more = wrapper.get('.live-update-more')
      expect(more.text()).toBe('Show more')
      expect(more.attributes('aria-expanded')).toBe('false')
      expect(more.attributes('aria-controls')).toBe(wrapper.get('.live-update-body').attributes('id'))
      expect(liveUpdate(wrapper).classes()).toContain('live-update--clipped')

      await more.trigger('click')
      await flushPromises()
      expect(wrapper.get('.live-update-more').text()).toBe('Show less')
      expect(wrapper.get('.live-update-more').attributes('aria-expanded')).toBe('true')
      expect(wrapper.get('.live-update-body').classes()).toContain('live-update-body--expanded')
      expect(liveUpdate(wrapper).classes()).not.toContain('live-update--clipped')

      // The next update starts clipped again.
      send({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: `${SECOND} ${'Again. '.repeat(120)}` })
      toolCall('shell', 'pytest', 'b').forEach(part => send(part))
      await flushPromises()
      expect(wrapper.get('.live-update-more').text()).toBe('Show more')
      expect(wrapper.get('.live-update-body').classes()).not.toContain('live-update-body--expanded')
      height.mockRestore()
      client.mockRestore()
    })

    it('draws the collapsed update as the trace\'s text step, not as a reply', async () => {
      const { wrapper, send } = await mountWithSocket()
      send({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: FIRST })
      await flushPromises()
      // While it streams: the open trace's streaming text step, glyph lit.
      let update = liveUpdate(wrapper)
      expect(update.classes()).toContain('trace-body')
      let step = update.get('.trace-step')
      expect(step.classes()).toEqual(expect.arrayContaining(['trace-step--note', 'trace-step--now']))
      const icon = step.get('.trace-step-icon')
      expect(icon.attributes('aria-hidden')).toBe('true')
      expect(icon.get('svg path').attributes('d')).toBe('M4 5h16v11H9l-5 4z')
      expect(step.get('.live-update-body').classes()).toContain('trace-text')
      // Nothing about it reads as an answer.
      expect(update.find('.message-content').exists()).toBe(false)
      expect(update.element.closest('.message, [data-msg-role]')).toBeNull()

      // Committed by a later call: the same step, glyph no longer lit.
      toolCall('shell', 'ls', 'a').forEach(part => send(part))
      await flushPromises()
      update = liveUpdate(wrapper)
      step = update.get('.trace-step.trace-step--note')
      expect(step.classes()).not.toContain('trace-step--now')

      // The open trace draws the same step with the same glyph and text class.
      await wrapper.get('.trace-block.live .trace-summary').trigger('click')
      const expanded = wrapper.findAll('.trace-block.live .trace-body .trace-step--note')
        .filter(el => el.text().includes('independent review'))
      expect(expanded).toHaveLength(1)
      expect(expanded[0].get('.trace-step-icon svg path').attributes('d')).toBe('M4 5h16v11H9l-5 4z')
      expect(expanded[0].find('.trace-text').exists()).toBe(true)
    })

    it('does not show the update twice while the trace is expanded', async () => {
      const { wrapper, send } = await mountWithSocket()
      send({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: FIRST })
      toolCall('shell', 'ls', 'a').forEach(part => send(part))
      await flushPromises()
      expect(liveUpdate(wrapper).exists()).toBe(true)

      await wrapper.get('.trace-block.live .trace-summary').trigger('click')
      expect(liveUpdate(wrapper).exists()).toBe(false)
      const copies = wrapper.findAll('.trace-block.live .trace-text').filter(el => el.text().includes('independent review'))
      expect(copies).toHaveLength(1)
      expect(copies[0].element.closest('.trace-body')).not.toBeNull()
      expect(copies[0].element.closest('.live-update')).toBeNull()

      await wrapper.get('.trace-block.live .trace-summary').trigger('click')
      expect(liveUpdate(wrapper).text()).toContain('independent review')
    })

    it('removes the pinned copy when the final message arrives and folds it into the trace', async () => {
      const { wrapper, send } = await mountWithSocket()
      send({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: FIRST })
      toolCall('shell', 'ls', 'a').forEach(part => send(part))
      await flushPromises()
      expect(liveUpdate(wrapper).exists()).toBe(true)

      send({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: 'Everything is fixed and merged.' })
      send({ type: 'RUN_FINISHED', threadId: 'chat', runId: 'run', result: { text: 'Everything is fixed and merged.', session_id: 's1' } })
      await flushPromises()
      expect(wrapper.find('.trace-block.live').exists()).toBe(false)
      expect(wrapper.find('.live-update').exists()).toBe(false)
      const bubbles = wrapper.findAll('.message.assistant')
      expect(bubbles).toHaveLength(1)
      expect(bubbles[0].text()).toContain('Everything is fixed and merged.')
      expect(bubbles[0].text()).not.toContain('independent review')
      // Still reachable by expanding the finished turn's trace.
      const trace = wrapper.findAll('.trace-block').at(-1)!
      expect(trace.classes()).not.toContain('open')
      await trace.get('.trace-summary').trigger('click')
      expect(wrapper.findAll('.trace-block').at(-1)!.text()).toContain('The independent review found no serious bugs.')
    })

    // Streams REPLY as the final reply and ends the turn. The streaming text
    // starts 300px down the viewport (600px tall) and the reply, once drawn,
    // starts 700px down; its whole bubble is `replyHeight` tall.
    async function handOver(opts: { replyHeight: number; scrolledUp?: boolean }) {
      const { wrapper, send } = await mountWithSocket()
      const REPLY = 'All six findings are fixed and the suite passes.\n\nThe PR is ready for your review.'
      send({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: FIRST })
      toolCall('shell', 'ls', 'a').forEach(part => send(part))
      send({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: REPLY })
      await flushPromises()
      expect(liveUpdate(wrapper).text()).toContain('The PR is ready for your review.')

      const messages = wrapper.get('.messages').element as HTMLElement
      stubMetrics(messages, { scrollHeight: 9000, clientHeight: 600, scrollTop: 8400 })
      // The drawn reply adds 1000px below where the clipped update ended.
      Object.defineProperty(messages, 'scrollHeight', { configurable: true, get: () => messages.querySelector('.live-update') ? 9000 : 10000 })
      await wrapper.get('.messages').trigger('scroll')
      if (opts.scrolledUp) {
        messages.dispatchEvent(new WheelEvent('wheel', { deltaY: -100 }))
        messages.scrollTop = 3000
        await wrapper.get('.messages').trigger('scroll')
      }
      const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
        const top = this.classList.contains('live-update-body') ? 300
          : this.matches('.message.assistant .message-content') ? 700 : 0
        return { top, bottom: top, left: 0, right: 0, width: 0, height: 0, x: 0, y: top, toJSON: () => ({}) } as DOMRect
      })
      const height = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
        return this.dataset.msgRole === 'assistant' ? opts.replyHeight : 0
      })
      send({ type: 'RUN_FINISHED', threadId: 'chat', runId: 'run', result: { text: REPLY, session_id: 's1' } })
      await flushPromises()
      rect.mockRestore()
      height.mockRestore()
      expect(wrapper.find('.trace-block.live').exists()).toBe(false)
      expect(wrapper.find('.live-update').exists()).toBe(false)
      // Exactly one copy of the reply: the bubble, not the trace as well.
      expect(wrapper.text().split('The PR is ready for your review.')).toHaveLength(2)
      const bubbles = wrapper.findAll('.message.assistant')
      expect(bubbles).toHaveLength(1)
      expect(bubbles[0].text()).toContain('The PR is ready for your review.')
      return messages
    }

    it('lands a streamed final reply that fits the viewport at the bottom, once', async () => {
      const messages = await handOver({ replyHeight: 200 })
      // Its actions show and nothing covers its last line.
      expect(messages.scrollTop).toBe(10000)
    })

    it('follows a clipped update to the end of a reply taller than the viewport', async () => {
      const messages = await handOver({ replyHeight: 900 })
      expect(messages.scrollTop).toBe(messages.scrollHeight)
    })

    it('leaves a reader who scrolled up where they are at the handover', async () => {
      const messages = await handOver({ replyHeight: 200, scrolledUp: true })
      expect(messages.scrollTop).toBe(3000)
    })
  })

  it('draws a subagent call as a card with its child lines inside it', async () => {
    try {
      const { wrapper, send } = await mountWithSocket()
      toolCall('Agent', '[general] Explore the repo', 'p1').forEach(part => send(part))
      toolCall('Read', 'a.py', 'c1', { parent_tool_use_id: 'p1' }).forEach(part => send(part))
      await flushPromises()
      await wrapper.get('.trace-block.live .trace-summary').trigger('click')
      await vi.dynamicImportSettled()
      const card = wrapper.get('.trace-step--subagent .subagent-card')
      expect(card.get('.subagent-card-title').text()).toBe('Subagent: Explore the repo')
      expect(card.get('.subagent-card-toggle').attributes('aria-expanded')).toBe('true')
      const lines = card.findAll('.subagent-card-body .activity-line')
      expect(lines).toHaveLength(1)
      expect(lines[0].text()).toMatch(/Read a\.py$/)
      expect(wrapper.findAll('.trace-step--tool .activity-line')).toHaveLength(0)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('stops naming a permission request once it is answered (#1618)', async () => {
    try {
      const { wrapper, send } = await mountWithSocket()
      toolCall('shell', 'ls', 'c1').forEach(part => send(part))
      send({ type: 'CUSTOM', name: 'ciao.permission_request', value: { request_id: 'c1', tool_name: 'shell', message: 'Approve use of shell?' } })
      await flushPromises()
      expect(wrapper.get('.trace-block.live .live-preview').text()).toBe('Permission: shell - Approve use of shell?')
      const pendingKey = livePreviewKey(wrapper)
      send({ type: 'CUSTOM', name: 'ciao.permission_resolved', value: { request_id: 'c1' } })
      await flushPromises()
      expect(wrapper.get('.trace-block.live .live-preview').text()).toBe('shell ls')
      expect(livePreviewKey(wrapper)).not.toBe(pendingKey)
      await wrapper.get('.trace-block.live .trace-summary').trigger('click')
      expect(wrapper.findAll('.trace-step--tool .activity-line')).toHaveLength(2)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('returns to Thinking after a denied permission (#1618)', async () => {
    try {
      const { wrapper, send } = await mountWithSocket()
      toolCall('shell', 'ls', 'c1').forEach(part => send(part))
      send({ type: 'CUSTOM', name: 'ciao.permission_request', value: { request_id: 'c1', tool_name: 'shell', message: 'Approve use of shell?' } })
      send({ type: 'CUSTOM', name: 'ciao.permission_resolved', value: { request_id: 'c1' } })
      send({ type: 'CUSTOM', name: 'ciao.tool_denied', value: { tool_use_id: 'c1' } })
      await flushPromises()
      expect(wrapper.get('.trace-block.live .live-preview').text()).toBe('Thinking…')
      expect(wrapper.get('.trace-block.live .live-preview-text').attributes('aria-hidden')).toBeUndefined()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('resets the live trace collapsed for the next turn', async () => {
    const { wrapper, store } = await mountPanel()
    store.messages['chat-1'] = turnMessages().slice(0, 1)
    store.streaming['chat-1'] = true
    await flushPromises()
    expect(wrapper.get('.trace-block.live').classes()).not.toContain('open')
    await wrapper.get('.trace-block.live .trace-summary').trigger('click')
    expect(wrapper.get('.trace-block.live').classes()).toContain('open')

    store.streaming['chat-1'] = false
    await flushPromises()
    store.streaming['chat-1'] = true
    await flushPromises()
    expect(wrapper.get('.trace-block.live').classes()).not.toContain('open')
    await wrapper.get('.trace-block.live .trace-summary').trigger('click')

    store.chats = [...store.chats, makeChat('chat-2')]
    store.messages['chat-2'] = turnMessages().slice(0, 1)
    store.streaming['chat-2'] = true
    store.activeChatId = 'chat-2'
    await wrapper.setProps({ chatId: 'chat-2' })
    await flushPromises()
    expect(wrapper.get('.trace-block.live').classes()).not.toContain('open')
  })

  it('folds the last Working preview once, with the answer and disclosure already available', async () => {
    const { wrapper, store } = await streamingPanel(false)
    const preview = wrapper.get('.live-preview').text()
    await finishTurn(store)
    const fold = wrapper.get('.working-fold')
    expect(fold.attributes('aria-hidden')).toBe('true')
    expect(fold.text()).toContain(preview)
    expect(wrapper.get('.message.assistant').text()).toContain('All done, final reply.')
    await fold.trigger('animationend')
    expect(wrapper.find('.working-fold').exists()).toBe(false)
    store.messages['chat-1'] = []
    await flushPromises()
    store.messages['chat-1'] = turnMessages()
    await flushPromises()
    expect(wrapper.find('.trace-summary').exists()).toBe(true)
    expect(wrapper.find('.working-fold').exists()).toBe(false)
  })

  it('interrupts the fold when the reader opens Activity', async () => {
    const { wrapper, store } = await streamingPanel(false)
    await finishTurn(store)
    await wrapper.get('.trace-summary').trigger('click')
    expect(wrapper.find('.working-fold').exists()).toBe(false)
    expect(wrapper.get('.trace-body').text()).toContain(MID)
  })

  it('skips the handoff under reduced motion', async () => {
    const { wrapper, store } = await streamingPanel(false)
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: q.includes('reduced-motion') }))
    await finishTurn(store)
    expect(wrapper.find('.working-fold').exists()).toBe(false)
    expect(wrapper.get('.trace-summary').attributes('aria-expanded')).toBe('false')
  })

  it('renders the finished turn collapsed with only the final reply as a bubble', async () => {
    const { wrapper, store } = await mountPanel()
    store.messages['chat-1'] = turnMessages().slice(0, 1)
    store.streaming['chat-1'] = true
    await flushPromises()
    store.messages['chat-1'] = turnMessages()
    store.streaming['chat-1'] = false
    await flushPromises()

    const bubbles = wrapper.findAll('.message.assistant')
    expect(bubbles.length).toBe(1)
    expect(bubbles[0].text()).toContain('All done, final reply.')
    expect(wrapper.get('.trace-block').classes()).not.toContain('open')
  })

  it.each(['never opened', 'closed again'])('keeps activity collapsed when scrolling up in the transcript (%s)', async state => {
    const { wrapper, store, messagesEl } = await streamingPanel(true, state === 'closed again')
    stubMetrics(messagesEl, { scrollHeight: 2000, clientHeight: 500, scrollTop: 1500 })
    messagesEl.dispatchEvent(new Event('scroll'))
    stubMetrics(messagesEl, { scrollHeight: 2000, clientHeight: 500, scrollTop: 600 })
    messagesEl.dispatchEvent(new Event('scroll'))
    await flushPromises()
    if (state === 'closed again') await wrapper.get('.trace-block.live .trace-summary').trigger('click')

    await finishTurn(store)
    expect(messagesEl.scrollTop).toBe(600)
    expect(wrapper.get('.trace-block').classes()).not.toContain('open')
  })

  it('ignores a layout reset to zero but pages when the reader reaches the top', async () => {
    const { store, messagesEl } = await streamingPanel(false)
    vi.spyOn(store, 'canLoadOlderByChat', 'get').mockReturnValue({ 'chat-1': true })
    const older = vi.spyOn(store, 'loadOlderMessages').mockResolvedValue()
    const scroll = (scrollTop: number) => {
      stubMetrics(messagesEl, { scrollHeight: 2000, clientHeight: 500, scrollTop })
      messagesEl.dispatchEvent(new Event('scroll'))
    }
    scroll(1500)
    scroll(0)
    expect(older).not.toHaveBeenCalled()
    scroll(1500)
    messagesEl.dispatchEvent(new WheelEvent('wheel', { deltaY: -100 }))
    scroll(40)
    expect(older).toHaveBeenCalledWith('chat-1')
  })

  it('fills a short page within the bottom tolerance so older history stays reachable', async () => {
    const { store, messagesEl } = await streamingPanel(false)
    vi.spyOn(store, 'canLoadOlderByChat', 'get').mockReturnValue({ 'chat-1': true })
    const older = vi.spyOn(store, 'loadOlderMessages').mockResolvedValue()
    stubMetrics(messagesEl, { scrollHeight: 504, clientHeight: 500, scrollTop: 0 })
    messagesEl.dispatchEvent(new Event('scroll'))
    expect(older).toHaveBeenCalledWith('chat-1')
  })

  it.each([false, true])('recognizes a late upward wheel (intervening turn update: %s)', async update => {
    const { wrapper, messagesEl, store } = await streamingPanel(false)
    stubMetrics(messagesEl, { scrollHeight: 2000, clientHeight: 500, scrollTop: 1500 })
    messagesEl.dispatchEvent(new Event('scroll'))
    messagesEl.scrollTop = 1400
    messagesEl.dispatchEvent(new Event('scroll'))
    if (update) await finishTurn(store)
    messagesEl.dispatchEvent(new WheelEvent('wheel', { deltaY: -100 }))
    await new Promise(resolve => requestAnimationFrame(resolve))
    expect(messagesEl.scrollTop).toBe(1400)
    expect(wrapper.find('[aria-label="Scroll to bottom"]').exists()).toBe(true)
  })

  it('resumes following after an unexplained drop without reader input', async () => {
    const { messagesEl, store } = await streamingPanel(false)
    stubMetrics(messagesEl, { scrollHeight: 2000, clientHeight: 500, scrollTop: 1500 })
    messagesEl.dispatchEvent(new Event('scroll'))
    messagesEl.scrollTop = 1400
    await finishTurn(store)
    await new Promise(resolve => requestAnimationFrame(resolve))
    expect(messagesEl.scrollTop).toBe(messagesEl.scrollHeight)
  })

  async function streamingPanel(readerScrolls = true, expandLive = false) {
    const ctx = await mountPanel()
    ctx.store.messages['chat-1'] = turnMessages().slice(0, 1)
    ctx.store.streaming['chat-1'] = true
    await flushPromises()
    if (expandLive) await ctx.wrapper.get('.trace-block.live .trace-summary').trigger('click')
    const messagesEl = ctx.wrapper.get('.messages').element
    // The reader's wheel: only their own input takes the view off the bottom.
    if (readerScrolls) messagesEl.dispatchEvent(new WheelEvent('wheel', { deltaY: -100 }))
    return { ...ctx, messagesEl }
  }

  async function finishTurn(store: ReturnType<typeof useProjectStore>) {
    store.messages['chat-1'] = turnMessages()
    store.streaming['chat-1'] = false
    await flushPromises()
  }

  // Resolve the turn-end history reload the way the real one lands: loading
  // flips on, then off, after the turn has already ended.
  async function reloadHistory(store: ReturnType<typeof useProjectStore>, background = false, rows: object[] = []) {
    // A concurrent refresh must not replace the resolver of the awaited load.
    let release!: (v: object[]) => void
    const history = new Promise<object[]>(resolve => { release = resolve })
    ;(api.get as unknown as ReturnType<typeof vi.fn>).mockImplementation((path: string) => {
      if (path.includes('/messages')) return history
      if (path === '/api/models') return Promise.resolve(MODELS_RESPONSE)
      if (path.startsWith('/api/commands')) return Promise.resolve({ commands: [], skills: [] })
      return Promise.resolve([])
    })
    const p = store.loadMessages('chat-1', background ? { background: true } : undefined)
    await flushPromises()
    release(snapshot(rows))
    await p
    await flushPromises()
    await new Promise(r => setTimeout(r, 60))
    await flushPromises()
  }

  // The reply starts 5300px into the transcript, so its on-screen top moves
  // with the transcript's scrollTop (800px below the top at scrollTop 4500).
  function stubReplyGeometry(messagesEl: Element) {
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.matches('.message.assistant') ? 1000 : 0
    })
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const top = this.matches('.message.assistant') ? 5300 - (messagesEl as HTMLElement).scrollTop : 0
      return { top, bottom: top, left: 0, right: 0, width: 0, height: 0, x: 0, y: top, toJSON() {} } as DOMRect
    })
  }

  it.each([
    { background: true, readerScrolls: true },
    { background: true, readerScrolls: false },
    { background: false, readerScrolls: true },
  ])('follows a tall reply and later history growth (%o)', async ({ background, readerScrolls }) => {
    const { wrapper, store, messagesEl } = await streamingPanel(readerScrolls)
    stubReplyGeometry(messagesEl)
    let top = 4500
    Object.defineProperties(messagesEl, {
      clientHeight: { configurable: true, value: 500 },
      scrollHeight: { configurable: true, get: () => messagesEl.textContent?.includes('Later output') ? 7000
        : messagesEl.querySelector('.trace-block.live') ? 5000 : 6300 },
      scrollTop: { configurable: true, get: () => top, set: (value: number) => {
        top = Math.min(value, messagesEl.scrollHeight - messagesEl.clientHeight)
      } },
    })
    if (readerScrolls) await wrapper.get('.messages').trigger('scroll')

    await finishTurn(store)
    expect(messagesEl.scrollTop).toBe(5800)
    await reloadHistory(store, background, [...turnMessages(), { role: 'assistant', content: 'Later output' }])
    expect(messagesEl.scrollHeight).toBe(7000)
    expect(messagesEl.scrollHeight - messagesEl.clientHeight - messagesEl.scrollTop).toBe(0)
    expect(wrapper.get('.trace-block').classes()).not.toContain('open')
    wrapper.unmount()
  })

  it('pins to the bottom of an idle chat when switching away from a streaming one', async () => {
    const { wrapper, store, messagesEl } = await streamingPanel()
    stubReplyGeometry(messagesEl)
    store.chats = [...store.chats, { ...store.chats[0], chat_id: 'chat-2', title: 'chat-2' }]
    store.messages['chat-2'] = turnMessages()
    stubMetrics(messagesEl, { scrollHeight: 5000, clientHeight: 500, scrollTop: 4500 })
    messagesEl.dispatchEvent(new Event('scroll'))
    await flushPromises()

    store.activeChatId = 'chat-2'
    await wrapper.setProps({ chatId: 'chat-2' })
    await flushPromises()
    await new Promise(r => setTimeout(r, 60))

    expect((messagesEl as HTMLElement).scrollTop).toBe(5000)
    expect(wrapper.findAll('.trace-block.open').length).toBe(0)
  })

  it('shares the text render across disclosure changes and only scrolls for painted chunks', async () => {
    vi.useFakeTimers()
    const { wrapper, store, messagesEl } = await streamingPanel(false)
    store.streamingText['chat-1'] = 'First'
    await flushPromises()
    stubMetrics(messagesEl, { scrollHeight: 900, clientHeight: 300, scrollTop: 600 })
    store.streamingText['chat-1'] += ' words'
    await flushPromises()
    expect(wrapper.get('.live-update-body').text()).toBe('First')
    expect(messagesEl.scrollTop).toBe(600)
    await vi.advanceTimersByTimeAsync(50)
    await wrapper.get('.trace-block.live .trace-summary').trigger('click')
    const body = wrapper.get('.trace-block.live .trace-body').element
    stubMetrics(body, { scrollHeight: 700, clientHeight: 300, scrollTop: 400 })
    store.streamingText['chat-1'] += ' here'
    await vi.advanceTimersByTimeAsync(49)
    expect(body.textContent?.trim()).toBe('First')
    expect(body.scrollTop).toBe(400)
    await vi.advanceTimersByTimeAsync(1)
    expect(body.textContent?.trim()).toBe('First words here')
    expect(body.scrollTop).toBe(700)
    wrapper.unmount()
  })

  it('immediately replaces a pending prefix when switching between streaming chats', async () => {
    vi.useFakeTimers()
    const { wrapper, store } = await streamingPanel(false)
    store.streamingText['chat-1'] = 'Checking'
    await flushPromises()
    store.streamingText['chat-1'] += ' one'
    await flushPromises()
    store.chats.push(makeChat('chat-2'))
    store.messages['chat-2'] = turnMessages().slice(0, 1)
    store.streaming['chat-2'] = true
    store.streamingText['chat-2'] = 'Checking two'
    await wrapper.setProps({ chatId: 'chat-2' })
    expect(wrapper.get('.live-update-body').text()).toBe('Checking two')
    await vi.advanceTimersByTimeAsync(100)
    expect(wrapper.get('.live-update-body').text()).toBe('Checking two')
    wrapper.unmount()
  })

  it('skips hidden thinking updates and reveals the latest words immediately at either disclosure', async () => {
    vi.useFakeTimers()
    // Count only the panel's own render timer. The global timer count also moves
    // with jsdom's tasks and timers left by earlier tests, which fire at any
    // moment on a loaded runner.
    const setTimer = vi.spyOn(globalThis, 'setTimeout')
    const renderTimers = () => setTimer.mock.calls.filter(([, ms]) => ms === LIVE_UPDATE_RENDER_MS).length
    const { wrapper, store, messagesEl } = await streamingPanel(false)
    const summary = wrapper.get('.trace-block.live .trace-summary')
    store.streamingThinking['chat-1'] = 'Consider'
    await flushPromises()
    const timers = renderTimers()
    store.streamingThinking['chat-1'] += ' this'
    await flushPromises()
    expect(renderTimers()).toBe(timers)
    await summary.trigger('click')
    const toggle = wrapper.get('.thinking-toggle')
    if (toggle.attributes('aria-expanded') === 'true') await toggle.trigger('click')
    // Let disclosure work settle before measuring timers and scroll for the hidden delta.
    await flushPromises()
    expect(toggle.attributes('aria-expanded')).toBe('false')
    const body = wrapper.get('.trace-block.live .trace-body').element
    stubMetrics(body, { scrollHeight: 700, clientHeight: 300, scrollTop: 400 })
    stubMetrics(messagesEl, { scrollHeight: 900, clientHeight: 300, scrollTop: 600 })
    const collapsedTimers = renderTimers()
    store.streamingThinking['chat-1'] += ' option'
    await flushPromises()
    expect(renderTimers()).toBe(collapsedTimers)
    expect(body.scrollTop).toBe(400)
    expect(messagesEl.scrollTop).toBe(600)
    await toggle.trigger('click')
    expect(wrapper.get('.trace-thinking').text()).toBe('Consider this option')
    expect(body.scrollTop).toBe(700)
    await summary.trigger('click')
    store.streamingThinking['chat-1'] += ' first'
    await flushPromises()
    await summary.trigger('click')
    expect(wrapper.get('.trace-thinking').text()).toBe('Consider this option first')
    wrapper.unmount()
  })

  it('throttles expanded thinking and keeps partial renders out of the settled cache', async () => {
    vi.useFakeTimers()
    const { wrapper, store, send } = await mountWithSocket()
    toolCall('shell', 'ls', 'tool-a').forEach(part => send(part))
    await flushPromises()
    await wrapper.get('.trace-block.live .trace-summary').trigger('click')
    const render = vi.spyOn(markdown, 'renderMarkdown')
    store.streamingThinking['chat-1'] = 'Consider'
    await flushPromises()
    if (!wrapper.find('.trace-thinking').exists()) await wrapper.get('.thinking-toggle').trigger('click')
    store.streamingThinking['chat-1'] += ' this'
    await vi.advanceTimersByTimeAsync(99)
    expect(wrapper.get('.trace-thinking').text()).toBe('Consider')
    await vi.advanceTimersByTimeAsync(1)
    expect(wrapper.get('.trace-thinking').text()).toBe('Consider this')
    render.mockClear()
    send({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: 'Answer' })
    await flushPromises()
    expect(wrapper.get('.trace-thinking').classes()).not.toContain('trace-streaming')
    expect(render.mock.calls.filter(([text]) => text === 'Consider this')).toHaveLength(1)
    wrapper.unmount()
  })

  it('follows the live trace tail again after the user closed and reopened it', async () => {
    vi.useFakeTimers()
    const { wrapper, store } = await streamingPanel(true, true)
    store.streamingText['chat-1'] = 'working on it'
    await flushPromises()
    const first = wrapper.get('.trace-block.live .trace-body').element
    stubMetrics(first, { scrollHeight: 900, clientHeight: 300, scrollTop: 600 })
    first.dispatchEvent(new Event('scroll'))
    stubMetrics(first, { scrollHeight: 900, clientHeight: 300, scrollTop: 100 })
    first.dispatchEvent(new Event('scroll'))
    await flushPromises()

    const summary = wrapper.get('.trace-block.live .trace-summary')
    await summary.trigger('click')
    await summary.trigger('click')
    const body = wrapper.get('.trace-block.live .trace-body').element
    stubMetrics(body, { scrollHeight: 900, clientHeight: 300, scrollTop: 0 })
    store.streamingText['chat-1'] = 'working on it, more'
    await flushPromises()
    await vi.advanceTimersByTimeAsync(100)
    expect((body as HTMLElement).scrollTop).toBe(900)
    wrapper.unmount()
  })

  it('keeps an explicitly opened trace in place through the turn-end background reload', async () => {
    const { wrapper, store, messagesEl } = await streamingPanel(true, true)
    stubMetrics(messagesEl, { scrollHeight: 5000, clientHeight: 500, scrollTop: 4500 })
    messagesEl.dispatchEvent(new Event('scroll'))
    stubMetrics(messagesEl, { scrollHeight: 5000, clientHeight: 500, scrollTop: 1000 })
    messagesEl.dispatchEvent(new Event('scroll'))
    await flushPromises()

    await finishTurn(store)
    await reloadHistory(store, true)

    expect((messagesEl as HTMLElement).scrollTop).toBe(1000)
    expect(wrapper.get('.trace-block').classes()).toContain('open')
  })

  it('keeps the finished trace open for a reader who scrolled away, until they return', async () => {
    const { wrapper, store, messagesEl } = await streamingPanel()
    stubMetrics(messagesEl, { scrollHeight: 2000, clientHeight: 500, scrollTop: 1500 })
    messagesEl.dispatchEvent(new Event('scroll'))
    await flushPromises()
    const summary = wrapper.get('.trace-block.live .trace-summary')
    await summary.trigger('click')
    stubMetrics(messagesEl, { scrollHeight: 2000, clientHeight: 500, scrollTop: 600 })
    messagesEl.dispatchEvent(new Event('scroll'))
    await flushPromises()

    await finishTurn(store)
    expect(wrapper.get('.trace-block').classes()).toContain('open')
    expect(wrapper.find('.working-fold').exists()).toBe(false)
    messagesEl.dispatchEvent(new Event('scroll'))
    await flushPromises()
    expect(wrapper.get('.trace-block').classes()).toContain('open')

    stubMetrics(messagesEl, { scrollHeight: 2000, clientHeight: 500, scrollTop: 1500 })
    messagesEl.dispatchEvent(new Event('scroll'))
    await flushPromises()
    expect(wrapper.get('.trace-block').classes()).not.toContain('open')
  })

  it('collapses the finished trace when the reader scrolled up but was back at the bottom at turn end', async () => {
    const { wrapper, store, messagesEl } = await streamingPanel()
    stubMetrics(messagesEl, { scrollHeight: 2000, clientHeight: 500, scrollTop: 1500 })
    messagesEl.dispatchEvent(new Event('scroll'))
    stubMetrics(messagesEl, { scrollHeight: 2000, clientHeight: 500, scrollTop: 600 })
    messagesEl.dispatchEvent(new Event('scroll'))
    stubMetrics(messagesEl, { scrollHeight: 2000, clientHeight: 500, scrollTop: 1500 })
    messagesEl.dispatchEvent(new Event('scroll'))
    await flushPromises()

    await finishTurn(store)
    expect(wrapper.get('.trace-block').classes()).not.toContain('open')
  })

  it('collapses the finished trace when the live trace was expanded and the reader is at the bottom', async () => {
    const { wrapper, store, messagesEl } = await streamingPanel()
    stubMetrics(messagesEl, { scrollHeight: 2000, clientHeight: 500, scrollTop: 1500 })
    messagesEl.dispatchEvent(new Event('scroll'))
    await flushPromises()
    await wrapper.get('.trace-block.live .trace-summary').trigger('click')

    await finishTurn(store)
    expect(wrapper.get('.trace-block').classes()).not.toContain('open')
  })

  it.each([true, false])('keeps an open disclosure with its turn when prepending history (indexed: %s)', async indexed => {
    const { wrapper, store } = await mountPanel()
    const current = turnMessages()
    const older = turnMessages()
    older[0].content = 'earlier request'
    if (indexed) current[0].turn_index = 1
    else {
      delete current[0].turn_index
      delete older[0].turn_index
    }
    store.messages['chat-1'] = current
    await flushPromises()
    await wrapper.get('.trace-summary').trigger('click')
    store.messages['chat-1'] = [...older, ...current]
    await flushPromises()
    expect(wrapper.findAll('.trace-summary').map(row => row.attributes('aria-expanded'))).toEqual(['false', 'true'])
  })

  it('does not carry an expanded trace into another chat', async () => {
    const { wrapper, store } = await mountPanel()
    store.chats = [makeChat('chat-1'), makeChat('chat-2')]
    store.messages['chat-1'] = turnMessages()
    store.messages['chat-2'] = turnMessages()
    await flushPromises()
    await wrapper.get('.trace-block .trace-summary').trigger('click')
    expect(wrapper.get('.trace-block').classes()).toContain('open')

    store.activeChatId = 'chat-2'
    await wrapper.setProps({ chatId: 'chat-2' })
    await flushPromises()
    expect(wrapper.get('.trace-block').classes()).not.toContain('open')
  })

  it('does not hold the trace for a scroll event caused by the transcript growing', async () => {
    const { wrapper, store, messagesEl } = await streamingPanel()
    stubMetrics(messagesEl, { scrollHeight: 2000, clientHeight: 500, scrollTop: 1500 })
    messagesEl.dispatchEvent(new Event('scroll'))
    // Content grows under a stationary viewport: not at the bottom, but the
    // user did not scroll up.
    stubMetrics(messagesEl, { scrollHeight: 2600, clientHeight: 500, scrollTop: 1500 })
    messagesEl.dispatchEvent(new Event('scroll'))
    await flushPromises()

    store.messages['chat-1'] = turnMessages()
    store.streaming['chat-1'] = false
    stubMetrics(messagesEl, { scrollHeight: 2600, clientHeight: 500, scrollTop: 2100 })
    await flushPromises()
    expect(wrapper.get('.trace-block').classes()).not.toContain('open')
  })

  it('holds the trace after an upward scroll inside the live trace body', async () => {
    const { wrapper, store } = await streamingPanel(true, true)
    store.streamingText['chat-1'] = 'working on it'
    await flushPromises()
    const body = wrapper.get('.trace-block.live .trace-body').element
    stubMetrics(body, { scrollHeight: 900, clientHeight: 300, scrollTop: 600 })
    body.dispatchEvent(new Event('scroll'))
    stubMetrics(body, { scrollHeight: 900, clientHeight: 300, scrollTop: 100 })
    body.dispatchEvent(new Event('scroll'))
    await flushPromises()

    await finishTurn(store)
    expect(wrapper.get('.trace-block').classes()).toContain('open')
  })

  it('collapses the finished trace when the reader scrolled up in the live body and then closed it', async () => {
    const { wrapper, store, messagesEl } = await streamingPanel(true, true)
    store.streamingText['chat-1'] = 'working on it'
    await flushPromises()
    stubMetrics(messagesEl, { scrollHeight: 2000, clientHeight: 500, scrollTop: 1500 })
    messagesEl.dispatchEvent(new Event('scroll'))
    const body = wrapper.get('.trace-block.live .trace-body').element
    stubMetrics(body, { scrollHeight: 900, clientHeight: 300, scrollTop: 600 })
    body.dispatchEvent(new Event('scroll'))
    stubMetrics(body, { scrollHeight: 900, clientHeight: 300, scrollTop: 100 })
    body.dispatchEvent(new Event('scroll'))
    await flushPromises()
    await wrapper.get('.trace-block.live .trace-summary').trigger('click')

    await finishTurn(store)
    expect(wrapper.get('.trace-block').classes()).not.toContain('open')
  })

  it('ignores a growth-only scroll inside the live trace body', async () => {
    const { wrapper, store } = await streamingPanel(true, true)
    store.streamingText['chat-1'] = 'working on it'
    await flushPromises()
    const body = wrapper.get('.trace-block.live .trace-body').element
    stubMetrics(body, { scrollHeight: 900, clientHeight: 300, scrollTop: 600 })
    body.dispatchEvent(new Event('scroll'))
    stubMetrics(body, { scrollHeight: 1200, clientHeight: 300, scrollTop: 600 })
    body.dispatchEvent(new Event('scroll'))
    await flushPromises()
    await wrapper.get('.trace-block.live .trace-summary').trigger('click')

    await finishTurn(store)
    expect(wrapper.get('.trace-block').classes()).not.toContain('open')
  })

  it('lands on the bottom, not an earlier turn reply, when the new turn has no reply', async () => {
    const { store, messagesEl } = await streamingPanel()
    stubReplyGeometry(messagesEl)
    stubMetrics(messagesEl, { scrollHeight: 5000, clientHeight: 500, scrollTop: 4500 })
    messagesEl.dispatchEvent(new Event('scroll'))
    await flushPromises()
    // Earlier turn with a (tall) reply, then a new turn that only ran tools.
    store.messages['chat-1'] = [
      ...turnMessages(),
      { role: 'user', content: 'again', timestamp: '2026-08-30T13:30:00Z', turn_index: 1 },
      { role: 'system', content: '· read b.md', timestamp: '2026-08-30T13:30:02Z', tool_name: '_activity' },
    ]
    store.streaming['chat-1'] = false
    await flushPromises()
    await new Promise(r => setTimeout(r, 60))
    expect((messagesEl as HTMLElement).scrollTop).toBe(5000)
  })
})
