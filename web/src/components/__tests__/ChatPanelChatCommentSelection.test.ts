// @vitest-environment jsdom
//
// Selecting a reply's final paragraph must quote just the reply text, even when
// the drag crosses the footer (Outputs, Copy/Fork, meta) below it.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { defineComponent, h, nextTick } from 'vue'
import { routerKey } from 'vue-router'
import { flushPromises, shallowMount, TeleportStub, type VueWrapper } from '@vue/test-utils'
import { api } from '../../lib/api'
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

const CommentComposeStub = defineComponent({
  name: 'CommentComposePopoverStub',
  props: {
    anchor: { type: Object, default: null },
    modelValue: { type: String, default: '' },
    images: { type: Array, default: () => [] },
    imageNames: { type: Array, default: () => [] },
    chatId: { type: String, default: null },
  },
  emits: ['update:modelValue', 'update:images', 'update:imageNames', 'cancel', 'save'],
  setup() {
    return () => h('div', { class: 'comment-compose-stub' })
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

const mounted: VueWrapper[] = []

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
    attachTo: document.body,
    global: {
      plugins: [pinia],
      provide: { [routerKey as symbol]: { push: vi.fn() } },
      stubs: {
        Teleport: TeleportStub,
        ChatOutputRow: false,
        PaneHeader: PaneHeaderStub,
        ModelSelector: ChildStub,
        ChatCommentPopover: ChatCommentPopoverStub,
        CommentComposePopover: CommentComposeStub,
        RouterLink: ChildStub,
      },
    },
  })
  await flushPromises()
  mounted.push(wrapper)
  return { wrapper, store }
}

function outputsTurn() {
  return [
    { role: 'user' as const, content: 'Fix the rules', timestamp: '2026-09-20T09:00:00Z', turn_index: 0 },
    {
      role: 'system' as const,
      tool_name: '_filecard',
      content: 'Workspace/report.md',
      file_path: 'Workspace/report.md',
      action: 'edited',
      timestamp: '2026-09-20T09:00:05Z',
    },
    {
      role: 'assistant' as const,
      content: 'The report is ready. Would you like a summary?',
      timestamp: '2026-09-20T09:00:12Z',
    },
  ]
}

function mockLayout(wrapper: VueWrapper): void {
  const rect = (top: number, left: number, width: number, height: number) => ({
    top, left, right: left + width, bottom: top + height, width, height, x: left, y: top, toJSON: () => ({}),
  }) as DOMRect
  const messages = wrapper.get('.messages').element
  vi.spyOn(messages, 'getBoundingClientRect').mockReturnValue(rect(0, 0, 800, 600))
  const selectionRects = Object.assign([rect(20, 20, 400, 24)], { item: () => rect(20, 20, 400, 24) })
  Object.defineProperty(Range.prototype, 'getClientRects', {
    configurable: true,
    value: () => selectionRects,
  })
  Object.defineProperty(Range.prototype, 'getBoundingClientRect', {
    configurable: true,
    value: () => rect(20, 20, 400, 24),
  })
}

function textNodeContaining(root: Element, text: string): Text {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  let node: Node | null
  while ((node = walker.nextNode())) {
    if (node.textContent?.includes(text)) return node as Text
  }
  throw new Error(`No text node containing ${text}`)
}

describe('ChatPanel reply comment selection', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  afterEach(() => {
    for (const w of mounted.splice(0)) w.unmount()
    window.getSelection()?.removeAllRanges()
    vi.restoreAllMocks()
    Reflect.deleteProperty(Range.prototype, 'getClientRects')
    Reflect.deleteProperty(Range.prototype, 'getBoundingClientRect')
    document.body.innerHTML = ''
    localStorage.clear()
  })

  it('quotes only the assistant paragraph when the selection crosses the Outputs footer', async () => {
    const { wrapper, store } = await mountPanel()
    store.messages['chat-1'] = outputsTurn()
    await flushPromises()
    mockLayout(wrapper)

    const paragraph = wrapper.get('.message.assistant .message-content p').element
    const summary = wrapper.get('.outputs-summary').element
    expect(summary.textContent).toContain('Outputs')
    expect(summary.textContent).toContain('collapsed')

    const range = document.createRange()
    const collapsed = textNodeContaining(summary, 'collapsed')
    range.setStart(paragraph.firstChild!, 0)
    range.setEnd(collapsed, collapsed.length)
    expect(range.toString()).toContain('Outputs')
    expect(range.toString()).toContain('collapsed')

    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)
    document.dispatchEvent(new Event('selectionchange'))
    await nextTick()

    const trigger = wrapper.find('.chat-comment-trigger')
    expect(trigger.exists()).toBe(true)
    await trigger.trigger('click')
    await nextTick()
    await flushPromises()

    const compose = wrapper.findComponent(CommentComposeStub)
    expect(compose.exists()).toBe(true)
    compose.vm.$emit('update:modelValue', 'yes')
    await nextTick()
    compose.vm.$emit('save')
    await nextTick()

    const comments = store.pendingChatCommentsFor('chat-1')
    expect(comments).toHaveLength(1)
    expect(comments[0].selection).toBe('The report is ready. Would you like a summary?')
    expect(comments[0].selection).not.toContain('Outputs')
    expect(comments[0].selection).not.toContain('collapsed')
    expect(comments[0].paragraphIndex).toBe(0)
    expect(comments[0].comment).toBe('yes')

    const highlights = wrapper.findAll('.message.assistant .message-content .comment-highlight')
    expect(highlights).toHaveLength(1)
    expect(highlights[0].text()).toBe('The report is ready. Would you like a summary?')
  })

  it('does not offer a comment for a selection made inside the reply footer', async () => {
    const { wrapper, store } = await mountPanel()
    store.messages['chat-1'] = outputsTurn()
    await flushPromises()
    mockLayout(wrapper)

    const summary = wrapper.get('.outputs-summary').element
    const range = document.createRange()
    range.selectNodeContents(summary)
    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)
    document.dispatchEvent(new Event('selectionchange'))
    await nextTick()

    expect(wrapper.find('.chat-comment-trigger').exists()).toBe(false)
  })
})
