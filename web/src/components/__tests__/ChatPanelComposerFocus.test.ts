// @vitest-environment jsdom
//
// Focus of the chat composer when a chat is opened. Mounts the real ChatLayout
// around the real ChatPanel, like the question-shortcut suite next door: the
// rule is a negotiation between the two (the layout only offers 1-9 to a
// question card when focus is NOT in a text field), so a ChatPanel-only test
// would not exercise the part that can regress.

import { snapshot } from '../../test/agUiFixtures'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { createMemoryHistory, createRouter } from 'vue-router'
import { flushPromises, mount } from '@vue/test-utils'
import { defineComponent, h, nextTick } from 'vue'
import * as i18n from '../../i18n'
import { useProjectStore } from '../../stores/projects'
import { useTaskStore } from '../../stores/tasks'
import { readChatDraft, writeChatDraft } from '../../lib/chatDrafts'
import { pendingConfirm } from '../../lib/confirm'
import { focusLandingLandmark } from '../../lib/landingFocus'

const apiGet = vi.hoisted(() => vi.fn((_path: string): Promise<unknown> => Promise.reject(new Error('no server'))))
const apiPost = vi.hoisted(() => vi.fn(() => Promise.resolve({})))
const apiPatch = vi.hoisted(() => vi.fn(() => Promise.resolve({})))
const apiDel = vi.hoisted(() => vi.fn(() => Promise.resolve({})))

vi.mock('../../lib/api', () => ({
  api: { get: apiGet, post: apiPost, patch: apiPatch, del: apiDel },
}))

// ChatPanel and the store import the app router singleton directly; ChatLayout
// uses the injected one from the plugin below.
vi.mock('../../router', () => ({
  router: { push: vi.fn(), currentRoute: { value: { params: {} } } },
}))

const NoopStub = vi.hoisted(() => ({ name: 'NoopStub', render: () => null }))
// ChatPanel calls popover methods from scroll and teardown paths, so the stub
// needs them as instance methods.
const CommentPopoverStub = vi.hoisted(() => ({
  name: 'CommentPopoverStub',
  render: () => null,
  methods: {
    close: () => {},
    clearPendingClose: () => {},
    onTargetOver: () => {},
    onTargetOut: () => {},
    pinFromEvent: () => null,
    show: () => {},
  },
}))
vi.mock('../ModelSelector.vue', () => ({ default: NoopStub }))
vi.mock('../ChatCommentPopover.vue', () => ({ default: CommentPopoverStub }))
vi.mock('../CommentComposePopover.vue', () => ({ default: NoopStub }))

const EmptyStub = defineComponent({ name: 'EmptyStub', setup: () => () => h('div') })

const CHAT_ID = 'chat-focus'

class MemoryStorage {
  private values = new Map<string, string>()
  getItem(key: string): string | null { return this.values.get(key) ?? null }
  setItem(key: string, value: string): void { this.values.set(key, value) }
  removeItem(key: string): void { this.values.delete(key) }
  clear(): void { this.values.clear() }
}

type QuestionSeed = {
  multiSelect?: boolean
  allowOther?: boolean
  options?: Array<{ label: string; description?: string }>
}

function makeQuestion(seed: QuestionSeed = {}) {
  return {
    id: 'q0',
    question: 'Which direction?',
    header: 'direction',
    multiSelect: seed.multiSelect ?? false,
    allowOther: seed.allowOther ?? true,
    isSecret: false,
    requestId: '',
    options: seed.options ?? [
      { label: 'Refactor first', description: 'clean up before adding' },
      { label: 'Ship the feature', description: '' },
      { label: 'Write tests', description: '' },
    ],
  }
}

