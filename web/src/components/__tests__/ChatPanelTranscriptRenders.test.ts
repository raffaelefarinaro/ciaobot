// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { defineComponent, h, type ComponentInternalInstance } from 'vue'
import { flushPromises, shallowMount, type VueWrapper } from '@vue/test-utils'
import { api } from '../../lib/api'
import type { ChatInfo, ProjectInfo } from '../../lib/types'
import { useProjectStore } from '../../stores/projects'
import { useTaskStore } from '../../stores/tasks'
import ChatPanel from '../ChatPanel.vue'

// While a turn streams, the live turn changes on every text chunk (the open
// live trace shows the text) and every second (the elapsed counter). Only it
// may re-render: a long chat would otherwise rebuild every settled bubble's
// vnodes, and the whole panel's, several times a second.

const ChildStub = defineComponent({ name: 'ChildStub', setup: () => () => h('div') })
const PaneHeaderStub = defineComponent({
  name: 'PaneHeaderStub',
  setup: (_, { slots }) => () => h('header', [slots.title?.(), h('div', slots.actions?.())]),
})
const ChatCommentPopoverStub = defineComponent({
  name: 'ChatCommentPopoverStub',
  setup(_, { expose }) {
    expose({ openId: null, close: vi.fn(), clearPendingClose: vi.fn(), onTargetOver: vi.fn(), onTargetOut: vi.fn(), pinFromEvent: vi.fn(), show: vi.fn() })
    return () => h('div')
  },
})

const MODELS_RESPONSE = {
  models: ['sonnet'],
  default: 'sonnet',
  provider_models: { claude: ['sonnet'] },
  provider_defaults: { claude: 'sonnet' },
  thinking_levels: {},
  model_reasoning_levels: {},
  model_options: {},
  backends: { anthropic: true },
}

const project: ProjectInfo = { project_id: 'project-1', name: 'General', workspace: 'personal', context: '', created_at: '', order: 0, vault_folder: '' }
const chat: ChatInfo = { chat_id: 'chat-1', project_id: 'project-1', title: 'chat-1', model: 'sonnet', provider: 'claude', mode: 'normal', session_id: '', created_at: '', archived: false }

function settledTurns() {
  return [1, 2, 3].flatMap(n => [
    { role: 'user' as const, content: `request ${n}`, timestamp: `2026-08-30T13:2${n}:00Z`, turn_index: n - 1 },
    { role: 'assistant' as const, content: `reply ${n}`, timestamp: `2026-08-30T13:2${n}:10Z` },
  ])
}

class MemoryStorage {
  private values = new Map<string, string>()
  getItem(key: string): string | null { return this.values.get(key) ?? null }
  setItem(key: string, value: string): void { this.values.set(key, value) }
  removeItem(key: string): void { this.values.delete(key) }
  clear(): void { this.values.clear() }
}

async function mountPanel(): Promise<{ wrapper: VueWrapper; store: ReturnType<typeof useProjectStore> }> {
  const pinia = createPinia()
  setActivePinia(pinia)
  const store = useProjectStore()
  store.projects = [project]
  store.chats = [chat]
  store.activeChatId = 'chat-1'
  store.messages = { 'chat-1': settledTurns() }
  store.bootstrapped = true
  vi.spyOn(useTaskStore(), 'fetchSchedules').mockResolvedValue()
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
      },
    },
  })
  await flushPromises()
  return { wrapper, store }
}

/** Counts the re-renders of the component whose render function draws `el`. */
function countRenders(el: Element): { count: number } {
  const owner = (el as Element & { __vueParentComponent?: ComponentInternalInstance }).__vueParentComponent
  if (!owner) throw new Error('element has no owning component')
  const counter = { count: 0 }
  const hooks = owner as ComponentInternalInstance & { bu: (() => void)[] | null }
  hooks.bu = [...(hooks.bu ?? []), () => { counter.count += 1 }]
  return counter
}

describe('ChatPanel transcript renders', () => {
  beforeEach(() => {
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: new MemoryStorage() })
    ;(Element.prototype as unknown as { scrollTo: () => void }).scrollTo = () => {}
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('re-renders only the live turn while text streams and the clock ticks', async () => {
    const { wrapper, store } = await mountPanel()
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
    vi.spyOn(store, 'streamStartedAtFor').mockReturnValue(Date.now())
    store.streaming['chat-1'] = true
    await flushPromises()
    await wrapper.get('.trace-block.live .trace-summary').trigger('click')
    await flushPromises()

    const settled = countRenders(wrapper.get('.message.assistant').element)
    const live = countRenders(wrapper.get('.trace-block.live').element)
    const panel = countRenders(wrapper.get('.chat-panel').element)

    const CHUNKS = 20
    for (let n = 1; n <= CHUNKS; n += 1) {
      store.streamingText['chat-1'] = `chunk ${n}`
      await flushPromises()
      expect(wrapper.get('.trace-streaming').text()).toBe(`chunk ${n}`)
    }
    const TICKS = 5
    for (let n = 0; n < TICKS; n += 1) {
      vi.advanceTimersByTime(1000)
      await flushPromises()
    }
    expect(wrapper.get('.trace-block.live .trace-meta').text()).toContain('5.0s')

    // The chunks and ticks re-rendered the live turn...
    expect(live.count).toBeGreaterThanOrEqual(CHUNKS + TICKS)
    // ...and neither the settled turns nor the rest of the panel.
    expect(settled.count).toBe(0)
    expect(panel.count).toBe(0)
    // The last turn's buffer belongs to the live trace while it streams.
    expect(wrapper.findAll('.message.assistant').map(el => el.text())).toEqual(['reply 1', 'reply 2'])
    wrapper.unmount()
  })

  it('redraws a settled reply when a chat it names appears or is renamed', async () => {
    const { wrapper, store } = await mountPanel()
    store.messages['chat-1'] = [
      { role: 'user', content: 'which chat?', timestamp: '2026-08-30T13:20:00Z', turn_index: 0 },
      { role: 'assistant', content: 'See chat-0000abcd for the plan.', timestamp: '2026-08-30T13:20:10Z' },
    ]
    await flushPromises()
    expect(wrapper.find('.message.assistant a.chat-link').exists()).toBe(false)
    // Redraw the turns from the renderers' cache: a cache hit reads nothing
    // reactive, so after this the chat list reaches them only through the
    // cache being cleared.
    store.messages['chat-1'] = store.messages['chat-1'].map(msg => ({ ...msg }))
    await flushPromises()

    store.chats = [...store.chats, { ...chat, chat_id: 'chat-0000abcd', title: 'Plan' }]
    await flushPromises()
    expect(wrapper.get('.message.assistant a.chat-link').text()).toBe('Plan')

    store.chats = store.chats.map(item => item.chat_id === 'chat-0000abcd' ? { ...item, title: 'Plan v2' } : item)
    await flushPromises()
    expect(wrapper.get('.message.assistant a.chat-link').text()).toBe('Plan v2')
    wrapper.unmount()
  })
})
