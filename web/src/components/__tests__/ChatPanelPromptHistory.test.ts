// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { defineComponent, h } from 'vue'
import { flushPromises, shallowMount, type VueWrapper } from '@vue/test-utils'
import { api } from '../../lib/api'
import { readChatDraft, readSentPromptHistory, recordSentPrompt } from '../../lib/chatDrafts'
import type { ChatInfo, ProjectInfo } from '../../lib/types'
import ChatPanel from '../ChatPanel.vue'
import { useProjectStore } from '../../stores/projects'
import { useTaskStore } from '../../stores/tasks'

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
    provider: 'claude',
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
  sendMessage: ReturnType<typeof vi.spyOn>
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

  const sendMessage = vi.spyOn(store, 'sendMessage')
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
  return { wrapper, sendMessage }
}

function textareaValue(wrapper: VueWrapper): string {
  return (wrapper.get('textarea.chat-input').element as HTMLTextAreaElement).value
}

describe('ChatPanel sent-prompt history', () => {
  beforeEach(() => {
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: new MemoryStorage(),
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    localStorage.clear()
  })

  it('offers archiving only after the answer and hides it while composing a follow-up', async () => {
    const { wrapper } = await mountPanel()
    const store = useProjectStore()
    store.activeWorkspace = 'personal'
    Object.assign(store.chats[0], { archive_suggested: true, archive_eligible: true, last_activity_at: new Date().toISOString() })
    store.messages['chat-1'] = [{ role: 'user', content: 'Finish this.' }] as never
    await flushPromises()
    expect(wrapper.find('archive-suggestion-stub').exists()).toBe(false)
    store.messages['chat-1'].push({ role: 'assistant', content: 'Finished.' } as never)
    await flushPromises()
    expect(wrapper.find('archive-suggestion-stub').exists()).toBe(true)
    await wrapper.get('textarea.chat-input').setValue('One more thing')
    expect(wrapper.find('archive-suggestion-stub').exists()).toBe(false)
    wrapper.unmount()
  })

  it('shows literal replies and command scope and sends a current selection only once', async () => {
    const { wrapper, sendMessage } = await mountPanel()
    sendMessage.mockReturnValue(true)
    const store = useProjectStore()
    const items = [{ reply: 'Only check <staging>.' }, { command: 'review', description: 'Review this branch without posting comments.' }]
    store.chats[0].reply_suggestions = { revision: 'old', items }
    store.messages['chat-1'] = [{ role: 'assistant', content: 'Ready.' }] as never
    await flushPromises()
    expect(wrapper.get('.reply-choices .question-option-label').text()).toBe(items[0].reply)
    expect(wrapper.get('.reply-choices .command').text()).toBe('/review')
    expect(wrapper.get('.reply-choices .question-option-desc').text()).toBe(items[1].description)
    const old = wrapper.get('.reply-choice button')
    store.chats[0].reply_suggestions = { revision: 'new', items }
    await old.trigger('click')
    expect(sendMessage).not.toHaveBeenCalled()
    const vm = wrapper.vm as InstanceType<typeof ChatPanel>
    const key = new KeyboardEvent('keydown', { key: '2' })
    expect(vm.handleChoiceShortcut(key)).toBe(true)
    vm.handleChoiceShortcut(key)
    expect(sendMessage).toHaveBeenCalledOnce()
    expect(sendMessage).toHaveBeenCalledWith('chat-1', '/review', undefined, expect.any(Function), undefined, false,
      { reply_suggestion_revision: 'new', reply_suggestion_index: 1 })
    wrapper.unmount()
  })

  it('keeps composing and drafts private and edits without sending or claiming a selection', async () => {
    const { wrapper, sendMessage } = await mountPanel()
    const store = useProjectStore()
    store.chats[0].reply_suggestions = { revision: 'rev', items: [{ reply: 'Review only.' }] }
    store.messages['chat-1'] = [{ role: 'assistant', content: 'Ready.' }] as never
    await flushPromises()
    const input = wrapper.get('textarea.chat-input')
    await input.trigger('compositionstart')
    expect(wrapper.find('.reply-choice').exists()).toBe(false)
    await input.trigger('compositionend')
    await input.setValue('Draft')
    expect(wrapper.find('.reply-choice').exists()).toBe(false)
    await input.setValue('')
    await wrapper.get('.reply-edit').trigger('click')
    expect(textareaValue(wrapper)).toBe('Review only.')
    expect(sendMessage).not.toHaveBeenCalled()
    sendMessage.mockReturnValue(true)
    await input.setValue('Review only the diff.')
    await input.trigger('keydown', { key: 'Enter', ctrlKey: true })
    expect(sendMessage.mock.calls[0][6]).toBe('edited')
    wrapper.unmount()
  })

  it('walks older and newer prompts, then restores the pre-recall draft', async () => {
    recordSentPrompt('chat-1', 'first prompt')
    recordSentPrompt('chat-1', 'latest prompt')
    const { wrapper } = await mountPanel()
    const textarea = wrapper.get('textarea.chat-input')

    await textarea.trigger('keydown', { key: 'ArrowUp' })
    expect(textareaValue(wrapper)).toBe('latest prompt')
    await textarea.trigger('keydown', { key: 'ArrowUp' })
    expect(textareaValue(wrapper)).toBe('first prompt')
    await textarea.trigger('keydown', { key: 'ArrowDown' })
    expect(textareaValue(wrapper)).toBe('latest prompt')
    await textarea.trigger('keydown', { key: 'ArrowDown' })
    expect(textareaValue(wrapper)).toBe('')
    expect(readChatDraft('chat-1')).toBe('')
    wrapper.unmount()
  })

  it('keeps normal cursor editing when history is not active and text is non-empty', async () => {
    recordSentPrompt('chat-1', 'sent prompt')
    const { wrapper } = await mountPanel()
    const textarea = wrapper.get('textarea.chat-input')

    await textarea.setValue('current draft')
    await textarea.trigger('keydown', { key: 'ArrowUp' })
    expect(textareaValue(wrapper)).toBe('current draft')
    await textarea.trigger('keydown', { key: 'ArrowDown' })
    expect(textareaValue(wrapper)).toBe('current draft')
    wrapper.unmount()
  })

  it('records a trimmed prompt when the composer sends', async () => {
    const { wrapper, sendMessage } = await mountPanel()
    sendMessage.mockImplementation(() => true)

    await wrapper.get('textarea.chat-input').setValue('  sent prompt  ')
    await wrapper.get('button.send-btn').trigger('click')

    expect(readSentPromptHistory('chat-1')).toEqual(['sent prompt'])
    wrapper.unmount()
  })
})