async function mountLayout(
  seed: { questions?: ReturnType<typeof makeQuestion>[]; seedPermission?: boolean } = {},
) {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/', component: EmptyStub }, { path: '/chat/:chatId', component: EmptyStub }],
  })
  await router.push(`/chat/${CHAT_ID}`)
  await router.isReady()

  const store = useProjectStore()
  store.projects = [{
    project_id: 'project-1',
    name: 'General',
    workspace: 'personal',
  }] as unknown as typeof store.projects
  store.chats = [{
    chat_id: CHAT_ID,
    project_id: 'project-1',
    title: 'question test',
    created_at: '2026-11-13T09:00:05Z',
    archived: false,
    provider: 'claude',
    mode: 'bypass',
  }] as unknown as typeof store.chats
  store.activeChatId = CHAT_ID
  store.workspaces = [
    { name: 'personal', vault_root: '', default_provider: 'claude' },
    { name: 'work', vault_root: '', default_provider: 'claude' },
  ]
  store.activeWorkspace = 'personal'
  store.bootstrapped = true
  if (seed.questions) store.activeQuestions = { [CHAT_ID]: seed.questions }
  if (seed.seedPermission) {
    store.pendingPermissions = {
      [CHAT_ID]: [{
        request_id: 'req-1',
        tool_name: 'Bash',
        tool_input: 'ls',
        message: 'Run ls?',
        received_at: Date.now(),
      }],
    }
  }
  vi.spyOn(store, 'fetchAll').mockResolvedValue()

  const taskStore = useTaskStore()
  vi.spyOn(taskStore, 'fetchSchedules').mockResolvedValue()

  await import('../ChatPanel.vue')
  const { default: ChatLayout } = await import('../ChatLayout.vue')
  const wrapper = mount(ChatLayout, {
    attachTo: document.body,
    global: {
      plugins: [router, i18n.installI18n],
      stubs: {
        ProjectSidebar: EmptyStub,
        ProjectView: EmptyStub,
        SchedulePanel: EmptyStub,
        SettingsView: EmptyStub,
        FileViewerModal: EmptyStub,
        PinnedFilePanel: EmptyStub,
        HomeRecentChats: EmptyStub,
        Teleport: false,
      },
    },
  })
  await flushPromises()
  await nextTick()
  return { wrapper, store, router }
}

function pressKey(key: string, target: EventTarget = window) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
  target.dispatchEvent(event)
  return event
}


beforeEach(() => {
  setActivePinia(createPinia())
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1180 })
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: new MemoryStorage() })
  localStorage.clear()
  vi.clearAllMocks()
  apiGet.mockImplementation(() => Promise.reject(new Error('no server')))
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

test.each([true, false])('Listen beside Fork requires a native bridge (native: %s)', async native => {
  vi.stubGlobal('speechSynthesis', {})
  if (native) vi.stubGlobal('webkit', { messageHandlers: { ciaoVoice: { postMessage: vi.fn() } } })
  const { wrapper, store } = await mountLayout()
  store.messages[CHAT_ID] = [{ role: 'assistant', content: 'Ready', timestamp: '2026-11-13T09:00:05Z' }]
  await flushPromises()
  const fork = wrapper.get('[aria-label="Fork conversation from here"]')
  const listen = wrapper.find('[aria-label="Listen to message"]')
  expect(listen.exists()).toBe(native)
  if (native) expect(fork.element.nextElementSibling).toBe(listen.element)
  wrapper.unmount()
})

