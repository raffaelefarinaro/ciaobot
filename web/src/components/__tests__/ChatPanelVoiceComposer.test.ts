// @vitest-environment jsdom
import { sentRun } from '../../test/agUiFixtures'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { flushPromises, mount, RouterLinkStub } from '@vue/test-utils'
import { nextTick } from 'vue'
import { applyKeyboardSettings } from '../../composables/useKeyboardSettings'
import { useProjectStore } from '../../stores/projects'
import { readChatDraft, writeChatDraft } from '../../lib/chatDrafts'
import { voiceSource } from '../../lib/voiceSource'
import type { ChatInfo } from '../../lib/types'

const apiGet = vi.hoisted(() => vi.fn(() => Promise.reject(new Error('no server'))))
const apiPost = vi.hoisted(() => vi.fn(() => Promise.resolve({})))
const apiPatch = vi.hoisted(() => vi.fn(() => Promise.resolve({})))
const apiDel = vi.hoisted(() => vi.fn(() => Promise.resolve({})))
const postMessage = vi.hoisted(() => vi.fn())

vi.mock('../../lib/api', () => ({
  api: { get: apiGet, post: apiPost, patch: apiPatch, del: apiDel, postForm: vi.fn() },
}))

vi.mock('../../router', () => ({
  router: { push: vi.fn(), currentRoute: { value: { params: {} } } },
}))

const NoopStub = vi.hoisted(() => ({ name: 'NoopStub', render: () => null }))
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
vi.mock('../PaneHeader.vue', () => ({ default: { template: '<header><slot name="title" /><slot name="actions" /></header>' } }))
vi.mock('../ChatCommentPopover.vue', () => ({ default: CommentPopoverStub }))
vi.mock('../CommentComposePopover.vue', () => ({ default: NoopStub }))
vi.mock('../ModelSelector.vue', () => ({ default: NoopStub }))

import ChatPanel from '../ChatPanel.vue'

const CHAT_ID = 'chat-voice-composer'
const send = vi.fn()

