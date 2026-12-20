// @vitest-environment jsdom
//
// The aligned chat layout: the model trigger in the composer, the per-message
// action row, and Chat details shown as a rail on a wide pane.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { defineComponent, h, nextTick } from 'vue'
import { flushPromises, shallowMount, type VueWrapper } from '@vue/test-utils'
import { api } from '../../lib/api'
import type { ChatInfo, ChatMessage, ModelsResponse, ProjectInfo } from '../../lib/types'
import { useProjectStore } from '../../stores/projects'
import { useTaskStore } from '../../stores/tasks'
import ChatPanel from '../ChatPanel.vue'
import ModelSelector from '../ModelSelector.vue'
import TaskHandoverCard from '../TaskHandoverCard.vue'
import TaskOriginNote from '../TaskOriginNote.vue'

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
    return () => h('div', { class: 'child-stub' })
  },
})

const ModelSelectorStub = defineComponent({
  name: 'ModelSelector',
  props: { refreshable: Boolean, refreshing: Boolean },
  setup() {
    return () => h('div', { class: 'child-stub' })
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
  models: ['haiku', 'sonnet', 'opus'],
  default: 'sonnet',
  provider_models: { claude: ['haiku', 'sonnet', 'opus'] },
  provider_defaults: { claude: 'sonnet' },
  thinking_levels: {},
  model_reasoning_levels: {},
  model_options: {},
  backends: { anthropic: true },
}

class MemoryStorage {
  private values = new Map<string, string>()
  getItem(key: string): string | null { return this.values.get(key) ?? null }
  setItem(key: string, value: string): void { this.values.set(key, value) }
  removeItem(key: string): void { this.values.delete(key) }
  clear(): void { this.values.clear() }
}

function project(): ProjectInfo {
  return {
    project_id: 'project-1',
    name: 'Launch notes',
    workspace: 'personal',
    context: 'Launch planning for the public beta.',
    created_at: '',
    order: 0,
    vault_folder: '',
  }
}

function chat(): ChatInfo {
  return {
    chat_id: 'chat-1',
    project_id: 'project-1',
    title: 'Prepare launch brief',
    model: 'sonnet',
    provider: 'claude',
    mode: 'normal',
    session_id: '',
    created_at: '',
    archived: false,
  }
}

const TURNS: ChatMessage[] = [
  { role: 'user', content: 'first request', timestamp: '2026-09-25T10:00:00Z', turn_index: 0 },
  { role: 'assistant', content: 'first answer', timestamp: '2026-09-25T10:00:05Z', effective_model: 'sonnet', duration_ms: 5000 },
  { role: 'user', content: 'second request', timestamp: '2026-09-25T10:01:00Z', turn_index: 1 },
  { role: 'assistant', content: 'second answer', timestamp: '2026-09-25T10:01:07Z', effective_model: 'sonnet', duration_ms: 7000 },
]

async function mountPanel(messages: ChatMessage[] = [], chatOverrides: Partial<ChatInfo> = {}): Promise<VueWrapper> {
  const pinia = createPinia()
  setActivePinia(pinia)
  const store = useProjectStore()
  store.projects = [project()]
  store.chats = [{ ...chat(), ...chatOverrides }]
  store.activeChatId = 'chat-1'
  store.messages = { 'chat-1': messages }
  store.bootstrapped = true
  vi.spyOn(useTaskStore(), 'fetchSchedules').mockResolvedValue()
  vi.spyOn(api, 'get').mockImplementation((path: string) => {
    if (path === '/api/models') return Promise.resolve(MODELS_RESPONSE) as never
    if (path.startsWith('/api/commands')) return Promise.resolve({ commands: [], skills: [] }) as never
    return Promise.resolve([]) as never
  })
  const wrapper = shallowMount(ChatPanel, {
      props: { chatId: 'chat-1' },
    attachTo: document.body,
    global: {
      plugins: [pinia],
      stubs: {
        TaskHandoverCard,
        TaskOriginNote,
        ComposerSurface: false,
        PaneHeader: PaneHeaderStub,
        ModelSelector: ModelSelectorStub,
        ChatCommentPopover: ChatCommentPopoverStub,
        CommentComposePopover: ChildStub,
        RouterLink: ChildStub,
      },
    },
  })
  await flushPromises()
  return wrapper
}

// jsdom implements neither Element.scrollTo nor any layout, so selecting a
// message (which scrolls the transcript when the new footer would fall below
// it) throws. Every call is recorded here for the tests to read; the geometry a
// test needs, it stubs on the elements themselves.
const scrollCalls: Array<{ top: number; behavior?: string }> = []

describe('ChatPanel aligned layout', () => {
  const scrollProto = Element.prototype as unknown as { scrollTo?: unknown }
  const originalScrollTo = scrollProto.scrollTo

  beforeEach(() => {
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: new MemoryStorage() })
    localStorage.clear()
    scrollCalls.length = 0
    scrollProto.scrollTo = function scrollTo(opts: { top: number; behavior?: string }) {
      scrollCalls.push(opts)
    }
  })

  afterEach(() => {
    scrollProto.scrollTo = originalScrollTo
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    document.body.innerHTML = ''
  })

  it('puts the model trigger in the composer bar, not the header', async () => {
    const wrapper = await mountPanel()
    expect(wrapper.find('.pane-header .model-picker-summary').exists()).toBe(false)
    const trigger = wrapper.get('.composer-bar .model-picker-summary')
    expect(trigger.text()).toContain('Sonnet')
    expect(trigger.attributes('aria-expanded')).toBe('false')

    await trigger.trigger('click')
    expect(trigger.attributes('aria-expanded')).toBe('true')
    expect(wrapper.find('.composer-model .child-stub').exists()).toBe(true)
    wrapper.unmount()
  })

  it('refetches the model list each time the picker opens', async () => {
    const wrapper = await mountPanel()
    const get = vi.mocked(api.get)
    const modelFetches = () => get.mock.calls.filter(([path]) => path === '/api/models').length
    expect(modelFetches()).toBe(1)

    await wrapper.get('.composer-bar .model-picker-summary').trigger('click')
    await flushPromises()
    expect(modelFetches()).toBe(2)
    wrapper.unmount()
  })

  it('forces a model catalog refresh from inside the picker', async () => {
    const wrapper = await mountPanel()
    const get = vi.mocked(api.get)
    await wrapper.get('.composer-bar .model-picker-summary').trigger('click')
    await flushPromises()

    const picker = wrapper.findComponent(ModelSelector)
    expect(picker.exists()).toBe(true)
    expect(picker.props('refreshable')).toBe(true)
    picker.vm.$emit('refresh')
    await flushPromises()

    expect(get).toHaveBeenCalledWith('/api/models?refresh=1')
    wrapper.unmount()
  })

  it('refreshes an already mounted model picker after provider auth changes', async () => {
    const { useTaskStore } = await import('../../stores/tasks')
    const wrapper = await mountPanel()
    const tasks = useTaskStore()
    const get = vi.mocked(api.get)
    const modelFetches = () => get.mock.calls.filter(([path]) => path === '/api/models').length
    expect(modelFetches()).toBe(1)

    tasks.markModelCatalogUncertain('claude')
    tasks.clearModelCatalogUncertainty('claude')
    await flushPromises()
    expect(modelFetches()).toBe(2)
    wrapper.unmount()
  })

  it('ignores a stale provider catalog after auth uncertainty until that provider is verified', async () => {
    const { useTaskStore } = await import('../../stores/tasks')
    const wrapper = await mountPanel()
    const tasks = useTaskStore()
    const state = (wrapper.vm as unknown as { $: { setupState: unknown } }).$.setupState as {
      modelsResponse: unknown
      models: string[]
      providerModels: Record<string, string[]>
    }
    const priorCatalogs = {
      ...MODELS_RESPONSE,
      provider_models: { ...MODELS_RESPONSE.provider_models, opencode: ['peer/model'] },
    }
    state.modelsResponse = priorCatalogs
    state.providerModels = priorCatalogs.provider_models
    const get = vi.mocked(api.get)
    const original = get.getMockImplementation()!
    const modelFetches = () => get.mock.calls.filter(([path]) => path === '/api/models').length
    let finishStale!: (value: ModelsResponse) => void
    get.mockImplementation(((path: string) => path === '/api/models'
      ? new Promise<ModelsResponse>(resolve => { finishStale = resolve }) : original(path)) as typeof api.get)

    await wrapper.get('.composer-bar .model-picker-summary').trigger('click')
    expect(modelFetches()).toBe(2)
    tasks.markModelCatalogUncertain('claude')
    finishStale({ ...MODELS_RESPONSE, provider_models: { claude: ['stale-model'], opencode: ['fresh-peer'] } })
    await flushPromises()

    expect(state.providerModels.claude).toBeUndefined()
    expect(state.providerModels.opencode).toEqual(['peer/model'])

    get.mockImplementation(((path: string) => path === '/api/models'
      ? Promise.resolve({ ...MODELS_RESPONSE, provider_models: { claude: ['fresh-model'] } }) : original(path)) as typeof api.get)
    tasks.clearModelCatalogUncertainty('claude')
    await flushPromises()

    expect(modelFetches()).toBe(3)
    expect(state.providerModels).toEqual({ claude: ['fresh-model'] })
    get.mockImplementation(original)
    wrapper.unmount()
  })

  it('does not use Claude top-level default as the active picker model while auth is uncertain', async () => {
    const { useTaskStore } = await import('../../stores/tasks')
    const wrapper = await mountPanel([], { model: '', provider: 'claude' })
    const tasks = useTaskStore()
    const state = (wrapper.vm as unknown as { $: { setupState: unknown } }).$.setupState as {
      activeModelId: string
    }

    expect(state.activeModelId).toBe('sonnet')
    tasks.markModelCatalogUncertain('claude')
    await flushPromises()
    expect(state.activeModelId).toBe('')
    wrapper.unmount()
  })

  it('keeps cached chat model options after an ordinary transient fetch failure', async () => {
    const wrapper = await mountPanel()
    const state = (wrapper.vm as unknown as { $: { setupState: unknown } }).$.setupState as {
      modelsResponse: unknown
      providerModels: Record<string, string[]>
    }
    const get = vi.mocked(api.get)
    const original = get.getMockImplementation()!
    get.mockImplementation(((path: string) => path === '/api/models'
      ? Promise.reject(new Error('temporary network error')) : original(path)) as typeof api.get)

    await wrapper.get('.composer-bar .model-picker-summary').trigger('click')
    await flushPromises()

    expect(state.modelsResponse).not.toBeNull()
    expect(state.providerModels).toEqual({ claude: ['haiku', 'sonnet', 'opus'] })
    get.mockImplementation(original)
    wrapper.unmount()
  })

  it('renders every message\'s actions in place, with no click-to-select', async () => {
    const wrapper = await mountPanel(TURNS)
    const replies = wrapper.findAll('.message-wrap.assistant')
    expect(replies).toHaveLength(2)
    // The footer is always laid out (CSS reveals it on hover or focus), so
    // showing it never reflows the transcript.
    const actions = replies[0].get('.message-row > .message-actions')
    expect(actions.text()).toContain('Copy')
    expect(actions.text()).toContain('Fork')

    const request = wrapper.findAll('.message-wrap.user')[0]
    expect(request.get('.message-row > .message-actions').text()).toContain('Copy')
    expect(request.get('.message-actions').text()).not.toContain('Fork')

    // A message is not a control: clicking it selects nothing and it takes no
    // tab stop of its own.
    await replies[0].get('.message-row').trigger('click')
    expect(wrapper.find('.message-wrap--selected').exists()).toBe(false)
    expect(replies[0].get('.message-row').attributes('tabindex')).toBeUndefined()
    wrapper.unmount()
  })

  it('truncates long file names in Chat details Files', async () => {
    const observers: Array<() => void> = []
    vi.stubGlobal('ResizeObserver', class {
      private cb: ResizeObserverCallback
      constructor(cb: ResizeObserverCallback) { this.cb = cb }
      observe() {
        observers.push(() => this.cb([{ contentRect: { width: 1200 } } as unknown as ResizeObserverEntry], this as unknown as ResizeObserver))
      }
      disconnect() {}
      unobserve() {}
    })
    const long = '2026-09-22_Swiss_Life_health_examination_letter_0B5C7D9E1F.pdf'
    const wrapper = await mountPanel([
      { role: 'user', content: 'make it', timestamp: '2026-09-25T10:00:00Z', turn_index: 0 },
      { role: 'system', tool_name: '_filecard', content: `Workspace/${long}`, file_path: `Workspace/${long}`, action: 'created', timestamp: '2026-09-25T10:00:03Z' },
      { role: 'assistant', content: 'Saved. See `notes/mentioned_only_in_reply_with_a_very_long_name.md`.', timestamp: '2026-09-25T10:00:05Z', effective_model: 'sonnet' },
    ])
    observers.forEach(fire => fire())
    await nextTick()
    const files = wrapper.get('#chat-work-rail').findAll('.cd-row.chat-rail-file')
    expect(files).toHaveLength(2)
    expect(files[0].attributes('title')).toContain(long)
    expect(files[0].get('.cd-detail').text()).toBe('New · Workspace')
    expect(files[1].get('.cd-detail').text()).toBe('Mentioned · notes')
    wrapper.unmount()
  })

  it('feeds the Context meter and Compact from an ACP turn, then from a compaction that left no reply', async () => {
    const observers: Array<() => void> = []
    vi.stubGlobal('ResizeObserver', class {
      private cb: ResizeObserverCallback
      constructor(cb: ResizeObserverCallback) { this.cb = cb }
      observe() {
        observers.push(() => this.cb([{ contentRect: { width: 1200 } } as unknown as ResizeObserverEntry], this as unknown as ResizeObserver))
      }
      disconnect() {}
      unobserve() {}
    })
    // The usage an ACP turn carries: the engine's percentage beside the adapter's token counts.
    const usage = { input_tokens: '2', output_tokens: '4', context_used: '24992', context_size: '1000000', context_pct: '2.5%', cost_usd: '0.00037696' }
    const wrapper = await mountPanel([
      { role: 'user', content: 'hi', timestamp: '2026-11-28T10:00:00Z', turn_index: 0 },
      { role: 'assistant', content: 'hi', timestamp: '2026-11-28T10:00:02Z', effective_model: 'claude-haiku-5-5', usage },
    ])
    observers.forEach(fire => fire())
    await nextTick()

    const section = wrapper.get('#chat-work-rail').findComponent({ name: 'AgentContextSection' })
    expect(section.props()).toMatchObject({ contextPct: 2.5, compacted: false, contextUsed: 24992, contextSize: 1000000 })

    // A /compact turn ends without a reply; its usage arrives as the store's live report.
    const store = useProjectStore()
    store.contextReports['chat-1'] = { usage: null, at: '2026-11-28T10:05:00Z' }
    await nextTick()
    expect(section.props()).toMatchObject({ contextPct: null, compacted: true })
    store.contextReports['chat-1'] = {
      usage: { context_used: '10714', context_size: '1000000', context_pct: '1.1%' },
      at: '2026-11-28T10:05:01Z',
    }
    await nextTick()
    expect(section.props()).toMatchObject({ contextPct: 1.1, compacted: false, contextUsed: 10714 })
    wrapper.unmount()
  })

  it('shows Chat details as a rail on a wide pane, hidden from its heading and reopened from the info tab', async () => {
    // ChatPanel observes more than one element; report a wide pane to all.
    const observers: Array<() => void> = []
    vi.stubGlobal('ResizeObserver', class {
      private cb: ResizeObserverCallback
      constructor(cb: ResizeObserverCallback) { this.cb = cb }
      observe() {
        observers.push(() => this.cb([{ contentRect: { width: 1200 } } as unknown as ResizeObserverEntry], this as unknown as ResizeObserver))
      }
      disconnect() {}
      unobserve() {}
    })
    const wrapper = await mountPanel(TURNS)
    observers.forEach(fire => fire())
    await nextTick()

    const rail = wrapper.get('#chat-work-rail')
    // The project is named in the rail's Always loaded group, so the header no
    // longer repeats it.
    expect(rail.findComponent({ name: 'AgentContextSection' }).exists()).toBe(true)
    expect(wrapper.find('.breadcrumb-scope').exists()).toBe(false)
    expect(rail.text()).not.toContain('Current state')
    // A chat with no origin has no Origin section, so no task origin note.
    expect(wrapper.findAllComponents({ name: 'TaskOriginNote' })).toHaveLength(0)
    expect(rail.find('.chat-rail-origin').exists()).toBe(false)

    // The header carries Archive only, as an icon button (labelled on wide
    // panes, icon-only on narrow); the toggle lives with Chat details.
    const actions = wrapper.get('.pane-header .header-actions')
    expect(actions.findAll('button').map(b => b.text())).toEqual(['Archive'])
    expect(actions.get('button').classes()).toContain('btn-icon')
    expect(wrapper.find('.work-inspector-trigger').exists()).toBe(false)
    const hide = rail.get('.chat-rail-hide')
    expect(hide.attributes('aria-controls')).toBe('chat-work-rail')
    await hide.trigger('click')
    expect(wrapper.find('#chat-work-rail').exists()).toBe(false)
    // Hiding Chat details does not put the project name into the title header.
    expect(wrapper.find('.breadcrumb-scope').exists()).toBe(false)

    const reopen = wrapper.get('.work-inspector-trigger')
    expect(reopen.attributes('aria-controls')).toBe('chat-work-rail')
    await reopen.trigger('click')
    expect(wrapper.find('#chat-work-rail').exists()).toBe(true)
    // The drawer is the narrow-pane form; it does not open on a wide pane.
    expect(wrapper.find('.chat-rail--drawer').exists()).toBe(false)
    wrapper.unmount()
  })

  it('info trigger sits in the header on a narrow pane', async () => {
    const observers: Array<() => void> = []
    let width = 600
    vi.stubGlobal('ResizeObserver', class {
      private cb: ResizeObserverCallback
      constructor(cb: ResizeObserverCallback) { this.cb = cb }
      observe() {
        observers.push(() => this.cb([{ contentRect: { width } } as unknown as ResizeObserverEntry], this as unknown as ResizeObserver))
      }
      disconnect() {}
      unobserve() {}
    })
    const wrapper = await mountPanel(TURNS)
    observers.forEach(fire => fire())
    await nextTick()

    // Narrow: one trigger, in the header actions before Archive, never in the body.
    expect(wrapper.findAll('.work-inspector-trigger')).toHaveLength(1)
    const actions = wrapper.get('.pane-header .header-actions')
    expect(actions.findAll('button').map(b => b.classes())[0]).toContain('work-inspector-trigger')
    expect(actions.findAll('button')[1].classes()).toContain('chat-archive-btn')
    expect(wrapper.get('.chat-body').findAll(':scope > .work-inspector-trigger')).toHaveLength(0)

    // Wide with the rail closed: the floating trigger in .chat-body, none in the header.
    width = 1200
    observers.forEach(fire => fire())
    await nextTick()
    await wrapper.get('#chat-work-rail .chat-rail-hide').trigger('click')
    expect(wrapper.findAll('.work-inspector-trigger')).toHaveLength(1)
    expect(actions.find('.work-inspector-trigger').exists()).toBe(false)
    expect(wrapper.get('.chat-body').findAll(':scope > .work-inspector-trigger')).toHaveLength(1)
    wrapper.unmount()
  })

  describe('a delegated board task', () => {
    const DELEGATION = {
      helper: { kind: 'task_delegation' as const, task_id: 'ship', task_revision: 'r1', attempt_id: 'att-1' },
    }
    const PROMPT = 'Instruction.\n\nTitle: Ship the board\nTask id: ship\n\n<task-board-task>\n- land the types\n</task-board-task>'
    const DELEGATED_TURNS: ChatMessage[] = [
      { role: 'user', content: PROMPT, timestamp: '2026-09-25T10:00:00Z', turn_index: 0 },
      { role: 'assistant', content: 'done', timestamp: '2026-09-25T10:00:05Z' },
      { role: 'user', content: 'a follow-up', timestamp: '2026-09-25T10:01:00Z', turn_index: 1 },
    ]

    it('draws the first message as the task handed over, and later ones as typed', async () => {
      const wrapper = await mountPanel(DELEGATED_TURNS, DELEGATION)
      const card = wrapper.getComponent({ name: 'TaskHandoverCard' })
      expect(card.props('handover')).toEqual({ title: 'Ship the board', description: '- land the types', instructions: '' })
      expect(card.props('prompt')).toBe(PROMPT)
      const users = wrapper.findAll('.message-wrap.user')
      expect(users).toHaveLength(1)
      expect(users[0].text()).toContain('a follow-up')
      wrapper.unmount()
    })

    it('renders the first message normally when it carries no fenced description', async () => {
      const wrapper = await mountPanel([
        { role: 'user', content: 'Title: hand-typed', timestamp: '2026-09-25T10:00:00Z', turn_index: 0 },
      ], DELEGATION)
      expect(wrapper.findComponent({ name: 'TaskHandoverCard' }).exists()).toBe(false)
      expect(wrapper.findAll('.message-wrap.user')).toHaveLength(1)
      wrapper.unmount()
    })

    it('leaves an ordinary chat\'s fenced text alone', async () => {
      const wrapper = await mountPanel([
        { role: 'user', content: PROMPT, timestamp: '2026-09-25T10:00:00Z', turn_index: 0 },
      ])
      expect(wrapper.findComponent({ name: 'TaskHandoverCard' }).exists()).toBe(false)
      wrapper.unmount()
    })

    it('keeps the task origin out of the transcript and in Chat details', async () => {
      const observers: Array<() => void> = []
      vi.stubGlobal('ResizeObserver', class {
        private cb: ResizeObserverCallback
        constructor(cb: ResizeObserverCallback) { this.cb = cb }
        observe() {
          observers.push(() => this.cb([{ contentRect: { width: 600 } } as unknown as ResizeObserverEntry], this as unknown as ResizeObserver))
        }
        disconnect() {}
        unobserve() {}
      })
      const wrapper = await mountPanel(DELEGATED_TURNS, DELEGATION)
      observers.forEach(fire => fire())
      await nextTick()

      expect(wrapper.find('.chat-rail--drawer').exists()).toBe(false)
      expect(wrapper.findAllComponents({ name: 'TaskOriginNote' })).toHaveLength(0)

      await wrapper.get('.work-inspector-trigger').trigger('click')
      await nextTick()
      const drawer = wrapper.get('#chat-work-rail.chat-rail--drawer')
      const origins = drawer.findAllComponents({ name: 'TaskOriginNote' })
      expect(origins).toHaveLength(1)
      expect(origins[0].props('chat')).toMatchObject({ chat_id: 'chat-1', helper: DELEGATION.helper })
      wrapper.unmount()
    })
  })

  describe('engine-injected turns', () => {
    const WAKE = '[Ciaobot] 1 background run finished.\n\n\u2014 nightly (bg-1, FAILED, exit 3)\nlog: /logs/bg-1.log\n(no output)'
    const at = '2026-09-25T10:00:00Z'

    it('draws an origin turn as a notice card, not a user bubble', async () => {
      const wrapper = await mountPanel([
        { role: 'user', content: WAKE, timestamp: at, turn_index: 0, origin: 'background_run' },
      ])
      const card = wrapper.getComponent({ name: 'InjectedPromptCard' })
      expect(card.props('prompt').kind).toBe('background_run')
      expect(wrapper.findAll('.message-wrap.user')).toHaveLength(0)
      expect(wrapper.find('.injected-prompt-wrap[data-msg-role="user"]').exists()).toBe(true)
      wrapper.unmount()
    })

    it('draws a wake as a card', async () => {
      const wrapper = await mountPanel([
        { role: 'user', content: WAKE, timestamp: at, turn_index: 0, origin: 'background_run' },
      ])
      expect(wrapper.getComponent({ name: 'InjectedPromptCard' }).props('prompt').kind).toBe('background_run')
      expect(wrapper.findAll('.message-wrap.user')).toHaveLength(0)
      wrapper.unmount()
    })

    it('draws a legacy background wake without origin as a card', async () => {
      const wrapper = await mountPanel([
        { role: 'user', content: WAKE, timestamp: at, turn_index: 0 },
      ])
      expect(wrapper.getComponent({ name: 'InjectedPromptCard' }).props('prompt').kind).toBe('background_run')
      expect(wrapper.findAll('.message-wrap.user')).toHaveLength(0)
      wrapper.unmount()
    })

    it("links an automation turn to the chat's automation", async () => {
      const wrapper = await mountPanel(
        [{ role: 'user', content: 'Run the digest.', timestamp: at, turn_index: 0, origin: 'schedule', unattended: true }],
        { schedule_id: 'sched-1', schedule_title: 'Nightly digest' },
      )
      const card = wrapper.getComponent({ name: 'InjectedPromptCard' })
      expect(card.props('schedule')).toEqual({ id: 'sched-1', title: 'Nightly digest' })
      expect(wrapper.find('.unattended-mark').exists()).toBe(false)
      wrapper.unmount()
    })

    it('keeps the auto mark for an unattended turn with no origin', async () => {
      const wrapper = await mountPanel([
        { role: 'user', content: 'tick', timestamp: at, turn_index: 0, unattended: true },
      ])
      expect(wrapper.findComponent({ name: 'InjectedPromptCard' }).exists()).toBe(false)
      expect(wrapper.find('.unattended-mark').exists()).toBe(true)
      wrapper.unmount()
    })

    it('leaves typed text that merely starts with [Ciaobot] as a bubble', async () => {
      const wrapper = await mountPanel([
        { role: 'user', content: '[Ciaobot] is a nice name', timestamp: at, turn_index: 0 },
      ])
      expect(wrapper.findComponent({ name: 'InjectedPromptCard' }).exists()).toBe(false)
      expect(wrapper.findAll('.message-wrap.user')).toHaveLength(1)
      wrapper.unmount()
    })
  })
})