describe('native composer dictation', () => {
  const postMessage = vi.fn()
  beforeEach(() => {
    vi.stubGlobal('webkit', { messageHandlers: { ciaoVoice: { postMessage } } })
  })

  const ready = () => Reflect.get(window, '__ciaobotQuickActionsReady')
  const activate = (action: string) => window.dispatchEvent(new CustomEvent('ciaobot-quick-action', { detail: { action } }))

  async function loadEmptyHistory() {
    apiGet.mockResolvedValueOnce({ events: snapshot([]), total: 0, offset: 0, limit: 50, hasMore: false, nextOffset: null })
    await useProjectStore().loadMessages(CHAT_ID)
    await nextTick()
  }

  test('a failed history read cannot advertise an empty chat, even after a successful open', async () => {
    const { wrapper, store } = await mountLayout()
    expect(ready()).toBeUndefined()
    await loadEmptyHistory()
    expect(ready()).toBe(true)
    await store.loadMessages(CHAT_ID)
    await nextTick()
    expect(ready()).toBeUndefined()
    activate('voice')
    expect(postMessage).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  test.each(['chat', 'voice', 'dictate'])('consumes one native %s action on a fresh phone chat', async action => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 })
    const { wrapper, store } = await mountLayout()
    await loadEmptyHistory()
    const send = vi.spyOn(store, 'sendMessage')
    const input = wrapper.get<HTMLTextAreaElement>('textarea.chat-input')
    expect(ready()).toBe(true)
    expect(wrapper.get('.composer-bar [aria-label="Dictate"]').isVisible()).toBe(true)
    activate('unknown')
    activate(action)
    expect(ready()).toBeUndefined()
    activate('voice')
    const listens = postMessage.mock.calls.map(([message]) => message).filter(message => message.op === 'listen')
    if (action === 'chat') {
      expect(document.activeElement).toBe(input.element)
      expect(input.element.value).toBe('')
      expect(listens).toHaveLength(0)
    } else {
      expect(listens).toHaveLength(1)
      expect(!!listens[0].continuous).toBe(action === 'dictate')
      await nextTick()
      if (action === 'dictate') {
        expect(wrapper.get('.composer-bar [aria-label="Cancel"]').isVisible()).toBe(true)
        await wrapper.get('[aria-label="Stop dictation"]').trigger('click')
        window.dispatchEvent(new CustomEvent('ciao-voice', {
          detail: { type: 'final', id: listens[0].id, text: 'Draft only' },
        }))
        await flushPromises()
        expect(input.element.value).toBe('Draft only')
        await input.setValue('Edited')
        expect(readChatDraft(CHAT_ID)).toBe('Edited')
      } else {
        await vi.dynamicImportSettled()
        await wrapper.get('[aria-label="End voice mode"]').trigger('click')
        expect(ready()).toBeUndefined()
      }
    }
    expect(send).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  test('withdraws readiness and removes the native listener on unmount', async () => {
    const { wrapper } = await mountLayout()
    await loadEmptyHistory()
    expect(ready()).toBe(true)
    wrapper.unmount()
    expect(ready()).toBeUndefined()
    activate('voice')
    expect(postMessage).not.toHaveBeenCalled()
  })

  test('never activates over restored text, a prior message or an unmounted composer', async () => {
    writeChatDraft(CHAT_ID, 'Keep this')
    const { wrapper, store } = await mountLayout()
    await loadEmptyHistory()
    expect(ready()).toBeUndefined()
    activate('dictate')
    expect(readChatDraft(CHAT_ID)).toBe('Keep this')
    await wrapper.get('textarea.chat-input').setValue('')
    expect(ready()).toBe(true)
    store.messages[CHAT_ID] = [{ role: 'user', content: 'Existing', timestamp: '2026-11-13T09:00:05Z' }]
    await nextTick()
    expect(ready()).toBeUndefined()
    activate('voice')
    wrapper.unmount()
    activate('dictate')
    expect(postMessage).not.toHaveBeenCalled()
  })

  async function dictating() {
    const layout = await mountLayout()
    layout.store.chats.push({ ...layout.store.chats[0], chat_id: 'chat-other' })
    const editor = layout.wrapper.get<HTMLTextAreaElement>('textarea.chat-input')
    const bar = layout.wrapper.get('.composer-bar').element
    await layout.wrapper.get('[aria-label="Dictate"]').trigger('click')
    const { id } = postMessage.mock.calls.find(([message]) => message.op === 'listen')![0]
    const partial = (text: string) => window.dispatchEvent(new CustomEvent('ciao-voice', {
      detail: { id, type: 'partial', text },
    }))
    partial('first')
    await nextTick()
    return { ...layout, partial, id, editor, bar }
  }

  test('the original composer stays editable and only Stop commits the merged transcript', async () => {
    writeChatDraft(CHAT_ID, 'original')
    const { wrapper, id, partial, editor, bar } = await dictating()
    expect(wrapper.get('textarea.chat-input').element).toBe(editor.element)
    expect(wrapper.get('.composer-bar').element).toBe(bar)
    expect(wrapper.find('.voice-dock').exists()).toBe(false)
    expect(document.activeElement).toBe(editor.element)
    expect(editor.element.value).toBe('original')
    await editor.setValue('original corrected')
    editor.element.setSelectionRange(1, 5, 'backward')
    partial('first words')
    await nextTick()
    expect(editor.element.value).toBe('original corrected')
    expect([editor.element.selectionStart, editor.element.selectionEnd, editor.element.selectionDirection]).toEqual([1, 5, 'backward'])
    expect(readChatDraft(CHAT_ID)).toBe('original')
    expect(postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ op: 'listen', id }))
    await wrapper.get('[aria-label="Stop dictation"]').trigger('click')
    expect(postMessage).toHaveBeenLastCalledWith({ op: 'finish', id })
    window.dispatchEvent(new CustomEvent('ciao-voice', { detail: { id, type: 'final', text: 'first words today' } }))
    await flushPromises()
    expect(editor.element.value).toBe('original corrected first words today')
    expect([editor.element.selectionStart, editor.element.selectionEnd, editor.element.selectionDirection]).toEqual([1, 5, 'backward'])
    expect(readChatDraft(CHAT_ID)).toBe(editor.element.value)
    expect(wrapper.find('[aria-label="Dictate"]').exists()).toBe(true)
    wrapper.unmount()
  })

  test('the final waits for Stop and the IME commit', async () => {
    const { wrapper, editor, partial, id } = await dictating()
    await editor.trigger('compositionstart')
    editor.element.value = '一'
    await editor.trigger('input')
    partial('first words')
    window.dispatchEvent(new CustomEvent('ciao-voice', { detail: { id, type: 'final', text: 'words' } }))
    await wrapper.get('[aria-label="Stop dictation"]').trigger('click')
    await nextTick()
    expect(editor.element.value).toBe('一')
    await editor.trigger('compositionend')
    await flushPromises()
    expect(editor.element.value).toBe('一words')
    expect(readChatDraft(CHAT_ID)).toBe('一words')
    wrapper.unmount()
  })

  test.each([true, false])('manual typing never corrects hidden partials (direct send %s)', async direct => {
    const { wrapper, store, id } = await dictating()
    const send = vi.spyOn(store, 'sendMessage').mockReturnValue(true)
    await wrapper.get('textarea.chat-input').setValue('FirstName')
    await wrapper.get(direct ? '.composer-bar .send-btn' : '[aria-label="Stop dictation"]').trigger('click')
    window.dispatchEvent(new CustomEvent('ciao-voice', { detail: { id, type: 'final', text: 'first' } }))
    await flushPromises()
    if (!direct) {
      expect(send).not.toHaveBeenCalled()
      await wrapper.get('textarea.chat-input').setValue('unrelated message')
      await wrapper.get('.composer-bar .send-btn').trigger('click')
    }
    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0][1]).toBe(direct ? 'FirstName first' : 'unrelated message')
    expect(send.mock.calls[0][4]).toBeUndefined()
    wrapper.unmount()
  })

  test('pagehide recovers a voice edit without sending or reopening capture', async () => {
    const { wrapper, store } = await mountLayout()
    const send = vi.spyOn(store, 'sendMessage')
    await wrapper.get('[aria-label="Start voice mode"]').trigger('click')
    const { id } = postMessage.mock.calls.at(-1)![0]
    const result = (type: string) => window.dispatchEvent(new CustomEvent('ciao-voice', {
      detail: { type, id, text: 'unrevised' },
    }))
    result('partial')
    await nextTick()
    await vi.dynamicImportSettled()
    await wrapper.get('[aria-label="Voice settings"]').trigger('click')
    await flushPromises()
    document.querySelector<HTMLButtonElement>('[aria-label="Edit transcript"]')!.click()
    await flushPromises()
    await wrapper.get('textarea[aria-label="Transcript"]').setValue('revised')
    window.dispatchEvent(new Event('pagehide'))
    result('final')
    await flushPromises()
    expect(readChatDraft(CHAT_ID)).toBe('revised')
    expect(send).not.toHaveBeenCalled()
    expect(wrapper.find('.voice-dock').exists()).toBe(false)
    wrapper.unmount()
  })

  test.each(['Escape', 'route', 'chat', 'workspace'])('%s asks before leaving dictation', async action => {
    const { wrapper, store, router, partial, id } = await dictating()
    try {
      const leave = () => {
        if (action === 'Escape') pressKey('Escape')
        else if (action === 'route') void router.push('/')
        else if (action === 'chat') void store.switchChat('chat-other')
        else void store.switchWorkspace('work')
      }
      leave()
      await flushPromises()
      expect(pendingConfirm.value?.title).toMatch(/dictation/i)
      pendingConfirm.value!.resolve(false)
      await flushPromises()
      expect(store.activeChatId).toBe(CHAT_ID)
      expect(store.activeWorkspace).toBe('personal')
      expect(router.currentRoute.value.path).toBe(`/chat/${CHAT_ID}`)
      expect(readChatDraft(CHAT_ID)).toBe('')
      expect(apiDel).not.toHaveBeenCalled()
      leave()
      await flushPromises()
      partial('first and second')
      pendingConfirm.value!.resolve(true)
      await flushPromises()
      expect(postMessage).toHaveBeenLastCalledWith({ op: 'finish', id })
      expect(readChatDraft(CHAT_ID)).toBe('')
      window.dispatchEvent(new CustomEvent('ciao-voice', { detail: { id, type: 'final', text: 'first and second' } }))
      await flushPromises()
      expect(readChatDraft(CHAT_ID)).toBe('first and second')
      expect(store.activeChatId).toBe(action === 'chat' ? 'chat-other' : null)
      expect(readChatDraft('chat-other')).toBe('')
      expect(apiDel).not.toHaveBeenCalled()
    } finally {
      pendingConfirm.value?.resolve(false)
      wrapper.unmount()
    }
  })

  test('page exit preserves only manual edits without requiring an async dialog', async () => {
    const { wrapper, editor } = await dictating()
    await editor.setValue('typed')
    const unload = () => window.dispatchEvent(new Event('beforeunload', { cancelable: true }))
    expect(unload()).toBe(false)
    window.dispatchEvent(new Event('pagehide'))
    expect(readChatDraft(CHAT_ID)).toBe('typed')
    expect(unload()).toBe(true)
    wrapper.unmount()
  })

  test('the global send shortcut cannot send the underlying draft while dictating', async () => {
    writeChatDraft(CHAT_ID, 'original')
    const { wrapper, store } = await dictating()
    const send = vi.spyOn(store, 'sendMessage').mockReturnValue(true)
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, cancelable: true }))
    expect(send).not.toHaveBeenCalled()
    expect(readChatDraft(CHAT_ID)).toBe('original')
    wrapper.unmount()
    expect(readChatDraft(CHAT_ID)).toBe('original')
  })

  test('a forced pane replacement keeps manual edits in the original draft', async () => {
    const { wrapper, store, editor } = await dictating()
    await editor.setValue('typed')
    pressKey('Escape')
    expect(pendingConfirm.value).not.toBeNull()
    store.activeChatId = 'chat-other'
    await flushPromises()
    expect(pendingConfirm.value).toBeNull()
    expect(readChatDraft(CHAT_ID)).toBe('typed')
    expect(readChatDraft('chat-other')).toBe('')
    expect(wrapper.get<HTMLTextAreaElement>('textarea.chat-input').element.value).toBe('')
    wrapper.unmount()
  })

  test.each([
    ['inserts at the caret', 'one three', 4, 4],
    ['replaces the selection', 'one old three', 4, 7],
    ['appends without a caret', 'one', null, null],
  ] as const)('%s and restores focus without sending attachments', async (_, draft, start, end) => {
    const { wrapper, store } = await mountLayout()
    const send = vi.spyOn(store, 'sendMessage')
    expect(wrapper.find('[aria-label="Start voice mode"]').exists()).toBe(true)
    store.addPendingFiles(CHAT_ID, [{ ref: `drop_${'a'.repeat(32)}`, name: 'brief.pdf' }])
    await nextTick()
    expect(wrapper.find('[aria-label="Start voice mode"]').exists()).toBe(true)
    const input = wrapper.get<HTMLTextAreaElement>('textarea.chat-input')
    await input.setValue(draft)
    expect(wrapper.find('[aria-label="Start voice mode"]').exists()).toBe(false)
    input.element.setSelectionRange(start ?? 0, end ?? 0)
    if (start === null) input.element.blur()
    expect(wrapper.get('.composer-bar .send-btn').attributes('disabled')).toBeUndefined()
    await wrapper.get('[aria-label="Dictate"]').trigger('click')
    const listen = postMessage.mock.calls.find(([message]) => message.op === 'listen')?.[0]
    expect(listen).toBeDefined()
    await wrapper.get('[aria-label="Stop dictation"]').trigger('click')
    window.dispatchEvent(new CustomEvent('ciao-voice', { detail: { id: listen.id, type: 'final', text: 'two' } }))
    await flushPromises()
    const restored = wrapper.get<HTMLTextAreaElement>('textarea.chat-input').element
    expect(restored.value).toBe(start === null ? 'one two' : 'one two three')
    expect(document.activeElement).toBe(restored)
    expect([restored.selectionStart, restored.selectionEnd]).toEqual([7, 7])
    expect(wrapper.get('.file-chip').text()).toContain('brief.pdf')
    expect(send).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  test('dropping an image keeps recording and merges the image with final speech', async () => {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:dictation')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    writeChatDraft(CHAT_ID, 'Compare')
    const { wrapper, store, editor, id } = await dictating()
    const send = vi.spyOn(store, 'sendMessage')
    let finish!: () => void
    vi.spyOn(store, 'uploadImagesUnstaged').mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { finish = resolve })
      return { refs: ['shot.png'], files: [], notices: [], failures: [] }
    })
    const shot = new File(['shot'], 'shot.png', { type: 'image/png' })
    await wrapper.get('.chat-panel').trigger('drop', { dataTransfer: { items: [], files: [shot] } })
    await flushPromises()
    expect(finish).toBeDefined()
    expect(postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ op: 'cancel', id }))
    expect(editor.element.value).toBe('Compare [Image 1] ')
    expect(wrapper.get('.composer-bar .send-btn').attributes('disabled')).toBeDefined()
    finish()
    await flushPromises()
    await wrapper.get('[aria-label="Stop dictation"]').trigger('click')
    window.dispatchEvent(new CustomEvent('ciao-voice', { detail: { id, type: 'final', text: 'first please' } }))
    await flushPromises()
    expect(editor.element.value).toContain('first please')
    expect(editor.element.value).toContain('please')
    expect(editor.element.value.match(/\[Image 1\]/g)).toHaveLength(1)
    expect(readChatDraft(CHAT_ID)).toBe(editor.element.value)
    expect(send).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  test('removing an image preserves restored text of unknown ownership through Stop', async () => {
    writeChatDraft(CHAT_ID, 'Compare [Image 1] with [Image 2]')
    const { wrapper, store, editor, id } = await dictating()
    store.addPendingImageRefs(CHAT_ID, ['one.png', 'two.png'])
    await nextTick()
    await wrapper.get('[aria-label="Remove image 1"]').trigger('click')
    expect(readChatDraft(CHAT_ID)).toBe('Compare [Image 1] with [Image 2]')
    expect(editor.element.value).toBe('Compare [Image 1] with [Image 2]')
    expect(wrapper.find('.image-review').exists()).toBe(true)
    await wrapper.get('[aria-label="Stop dictation"]').trigger('click')
    window.dispatchEvent(new CustomEvent('ciao-voice', { detail: { id, type: 'final', text: 'first please' } }))
    await flushPromises()
    expect(editor.element.value).toBe('Compare [Image 1] with [Image 2] first please')
    expect(readChatDraft(CHAT_ID)).toBe(editor.element.value)
    wrapper.unmount()
  })

  test('a backward selection in the suffix follows speech revisions through the final', async () => {
    const { wrapper } = await mountLayout()
    const input = wrapper.get<HTMLTextAreaElement>('textarea.chat-input')
    await input.setValue('call Sam tomorrow morning')
    const el = input.element
    el.setSelectionRange(5, 8)
    await wrapper.get('[aria-label="Dictate"]').trigger('click')
    const id = postMessage.mock.calls.at(-1)![0].id
    const recognize = async (type: string, text: string) => {
      window.dispatchEvent(new CustomEvent('ciao-voice', { detail: { id, type, text } }))
      await nextTick()
    }
    await recognize('partial', 'Jo')
    el.setSelectionRange(9, 17, 'backward')
    const check = () => {
      expect(el.value.slice(el.selectionStart, el.selectionEnd)).toBe('tomorrow')
      expect(el.selectionDirection).toBe('backward')
    }
    await recognize('partial', 'John and Jane')
    check()
    await wrapper.get('[aria-label="Stop dictation"]').trigger('click')
    await recognize('final', 'John')
    check()
    wrapper.unmount()
  })

  test('recovery stores the whole visible draft once', async () => {
    const { wrapper } = await mountLayout()
    const input = wrapper.get<HTMLTextAreaElement>('textarea.chat-input')
    await input.setValue('keep this')
    input.element.setSelectionRange(5, 9)
    await wrapper.get('[aria-label="Dictate"]').trigger('click')
    const id = postMessage.mock.calls.at(-1)![0].id
    window.dispatchEvent(new CustomEvent('ciao-voice', { detail: { id, type: 'partial', text: 'too' } }))
    window.dispatchEvent(new Event('pagehide'))
    expect(readChatDraft(CHAT_ID)).toBe('keep this')
    wrapper.unmount()
  })

  test('Send waits for final recognition and sends the edited draft once', async () => {
    const { wrapper, store } = await mountLayout()
    const send = vi.spyOn(store, 'sendMessage').mockReturnValue(true)
    const input = wrapper.get<HTMLTextAreaElement>('textarea.chat-input')
    await input.setValue('one old three')
    input.element.setSelectionRange(4, 7)
    await wrapper.get('[aria-label="Dictate"]').trigger('click')
    const id = postMessage.mock.calls.at(-1)![0].id
    await wrapper.get('.composer-bar [aria-label="Send message"]').trigger('click')
    expect(postMessage).toHaveBeenLastCalledWith({ op: 'finish', id })
    expect(send).not.toHaveBeenCalled()
    window.dispatchEvent(new CustomEvent('ciao-voice', { detail: { id, type: 'final', text: 'two' } }))
    await flushPromises()
    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0].slice(0, 2)).toEqual([CHAT_ID, 'one two three'])
    wrapper.unmount()
  })

  test('cancel restores the selected draft', async () => {
    const { wrapper } = await mountLayout()
    const input = wrapper.get<HTMLTextAreaElement>('textarea.chat-input')
    await input.setValue('keep this')
    input.element.setSelectionRange(5, 9)
    await wrapper.get('[aria-label="Dictate"]').trigger('click')
    const id = postMessage.mock.calls.at(-1)![0].id
    window.dispatchEvent(new CustomEvent('ciao-voice', { detail: { id, type: 'partial', text: 'nothing' } }))
    await nextTick()
    expect(input.element.value).toBe('keep this')
    expect(input.element.selectionStart).toBe(5)
    await wrapper.get('[aria-label="Cancel"]').trigger('click')
    expect(pendingConfirm.value).toBeNull()
    await flushPromises()
    expect(wrapper.find('[aria-label="Stop dictation"]').exists()).toBe(false)
    const restored = wrapper.get<HTMLTextAreaElement>('textarea.chat-input').element
    expect(restored.value).toBe('keep this')
    expect(document.activeElement).toBe(restored)
    expect([restored.selectionStart, restored.selectionEnd]).toEqual([5, 9])
    wrapper.unmount()
  })
})