class FakeSocket {
  static latest: FakeSocket
  constructor() { FakeSocket.latest = this }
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

async function mountPanel(onMount?: (bar: Element) => void) {
  const pinia = createPinia()
  setActivePinia(pinia)
  const store = useProjectStore()
  store.projects = [{ project_id: 'proj-1', name: 'Test', workspace: 'personal', vault_folder: '/vault' }] as never
  store.chats = [{
    chat_id: CHAT_ID,
    project_id: 'proj-1',
    title: 'voice composer',
    model: 'sonnet',
    provider: 'claude',
    mode: 'normal',
    session_id: '',
    created_at: '2026-08-01T00:00:00Z',
    archived: false,
  } satisfies ChatInfo] as ChatInfo[]
  store.activeChatId = CHAT_ID
  store.messages = { [CHAT_ID]: [] }
  store.bootstrapped = true
  const wrapper = mount(ChatPanel, {
    props: { chatId: CHAT_ID },
    attachTo: document.body,
    global: { plugins: [pinia], stubs: { RouterLink: RouterLinkStub } },
  })
  onMount?.(wrapper.get('.composer-bar').element)
  await flushPromises()
  return { wrapper, store }
}

function openSocket(store: ReturnType<typeof useProjectStore>) {
  send.mockClear()
  vi.stubGlobal('WebSocket', FakeSocket)
  store.connectWs(CHAT_ID)
}

const listenId = () => postMessage.mock.calls.map(([message]) => message).filter(message => message.op === 'listen').at(-1)!.id

class PendingXHR {
  upload: { onprogress?: (event: ProgressEvent) => void } = {}
  status = 0
  responseText = ''
  onload: (() => void) | null = null
  onerror: (() => void) | null = null
  onabort: (() => void) | null = null
  open = vi.fn()
  send = vi.fn()
  async respond(body: unknown) {
    this.status = 200
    this.responseText = JSON.stringify(body)
    this.onload!()
    await flushPromises()
  }
}

async function dropWhileListening() {
  const xhr = new PendingXHR()
  vi.stubGlobal('XMLHttpRequest', function () { return xhr })
  const { wrapper, store } = await mountPanel()
  openSocket(store)
  await wrapper.get('[aria-label="Start voice mode"]').trigger('click')
  await flushPromises()
  const id = listenId()
  const speech = async (type: 'recording' | 'partial' | 'final', text: string) => {
    window.dispatchEvent(new CustomEvent('ciao-voice', { detail: { id, type, text } }))
    await flushPromises()
  }
  await speech('recording', '')
  const file = new File(['png'], 'shot.png', { type: 'image/png' })
  const target = wrapper.get('.voice-dock .voice-text')
  await target.trigger('dragover', { dataTransfer: { types: ['Files'] } })
  await target.trigger('drop', { dataTransfer: {
    types: ['Files'], files: [file],
    items: [{ kind: 'file', type: file.type, getAsFile: () => file, webkitGetAsEntry: () => ({ isDirectory: false }) }],
  } })
  expect(xhr.open).toHaveBeenCalledWith('POST', `/api/chats/${CHAT_ID}/images`)
  expect(xhr.send.mock.calls[0][0].get('image0')).toBe(file)
  expect(wrapper.get('.pending-attachments .is-uploading').text()).toContain('Image 1')
  const stillListening = () => {
    expect(wrapper.get('.voice-dock .voice-text').text()).toContain('Listening…')
    const ops = postMessage.mock.calls.map(([m]) => m.op)
    expect(ops).not.toContain('cancel')
    expect(ops).not.toContain('stop')
    expect(listenId()).toBe(id)
    expect(send).not.toHaveBeenCalled()
  }
  stillListening()
  const finish = async (text: string) => {
    await wrapper.get('.voice-dock [aria-label="Send"]').trigger('click')
    expect(postMessage).toHaveBeenLastCalledWith({ op: 'finish', id })
    await speech('final', text)
  }
  return { wrapper, store, xhr, speech, stillListening, finish }
}

beforeEach(() => {
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:voice')
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  vi.clearAllMocks()
  vi.stubGlobal('webkit', { messageHandlers: { ciaoVoice: { postMessage } } })
  vi.stubGlobal('ciaoManualVoice', true)
  localStorage.clear()
})

afterEach(() => {
  vi.restoreAllMocks()
  applyKeyboardSettings({ keyboard_send_mode: 'modifier' })
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('ChatPanel voice composer', () => {
  it('offers a fork only at a completed reply in the active chat', async () => {
    const { wrapper, store } = await mountPanel()
    const fork = vi.spyOn(store, 'forkChat').mockResolvedValue(store.chats[0]!)
    expect(wrapper.vm.forkLatest).toBeUndefined()
    store.messages[CHAT_ID] = [
      { role: 'user', content: 'Question', timestamp: '1' },
      { role: 'assistant', content: 'Answer', timestamp: '2' },
    ]
    await nextTick()
    await wrapper.vm.forkLatest!()
    expect(fork).toHaveBeenCalledWith(CHAT_ID, store.messages[CHAT_ID], 0)
    await wrapper.setProps({ inactive: true })
    expect(wrapper.vm.forkLatest).toBeUndefined()
    expect(wrapper.vm.voiceActions).toBeUndefined()
    wrapper.unmount()
  })

  it('starts only dictation over a draft and never sends it from quick actions', async () => {
    const { wrapper, store } = await mountPanel()
    openSocket(store)
    expect(wrapper.vm.voiceActions?.voice).toBeTypeOf('function')
    await wrapper.get('textarea.chat-input').setValue('Draft')
    expect(wrapper.vm.voiceActions?.voice).toBeUndefined()
    wrapper.vm.voiceActions!.dictate()
    await nextTick()
    expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ op: 'listen', continuous: true }))
    expect(wrapper.vm.voiceActions).toBeUndefined()
    expect(send).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('offers Keep listening during automatic send and leaves manual Send available', async () => {
    vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    vi.stubGlobal('ciaoVoiceAutoSend', true)
    localStorage.setItem('ciao.voice.autoSend', 'true')
    const { wrapper } = await mountPanel()
    await wrapper.get('[aria-label="Start voice mode"]').trigger('click')
    const id = listenId()
    for (const type of ['recording', 'endpoint']) {
      window.dispatchEvent(new CustomEvent('ciao-voice', { detail: { id, type } }))
    }
    await flushPromises()
    await vi.waitFor(() => expect(wrapper.find('.voice-dock .status').text()).toBe('Sending soon…'))
    await wrapper.get('.keep-listening').trigger('click')
    expect(wrapper.get('.voice-dock .status').text()).toBe('Listening…')
    expect(listenId()).toBe(id)
    await wrapper.get('.voice-dock [aria-label="Send"]').trigger('click')
    expect(postMessage).toHaveBeenLastCalledWith({ op: 'finish', id })
    await wrapper.get('[aria-label="End voice mode"]').trigger('click')
    wrapper.unmount()
  })
  it.each(['comment', 'file', 'options'])('requires manual Send after interacting with %s during grace', async kind => {
    vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    vi.stubGlobal('ciaoVoiceAutoSend', true)
    localStorage.setItem('ciao.voice.autoSend', 'true')
    const { wrapper, store } = await mountPanel()
    await wrapper.get('[aria-label="Start voice mode"]').trigger('click')
    const id = listenId()
    for (const type of ['recording', 'endpoint']) {
      window.dispatchEvent(new CustomEvent('ciao-voice', { detail: { id, type } }))
    }
    await vi.waitFor(() => expect(wrapper.find('.keep-listening').exists()).toBe(true))
    if (kind === 'options') {
      await wrapper.get('.composer-more-btn').trigger('keydown', { key: 'ArrowDown' })
      await flushPromises()
      expect(wrapper.get('.composer-more-btn').attributes('aria-expanded')).toBe('true')
    } else if (kind === 'comment') store.addPendingChatComment(CHAT_ID, { selection: 'quoted', comment: 'Follow up' })
    else store.addPendingFiles(CHAT_ID, [{ ref: `drop_${'a'.repeat(32)}`, name: 'brief.pdf' }])
    await nextTick()
    expect(wrapper.find('.keep-listening').exists()).toBe(false)
    expect(wrapper.get('.pause-hint').text()).toBe('Enter or Space to send')
    expect(send).not.toHaveBeenCalled()
    await wrapper.get('[aria-label="End voice mode"]').trigger('click')
    wrapper.unmount()
  })
  it.each(['chat', 'project'])('stops detached dictation when deleting the source %s', async kind => {
    vi.stubGlobal('ciaoBackgroundVoice', true)
    vi.stubGlobal('ciaoVoiceSourceFocus', true)
    const { wrapper, store } = await mountPanel()
    await wrapper.get('[aria-label="Dictate"]').trigger('click')
    const id = listenId()
    wrapper.unmount()
    store.activeChatId = null
    expect(voiceSource.value?.chatId).toBe(CHAT_ID)
    if (kind === 'chat') await store.deleteChat(CHAT_ID)
    else await store.deleteProject('proj-1')
    expect(voiceSource.value).toBeUndefined()
    expect(postMessage).toHaveBeenCalledWith({ op: 'cancel', id })
    window.dispatchEvent(new CustomEvent('ciao-voice', { detail: { id, type: 'final', text: 'late' } }))
    expect(readChatDraft(CHAT_ID)).toBe('')
  })

  it('keeps a file added while the recording has no mounted composer', async () => {
    vi.stubGlobal('ciaoBackgroundVoice', true)
    vi.stubGlobal('ciaoVoiceSourceFocus', true)
    const { wrapper } = await mountPanel()
    await wrapper.get('[aria-label="Dictate"]').trigger('click')
    const id = listenId()
    wrapper.unmount()
    voiceSource.value?.editDetached(text => `${text} @notes.txt`)
    for (const type of ['finishDraft', 'final']) {
      window.dispatchEvent(new CustomEvent('ciao-voice', { detail: { id, type, text: 'Read' } }))
    }
    expect(readChatDraft(CHAT_ID)).toContain('@notes.txt')
    expect(readChatDraft(CHAT_ID)).toContain('Read')
  })

  it('keeps an empty New Chat while its first recording is still in progress', async () => {
    vi.stubGlobal('ciaoBackgroundVoice', true)
    vi.stubGlobal('ciaoVoiceSourceFocus', true)
    const { wrapper, store } = await mountPanel()
    store.chats[0].title = 'New Chat'
    await wrapper.get('[aria-label="Dictate"]').trigger('click')
    const id = listenId()
    await store.closeChat()
    expect(apiDel).not.toHaveBeenCalled()
    wrapper.unmount()
    for (const type of ['finishDraft', 'final']) {
      window.dispatchEvent(new CustomEvent('ciao-voice', { detail: { type, id, text: 'First draft' } }))
    }
    expect(readChatDraft(CHAT_ID)).toBe('First draft')
  })

  it.each([true, false])('keeps Mac dictation in the source chat (return before final: %s)', async returnFirst => {
    vi.stubGlobal('ciaoBackgroundVoice', true)
    vi.stubGlobal('ciaoVoiceSourceFocus', true)
    writeChatDraft('other', 'untouched')
    const { wrapper } = await mountPanel()
    const input = wrapper.get<HTMLTextAreaElement>('textarea.chat-input')
    await input.setValue('Bring today')
    input.element.focus()
    input.element.setSelectionRange(6, 6)
    await wrapper.get('[aria-label="Dictate"]').trigger('click')
    const id = listenId()
    expect(wrapper.vm.confirmDictationExit()).toBeUndefined()
    wrapper.unmount()
    expect(postMessage).toHaveBeenLastCalledWith({ op: 'sourceFocus', id, focused: false })
    const back = returnFirst ? await mountPanel() : undefined
    if (back) {
      expect(postMessage).toHaveBeenLastCalledWith({ op: 'sourceFocus', id, focused: true })
      expect(back.wrapper.find('[aria-label="Stop dictation"]').exists()).toBe(true)
    }
    for (const type of ['finishDraft', 'final', 'final']) {
      window.dispatchEvent(new CustomEvent('ciao-voice', { detail: { type, id, text: 'milk' } }))
    }
    await nextTick()
    expect(readChatDraft(CHAT_ID)).toBe('Bring milk today')
    expect(readChatDraft('other')).toBe('untouched')
    expect(send).not.toHaveBeenCalled()
    back?.wrapper.unmount()
  })

  it('releases the mic when the assistant archives the open chat', async () => {
    const { wrapper, store } = await mountPanel()
    openSocket(store)
    store.connectEventsWs()
    const events = FakeSocket.latest
    await wrapper.get('[aria-label="Start voice mode"]').trigger('click')
    await flushPromises()
    const id = listenId()
    window.dispatchEvent(new CustomEvent('ciao-voice', { detail: { id, type: 'recording' } }))
    await vi.waitFor(() => expect(wrapper.find('.voice-dock .status').text()).toContain('Listening'))
    events.onmessage?.({ data: JSON.stringify({
      type: 'chat_archived', chat_id: CHAT_ID, project_id: 'proj-1', archive_path: 'archive/chat.md',
    }) })
    await flushPromises()
    expect(postMessage).toHaveBeenCalledWith({ op: 'cancel', id })
    expect(postMessage).toHaveBeenCalledWith({ op: 'conversation', active: false })
    window.dispatchEvent(new CustomEvent('ciao-voice', { detail: { type: 'final', id, text: 'Late words' } }))
    await flushPromises()
    expect(listenId()).toBe(id)
    expect(send).not.toHaveBeenCalled()
    expect(wrapper.find('.voice-dock').exists()).toBe(false)
    expect(wrapper.get('.archived-notice').text()).toContain('This chat is archived.')
    wrapper.unmount()
    const reopened = await mountPanel()
    expect(reopened.wrapper.find('.voice-dock').exists()).toBe(false)
    reopened.wrapper.unmount()
  })

  it('offers Resume and Stop together without recording visuals on a paused Mac', async () => {
    vi.stubGlobal('ciaoBackgroundVoice', true)
    const { wrapper } = await mountPanel()
    await wrapper.get('[aria-label="Dictate"]').trigger('click')
    const id = listenId()
    window.dispatchEvent(new CustomEvent('ciao-voice', { detail: { id, type: 'paused' } }))
    await nextTick()
    expect(wrapper.find('.waves, .speech-caret, .dictate.recording').exists()).toBe(false)
    expect(wrapper.find('[aria-label="Resume"]').exists()).toBe(true)
    await wrapper.get('[aria-label="Stop dictation"]').trigger('click')
    expect(postMessage).toHaveBeenLastCalledWith({ op: 'finish', id })
    window.dispatchEvent(new CustomEvent('ciao-voice', { detail: { id, type: 'final', text: 'Draft' } }))
    await nextTick()
    expect(wrapper.get<HTMLTextAreaElement>('textarea.chat-input').element.value).toBe('Draft')
    expect(send).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('mounts native controls in the first composer render, before any lazy imports settle', async () => {
    const { wrapper } = await mountPanel(bar => {
      expect(bar.querySelector('[aria-label="Dictate"]')).not.toBeNull()
      expect(bar.querySelector('[aria-label="Start voice mode"]')).not.toBeNull()
    })
    wrapper.unmount()
  })

  it('keeps pre-existing text editable during Mac preparation and ignores preparation in Voice', async () => {
    vi.stubGlobal('__CIAOBOT_DESKTOP__', true)
    const { wrapper } = await mountPanel()
    const event = (type: string) => window.dispatchEvent(new CustomEvent('ciao-voice', { detail: { id: listenId(), type } }))
    await wrapper.get('[aria-label="Start voice mode"]').trigger('click')
    event('preparing')
    await nextTick()
    expect(wrapper.find('.dictation-preparing').exists()).toBe(false)
    await vi.dynamicImportSettled()
    await wrapper.get('[aria-label="End voice mode"]').trigger('click')
    const input = wrapper.get<HTMLTextAreaElement>('textarea.chat-input')
    await input.setValue('Draft')
    await wrapper.get('[aria-label="Dictate"]').trigger('click')
    event('preparing')
    await input.setValue('My draft')
    expect(wrapper.get('.dictation-preparing').attributes('role')).toBe('status')
    expect(wrapper.find('.waves').exists()).toBe(false)
    expect(wrapper.get('[aria-label="Send message"]').attributes('disabled')).toBeDefined()
    await wrapper.get('[title="Cancel dictation"]').trigger('click')
    event('recording')
    await nextTick()
    expect(input.element.value).toBe('My draft')
    expect(wrapper.find('.dictation-preparing, .waves').exists()).toBe(false)
    wrapper.unmount()
  })

  it.each([['mac', false], ['mac', true], ['ios', false], ['ios', true]] as const)('allows Send before the first %s transcript and submits once (streaming %s)', async (platform, streaming) => {
    if (platform === 'mac') vi.stubGlobal('__CIAOBOT_DESKTOP__', true)
    else {
      vi.stubGlobal('ciaobotNative', { platform: 'ios' })
      vi.stubGlobal('webkit', { messageHandlers: { ciaoVoice: { postMessage }, ciaobotDictationModel: { postMessage: vi.fn() } } })
    }
    const { wrapper, store } = await mountPanel()
    store.streaming[CHAT_ID] = streaming
    const submit = vi.spyOn(store, 'sendMessage').mockReturnValue(true)
    await wrapper.get('[aria-label="Dictate"]').trigger('click')
    const id = listenId()
    await wrapper.get(streaming ? '[aria-label="Queue message"]' : '[aria-label="Send message"]').trigger('click')
    expect(postMessage).toHaveBeenLastCalledWith({ op: 'finish', id })
    expect(submit).not.toHaveBeenCalled()
    for (const text of ['First', 'Duplicate']) {
      window.dispatchEvent(new CustomEvent('ciao-voice', { detail: { id, type: 'final', text } }))
      await flushPromises()
    }
    expect(submit).toHaveBeenCalledTimes(1)
    expect(submit.mock.calls[0][1]).toBe('First')
    wrapper.unmount()
  })

  it('leaves Enter and Space to the textarea during Dictate, but accepts Cmd+Enter', async () => {
    applyKeyboardSettings({ keyboard_send_mode: 'enter' })
    const { wrapper } = await mountPanel()
    const input = wrapper.get('textarea.chat-input')
    await input.setValue('draft')
    await wrapper.get('[aria-label="Dictate"]').trigger('click')
    const id = listenId()
    const press = (key: string, metaKey = false) => input.element.dispatchEvent(
      new KeyboardEvent('keydown', { key, metaKey, bubbles: true, cancelable: true }),
    )
    expect(press(' ')).toBe(true)
    expect(press('Enter')).toBe(true)
    expect(postMessage).not.toHaveBeenCalledWith({ op: 'finish', id })
    expect(press('Enter', true)).toBe(false)
    expect(postMessage).toHaveBeenLastCalledWith({ op: 'finish', id })
    wrapper.unmount()
  })

  it.each([['mac', ''], ['ios', ''], ['mac', 'fluid'], ['ios', 'fluid']] as const)('keeps the selection marker until final on %s (engine: %s)', async (platform, engine) => {
    if (platform === 'mac') vi.stubGlobal('__CIAOBOT_DESKTOP__', true)
    else vi.stubGlobal('ciaobotNative', { platform: 'ios' })
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} })
    const { wrapper } = await mountPanel()
    const input = wrapper.get<HTMLTextAreaElement>('textarea.chat-input')
    await input.setValue('call Sam tomorrow')
    input.element.focus()
    input.element.setSelectionRange(5, 8)
    await wrapper.get('[aria-label="Dictate"]').trigger('click')
    const beforeCaret = () => {
      const range = document.createRange()
      range.selectNodeContents(wrapper.get('.live-ink').element)
      range.setEndBefore(wrapper.get('.speech-caret').element)
      return range.toString()
    }
    expect(beforeCaret()).toBe('call ')
    input.element.setSelectionRange(0, 0)
    const id = listenId()
    window.dispatchEvent(new CustomEvent('ciao-voice', { detail: { id, type: 'recording', text: engine } }))
    window.dispatchEvent(new CustomEvent('ciao-voice', {
      detail: { id: listenId(), type: 'partial', text: 'Jane' },
    }))
    await flushPromises()
    expect(beforeCaret()).toBe('call ')
    expect(input.element.value).toBe('call Sam tomorrow')
    expect(input.element.selectionStart).toBe(0)
    expect(wrapper.get('.live-ink').element.textContent).toBe('call Sam tomorrow')
    input.element.scrollTop = 24
    await input.trigger('scroll')
    expect(wrapper.get('.live-ink').element.scrollTop).toBe(24)
    const wave = wrapper.get('.dictation-wave').element
    await wrapper.get('[aria-label="Stop dictation"]').trigger('click')
    expect(wrapper.get('.dictation-wave.processing').element).toBe(wave)
    expect(wrapper.find('.recording-pill').exists()).toBe(false)
    expect(wrapper.find('[title="Cancel dictation"]').exists()).toBe(true)
    expect(beforeCaret()).toBe('call ')
    for (const text of ['Janet', 'Duplicate']) {
      window.dispatchEvent(new CustomEvent('ciao-voice', { detail: { id, type: 'final', text } }))
      await flushPromises()
      expect(input.element.value).toBe('call Janet tomorrow')
      expect(input.element.selectionStart).toBe(0)
    }
    wrapper.unmount()
  })

  it('keeps the same model and attach controls through dictation and voice mode', async () => {
    const { wrapper } = await mountPanel()
    const bar = wrapper.get('.composer-bar')
    const model = bar.get('.composer-model button')
    const attach = bar.get('button.composer-attach-btn')

    await wrapper.get('[aria-label="Dictate"]').trigger('click')
    await nextTick()
    expect(postMessage.mock.calls.at(-1)?.[0]).toMatchObject({ op: 'listen', continuous: true })
    expect(wrapper.find('.composer-surface > .waves .mic').exists()).toBe(true)
    expect(wrapper.get('.composer-bar .composer-model button').element).toBe(model.element)
    expect(wrapper.get('.composer-bar button.composer-attach-btn').element).toBe(attach.element)
    expect(wrapper.find('.voice-dock').exists()).toBe(false)
    await wrapper.get('button[aria-label="Cancel"]').trigger('click')
    await nextTick()

    await wrapper.get('[aria-label="Start voice mode"]').trigger('click')
    await nextTick()
    await flushPromises()
    window.dispatchEvent(new CustomEvent('ciao-voice', { detail: { id: listenId(), type: 'recording' } }))
    await nextTick()
    const dock = wrapper.get('.voice-dock')
    expect(dock.classes()).toContain('composer-surface')
    expect(dock.get('.composer-bar .composer-model button').element).toBe(model.element)
    expect(dock.get('.composer-bar button.composer-attach-btn').element).toBe(attach.element)
    expect(dock.get('.voice-text .status').classes()).toContain('listening')
    expect(dock.get('.voice-text .status').text()).toContain('Listening')
    expect(dock.find('.voice-text .chat-input').exists()).toBe(true)
    expect(dock.find('[aria-label="End voice mode"]').exists()).toBe(true)
    expect(wrapper.find('textarea.chat-input').exists()).toBe(false)

    await dock.get('[aria-label="End voice mode"]').trigger('click')
    await nextTick()
    expect(wrapper.find('.voice-dock').exists()).toBe(false)
    expect(wrapper.get('.composer-bar .composer-model button').element).toBe(model.element)
    expect(wrapper.get('.composer-bar button.composer-attach-btn').element).toBe(attach.element)
    expect(wrapper.find('textarea.chat-input').exists()).toBe(true)
    wrapper.unmount()
  })

  it('uses one primary action when a comment supplies the message text', async () => {
    const { wrapper, store } = await mountPanel()
    const bar = wrapper.get('.composer-bar')
    expect(bar.find('[aria-label="Start voice mode"]').exists()).toBe(true)
    store.addPendingChatComment(CHAT_ID, { selection: 'quoted', comment: 'Follow up' })
    await nextTick()
    expect(bar.find('[aria-label="Start voice mode"]').exists()).toBe(false)
    expect(bar.findAll('.send-btn')).toHaveLength(1)
    expect(bar.get('[aria-label="Send message"]').attributes('disabled')).toBeUndefined()
    await wrapper.get('.comment-chip-remove').trigger('click')
    expect(bar.find('[aria-label="Start voice mode"]').exists()).toBe(true)
    expect(bar.find('[aria-label="Send message"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('keeps staged attachments across voice and sends them with the spoken text', async () => {
    vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    vi.stubGlobal('ciaoVoiceAutoSend', true)
    localStorage.setItem('ciao.voice.autoSend', 'true')
    const { wrapper, store } = await mountPanel()
    store.addPendingFiles(CHAT_ID, [{ ref: `drop_${'a'.repeat(32)}`, name: 'brief.pdf' }])
    store.addPendingImageRefs(CHAT_ID, ['shot.png'])
    await nextTick()
    expect(wrapper.findAll('.composer-bar .send-btn')).toHaveLength(1)
    expect(wrapper.get('.composer-bar .send-btn').attributes('aria-label')).toBe('Send message')
    await wrapper.get('[aria-label="Start voice mode"]').trigger('click')
    await nextTick()
    await flushPromises()
    const id = listenId()
    window.dispatchEvent(new CustomEvent('ciao-voice', { detail: { id, type: 'recording' } }))
    await nextTick()

    expect(wrapper.find('.voice-dock').exists()).toBe(true)
    expect(wrapper.get('.voice-dock .pending-attachments').text()).toContain('brief.pdf')
    expect(postMessage.mock.calls.find(([m]) => m.id === id)?.[0]).not.toHaveProperty('autoSend')
    expect(wrapper.find('.voice-dock .composer-model').exists()).toBe(true)
    expect(wrapper.find('.voice-dock button.composer-attach-btn').exists()).toBe(true)

    openSocket(store)
    await wrapper.get('.voice-dock [aria-label="Send"]').trigger('click')
    window.dispatchEvent(new CustomEvent('ciao-voice', {
      detail: { id, type: 'final', text: 'Summarize the attached brief' },
    }))
    await flushPromises()
    await nextTick()
    expect(send).toHaveBeenCalledOnce()
    const frame = sentRun(JSON.parse(send.mock.calls[0][0]))
    expect(frame.text).toContain('Summarize the attached brief')
    expect(frame.text).toContain('brief.pdf')
    expect(frame.images).toEqual(['shot.png'])
    expect(store.pendingFilesFor(CHAT_ID)).toEqual([])
    expect(store.pendingImagesFor(CHAT_ID)).toEqual([])
    expect(wrapper.find('.pending-attachments').exists()).toBe(false)
    expect(wrapper.find('.voice-dock').exists()).toBe(true)
    await wrapper.get('.voice-dock [aria-label="End voice mode"]').trigger('click')
    wrapper.unmount()
  })

  it('stages a finished image upload during voice without writing an image token into the draft', async () => {
    const { wrapper, store } = await mountPanel()
    vi.spyOn(store, 'uploadImagesUnstaged').mockImplementation(async () => {
      return { refs: ['shot.png'], files: [], failures: [], notices: [] }
    })
    await wrapper.get('[aria-label="Start voice mode"]').trigger('click')
    await nextTick()
    await flushPromises()
    const input = wrapper.get<HTMLInputElement>('input.composer-attach-input').element
    Object.defineProperty(input, 'files', {
      configurable: true,
      value: [new File([new Uint8Array([1])], 'shot.png', { type: 'image/png' })],
    })
    input.dispatchEvent(new Event('change'))
    await flushPromises()
    await nextTick()
    expect(wrapper.find('.voice-dock').exists()).toBe(true)
    expect(store.pendingImagesFor(CHAT_ID)).toEqual(['shot.png'])
    expect(wrapper.find('.voice-dock .pending-attachments img').exists()).toBe(true)
    expect(wrapper.find('textarea.chat-input').exists()).toBe(false)
    await wrapper.get('.voice-dock [aria-label="End voice mode"]').trigger('click')
    await nextTick()
    expect(wrapper.get<HTMLTextAreaElement>('textarea.chat-input').element.value).toBe('')
    wrapper.unmount()
  })

  it('sends the dropped image once with the final words from the same recording', async () => {
    const { wrapper, store, xhr, speech, stillListening, finish } = await dropWhileListening()
    await xhr.respond([{ ref: 'uploaded.png' }])
    stillListening()
    expect(store.pendingImagesFor(CHAT_ID)).toEqual(['uploaded.png'])
    expect(wrapper.find('.voice-dock .pending-attachments img').exists()).toBe(true)
    await finish('Look at this screenshot')
    await speech('final', 'Look at this screenshot')
    expect(send).toHaveBeenCalledOnce()
    expect(sentRun(JSON.parse(send.mock.calls[0][0]))).toMatchObject({
      text: 'Look at this screenshot', images: ['uploaded.png'],
    })
    expect(store.pendingImagesFor(CHAT_ID)).toEqual([])
    await wrapper.get('[aria-label="End voice mode"]').trigger('click')
    wrapper.unmount()
  })

  it('keeps the final words editable if the drop finishes later, without inserting a token or sending', async () => {
    const { wrapper, store, xhr, finish } = await dropWhileListening()
    await finish('Look at this screenshot')
    expect(send).not.toHaveBeenCalled()
    const input = wrapper.get<HTMLTextAreaElement>('textarea.chat-input')
    expect(input.element.value).toBe('Look at this screenshot')
    await xhr.respond([{ ref: 'uploaded.png' }])
    expect(store.pendingImagesFor(CHAT_ID)).toEqual(['uploaded.png'])
    expect(input.element.value).toBe('Look at this screenshot')
    expect(send).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each(['refusal', 'network error'])('recovers speech instead of sending without the image after a %s', async failure => {
    const { wrapper, store, xhr, finish, stillListening } = await dropWhileListening()
    if (failure === 'refusal') await xhr.respond([{ filename: 'shot.png', error: 'Too large' }])
    else {
      xhr.onerror!()
      await flushPromises()
    }
    stillListening()
    expect(store.pendingImagesFor(CHAT_ID)).toEqual([])
    await finish('Look at this screenshot')
    expect(send).not.toHaveBeenCalled()
    expect(wrapper.get<HTMLTextAreaElement>('textarea.chat-input').element.value).toBe('Look at this screenshot')
    wrapper.unmount()
  })

  it('keeps voice open while a paperclip upload runs, then falls back to the draft instead of sending', async () => {
    vi.stubGlobal('XMLHttpRequest', PendingXHR)
    const { wrapper, store } = await mountPanel()
    const sendMessage = vi.spyOn(store, 'sendMessage')
    await wrapper.get('[aria-label="Start voice mode"]').trigger('click')
    await nextTick()
    await flushPromises()
    const id = listenId()
    window.dispatchEvent(new CustomEvent('ciao-voice', { detail: { id, type: 'recording' } }))
    store.addPendingFiles(CHAT_ID, [{ ref: `drop_${'b'.repeat(32)}`, name: 'kept.pdf' }])
    await nextTick()

    const input = wrapper.get<HTMLInputElement>('input.composer-attach-input').element
    Object.defineProperty(input, 'files', {
      configurable: true,
      value: [new File(['hello'], 'note.txt', { type: 'text/plain' })],
    })
    input.dispatchEvent(new Event('change'))
    await nextTick()
    await Promise.resolve()
    expect(wrapper.find('.pending-attachments .file-chip progress').exists()).toBe(true)
    expect(wrapper.find('.voice-dock').exists()).toBe(true)
    expect(wrapper.get('.voice-dock .pending-attachments').text()).toContain('kept.pdf')

    await wrapper.get('.voice-dock [aria-label="Send"]').trigger('click')
    window.dispatchEvent(new CustomEvent('ciao-voice', {
      detail: { id, type: 'final', text: 'Hold this until the upload finishes' },
    }))
    await flushPromises()
    await nextTick()
    expect(sendMessage).not.toHaveBeenCalled()
    expect(wrapper.find('.voice-dock').exists()).toBe(false)
    expect(wrapper.get<HTMLTextAreaElement>('textarea.chat-input').element.value).toBe('Hold this until the upload finishes')
    expect(wrapper.get('.pending-attachments').text()).toContain('kept.pdf')
    expect(wrapper.find('.pending-attachments .file-chip progress').exists()).toBe(true)
    wrapper.unmount()
  })
})
