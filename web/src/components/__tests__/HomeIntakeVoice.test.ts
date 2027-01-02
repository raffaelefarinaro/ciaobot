// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { flushPromises, mount } from '@vue/test-utils'
import { h, nextTick } from 'vue'
import { api } from '../../lib/api'
import HomeIntake from '../HomeIntake.vue'
import { applyKeyboardSettings } from '../../composables/useKeyboardSettings'
import { useProjectStore } from '../../stores/projects'
import type { ChatInfo } from '../../lib/types'
import { takeArmedVoice } from '../../lib/voiceHandoff'

vi.mock('../../router', async () => {
  const { createRouter, createWebHistory } = await import('vue-router')
  return { router: createRouter({ history: createWebHistory(), routes: [
    { path: '/', component: {} }, { path: '/chat/:chatId', component: {} },
  ] }) }
})

vi.mock('../../lib/newChat', async () => ({
  homeNewChatProjectId: (await import('vue')).ref(''),
  openNewChatPicker: vi.fn(),
}))

const postMessage = vi.fn()
const native = () => {
  vi.stubGlobal('ciaoManualVoice', true)
  vi.stubGlobal('webkit', { messageHandlers: { ciaoVoice: { postMessage } } })
}
const voiceEvent = (detail: Record<string, unknown>) => window.dispatchEvent(new CustomEvent('ciao-voice', { detail }))
const listenId = () => postMessage.mock.calls.map(([message]) => message as { op: string; id: string })
  .filter(message => message.op === 'listen').at(-1)!.id

async function setup(variant: 'home' | 'quick' = 'home') {
  const store = useProjectStore()
  store.projects = [{ project_id: 'general', name: 'General', workspace: 'personal', order: 0 }] as unknown as typeof store.projects
  store.activeWorkspace = 'personal'
  const spies = {
    newChatInProject: vi.spyOn(store, 'newChatInProject').mockResolvedValue({ chat_id: 'voice-chat' } as ChatInfo),
    createChat: vi.spyOn(store, 'createChat').mockResolvedValue({ chat_id: 'voice-chat' } as ChatInfo),
    sendMessage: vi.spyOn(store, 'sendMessage').mockReturnValue(true),
    submitPrompt: vi.spyOn(store, 'submitPrompt').mockResolvedValue(undefined),
  }
  const wrapper = mount(HomeIntake, { props: { variant }, attachTo: document.body })
  // The voice controls are a chunk of their own, fetched only with the bridge.
  await vi.dynamicImportSettled()
  await flushPromises()
  const prompt = () => wrapper.get<HTMLTextAreaElement>('#home-intake-prompt')
  const bar = () => wrapper.get('.composer-bar')
  return { store, wrapper, prompt, bar, ...spies }
}