describe('composer focus on opening a chat', () => {
  test('focuses the composer so typing just works', async () => {
    const { wrapper } = await mountLayout()

    const composer = wrapper.find('textarea.chat-input')
    expect(composer.exists()).toBe(true)
    expect(document.activeElement).toBe(composer.element)
    wrapper.unmount()
  })

  test.each(['pointerdown', 'keydown', 'focusin'])('startup focus yields to %s while assets load', async (event) => {
    let release!: () => void
    const assets = new Promise<void>(resolve => { release = resolve })
    apiGet.mockImplementation(path => path === '/api/agent-assets'
      ? assets.then(() => ({ subagents: [] }))
      : Promise.reject(new Error('no server')))
    const { wrapper } = await mountLayout()
    expect(apiGet).toHaveBeenCalledWith('/api/agent-assets')
    const other = document.createElement('button')
    document.body.append(other)
    if (event === 'focusin') other.focus()
    else if (event === 'keydown') pressKey('Shift', other)
    else other.dispatchEvent(new Event(event, { bubbles: true }))
    const active = document.activeElement

    release()
    await flushPromises()
    await nextTick()
    expect(document.activeElement).toBe(active)
    // Explicit pane-focus shortcuts still work after automatic focus yields.
    const panel = wrapper.findComponent({ name: 'ChatPanel' })
    ;(panel.vm as unknown as { focusComposer: () => void }).focusComposer()
    expect(document.activeElement).toBe(wrapper.get('textarea.chat-input').element)
    wrapper.unmount()
  })

  test('temporary landing landmark focus does not cancel the pending composer focus', async () => {
    let release!: () => void
    const assets = new Promise<void>(resolve => { release = resolve })
    apiGet.mockImplementation(path => path === '/api/agent-assets'
      ? assets.then(() => ({ subagents: [] }))
      : Promise.reject(new Error('no server')))
    const { wrapper } = await mountLayout()
    const landmark = wrapper.get<HTMLElement>('.composer-bar').element
    focusLandingLandmark(landmark)
    expect(document.activeElement).toBe(landmark)
    release()
    await flushPromises()
    await nextTick()
    expect(document.activeElement).toBe(wrapper.get('textarea.chat-input').element)
    wrapper.unmount()
  })

  test('a later user focus still cancels pending focus after the landing landmark', async () => {
    let release!: () => void
    const assets = new Promise<void>(resolve => { release = resolve })
    apiGet.mockImplementation(path => path === '/api/agent-assets'
      ? assets.then(() => ({ subagents: [] }))
      : Promise.reject(new Error('no server')))
    const { wrapper } = await mountLayout()
    focusLandingLandmark(wrapper.get<HTMLElement>('.composer-bar').element)
    const other = document.createElement('button')
    document.body.append(other)
    other.focus()
    release()
    await flushPromises()
    await nextTick()
    expect(document.activeElement).toBe(other)
    wrapper.unmount()
  })

  test('gives an empty chat a useful first-action state', async () => {
    const { wrapper } = await mountLayout()

    const empty = wrapper.get('.chat-empty-state')
    expect(empty.text()).toContain('Start with a request')
    expect(empty.text()).toContain('General')

    const starter = empty.get('.chat-empty-starters .chat-empty-starter')
    await starter.trigger('click')
    await nextTick()
    expect(wrapper.get<HTMLTextAreaElement>('textarea.chat-input').element.value).toContain('Review the latest project notes')
    wrapper.unmount()
  })

  test('localizes chat controls while preserving starters, drafts and message content', async () => {
    const translate = vi.spyOn(i18n, 't')
    const { wrapper, store } = await mountLayout()
    const previous = i18n.languagePreference.value
    try {
      i18n.languagePreference.value = 'it'
      await vi.waitFor(() => expect(wrapper.get('.chat-empty-state h2').text()).toBe('Inizia con una richiesta'))
      const prompt = 'Review the latest project notes and flag what needs a decision'
      const starter = wrapper.get('.chat-empty-starter')
      expect(starter.text()).toBe(prompt)
      await starter.trigger('click')
      const draft = wrapper.get<HTMLTextAreaElement>('textarea.chat-input')
      expect(draft.element.value).toBe(prompt)
      expect(translate).not.toHaveBeenCalledWith(prompt)

      store.messages[CHAT_ID] = [
        { role: 'user', content: 'Send', images: ['photo.png'], timestamp: '2026-11-13T09:00:05Z' },
        { role: 'assistant', content: 'Copy', timestamp: '2026-11-13T09:00:06Z' },
      ]
      await flushPromises()
      expect(wrapper.get('.message-image-label').text()).toBe('Image 1')
      expect(wrapper.get('.message.user .message-content').text()).toContain('Send')
      expect(wrapper.get('.message.assistant .message-content').text()).toBe('Copy')
      expect(wrapper.get('[aria-label="Copia messaggio"]').text()).toBe('Copia')
      expect(draft.element.value).toBe(prompt)
    } finally {
      i18n.languagePreference.value = previous
      wrapper.unmount()
    }
  })

  test('opens the project knowledge context from an empty chat', async () => {
    const { wrapper } = await mountLayout()

    await wrapper.get('.chat-empty-knowledge').trigger('click')
    await nextTick()
    await vi.dynamicImportSettled()
    const context = wrapper.get('#chat-work-rail .chat-rail-agent-context')
    expect(context.text()).toContain('Always loaded')
    expect(document.activeElement).toBe(context.element)
    // General with no description or doc sends no brief, so there is no row.
    expect(context.text()).not.toContain('Project brief')
    wrapper.unmount()
  })
  test('keeps a persisted unsent draft instead of offering starter prompts', async () => {
    writeChatDraft(CHAT_ID, 'Keep this unsent request', undefined, {
      projectId: 'project-1',
      workspace: 'personal',
    })
    const { wrapper } = await mountLayout()

    expect(wrapper.find('.chat-empty-state').exists()).toBe(false)
    expect(wrapper.get<HTMLTextAreaElement>('textarea.chat-input').element.value)
      .toBe('Keep this unsent request')
    wrapper.unmount()
  })

  test('opens the work inspector as a focus-contained detail surface', async () => {
    const { wrapper } = await mountLayout()

    await wrapper.get('.work-inspector-trigger').trigger('click')
    await nextTick()
    // One panel, the rail's markup, opened as a drawer: every section stacked
    // and read by scrolling, no tabs.
    const drawer = wrapper.get('#chat-work-rail')
    expect(drawer.classes()).toContain('chat-rail--drawer')
    expect(drawer.attributes('role')).toBe('dialog')
    expect(drawer.attributes('aria-modal')).toBe('true')
    expect(drawer.get('button[aria-label="Hide chat details"]').element).toBe(document.activeElement)
    expect(drawer.find('[role="tab"]').exists()).toBe(false)
    expect(drawer.get('.context-info').text()).toBe('Context')
    expect(drawer.text()).not.toContain('Always loaded')
    expect(drawer.text()).toContain('Files')

    pressKey('Escape')
    await flushPromises()
    expect(wrapper.find('#chat-work-rail').exists()).toBe(false)
    expect(document.activeElement).toBe(wrapper.get('.work-inspector-trigger').element)
    wrapper.unmount()
  })

  test('leaves focus alone while a question card is waiting', async () => {
    // The card's options are numbered on screen and 1-9 picks one, but the
    // layout only offers the key to the card when focus is not in a text
    // field. Focusing the composer here would turn "press 2" into typing "2",
    // in exactly the chats that are blocked waiting for that answer.
    const { wrapper } = await mountLayout({ questions: [makeQuestion()] })

    const composer = wrapper.find('textarea.chat-input')
    expect(document.activeElement).not.toBe(composer.element)

    const event = pressKey('2')
    expect(event.defaultPrevented).toBe(true)
    wrapper.unmount()
  })

  test('leaves focus alone while a permission card is waiting', async () => {
    const { wrapper, store } = await mountLayout({ seedPermission: true })

    expect(document.activeElement).not.toBe(wrapper.find('textarea.chat-input').element)
    expect(store.pendingPermissions[CHAT_ID]).toHaveLength(1)
    wrapper.unmount()
  })

  test('stays out of the way on a phone', async () => {
    // Focus is what raises the on-screen keyboard, so auto-focusing would
    // cover half the transcript on every chat the user taps into.
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 420 })
    const { wrapper } = await mountLayout()

    expect(document.activeElement).not.toBe(wrapper.find('textarea.chat-input').element)
    wrapper.unmount()
  })

  test.each(['none', 'before', 'late'])('focusing the phone composer shows the latest message unless the reader then scrolls (wheel: %s)', async wheel => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 420 })
    const { wrapper } = await mountLayout()
    const messages = wrapper.get('.messages')
    const el = messages.element
    Object.defineProperty(el, 'scrollHeight', { configurable: true, value: 1000 })
    Object.defineProperty(el, 'clientHeight', { configurable: true, value: 300 })
    vi.useFakeTimers()
    try {
      el.scrollTop = 700
      await messages.trigger('scroll')
      await wrapper.get('textarea.chat-input').trigger('focus')
      await vi.advanceTimersByTimeAsync(100)
      el.scrollTop = 200
      if (wheel === 'before') await messages.trigger('wheel', { deltaY: -500 })
      await vi.advanceTimersByTimeAsync(200)
      // WebKit can deliver the wheel after the scroll it caused.
      if (wheel === 'late') await messages.trigger('wheel', { deltaY: -500 })
      await vi.advanceTimersByTimeAsync(100)
      expect(el.scrollTop).toBe(wheel === 'none' ? 1000 : 200)
    } finally {
      vi.useRealTimers()
      wrapper.unmount()
    }
  })
})