describe('HomeIntake voice controls', () => {
  it.each(['finish', 'edit', 'hide', 'switch', 'send again'])('reveals only the final before sending: %s', async action => {
    native()
    const { wrapper, prompt, bar, sendMessage, store } = await setup()
    const field = prompt().element
    let finish!: () => void
    let cancel!: () => void
    const finished = new Promise<void>((resolve, reject) => { finish = resolve; cancel = reject })
    const reveal = vi.fn(() => {
      expect(field.value).toBe('Final words.')
      return { finished, cancel }
    })
    Object.defineProperty(field, 'animate', { value: reveal })
    await bar().get('[aria-label="Dictate"]').trigger('click')
    const id = listenId()
    voiceEvent({ id, type: 'partial', text: 'wrong' })
    await wrapper.get('form').trigger('submit')
    voiceEvent({ id, type: 'final', text: 'Final words.' })
    await flushPromises()
    expect(reveal).toHaveBeenCalledOnce()
    expect(sendMessage).not.toHaveBeenCalled()
    if (action === 'edit') {
      await prompt().setValue('Revised')
      await prompt().setValue('Final words.')
    }
    if (action === 'hide') window.dispatchEvent(new Event('pagehide'))
    if (action === 'switch') {
      store.activeWorkspace = 'other'
      store.activeWorkspace = 'personal'
    }
    if (action === 'send again') await wrapper.get('form').trigger('submit')
    finish()
    await flushPromises()
    if (action === 'edit' || action === 'hide' || action === 'switch') {
      expect(sendMessage).not.toHaveBeenCalled()
      expect(field.value).toBe('Final words.')
    } else {
      expect(sendMessage).toHaveBeenCalledTimes(1)
      expect(sendMessage).toHaveBeenCalledWith('voice-chat', 'Final words.', undefined, undefined, undefined, false, 'typed')
    }
    wrapper.unmount()
  })

  it('keeps quick dictation across blur and resumes the same paused recording on click', async ({ onTestFinished }) => {
    native()
    vi.stubGlobal('ciaoBackgroundVoice', true)
    const { wrapper, prompt, bar, newChatInProject } = await setup('quick')
    onTestFinished(() => wrapper.unmount())
    const hidden = vi.spyOn(document, 'hidden', 'get')
    onTestFinished(() => hidden.mockRestore())
    await prompt().setValue('Call Sam')
    prompt().element.focus()
    prompt().element.setSelectionRange(5, 8)
    await bar().get('[aria-label="Dictate"]').trigger('click')
    const id = listenId()
    window.dispatchEvent(new Event('blur'))
    hidden.mockReturnValue(true)
    document.dispatchEvent(new Event('visibilitychange'))
    voiceEvent({ id, type: 'paused' })
    await nextTick()
    hidden.mockReturnValue(false)
    document.dispatchEvent(new Event('visibilitychange'))
    window.dispatchEvent(new Event('focus'))
    await nextTick()
    expect(postMessage).toHaveBeenCalledTimes(1)
    expect(bar().find('[aria-label="Stop dictation"]').exists()).toBe(true)
    expect(wrapper.find('.waves, .speech-caret, .dictate.recording').exists()).toBe(false)
    expect(prompt().attributes('placeholder')).not.toBe('Dictating…')
    await bar().get('[aria-label="Resume"]').trigger('click')
    expect(postMessage).toHaveBeenLastCalledWith({ op: 'resume', id })
    voiceEvent({ id, type: 'resumed' })
    await nextTick()
    expect(bar().find('[aria-label="Resume"]').exists()).toBe(false)
    expect(prompt().attributes('placeholder')).toBe('Dictating…')
    expect(bar().find('[aria-label="Stop dictation"]').exists()).toBe(true)
    hidden.mockReturnValue(true)
    document.dispatchEvent(new Event('visibilitychange'))
    await nextTick()
    voiceEvent({ id, type: 'finishDraft' })
    voiceEvent({ id, type: 'final', text: 'Alex' })
    await flushPromises()
    expect(prompt().element.value).toBe('Call Alex')
    expect(newChatInProject).not.toHaveBeenCalled()
  })

  it('shows preparation only for the current take, with Cancel available and Send held until recording', async () => {
    native()
    vi.stubGlobal('__CIAOBOT_DESKTOP__', true)
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} })
    const { wrapper, prompt, bar } = await setup()
    await bar().get('[aria-label="Dictate"]').trigger('click')
    const id = listenId()
    voiceEvent({ id, type: 'preparing' })
    await vi.dynamicImportSettled()
    await nextTick()
    expect(wrapper.get('.dictation-preparing').text()).toBe('Preparing dictation…')
    expect(prompt().attributes('placeholder')).not.toBe('Dictating…')
    expect(wrapper.find('.speech-caret, .waves, [aria-label="Stop dictation"]').exists()).toBe(false)
    expect(bar().get('button[type="submit"]').attributes('disabled')).toBeDefined()
    await wrapper.get('form').trigger('submit')
    expect(postMessage).not.toHaveBeenCalledWith({ op: 'finish', id })
    await bar().get('[aria-label="Cancel"]').trigger('click')
    expect(postMessage).toHaveBeenCalledWith({ op: 'cancel', id })
    await bar().get('[aria-label="Dictate"]').trigger('click')
    voiceEvent({ id: listenId(), type: 'preparing' })
    await prompt().setValue('A draft')
    voiceEvent({ id, type: 'recording' })
    await nextTick()
    expect(wrapper.find('.dictation-preparing').exists()).toBe(true)
    voiceEvent({ id: listenId(), type: 'recording' })
    await nextTick()
    expect(wrapper.find('.dictation-preparing').exists()).toBe(false)
    expect(wrapper.find('.speech-caret').exists()).toBe(true)
    expect(wrapper.find('.waves').exists()).toBe(true)
    expect(bar().get('button[type="submit"]').attributes('disabled')).toBeUndefined()
    wrapper.unmount()
  })

  it.each(['stop', 'send', 'cancel'])('defers a Mac final during IME input (%s)', async action => {
    native()
    vi.stubGlobal('__CIAOBOT_DESKTOP__', true)
    const { wrapper, prompt, bar, newChatInProject } = await setup()
    const el = prompt().element
    await prompt().setValue('Call Sam')
    el.focus()
    el.setSelectionRange(5, 8)
    await bar().get('[aria-label="Dictate"]').trigger('click')
    const id = listenId()
    if (action === 'stop') await bar().get('[aria-label="Stop dictation"]').trigger('click')
    else await wrapper.get('form').trigger('submit')
    el.setSelectionRange(0, 0)
    await prompt().trigger('compositionstart')
    el.value = '明日 Call Sam'
    el.setSelectionRange(2, 2)
    await prompt().trigger('input')
    voiceEvent({ id, type: 'final', text: 'Alex' })
    voiceEvent({ id, type: 'final', text: 'Duplicate' })
    await flushPromises()
    expect(newChatInProject).not.toHaveBeenCalled()
    expect(el.value).toBe('明日 Call Sam')
    expect(bar().find('[aria-label="Stop dictation"]').exists()).toBe(false)
    expect(bar().find('[aria-label="Cancel"]').exists()).toBe(true)
    if (action === 'cancel') await bar().get('[aria-label="Cancel"]').trigger('click')
    expect(el.selectionStart).toBe(2)
    await prompt().trigger('compositionend')
    await flushPromises()
    expect(el.value).toBe(action === 'cancel' ? '明日 Call Sam' : '明日 Call Alex')
    expect(el.selectionStart).toBe(2)
    expect(newChatInProject).not.toHaveBeenCalled()
    expect(bar().find('[aria-label="Stop dictation"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('cancels Mac capture with manual edits intact and ignores a late final', async () => {
    native()
    vi.stubGlobal('__CIAOBOT_DESKTOP__', true)
    const { wrapper, prompt, bar, sendMessage } = await setup()
    await prompt().setValue('Draft')
    await bar().get('[aria-label="Dictate"]').trigger('click')
    const id = listenId()
    await prompt().setValue('My draft')
    await wrapper.get('form').trigger('submit')
    await bar().get('[aria-label="Cancel"]').trigger('click')
    expect(postMessage).toHaveBeenCalledWith({ op: 'cancel', id })
    voiceEvent({ id, type: 'final', text: 'Too late' })
    await flushPromises()
    expect(prompt().element.value).toBe('My draft')
    expect(sendMessage).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('keeps the selection intact when Stop returns no speech', async () => {
    native()
    const { wrapper, prompt, bar } = await setup()
    await prompt().setValue('Call Sam')
    const el = prompt().element
    el.focus()
    el.setSelectionRange(5, 8)
    await bar().get('[aria-label="Dictate"]').trigger('click')
    await bar().get('[aria-label="Stop dictation"]').trigger('click')
    voiceEvent({ id: listenId(), type: 'final', text: '' })
    await flushPromises()
    expect(el.value).toBe('Call Sam')
    expect([el.selectionStart, el.selectionEnd]).toEqual([5, 8])
    wrapper.unmount()
  })

  it.each([['home', 'mac'], ['quick', 'mac'], ['home', 'ios']] as const)('waits for speech before sending an empty %s draft on %s', async (variant, platform) => {
    native()
    if (platform === 'mac') vi.stubGlobal('__CIAOBOT_DESKTOP__', true)
    else {
      vi.stubGlobal('ciaobotNative', { platform: 'ios' })
      vi.stubGlobal('webkit', { messageHandlers: { ciaoVoice: { postMessage }, ciaobotDictationModel: { postMessage: vi.fn() } } })
    }
    const { wrapper, bar, sendMessage, submitPrompt } = await setup(variant)
    await bar().get('[aria-label="Dictate"]').trigger('click')
    const id = listenId()
    await bar().get('[aria-label="Stop dictation"]').trigger('click')
    const submit = bar().get('button[type="submit"]')
    expect(submit.attributes('disabled')).toBeUndefined()
    expect(submit.attributes('aria-label')).toBe('Send')
    expect(submit.attributes('title')).toContain('Send')
    await submit.trigger('click')
    expect(postMessage.mock.calls.filter(([m]) => m.op === 'finish')).toHaveLength(1)
    const send = variant === 'quick' ? submitPrompt : sendMessage
    expect(send).not.toHaveBeenCalled()
    voiceEvent({ id, type: 'final', text: 'Launch' })
    await vi.dynamicImportSettled()
    await flushPromises()
    expect(send).toHaveBeenCalledTimes(1)
    wrapper.unmount()
  })

  it.each([5, 8])('keeps the insertion point and manual selection across a Mac final (end %i)', async end => {
    native()
    vi.stubGlobal('__CIAOBOT_DESKTOP__', true)
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} })
    const { wrapper, prompt, bar } = await setup()
    const el = prompt().element
    await prompt().setValue('Call Sam today')
    el.focus()
    el.setSelectionRange(5, end)
    await bar().get('[aria-label="Dictate"]').trigger('click')
    await prompt().setValue('Please call Sam today')
    const range = document.createRange()
    range.selectNodeContents(wrapper.get('.live-ink').element)
    range.setEndBefore(wrapper.get('.speech-caret').element)
    expect(range.toString()).toBe('Please call ')
    await bar().get('[aria-label="Stop dictation"]').trigger('click')
    await vi.dynamicImportSettled()
    expect(wrapper.find('.speech-caret').exists()).toBe(true)
    expect(wrapper.find('.dictation-wave.processing').exists()).toBe(true)
    expect(wrapper.find('[aria-label="Stop dictation"]').exists()).toBe(false)
    await prompt().setValue('Please call Sam tomorrow')
    el.setSelectionRange(16, 24, 'backward')
    voiceEvent({ id: listenId(), type: 'final', text: 'Alex' })
    await flushPromises()
    expect(el.value).toBe(end === 5 ? 'Please call Alex Sam tomorrow' : 'Please call Alex tomorrow')
    expect(el.value.slice(el.selectionStart, el.selectionEnd)).toBe('tomorrow')
    expect(el.selectionDirection).toBe('backward')
    wrapper.unmount()
  })

  beforeEach(() => {
    applyKeyboardSettings({ keyboard_shortcuts: {}, keyboard_send_mode: 'modifier' })
    setActivePinia(createPinia())
    postMessage.mockReset()
    window.history.replaceState({}, '', '/')
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    document.body.innerHTML = ''
  })

  it.each(['home', 'quick'] as const)('shows no voice controls without the native voice bridge (%s)', async variant => {
    const { wrapper, bar } = await setup(variant)
    expect(bar().find('[aria-label="Dictate"]').exists()).toBe(false)
    expect(bar().find('[aria-label="Start voice mode"]').exists()).toBe(false)
    expect(bar().find('button[type="submit"]').exists()).toBe(true)
    wrapper.unmount()
  })

  it.each(['home', 'quick'] as const)('matches the chat composer: Start voice mode replaces Send on an empty draft (%s)', async variant => {
    native()
    const { wrapper, bar, prompt } = await setup(variant)
    expect(bar().find('[aria-label="Dictate"]').exists()).toBe(true)
    expect(bar().find('[aria-label="Start voice mode"]').exists()).toBe(true)
    expect(bar().find('button[type="submit"]').exists()).toBe(false)
    await prompt().setValue('Plan the week')
    expect(bar().find('[aria-label="Dictate"]').exists()).toBe(true)
    expect(bar().find('[aria-label="Start voice mode"]').exists()).toBe(false)
    expect(bar().find('button[type="submit"]').exists()).toBe(true)
    wrapper.unmount()
  })

  it('keeps Space and Enter editable during Dictate and sends with Ctrl+Enter', async () => {
    native()
    applyKeyboardSettings({ keyboard_send_mode: 'enter' })
    const { wrapper, prompt, bar } = await setup()
    await prompt().setValue('draft')
    await bar().get('[aria-label="Dictate"]').trigger('click')
    const id = listenId()
    for (const key of [' ', 'Enter']) {
      const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
      expect(prompt().element.dispatchEvent(event)).toBe(true)
    }
    expect(postMessage).not.toHaveBeenCalledWith({ op: 'finish', id })
    await prompt().trigger('keydown', { key: 'Enter', ctrlKey: true })
    expect(postMessage).toHaveBeenLastCalledWith({ op: 'finish', id })
    wrapper.unmount()
  })

  it('shows the speech caret on an empty draft and removes it on finish', async () => {
    native()
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} })
    const { wrapper, prompt, bar } = await setup()
    await bar().get('[aria-label="Dictate"]').trigger('click')
    expect(prompt().classes()).toContain('live-ink-active')
    await vi.waitFor(() => expect(wrapper.find('.composer-surface > .waves .mic').exists()).toBe(true))
    expect(wrapper.find('.live-ink .speech-caret').exists()).toBe(true)
    expect(prompt().element.value).toBe('')
    voiceEvent({ id: listenId(), type: 'final', text: 'hello' })
    await nextTick()
    expect(prompt().element.value).toBe('')
    expect(wrapper.find('.live-ink .speech-caret').exists()).toBe(true)
    await bar().get('[aria-label="Stop dictation"]').trigger('click')
    await flushPromises()
    expect(prompt().element.value).toBe('hello')
    expect(wrapper.find('.live-ink').exists()).toBe(false)
    wrapper.unmount()
  })

  it.each([['mac', ''], ['ios', ''], ['mac', 'fluid'], ['ios', 'fluid']] as const)('Dictate inserts only the final at the caret on %s (engine: %s)', async (platform, engine) => {
    native()
    if (platform === 'mac') vi.stubGlobal('__CIAOBOT_DESKTOP__', true)
    else vi.stubGlobal('ciaobotNative', { platform: 'ios' })
    const { wrapper, prompt, bar } = await setup()
    await prompt().setValue('Plan the week')
    prompt().element.focus()
    prompt().element.setSelectionRange(4, 4)
    await bar().get('[aria-label="Dictate"]').trigger('click')
    const id = listenId()
    expect(prompt().attributes('placeholder')).toBe('Dictating…')
    voiceEvent({ id, type: 'recording', text: engine })
    voiceEvent({ id, type: 'partial', text: 'other' })
    await nextTick()
    expect(prompt().element.value).toBe('Plan the week')
    expect(document.activeElement).toBe(prompt().element)
    await bar().get('[aria-label="Stop dictation"]').trigger('click')
    expect(postMessage).toHaveBeenLastCalledWith({ op: 'finish', id })
    voiceEvent({ id, type: 'final', text: 'out' })
    await flushPromises()
    expect(prompt().element.value).toBe('Plan out the week')
    expect(bar().find('[aria-label="Stop dictation"]').exists()).toBe(false)
    // The draft stays editable and unsent.
    await prompt().setValue('Plan out the whole week')
    expect(bar().find('button[type="submit"]').exists()).toBe(true)
    wrapper.unmount()
  })

  it('Send while dictating finishes the take and sends the merged draft', async () => {
    native()
    const { wrapper, prompt, bar, newChatInProject, sendMessage } = await setup()
    await bar().get('[aria-label="Dictate"]').trigger('click')
    const id = listenId()
    voiceEvent({ id, type: 'partial', text: 'Draft the launch note' })
    await nextTick()
    await wrapper.get('form').trigger('submit')
    expect(postMessage).toHaveBeenLastCalledWith({ op: 'finish', id })
    expect(newChatInProject).not.toHaveBeenCalled()
    voiceEvent({ id, type: 'final', text: 'Draft the launch note' })
    await flushPromises()
    expect(newChatInProject).toHaveBeenCalledWith('general')
    expect(sendMessage).toHaveBeenCalledWith('voice-chat', 'Draft the launch note', undefined, undefined, undefined, false, 'typed')
    expect(prompt().element.value).toBe('')
    wrapper.unmount()
  })

  it('keeps Send out of an empty bar while the voice controls load', async () => {
    native()
    const store = useProjectStore()
    store.projects = [{ project_id: 'general', name: 'General', workspace: 'personal', order: 0 }] as unknown as typeof store.projects
    store.activeWorkspace = 'personal'
    const wrapper = mount(HomeIntake, { attachTo: document.body })
    // The bridge decides the bar, not the lazy chunk: no Send → Start swap after load.
    expect(wrapper.find('.composer-bar button[type="submit"]').exists()).toBe(false)
    await vi.dynamicImportSettled()
    await flushPromises()
    expect(wrapper.find('.composer-bar button[type="submit"]').exists()).toBe(false)
    expect(wrapper.find('[aria-label="Start voice mode"]').exists()).toBe(true)
    wrapper.unmount()
  })

  it.each(['send', 'stop', 'edit'] as const)('manual text is independent of hidden recognition (%s)', async how => {
    native()
    const { wrapper, prompt, bar, sendMessage } = await setup()
    await bar().get('[aria-label="Dictate"]').trigger('click')
    const id = listenId()
    voiceEvent({ id, type: 'partial', text: 'first' })
    await nextTick()
    await prompt().setValue('FirstName')
    if (how === 'send') await wrapper.get('form').trigger('submit')
    else await bar().get('[aria-label="Stop dictation"]').trigger('click')
    voiceEvent({ id, type: 'final', text: 'first' })
    await flushPromises()
    if (how !== 'send') {
      expect(sendMessage).not.toHaveBeenCalled()
      if (how === 'edit') await prompt().setValue('FirstName again')
      await wrapper.get('form').trigger('submit')
      await flushPromises()
    }
    expect(sendMessage).toHaveBeenCalledTimes(1)
    expect(sendMessage.mock.calls[0][1]).toBe(how === 'edit' ? 'FirstName again' : 'FirstName first')
    expect(sendMessage.mock.calls[0][4]).toBeUndefined()
    wrapper.unmount()
  })

  it.each([
    ['ios', 'recording'], ['ios', 'expired'],
    ['android', 'recording'], ['android', 'denied'],
    ['mac', 'recording'], ['mac', 'denied'],
  ])('starts %s voice on the new chat URL and handles the native reply (%s)', async (platform, outcome) => {
    localStorage.clear()
    const chatId = `${platform}-${outcome}`
    native()
    vi.stubGlobal('ciaobotNative', { platform })
    if (platform !== 'android') vi.stubGlobal('ciaoVoiceTurns', true)
    if (platform === 'ios') vi.stubGlobal('ciaoIOSPlaybackControls', true)
    if (platform === 'mac') vi.stubGlobal('ciaoBackgroundVoice', true)
    vi.stubGlobal('WebSocket', class { close() {} })
    const { router } = await import('../../router')
    const { default: ChatPanel } = await import('../ChatPanel.vue')
    await router.push('/')
    const pinia = createPinia()
    const store = useProjectStore(pinia)
    store.projects = [{ project_id: 'general', name: 'General', workspace: 'personal', order: 0 }] as never
    store.activeWorkspace = 'personal'
    store.bootstrapped = true
    vi.spyOn(api, 'post').mockResolvedValue({ chat_id: chatId, project_id: 'general', title: 'New chat', archived: false })
    vi.spyOn(api, 'get').mockRejectedValue(new Error('offline'))
    const paths: string[] = []
    let reply: (() => void) | undefined
    postMessage.mockImplementation(({ op, id }) => {
      if (op !== 'listen') return
      const path = location.pathname
      paths.push(path)
      // Only the iOS bridge scopes its replies to the requesting URL.
      reply = () => {
        if (platform !== 'ios' || location.pathname === path) voiceEvent(outcome === 'recording'
          ? { id, type: 'recording' } : outcome === 'expired'
            ? { id, type: 'error', reason: 'activation' }
            : { id, type: 'error', text: 'Microphone denied.' })
      }
    })
    const wrapper = mount({
      render: () => store.activeChat
        ? h(ChatPanel, { chatId: store.activeChat.chat_id }) : h(HomeIntake, { variant: 'home' }),
    }, { attachTo: document.body, global: { plugins: [pinia, router] } })
    try {
      await vi.dynamicImportSettled()
      await wrapper.get('button.voice-start[aria-label="Start voice mode"]').trigger('click')
      await vi.dynamicImportSettled()
      await vi.waitFor(() => expect(location.pathname).toBe(`/chat/${chatId}`))
      expect(wrapper.text()).toContain('Preparing dictation')
      reply?.()
      await nextTick()
      expect(wrapper.text()).not.toContain('Preparing dictation')
      if (outcome === 'recording') expect(wrapper.text()).toContain('Listening…')
      else if (outcome === 'expired') expect(wrapper.find('[aria-label="Resume"]').exists()).toBe(true)
      else expect(wrapper.text()).toContain('Microphone denied.')
      expect(paths).toEqual([`/chat/${chatId}`])
    } finally {
      wrapper.unmount()
      localStorage.clear()
    }
  })

  it.each(['button', 'command'])('Start voice mode on Home opens a new chat armed for voice mode (%s)', async source => {
    native()
    const { wrapper, bar, newChatInProject, sendMessage } = await setup()
    if (source === 'command') wrapper.vm.voiceActions!.voice!()
    else await bar().get('[aria-label="Start voice mode"]').trigger('click')
    await flushPromises()
    expect(newChatInProject).toHaveBeenCalledWith('general')
    expect(sendMessage).not.toHaveBeenCalled()
    // Home never listens itself: the chat's panel owns the conversation.
    expect(postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ op: 'listen' }))
    expect(takeArmedVoice('voice-chat')).toBe(true)
    wrapper.unmount()
  })

  it('Ctrl+Alt+V on Home starts voice mode in a new chat', async () => {
    native()
    const { wrapper, newChatInProject } = await setup()
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyV', ctrlKey: true, altKey: true }))
    await flushPromises()
    expect(newChatInProject).toHaveBeenCalledWith('general')
    expect(takeArmedVoice('voice-chat')).toBe(true)
    wrapper.unmount()
  })

  it('Start voice mode on /quick creates the chat without a message and hands it off with voice', async () => {
    native()
    const { wrapper, bar, createChat, submitPrompt } = await setup('quick')
    await bar().get('[aria-label="Start voice mode"]').trigger('click')
    await flushPromises()
    expect(createChat).toHaveBeenCalledWith('general', undefined, undefined, undefined, { deferOpen: true })
    expect(submitPrompt).not.toHaveBeenCalled()
    expect(wrapper.emitted('sending')).toHaveLength(1)
    expect(wrapper.emitted('created')).toEqual([['voice-chat', true]])
    wrapper.unmount()
  })

  it('a refused /quick voice start shows the inline failure', async () => {
    native()
    const { wrapper, bar, createChat } = await setup('quick')
    createChat.mockRejectedValueOnce(new Error('busy'))
    await bar().get('[aria-label="Start voice mode"]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[role="alert"]').text()).toBe('Could not start the chat. busy')
    expect(wrapper.emitted('sendFailed')).toHaveLength(1)
    expect(wrapper.emitted('created')).toBeUndefined()
    wrapper.unmount()
  })
})
