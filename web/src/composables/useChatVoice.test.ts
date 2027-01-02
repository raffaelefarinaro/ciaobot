// @vitest-environment jsdom
import { languagePreference } from '../i18n'
import { afterEach, expect, test, vi } from 'vitest'
import { defineComponent, h, nextTick, reactive } from 'vue'
import { mount } from '@vue/test-utils'
import { useChatVoice } from './useChatVoice'
import { useWindowVoice } from './useWindowVoice'
import { pendingConfirm } from '../lib/confirm'
import { armVoiceMode, listenForVoiceHandoff, takeArmedVoice, VOICE_START_EVENT } from '../lib/voiceHandoff'
import { voiceSource } from '../lib/voiceSource'

const post = vi.fn()
const conversation = vi.fn()
const send = vi.fn(() => true)
const draft = vi.fn()
const mountedPanes = new Set<() => void>()
function pane(key: string, native = true, dictationOnly = false, source?: { show(): void; persist(text: string): void }) {
  if (native) {
    vi.stubGlobal('ciaoManualVoice', true)
    vi.stubGlobal('webkit', { messageHandlers: { ciaoVoice: {
      postMessage: (message: { op: string }) => (message.op === 'conversation' ? conversation : post)(message),
    } } })
  }
  const state = reactive({ dictationOnly, active: true, blocked: false, hasDraft: false, loading: false, streaming: false, update: '',
    queued: false, liveText: '', commentary: false, reply: { key: 'old', text: 'Old reply' } })
  let voice!: ReturnType<typeof useChatVoice>
  const wrapper = mount(defineComponent({ setup() {
    voice = useWindowVoice(key, state, send, draft, undefined, source)
    return () => h('div')
  } }))
  function close() {
    if (mountedPanes.delete(close)) wrapper.unmount()
  }
  mountedPanes.add(close)
  return { voice, state, close }
}
function last() { return post.mock.calls.at(-1)![0] }
function event(type: string, text = '', id = last().id) {
  window.dispatchEvent(new CustomEvent('ciao-voice', { detail: { id, type, text } }))
}
afterEach(() => {
  // A failed assertion can leave the window's microphone claimed even after
  // the source pane unmounts. End that request before removing the bridge.
  voiceSource.value?.stop()
  for (const close of mountedPanes) close()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
  localStorage.clear()
})

function key(key: string, options: KeyboardEventInit = {}) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options })
  document.activeElement!.dispatchEvent(event)
  return event.defaultPrevented
}

function automaticPane(recording = true) {
  vi.useFakeTimers()
  vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  vi.stubGlobal('ciaoVoiceAutoSend', true)
  vi.stubGlobal('ciaoVoiceTurns', true)
  localStorage.setItem('ciao.voice.autoSend', 'true')
  const p = pane('automatic')
  p.voice.start()
  expect(last()).toMatchObject({ op: 'listen', manual: true, autoSend: true })
  if (recording) event('recording')
  return p
}

test('detector failure during preparation leaves a usable manual recording', () => {
  const { voice } = automaticPane(false)
  event('preparing')
  event('endpointFailed')
  expect(voice.autoListening).toBe(false)
  event('recording')
  event('endpoint')
  vi.advanceTimersByTime(1280)
  event('endpointConfirmed')
  expect(last().op).toBe('listen')
  voice.submit()
  event('final', 'Manual')
  expect(send).toHaveBeenCalledExactlyOnceWith('Manual')
})

test.each(['off', 'unsupported'])('automatic voice fails closed when %s', reason => {
  vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  if (reason === 'off') vi.stubGlobal('ciaoVoiceAutoSend', true)
  else localStorage.setItem('ciao.voice.autoSend', 'true')
  const { voice } = pane(reason)
  voice.start()
  expect(last()).not.toHaveProperty('autoSend')
  event('recording')
  event('endpoint')
  expect(voice.sendPending).toBe(false)
})

test('automatic voice waits for a matching endpoint, grace and requested final, even without partials', () => {
  const { voice } = automaticPane()
  const id = last().id
  event('final', 'early')
  event('endpoint', '', 'stale')
  expect(voice.sendPending).toBe(false)
  event('endpoint')
  expect(voice.sendPending).toBe(true)
  vi.advanceTimersByTime(899)
  expect(last().op).toBe('listen')
  event('continued')
  vi.advanceTimersByTime(900)
  event('endpointConfirmed')
  expect(last().op).toBe('listen')
  event('endpoint')
  vi.advanceTimersByTime(1280)
  expect(last().op).toBe('listen')
  event('endpointConfirmed', '', 'stale')
  expect(last().op).toBe('listen')
  event('endpointConfirmed')
  expect(last()).toEqual({ op: 'finish', id })
  expect(send).not.toHaveBeenCalled()
  event('final', 'Done.')
  event('final', 'duplicate', id)
  expect(send).toHaveBeenCalledExactlyOnceWith('Done.')
})

test.each(['missing', 'early', 'failed', 'keep listening', 'Escape', 'continued at 899ms', 'continued at 1279ms'])(
  'never finishes from the grace timer alone: %s', reason => {
    const { voice } = automaticPane()
    event('endpoint')
    vi.advanceTimersByTime(reason === 'continued at 1279ms' ? 1279 : 899)
    if (reason === 'early') event('endpointConfirmed')
    if (reason === 'failed') event('endpointFailed')
    if (reason === 'keep listening') voice.keepListening()
    if (reason === 'Escape') expect(key('Escape')).toBe(true)
    if (reason.startsWith('continued')) event('continued')
    vi.advanceTimersByTime(reason === 'missing' ? 2101 : 381)
    event('endpointConfirmed')
    expect(voice.sendPending).toBe(false)
    expect(last().op).toBe('listen')
    if (['missing', 'early', 'failed'].includes(reason)) expect(voice.autoListening).toBe(false)
    voice.submit()
    expect(last().op).toBe('finish')
  })

test.each(['First and.', 'Vorrei perché', 'Weiter oder', 'Şimdi çünkü', 'Well…', '...'])(
  'incomplete speech stays private at endpoint and returns as a draft on a revised final: %s', text => {
    const { voice } = automaticPane()
    event('hypothesis', text)
    event('endpoint')
    expect(voice.sendPending).toBe(false)
    event('continued')
    event('hypothesis', 'Complete.')
    event('endpoint')
    vi.advanceTimersByTime(900)
    event('endpointConfirmed')
    event('final', text)
    expect(send).not.toHaveBeenCalled()
    expect(draft).toHaveBeenCalledWith(text, 'recover')
  })

test.each(['mute', 'stop', 'edit', 'typing', 'hidden', 'draft', 'blur', 'stream', 'unmount'])(
  'cancels the grace period on %s', reason => {
    const { voice, state, close } = automaticPane()
    const id = last().id
    event('endpoint')
    if (reason === 'mute') voice.mute()
    if (reason === 'stop') voice.end()
    if (reason === 'edit') document.dispatchEvent(new Event('input'))
    if (reason === 'typing') key('a')
    if (reason === 'blur') window.dispatchEvent(new Event('blur'))
    if (reason === 'draft') state.hasDraft = true
    if (reason === 'stream') state.streaming = true
    if (reason === 'unmount') close()
    if (reason === 'hidden') {
      const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
      document.dispatchEvent(new Event('visibilitychange'))
      hidden.mockRestore()
      document.dispatchEvent(new Event('visibilitychange'))
    }
    expect(voice.sendPending).toBe(false)
    vi.advanceTimersByTime(1000)
    event('endpointConfirmed', '', id)
    event('final', 'late', id)
    expect(post.mock.calls.some(([m]) => m.op === 'finish')).toBe(false)
    expect(send).not.toHaveBeenCalled()
  })

test.each(['blur', 'no focus', 'focused', 'follow off'])('checks focus before the next listen: %s', async reason => {
  const { voice, state } = automaticPane()
  voice.submit()
  event('final', 'First')
  state.streaming = true
  await nextTick()
  state.streaming = false
  state.reply = { key: 'new', text: 'Answer.' }
  await nextTick()
  if (reason === 'blur') window.dispatchEvent(new Event('blur'))
  if (reason === 'no focus') vi.mocked(document.hasFocus).mockReturnValue(false)
  if (reason === 'follow off') voice.follow = false
  event('end')
  if (reason === 'follow off') expect(voice.phase).toBe('paused')
  else {
    expect(last().op).toBe('listen')
    expect(last().autoSend).toBe(reason === 'focused' ? true : undefined)
  }
})

test('automatic capture never sends an empty final or a final after editing', () => {
  const { voice } = automaticPane()
  event('endpoint')
  vi.advanceTimersByTime(900)
  event('endpointConfirmed')
  event('final', '  ')
  expect(voice.phase).toBe('error')
  voice.submit()
  event('recording')
  event('endpoint')
  vi.advanceTimersByTime(900)
  event('endpointConfirmed')
  document.dispatchEvent(new Event('beforeinput'))
  event('final', 'Edited')
  expect(send).not.toHaveBeenCalled()
  expect(draft).toHaveBeenCalledWith('Edited', 'recover')
})

test('manual Send wins during grace; follow-ups and standalone dictation never request endpoints', async () => {
  const { voice, state } = automaticPane()
  event('endpoint')
  voice.submit()
  event('final', 'and')
  expect(send).toHaveBeenCalledExactlyOnceWith('and')
  state.streaming = true
  await nextTick()
  voice.hold(true)
  expect(last()).toMatchObject({ op: 'listen', manual: true })
  expect(last()).not.toHaveProperty('autoSend')
  event('recording')
  event('endpoint')
  vi.advanceTimersByTime(1000)
  expect(last().op).toBe('listen')
  voice.end()
  voice.start(true)
  expect(last()).toMatchObject({ op: 'listen', continuous: true })
  expect(last()).not.toHaveProperty('autoSend')
})

test('Mac waits through silence and queues repeated confirmed takes while work continues', async () => {
  vi.stubGlobal('ciaoManualVoice', true)
  const p = pane('manual')
  p.voice.start()
  expect(last()).toMatchObject({ op: 'listen', manual: true })
  const first = last().id
  key('Enter')
  expect(last().op).toBe('listen')
  expect(p.voice.recordingSince).toBeUndefined()
  event('recording')
  expect(p.voice.recordingSince).toBeTypeOf('number')
  event('partial', 'private')
  event('silence', '3350')
  event('final', 'early')
  expect(p.voice.caption).toBe('')
  expect(send).not.toHaveBeenCalled()
  expect(key(' ')).toBe(true)
  key('Enter')
  expect(post).toHaveBeenCalledTimes(2)
  expect(last()).toEqual({ op: 'finish', id: first })
  expect(p.voice.recordingSince).toBeUndefined()
  event('final', 'first')
  event('final', 'duplicate', first)
  p.state.streaming = true
  await nextTick()
  for (const text of ['second', 'third']) {
    expect(key('Enter')).toBe(true)
    expect(last()).toMatchObject({ op: 'listen', manual: true })
    event('recording')
    p.state.liveText += 'More words. '
    await nextTick()
    expect(last().op).toBe('listen')
    key(' ')
    event('final', text)
  }
  expect(send.mock.calls).toEqual([['first'], ['second'], ['third']])
  p.state.liveText = ''
  p.state.queued = true
  p.state.streaming = false
  await nextTick()
  p.state.streaming = true
  await nextTick()
  p.state.streaming = p.state.queued = false
  p.state.reply = { key: 'new', text: 'Answer' }
  await nextTick()
  expect(last().op).toBe('speak')
  expect(last()).not.toHaveProperty('monitor')
  event('interrupt', 'echo')
  expect(p.voice.phase).toBe('speaking')
  event('end')
  expect(p.voice.idle).toBe(true)
  key(' ')
  expect(last().op).toBe('listen')
  p.voice.end()
  p.close()
})

test('iOS turns wait for Send, use the dictation language and need a tap to speak again', async () => {
  vi.stubGlobal('ciaoManualVoice', true)
  vi.stubGlobal('ciaobotNative', { platform: 'ios' })
  languagePreference.value = 'tr'
  const p = pane('ios-manual')
  try {
    p.voice.start()
    expect(last()).toMatchObject({ op: 'listen', manual: true, language: 'tr-TR' })
    event('preparing')
    event('recording', 'fluid')
    event('partial', 'private')
    event('silence', '3350')
    expect(p.voice.caption).toBe('')
    p.voice.submit()
    expect(last().op).toBe('finish')
    event('final', 'first')
    expect(send).toHaveBeenCalledWith('first')
    p.state.streaming = true
    await nextTick()
    const calls = post.mock.calls.length
    expect(key('Enter')).toBe(false)
    expect(post).toHaveBeenCalledTimes(calls)
    p.state.streaming = false
    p.state.reply = { key: 'new', text: 'Answer' }
    await nextTick()
    expect(last()).not.toHaveProperty('monitor')
    event('end')
    expect(last().op).toBe('speak')
    expect(p.voice.idle).toBe(true)
    p.voice.submit()
    expect(last()).toMatchObject({ op: 'listen', manual: true })
  } finally {
    p.voice.end()
    p.close()
    languagePreference.value = 'auto'
  }
})

test('an iOS turn survives switching apps after Send, and a refused start offers Resume', async () => {
  vi.stubGlobal('ciaoManualVoice', true)
  vi.stubGlobal('ciaobotNative', { platform: 'ios' })
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  const show = async (value: boolean) => {
    hidden.mockReturnValue(!value)
    document.dispatchEvent(new Event('visibilitychange'))
    await nextTick()
  }
  const p = pane('ios-background')
  try {
    p.voice.start()
    event('error', 'Select the microphone to start dictation.')
    p.voice.end()
    p.voice.start()
    window.dispatchEvent(new CustomEvent('ciao-voice', { detail: { id: last().id, type: 'error', reason: 'activation' } }))
    expect(p.voice.phase).toBe('paused')
    expect(p.voice.preparing).toBe(false)
    p.voice.submit()
    expect(last()).toMatchObject({ op: 'listen', manual: true })
    event('recording', 'fluid')
    p.voice.submit()
    const { id } = last()
    conversation.mockClear()
    await show(false)
    expect(last()).toEqual({ op: 'finish', id })
    await show(true)
    expect(last()).toEqual({ op: 'finish', id })
    event('final', 'kept words', id)
    expect(send).toHaveBeenCalledWith('kept words')
    expect(conversation).toHaveBeenCalledWith({ op: 'conversation', active: true })
    p.state.streaming = true
    await nextTick()
    expect(p.voice.phase).toBe('thinking')
    p.state.streaming = false
    p.state.reply = { key: 'new', text: 'Answer' }
    await nextTick()
    expect(last().op).toBe('speak')
  } finally {
    p.voice.end()
    p.close()
    hidden.mockRestore()
  }
})

test('leaving iOS before Send still discards the recording', async () => {
  vi.stubGlobal('ciaoManualVoice', true)
  vi.stubGlobal('ciaobotNative', { platform: 'ios' })
  const p = pane('ios-unsent')
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  try {
    hidden.mockReturnValue(false)
    p.voice.start()
    event('recording', 'fluid')
    hidden.mockReturnValue(true)
    document.dispatchEvent(new Event('visibilitychange'))
    await nextTick()
    expect(last().op).toBe('cancel')
    expect(send).not.toHaveBeenCalled()
  } finally {
    hidden.mockRestore()
    p.close()
  }
})

test('manual keys respect focus, composition, mute and activation loss', () => {
  vi.stubGlobal('ciaoManualVoice', true)
  const p = pane('manual-focus')
  p.voice.start()
  event('recording')
  for (const options of [{ repeat: true }, { isComposing: true }, { altKey: true }, { metaKey: true }, { shiftKey: true }]) {
    expect(key('Enter', options)).toBe(false)
  }
  for (const tag of ['input', 'button', 'textarea']) {
    const control = document.body.appendChild(document.createElement(tag))
    control.focus()
    expect(key(' ')).toBe(false)
    control.remove()
  }
  expect(last().op).toBe('listen')
  p.voice.mute()
  expect(key(' ')).toBe(false)
  expect(last().op).toBe('cancel')
  p.voice.mute()
  window.dispatchEvent(new CustomEvent('ciao-voice', { detail: { id: last().id, type: 'error', reason: 'activation' } }))
  expect(p.voice.phase).toBe('paused')
  expect(key('Enter')).toBe(false)
  p.voice.end()
  p.close()
})

test('manual recording stops narration, ignores stale output and requires Resume after switching chats', async () => {
  vi.stubGlobal('ciaoManualVoice', true)
  const p = pane('manual-narration')
  p.voice.start()
  event('recording')
  key('Enter')
  event('final', 'hello')
  p.state.streaming = true
  p.state.liveText = 'An answer. '
  await nextTick()
  const playback = last()
  expect(playback.op).toBe('speak')
  key(' ')
  expect(post.mock.calls.at(-2)?.[0]).toEqual({ op: 'stop', id: playback.id })
  expect(last().op).toBe('listen')
  event('end', '', playback.id)
  event('recording')
  p.state.reply = { key: 'new', text: 'An answer.' }
  p.state.streaming = false
  await nextTick()
  expect(p.voice.phase).toBe('listening')
  key('Enter')
  event('final', 'more')
  expect(send.mock.calls).toEqual([['hello'], ['more']])
  p.state.streaming = true
  p.state.active = false
  await nextTick()
  p.state.active = true
  await nextTick()
  expect(p.voice.phase).toBe('paused')
  expect(key('Enter')).toBe(false)
  p.voice.submit()
  expect(last().op).toBe('listen')
  p.voice.end()
  p.close()
})

test.each(['Listen', 'automatic narration'])('End during a manual follow-up from %s terminates all audio', async source => {
  vi.stubGlobal('ciaoManualVoice', true)
  const p = pane(`manual-end-${source}`)
  try {
    p.voice.start()
    event('recording')
    key('Enter')
    event('final', 'hello')
    p.state.reply = { key: 'new', text: 'Answer' }
    await nextTick()
    if (source === 'Listen') {
      event('end')
      expect(p.voice.idle).toBe(true)
      await p.voice.read('old', 'Earlier message')
    }
    expect(last().op).toBe('speak')
    const playback = last().id
    key(' ')
    expect(p.voice.followUp).toBe(true)
    const capture = last().id
    event('recording')
    post.mockClear()
    p.voice.requestEnd()
    event('end', '', playback)
    event('final', 'late', capture)
    await nextTick()
    expect(post.mock.calls).toEqual([[{ op: 'cancel', id: capture }], [{ op: 'end' }]])
    expect(p.voice.open).toBe(false)
    expect(send).toHaveBeenCalledTimes(1)
  } finally { p.close() }
})

test('Listen completion leaves a paused manual session waiting for explicit Resume', async () => {
  vi.stubGlobal('ciaoManualVoice', true)
  const p = pane('manual-paused-listen')
  try {
    p.voice.start()
    p.state.active = false
    await nextTick()
    p.state.active = true
    await nextTick()
    expect(p.voice.phase).toBe('paused')
    await p.voice.read('old', 'Earlier message')
    expect(last().op).toBe('speak')
    event('end')
    expect(p.voice.phase).toBe('paused')
    expect(p.voice.idle).toBe(false)
    expect(key('Enter')).toBe(false)
    expect(key(' ')).toBe(false)
    expect(last().op).toBe('speak')
    p.voice.submit()
    expect(last()).toMatchObject({ op: 'listen', manual: true })
    p.voice.end()
  } finally { p.close() }
})

/** A manual conversation in an app that can reopen the microphone, up to the first answer. */
async function turns(name: string) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'] })
  vi.stubGlobal('ciaoManualVoice', true)
  vi.stubGlobal('ciaoVoiceTurns', true)
  const p = pane(name)
  p.voice.start()
  event('recording')
  p.voice.submit()
  event('final', 'first')
  p.state.streaming = true
  await nextTick()
  return p
}
function level(mic: number) {
  window.dispatchEvent(new CustomEvent('ciao-voice', { detail: { id: last().id, type: 'level', mic } }))
}
function keyup(key: string) {
  window.dispatchEvent(new KeyboardEvent('keyup', { key, cancelable: true }))
}

test('the microphone opens again after the answer, records until Send, and closes if nobody speaks', async () => {
  const p = await turns('again')
  p.state.streaming = false
  p.state.reply = { key: 'a', text: 'Answer one.' }
  await nextTick()
  expect(last()).toMatchObject({ op: 'speak', text: 'Answer one.' })
  event('end')
  expect(last()).toMatchObject({ op: 'listen', manual: true })
  event('recording')
  expect(p.voice.phase).toBe('listening')
  // A door is not a person; a person is never cut off.
  level(0.9)
  for (let i = 0; i < 4; i++) level(0.5)
  vi.advanceTimersByTime(55_000)
  for (let i = 0; i < 5; i++) { level(0.5); vi.advanceTimersByTime(100) }
  vi.advanceTimersByTime(600_000)
  expect(last().op).toBe('listen')
  expect(send).toHaveBeenCalledTimes(1)
  p.voice.submit()
  event('final', 'second')
  p.state.streaming = true
  await nextTick()
  p.state.streaming = false
  p.state.reply = { key: 'b', text: 'Answer two.' }
  await nextTick()
  event('end')
  event('recording')
  const open = last()
  vi.advanceTimersByTime(60_000)
  expect(last()).toEqual({ op: 'cancel', id: open.id })
  expect(p.voice.idle).toBe(true)
  expect(send.mock.calls).toEqual([['first'], ['second']])
  p.voice.end()
  p.close()
})

test.each(['follow off', 'muted', 'older app'])('the microphone stays closed after the answer: %s', async reason => {
  const p = await turns(`closed-${reason}`)
  if (reason === 'follow off') p.voice.follow = false
  if (reason === 'muted') p.voice.mute()
  if (reason === 'older app') {
    p.voice.end()
    p.close()
    vi.stubGlobal('ciaoVoiceTurns', false)
  }
  const q = reason === 'older app' ? pane('closed-old') : p
  if (q !== p) {
    q.voice.start()
    event('recording')
    q.voice.submit()
    event('final', 'first')
  }
  q.state.streaming = false
  q.state.reply = { key: 'a', text: 'Answer one.' }
  await nextTick()
  event('end')
  expect(last()).toMatchObject({ op: 'speak', text: 'Answer one.' })
  expect(q.voice.phase).toBe('paused')
  q.voice.end()
  q.close()
})

test('holding Space records while the agent works, and the answer waits for the release', async () => {
  const p = await turns('hold')
  expect(key(' ')).toBe(true)
  expect(last()).toMatchObject({ op: 'listen', manual: true })
  expect(p.voice.holding).toBe(true)
  event('recording')
  expect(key(' ', { repeat: true })).toBe(true)
  p.state.streaming = false
  p.state.queued = false
  p.state.reply = { key: 'a', text: 'Answer one.' }
  await nextTick()
  expect(last().op).toBe('listen')
  vi.advanceTimersByTime(2000)
  keyup(' ')
  expect(last().op).toBe('finish')
  event('final', 'also Friday')
  expect(send.mock.calls).toEqual([['first'], ['also Friday']])
  // The answer that arrived meanwhile is read, and the next turn waits for it.
  expect(last()).toMatchObject({ op: 'speak', text: 'Answer one.' })
  p.state.streaming = true
  p.state.liveText = 'Friday is free. '
  await nextTick()
  expect(last()).toMatchObject({ op: 'speak', text: 'Answer one.' })
  event('end')
  expect(last()).toMatchObject({ op: 'speak', text: 'Friday is free.' })
  event('end')
  p.state.liveText = ''
  p.state.streaming = false
  p.state.reply = { key: 'b', text: 'Friday is free.' }
  await nextTick()
  expect(last()).toMatchObject({ op: 'listen', manual: true })
  p.voice.end()
  p.close()
})

test('a short press, or a release before the microphone is ready, keeps recording until Send', async () => {
  const p = await turns('tap')
  p.voice.hold(true)
  event('recording')
  vi.advanceTimersByTime(100)
  p.voice.hold(false)
  expect(last().op).toBe('listen')
  p.voice.submit()
  expect(last().op).toBe('finish')
  event('final', 'tapped')
  p.voice.hold(true)
  event('preparing')
  vi.advanceTimersByTime(2000)
  p.voice.hold(false)
  expect(last().op).toBe('listen')
  event('recording')
  expect(p.voice.phase).toBe('listening')
  p.voice.end()
  p.close()
})

test('talking over a finished answer picks it up again where it stopped', async () => {
  const p = await turns('rest')
  p.state.streaming = false
  const text = 'You have two meetings. The first is at nine. The second is at four. Nothing else is planned.'
  p.state.reply = { key: 'a', text }
  await nextTick()
  event('ready')
  vi.advanceTimersByTime(4500)
  p.voice.hold(true)
  event('recording')
  vi.advanceTimersByTime(1000)
  p.voice.hold(false)
  event('final', 'move the second one')
  expect(last()).toMatchObject({ op: 'speak', text: 'The second is at four. Nothing else is planned.' })
  p.state.streaming = true
  await nextTick()
  event('end')
  expect(p.voice.phase).toBe('thinking')
  p.state.streaming = false
  p.state.reply = { key: 'b', text: 'Moved.' }
  await nextTick()
  expect(last()).toMatchObject({ op: 'speak', text: 'Moved.' })
  event('end')
  expect(last().op).toBe('listen')
  p.voice.end()
  p.close()
})

test('live narration resumes after a follow-up, and each queued answer is read in order', async () => {
  const p = await turns('order')
  p.state.liveText = 'I am checking the calendar. '
  await nextTick()
  expect(last().op).toBe('speak')
  p.voice.hold(true)
  event('recording')
  vi.advanceTimersByTime(1000)
  p.voice.hold(false)
  event('final', 'and Friday')
  expect(last()).toMatchObject({ op: 'speak', text: 'I am checking the calendar.' })
  event('end')
  p.state.queued = true
  p.state.liveText = ''
  p.state.streaming = false
  p.state.reply = { key: 'a', text: 'I am checking the calendar. Monday is free.' }
  await nextTick()
  expect(last()).toMatchObject({ op: 'speak', text: 'Monday is free.' })
  p.state.queued = false
  p.state.streaming = true
  await nextTick()
  event('end')
  expect(p.voice.phase).toBe('thinking')
  p.state.streaming = false
  p.state.reply = { key: 'b', text: 'Friday is busy.' }
  await nextTick()
  expect(last()).toMatchObject({ op: 'speak', text: 'Friday is busy.' })
  event('end')
  expect(last().op).toBe('listen')
  p.voice.end()
  p.close()
})

/** Hold to talk for a second, starting while something may be playing. */
function followUp(p: Awaited<ReturnType<typeof turns>>, words: string) {
  p.voice.hold(true)
  event('recording')
  vi.advanceTimersByTime(1000)
  p.voice.hold(false)
  event('final', words)
}

test('a sentence being read is finished when its turn settles with another one queued', async () => {
  const p = await turns('finish-sentence')
  p.state.liveText = 'One is done. Two is done. '
  await nextTick()
  const part = last()
  p.state.queued = true
  p.state.streaming = false
  p.state.liveText = ''
  p.state.reply = { key: 'a', text: 'One is done. Two is done. Three is left.' }
  await nextTick()
  expect(last()).toEqual(part)
  event('end')
  expect(last()).toMatchObject({ op: 'speak', text: 'Three is left.' })
  p.voice.end()
  p.close()
})

test('every answer that arrives during a long one is read before the microphone opens', async () => {
  const p = await turns('backlog')
  p.state.streaming = false
  p.state.reply = { key: 'a', text: 'Answer one.' }
  await nextTick()
  for (const [key, text] of [['b', 'Answer two.'], ['c', 'Answer three.']]) {
    p.state.streaming = true
    await nextTick()
    p.state.streaming = false
    p.state.reply = { key, text }
    await nextTick()
  }
  expect(last()).toMatchObject({ op: 'speak', text: 'Answer one.' })
  event('end')
  expect(last()).toMatchObject({ op: 'speak', text: 'Answer two.' })
  event('end')
  expect(last()).toMatchObject({ op: 'speak', text: 'Answer three.' })
  event('end')
  expect(last()).toMatchObject({ op: 'listen', manual: true })
  p.voice.end()
  p.close()
})

test('an interrupted passage is read even if the agent moved on to its next step', async () => {
  const p = await turns('next-step')
  p.state.liveText = 'The date is wrong. The price is wrong. '
  await nextTick()
  p.voice.hold(true)
  event('recording')
  p.state.liveText = 'I fixed both. '
  await nextTick()
  vi.advanceTimersByTime(1000)
  p.voice.hold(false)
  event('final', 'thanks')
  expect(last()).toMatchObject({ op: 'speak', text: 'The date is wrong. The price is wrong.' })
  event('end')
  expect(last()).toMatchObject({ op: 'speak', text: 'I fixed both.' })
  p.voice.end()
  p.close()
})

test('talking over a Japanese answer repeats a sentence rather than losing one', async () => {
  const p = await turns('japanese')
  const [one, two] = ['今日の会議は午前九時に始まる予定です。', '次の会議は午後四時に始まる予定です。']
  p.state.streaming = false
  p.state.reply = { key: 'a', text: one + two }
  await nextTick()
  event('ready')
  vi.advanceTimersByTime(4000)
  followUp(p, 'はい')
  expect(last().op).toBe('speak')
  expect(last().text).toContain(two)
  p.voice.end()
  p.close()
})

test('a skipped turn that ends without an answer does not silence the next one', async () => {
  const p = await turns('skipped')
  p.state.liveText = 'Working on it now. '
  await nextTick()
  p.voice.interrupt()
  p.voice.hold(true)
  event('recording')
  p.state.streaming = false
  p.state.liveText = ''
  await nextTick()
  vi.advanceTimersByTime(1000)
  p.voice.hold(false)
  event('final', 'try again')
  p.state.streaming = true
  await nextTick()
  p.state.streaming = false
  p.state.reply = { key: 'b', text: 'It worked.' }
  await nextTick()
  expect(last()).toMatchObject({ op: 'speak', text: 'It worked.' })
  p.voice.end()
  p.close()
})

test('an answer with nothing to say does not block the next one', async () => {
  const p = await turns('silent-answer')
  p.voice.hold(true)
  event('recording')
  p.state.streaming = false
  p.state.reply = { key: 'a', text: '![](chart.png)' }
  await nextTick()
  vi.advanceTimersByTime(1000)
  p.voice.hold(false)
  event('final', 'and now')
  p.state.streaming = true
  p.state.liveText = 'Here it is. '
  await nextTick()
  event('end')
  p.state.liveText = ''
  p.state.streaming = false
  p.state.reply = { key: 'b', text: 'Here it is. All good.' }
  await nextTick()
  expect(last()).toMatchObject({ op: 'speak', text: 'All good.' })
  p.voice.end()
  p.close()
})

test('an answer that arrives while the reopened microphone is on survives an empty take and is read', async () => {
  const p = await turns('while-open')
  p.state.streaming = false
  p.state.reply = { key: 'a', text: 'Answer one.' }
  await nextTick()
  event('end')
  event('recording')
  p.state.streaming = true
  await nextTick()
  p.state.streaming = false
  p.state.reply = { key: 'b', text: 'Answer two.' }
  await nextTick()
  expect(last().op).toBe('listen')
  p.voice.submit()
  event('final', '')
  expect(p.voice.phase).toBe('error')
  p.voice.submit()
  event('recording')
  p.voice.submit()
  event('final', 'more')
  expect(last()).toMatchObject({ op: 'speak', text: 'Answer two.' })
  p.voice.end()
  p.close()
})

test('Listen on another message plays to its end, then the unread answers follow', async () => {
  const p = await turns('listen-between')
  p.state.streaming = false
  p.state.reply = { key: 'a', text: 'Answer one.' }
  await nextTick()
  p.state.reply = { key: 'b', text: 'Answer two.' }
  await nextTick()
  await p.voice.read('old', 'An old message.')
  p.state.reply = { key: 'c', text: 'Answer three.' }
  await nextTick()
  expect(last()).toMatchObject({ op: 'speak', text: 'An old message.' })
  event('end')
  expect(last()).toMatchObject({ op: 'speak', text: 'Answer two.' })
  event('end')
  expect(last()).toMatchObject({ op: 'speak', text: 'Answer three.' })
  p.voice.end()
  p.close()
})

test('a turn that finishes with nothing to read does not cut off Listen', async () => {
  const p = await turns('listen-quiet')
  p.voice.sound = false
  await p.voice.read('old', 'An old message.')
  p.state.streaming = false
  p.state.reply = { key: 'a', text: 'Answer one.' }
  await nextTick()
  expect(last()).toMatchObject({ op: 'speak', text: 'An old message.' })
  event('end')
  expect(p.voice.phase).toBe('paused')
  expect(last().op).toBe('speak')
  p.voice.sound = true
  p.voice.end()
  p.close()
})

test('talking just before a short answer ends does not silence later answers', async () => {
  const p = await turns('short')
  p.state.streaming = false
  p.state.reply = { key: 'a', text: 'はい。' }
  await nextTick()
  event('ready')
  vi.advanceTimersByTime(3000)
  followUp(p, 'next')
  p.state.streaming = true
  await nextTick()
  p.state.streaming = false
  p.state.reply = { key: 'b', text: 'Done.' }
  await nextTick()
  expect(last()).toMatchObject({ op: 'speak', text: 'Done.' })
  p.voice.end()
  p.close()
})

test('Space held just after the microphone reopened records until the release', async () => {
  const p = await turns('late-space')
  p.state.streaming = false
  p.state.reply = { key: 'a', text: 'Answer one.' }
  await nextTick()
  event('end')
  event('recording')
  expect(key(' ')).toBe(true)
  expect(last().op).toBe('listen')
  expect(p.voice.holding).toBe(true)
  vi.advanceTimersByTime(1000)
  keyup(' ')
  expect(last().op).toBe('finish')
  p.voice.end()
  p.close()
})

test('a speed change during playback does not skip what was not heard', async () => {
  const p = await turns('speed')
  p.state.streaming = false
  p.state.reply = { key: 'a', text: 'The first meeting is at nine. The second meeting is at four.' }
  await nextTick()
  event('ready')
  vi.advanceTimersByTime(2000)
  p.voice.rate = 2
  followUp(p, 'ok')
  expect(last().text).toContain('The first meeting')
  p.voice.rate = 1
  p.voice.end()
  p.close()
})

test('the saved text of an answer that grew is not read twice', async () => {
  const p = await turns('grew')
  p.state.streaming = false
  p.state.reply = { key: '1:10', text: 'All done.' }
  await nextTick()
  p.state.reply = { key: '1:20', text: 'All done. See the file.' }
  await nextTick()
  event('end')
  expect(last()).toMatchObject({ op: 'speak', text: 'See the file.' })
  p.voice.end()
  p.close()
})

test('a held Space that starts an idle turn does not send it, and a lost touch keeps recording', async () => {
  const p = await turns('idle-space')
  p.voice.follow = false
  p.state.streaming = false
  p.state.reply = { key: 'a', text: 'Answer one.' }
  await nextTick()
  event('end')
  expect(p.voice.idle).toBe(true)
  key(' ')
  event('recording')
  vi.advanceTimersByTime(800)
  keyup(' ')
  expect(last().op).toBe('listen')
  p.voice.submit()
  event('final', 'second')
  p.state.streaming = true
  await nextTick()
  p.voice.hold(true)
  event('recording')
  vi.advanceTimersByTime(1000)
  p.voice.hold(null)
  expect(p.voice.holding).toBe(false)
  expect(last().op).toBe('listen')
  p.voice.end()
  p.close()
})

test('Listen pauses and resumes the same request and Stop discards paused playback', async ({ onTestFinished }) => {
  vi.stubGlobal('ciaoVoicePause', true)
  const p = pane('transport')
  onTestFinished(p.close)
  await p.voice.read('first', 'Here is the answer.')
  const { id } = last()
  p.voice.toggleReading()
  expect(last()).toEqual({ op: 'pause', id })
  expect(p.voice.readingPaused).toBe(true)
  p.voice.toggleReading()
  expect(last()).toEqual({ op: 'resume', id })
  expect(post.mock.calls.filter(([msg]) => msg.op === 'speak')).toHaveLength(1)
  p.voice.toggleReading()
  p.voice.interrupt()
  expect(last()).toEqual({ op: 'stop', id })
  expect(p.voice.playing).toBe('')
  expect(p.voice.readingPaused).toBe(false)
  await p.voice.read('second', 'Starting fresh.')
  event('end', '', id)
  expect(p.voice.playing).toBe('second')
})

test('a pause at the request boundary holds the unread tail until Play', async ({ onTestFinished }) => {
  vi.stubGlobal('ciaoVoicePause', true)
  const p = pane('boundary')
  onTestFinished(p.close)
  await p.voice.read('long', 'a'.repeat(2000) + ' tail')
  p.voice.toggleReading()
  event('end')
  expect(last().op).toBe('pause')
  p.voice.toggleReading()
  expect(last()).toMatchObject({ op: 'speak', text: 'tail' })
  event('end')
  expect(p.voice.playing).toBe('')
})

test('Listen cannot replace a field recording', async () => {
  const chat = pane('chat')
  const field = pane('field', true, true)
  field.voice.start(true)
  await chat.voice.read('message', 'Do not play')
  expect(last().op).toBe('listen')
  field.close()
  chat.close()
})

test('standalone dictation requests continuous capture and voice mode carries the remembered language', async () => {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  const p = pane('language')
  p.voice.start(true)
  expect(last()).toEqual({ op: 'listen', language: 'auto', continuous: true, id: expect.any(String) })
  p.voice.language = 'it-IT'
  await nextTick()
  p.close()
  const q = pane('remembered')
  q.voice.start()
  expect(last()).toEqual({ op: 'listen', language: 'it-IT', manual: true, id: expect.any(String) })
  expect(fetch).not.toHaveBeenCalled()
  event('recording')
  q.voice.submit()
  event('final', 'scratch that')
  expect(send).toHaveBeenCalledWith('scratch that')
  q.voice.end()
  q.close()
})

test('Auto dictation names an interface language Fluid Speech Pro lacks; a chosen language and voice mode stay as they are', async () => {
  languagePreference.value = 'tr'
  const p = pane('turkish')
  p.voice.start(true)
  expect(last()).toMatchObject({ language: 'tr-TR', continuous: true })
  p.close()
  const q = pane('turkish-chosen')
  q.voice.language = 'it-IT'
  await nextTick()
  q.voice.start(true)
  expect(last()).toMatchObject({ language: 'it-IT', continuous: true })
  q.voice.language = 'auto'
  await nextTick()
  q.close()
  languagePreference.value = 'de'
  const r = pane('german')
  r.voice.start(true)
  expect(last()).toMatchObject({ language: 'auto', continuous: true })
  r.close()
  languagePreference.value = 'auto'
})

test('dictation replaces a draft selection only on send and preserves surrounding whitespace', () => {
  const p = pane('selection')
  p.state.hasDraft = true
  p.voice.start(true, { text: '  ask them now\n', start: 6, end: 10 })
  expect(p.voice.inline).toBe(true)
  expect(p.voice.caption).toBe('  ask them now\n')
  event('partial', 'Ada')
  expect(p.voice.caption).toBe('  ask them now\n')
  expect(p.voice.selectionEnd).toBe(10)
  p.voice.sendDictation()
  event('final', 'Ada Lovelace')
  expect(p.voice.inline).toBe(false)
  expect(draft.mock.calls).toEqual([['  ask Ada Lovelace now\n', 'send']])
  p.close()
})

test('a comment cannot take over the chat microphone or lose Add while Stop is pending', () => {
  const chat = pane('chat')
  const comment = pane('comment', true, true)
  chat.voice.start(true)
  comment.voice.start(true)
  expect(comment.voice.inline).toBe(false)
  chat.close()
  comment.voice.start(true)
  event('partial', 'check')
  comment.voice.submit()
  comment.voice.sendDictation()
  event('final', 'check this')
  expect(draft.mock.calls).toEqual([['check this', 'send']])
  comment.close()
})

test('failed capture leaves the composer mounted, even before the first word', () => {
  const p = pane('permission')
  p.voice.start(true, { text: '', start: 0, end: 0 })
  event('error', 'Microphone denied')
  expect(p.voice.open).toBe(false)
  expect(p.voice.error).toBe('Microphone denied')
  expect(draft).not.toHaveBeenCalled()
  p.close()
})

test('recovering interrupted inline speech returns the whole edited draft exactly once', () => {
  const p = pane('interrupted')
  p.voice.start(true, { text: 'For Sam:\n', start: 4, end: 7 })
  const id = last().id
  event('partial', 'Ada')
  p.voice.updateTranscript('To Ada:\n')
  event('error', 'Interrupted')
  event('final', 'Ada Lovelace', id)
  expect(draft.mock.calls).toEqual([['To Ada:\n', 'recover']])
  expect(p.voice.open).toBe(false)
  p.close()
})

test.each(['draft', 'send'])('partials remain private through edits and the final handoff to %s', action => {
  const p = pane('inline')
  p.voice.start(true)
  const id = last().id
  event('partial', 'Ask Chowbot')
  p.voice.updateTranscript('Reminder:')
  event('partial', 'Ask Chowbot about lunch')
  expect(p.voice.caption).toBe('Reminder:')
  expect(post).toHaveBeenCalledTimes(1)
  if (action === 'send') p.voice.sendDictation()
  else p.voice.submit()
  expect(last()).toEqual({ op: 'finish', id })
  event('final', 'Ask Chowbot about lunch tomorrow.')
  expect(draft.mock.calls).toEqual([action === 'send'
    ? ['Reminder: Ask Chowbot about lunch tomorrow.', 'send']
    : ['Reminder: Ask Chowbot about lunch tomorrow.']])
  p.voice.start(true)
  event('partial', 'Ask Chowbot')
  expect(p.voice.caption).toBe('')
  p.close()
})

test.each(['stop', 'send', 'cancel', 'error'])('an early final stays private until %s', action => {
  const p = pane('early')
  p.voice.start(true, { text: 'Please wait', start: 7, end: 11 })
  const id = last().id
  event('partial', 'do deploy today')
  event('final', 'do not redeploy today')
  event('final', 'duplicate')
  expect(p.voice.caption).toBe('Please wait')
  expect(draft).not.toHaveBeenCalled()
  p.voice.updateTranscript('Please wait!')
  if (action === 'stop') p.voice.submit()
  else if (action === 'send') p.voice.sendDictation()
  else if (action === 'cancel') p.voice.requestEnd()
  else event('error', 'Interrupted')
  event('final', 'late', id)
  expect(p.voice.open).toBe(false)
  expect(draft.mock.calls).toEqual([action === 'stop' ? ['Please do not redeploy today!']
    : action === 'send' ? ['Please do not redeploy today!', 'send'] : ['Please wait!', 'recover']])
  p.close()
})

test('an edit made while Send waits for recognition puts the result back in the draft', () => {
  const p = pane('late-inline')
  p.voice.start(true)
  event('partial', 'Call today')
  p.voice.sendDictation()
  p.voice.updateTranscript('Reminder:')
  event('final', 'Call today')
  expect(draft.mock.calls).toEqual([['Reminder: Call today']])
  p.close()
})

test('an empty final keeps manually entered words and cannot send a partial', () => {
  const p = pane('typed')
  p.voice.start(true)
  p.voice.updateTranscript('Typed only')
  p.voice.submit()
  event('final', '')
  expect(draft).toHaveBeenCalledWith('Typed only')
  p.voice.start(true)
  event('partial', 'Forget this')
  p.voice.updateTranscript('')
  p.voice.sendDictation()
  event('final', '')
  expect(draft).toHaveBeenCalledTimes(1)
  expect(send).not.toHaveBeenCalled()
  p.close()
})

function backgroundPane(key: string, platform = 'ios') {
  vi.stubGlobal('ciaobotNative', { platform })
  vi.stubGlobal(platform === 'ios' ? 'ciaoBackgroundPlayback' : 'ciaoBackgroundVoice', true)
  vi.stubGlobal('ciaoManualVoice', true)
  vi.stubGlobal('ciaoVoiceTurns', true)
  const p = pane(key)
  const hidden = vi.spyOn(document, 'hidden', 'get')
  return { ...p, async hide(value = true) {
    hidden.mockReturnValue(value)
    document.dispatchEvent(new Event('visibilitychange'))
    await nextTick()
  }, close() { hidden.mockRestore(); p.close() } }
}

test.for(['final first', 'stop first', 'pending send'])('Mac overlay Stop keeps an edited draft: %s', async (order, { onTestFinished }) => {
  const p = backgroundPane(order, 'mac')
  onTestFinished(p.close)
  p.voice.start(true, { text: 'Call Sam', start: 5, end: 8 })
  const { id } = last()
  expect(last()).toMatchObject({ op: 'listen', continuous: true, background: true })
  p.voice.updateTranscript('Please Call Sam')
  if (order === 'pending send') p.voice.sendDictation()
  await p.hide()
  p.state.loading = true
  await nextTick()
  expect(p.voice.inline).toBe(true)
  if (order === 'final first') event('final', 'Alex', id)
  event('finishDraft', '', id)
  if (order !== 'final first') expect(last()).toEqual({ op: 'finish', id })
  event('final', 'Alex', id)
  event('finishDraft', '', id)
  expect(draft.mock.calls).toEqual([['Please Call Alex']])
  expect(send).not.toHaveBeenCalled()
  expect(p.voice.inline).toBe(false)
})

test.for(['before', 'after'])('Mac Listen badge returns %s history refresh completes', async (when, { onTestFinished }) => {
  vi.useFakeTimers()
  const highlights = new Map<string, Set<Range>>()
  vi.stubGlobal('CSS', { highlights })
  vi.stubGlobal('Highlight', class extends Set<Range> {
    constructor(...ranges: Range[]) { super(ranges) }
  })
  vi.stubGlobal('ciaoVoicePhrases', true)
  const p = backgroundPane('mac-return', 'mac')
  let body = document.createElement('div')
  const html = '<p>First.</p><p>Second.</p>'
  body.innerHTML = html
  document.body.append(body)
  const original = Range.prototype.getClientRects
  Range.prototype.getClientRects = function () {
    return (this.toString() === 'First.' ? [new DOMRect(0, 0, 50, 20)] : []) as unknown as DOMRectList
  }
  onTestFinished(() => { p.close(); body.remove(); Range.prototype.getClientRects = original })
  const scroll = vi.fn()
  Object.assign(p.state, { replyBody: () => body.isConnected ? body : null, revealReading: scroll })
  await p.voice.read('old', body.textContent!, body)
  event('phrase', '0')
  await p.hide()
  event('phrase', '1')
  const replacement = document.createElement('div')
  replacement.innerHTML = html
  p.state.loading = true
  body.remove()
  await p.hide(false)
  if (when === 'before') {
    event('revealReading')
    vi.advanceTimersToNextFrame()
    expect(scroll).not.toHaveBeenCalled()
  }
  body = replacement
  document.body.append(body)
  p.state.loading = false
  await nextTick()
  if (when === 'after') {
    expect(scroll).not.toHaveBeenCalled()
    event('revealReading')
    vi.advanceTimersToNextFrame()
  }
  const mark = [...(highlights.get('ciao-listen') ?? [])][0]
  expect.soft(mark?.toString()).toBe('Second.')
  expect.soft(scroll).toHaveBeenCalledTimes(1)
  expect(scroll).toHaveBeenCalledWith(mark)
  expect(post).toHaveBeenCalledTimes(1)
  body.firstElementChild!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  expect(last().phrases).toEqual(['First.', 'Second.'])
  expect(post.mock.calls.length).toBeGreaterThan(1)
  event('phrase', '0')
  expect(scroll).toHaveBeenCalledTimes(1)
  event('end')
})

test('Mac badge reveals the playing phrase in the returning chat when navigation is still pending', async ({ onTestFinished }) => {
  vi.useFakeTimers()
  vi.stubGlobal('ciaoBackgroundVoice', true)
  vi.stubGlobal('ciaoVoiceSourceFocus', true)
  vi.stubGlobal('ciaoVoicePhrases', true)
  vi.stubGlobal('CSS', { highlights: new Map() })
  vi.stubGlobal('Highlight', class {})
  const source = { show: vi.fn(), persist: vi.fn() }
  const p = pane('badge-source', true, false, source)
  const body = document.createElement('div')
  body.innerHTML = '<p>First.</p><p>Second.</p>'
  const replacement = body.cloneNode(true) as HTMLElement
  onTestFinished(() => { body.remove(); replacement.remove() })
  document.body.append(body)
  await p.voice.read('old', body.textContent!, body)
  const { id } = last()
  event('phrase', '1', id)
  body.remove()
  p.close()
  event('showSource', '', id)
  event('revealReading', '', id)
  vi.advanceTimersToNextFrame()
  expect(source.show).toHaveBeenCalledOnce()
  const back = pane('badge-source', true, false, source)
  const revealReading = vi.fn()
  Object.assign(back.state, { replyBody: () => replacement, revealReading })
  document.body.append(replacement)
  await nextTick()
  expect(revealReading).toHaveBeenCalledOnce()
  const range = revealReading.mock.calls[0][0] as Range
  expect(range.toString()).toBe('Second.')
  expect(replacement.contains(range.startContainer)).toBe(true)
  event('end', '', id)
})

test('Mac Listen chains each hidden request and native Stop discards the tail', async ({ onTestFinished }) => {
  const p = backgroundPane('mac-read', 'mac')
  onTestFinished(p.close)
  await p.voice.read('long', 'a'.repeat(6100))
  expect(last().background).toBe(true)
  expect(last()).not.toHaveProperty('previousId')
  await p.hide()
  for (let i = 0; i < 2; i++) {
    const previousId = last().id
    event('end')
    expect(last()).toMatchObject({ op: 'speak', background: true, previousId })
    expect(last()).not.toHaveProperty('monitor')
    expect(last().id).not.toBe(previousId)
    event('stopped', '', previousId)
    expect(p.voice.playing).toBe('long')
  }
  event('paused')
  expect(p.voice.readingPaused).toBe(true)
  event('resumed')
  expect(p.voice.readingPaused).toBe(false)
  event('stopped')
  event('end')
  expect(p.voice.playing).toBe('')
  expect(post).toHaveBeenCalledTimes(3)
  await p.hide(false)
  await p.voice.read('fresh', 'New message')
  expect(last()).not.toHaveProperty('previousId')
  window.dispatchEvent(new Event('pagehide'))
  expect(last().op).toBe('stop')
})

test('Mac Listen follows focus across panes, chunks and remounts without replaying', async () => {
  vi.stubGlobal('ciaoBackgroundVoice', true)
  vi.stubGlobal('ciaoVoiceSourceFocus', true)
  const source = { show: vi.fn(), persist: vi.fn() }
  const p = pane('source', true, false, source)
  await p.voice.read('long', 'a'.repeat(6100))
  const first = last().id
  p.state.active = false
  expect(last()).toEqual({ op: 'sourceFocus', focused: false, id: first })
  await nextTick()
  p.close()
  const other = pane('elsewhere', true, false, source)
  other.voice.start(true)
  expect(other.voice.inline).toBe(false)
  event('end', '', first)
  const second = last().id
  expect(second).not.toBe(first)
  expect(post.mock.calls.at(-2)![0]).toMatchObject({ op: 'speak', id: second, previousId: first })
  expect(last()).toEqual({ op: 'sourceFocus', focused: false, id: second })
  event('showSource', '', first)
  expect(source.show).not.toHaveBeenCalled()
  event('showSource', '', second)
  expect(source.show).toHaveBeenCalledOnce()
  event('paused', '', second)
  other.close()
  const back = pane('source', true, false, source)
  expect(last()).toEqual({ op: 'sourceFocus', focused: true, id: second })
  expect(back.voice.playing).toBe('long')
  expect(back.voice.readingPaused).toBe(true)
  event('stopped', '', second)
  expect(back.voice.playing).toBe('')
  back.close()
})

test('leaving during a pending Mac Send downgrades the final to a draft even after return', async () => {
  vi.stubGlobal('ciaoBackgroundVoice', true)
  vi.stubGlobal('ciaoVoiceSourceFocus', true)
  const source = { show: vi.fn(), persist: vi.fn() }
  const p = pane('pending', true, false, source)
  p.voice.start(true)
  const id = last().id
  p.voice.sendDictation()
  expect(last()).toEqual({ op: 'finish', id })
  p.close()
  expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false)
  const back = pane('pending', true, false, source)
  event('final', 'Still private', id)
  expect(draft).toHaveBeenCalledWith('Still private', undefined, undefined)
  expect(send).not.toHaveBeenCalled()
  expect(source.persist).not.toHaveBeenCalled()
  expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(true)
  back.close()
})

test('Mac conversation stays foreground-only even with source focus support', async () => {
  vi.stubGlobal('ciaoBackgroundVoice', true)
  vi.stubGlobal('ciaoVoiceSourceFocus', true)
  const p = pane('conversation', true, false, { show: vi.fn(), persist: vi.fn() })
  p.voice.start()
  const id = last().id
  p.state.active = false
  await nextTick()
  expect(last()).toEqual({ op: 'cancel', id })
  expect(post.mock.calls.some(([m]) => m.op === 'sourceFocus')).toBe(false)
  p.close()
})

test.for(['pagehide', 'navigation'])('Mac hidden capture cancels on %s', async (mode, { onTestFinished }) => {
  const p = backgroundPane(mode, 'mac')
  onTestFinished(p.close)
  p.voice.start(true)
  const { id } = last()
  await p.hide()
  if (mode === 'pagehide') window.dispatchEvent(new Event('pagehide'))
  else p.state.active = false
  await nextTick()
  expect(post).toHaveBeenCalledWith({ op: 'cancel', id })
  event('finishDraft', '', id)
  event('final', 'Late', id)
  expect(draft).not.toHaveBeenCalled()
})

test('Mac conversation capture and narration stay foreground only', async ({ onTestFinished }) => {
  const p = backgroundPane('mac-turn', 'mac')
  onTestFinished(p.close)
  p.voice.start()
  expect(last()).not.toHaveProperty('background')
  event('recording')
  p.voice.submit()
  event('final', 'Question')
  p.state.reply = { key: 'answer', text: 'Answer' }
  await nextTick()
  expect(last().op).toBe('speak')
  expect(last()).not.toHaveProperty('background')
  await p.hide()
  expect(last().op).toBe('stop')
})

test.for(['before', 'after', 'during speech'])('iOS reads the final answer once across a refresh: %s', async (when, { onTestFinished }) => {
  const p = backgroundPane('return-' + when)
  onTestFinished(p.close)
  p.voice.start()
  event('recording')
  p.voice.submit()
  event('final', 'Can I do this?')
  p.state.streaming = true
  p.state.liveText = 'I will check. '
  await nextTick()
  expect(last().text).toBe('I will check.')
  const progress = last().id
  if (when !== 'during speech') event('end')
  p.state.liveText = ''
  await p.hide()
  p.state.loading = true
  await nextTick()
  if (when === 'before') await p.hide(false)
  p.state.streaming = false
  p.state.reply = { key: 'final', text: 'Yes, you can.' }
  await nextTick()
  expect(last().id).toBe(progress)
  if (when !== 'before') await p.hide(false)
  if (when === 'during speech') event('end', '', progress)
  p.state.loading = false
  await nextTick()
  expect(last()).toMatchObject({ op: 'speak', text: 'Yes, you can.' })
  expect(last()).not.toHaveProperty('monitor')
  event('end')
  expect(p.voice.phase).toBe('paused')
  expect(post.mock.calls.map(([m]) => m.op)).toEqual(['listen', 'finish', 'speak', 'speak'])
})

test.for(['foreground', 'refresh', 'hidden', 'skipped'])('iOS progress cue and a later final: %s', async (mode, { onTestFinished }) => {
  vi.useFakeTimers()
  const p = backgroundPane('progress-' + mode)
  onTestFinished(p.close)
  p.voice.start()
  event('recording')
  p.voice.submit()
  event('final', 'Check this.')
  p.state.streaming = true
  p.state.update = 'I will check.'
  await nextTick()
  vi.advanceTimersByTime(4000)
  expect(last().text).toBe(p.state.update)
  event('end')
  if (mode === 'skipped') {
    p.state.liveText = 'Here is the first part. '
    await nextTick()
    p.voice.interrupt()
  }
  if (mode === 'refresh') {
    p.state.loading = true
    await nextTick()
  } else if (mode !== 'foreground') await p.hide()
  p.state.streaming = false
  p.state.reply = { key: 'final', text: 'Here is the answer.' }
  await nextTick()
  if (mode !== 'foreground') expect(last().text).not.toBe(p.state.reply.text)
  p.state.loading = false
  await p.hide(false)
  const spoken = post.mock.calls.filter(([m]) => m.op === 'speak').map(([m]) => m.text)
  expect(spoken).toEqual(mode === 'skipped' ? [p.state.update, p.state.liveText.trim()] : [p.state.update, p.state.reply.text])
})

test.for(['Listen', 'voice mode'])('iOS app switch keeps a short message playing: %s', async (mode, { onTestFinished }) => {
  const p = backgroundPane('app-switch-' + mode)
  onTestFinished(p.close)
  if (mode === 'Listen') await p.voice.read('short', 'This message is still playing.')
  else {
    p.voice.start()
    event('recording')
    p.voice.submit()
    event('final', 'question')
    p.state.reply = { key: 'short', text: 'This message is still playing.' }
    await nextTick()
  }
  expect(last().op).toBe('speak')
  const playback = last().id
  event('ready')
  event('level')
  await p.hide()
  expect(last()).toMatchObject({ op: 'speak', id: playback })
  await p.hide(false)
  event('end', '', playback)
  expect(last().op).toBe('speak')
  p.voice.end()
})

function iosSource() {
  vi.stubGlobal('ciaobotNative', { platform: 'ios' })
  vi.stubGlobal('ciaoBackgroundPlayback', true)
  vi.stubGlobal('ciaoIOSPlaybackControls', true)
  return { show: vi.fn(), persist: vi.fn(), title: 'Research notes' }
}

test('iOS Listen shares one queue between inline, mini and Lock Screen controls', async ({ onTestFinished }) => {
  const source = iosSource()
  const hidden = vi.spyOn(document, 'hidden', 'get')
  onTestFinished(() => hidden.mockRestore())
  const p = pane('ios-source', true, false, source)
  await p.voice.read('long', 'a'.repeat(4600))
  const { id } = last()
  expect(last()).toMatchObject({ op: 'speak', standalone: true, remaining: [expect.any(String), expect.any(String)] })
  expect(last()).not.toHaveProperty('monitor')
  expect(voiceSource.value?.player).toBeUndefined()
  expect(p.voice.inlinePlayback).toBe(true)
  p.state.active = false
  await nextTick()
  expect(p.voice.inlinePlayback).toBe(false)
  expect(voiceSource.value?.player?.paused).toBe(false)
  p.close()
  const other = pane('ios-other', true, false, source)
  voiceSource.value!.player!.toggle()
  expect(last()).toEqual({ op: 'pause', id })
  hidden.mockReturnValue(true)
  document.dispatchEvent(new Event('visibilitychange'))
  await nextTick()
  event('resumed', '', id)
  expect(voiceSource.value?.player?.paused).toBe(false)
  event('chunk', '', id)
  event('paused', '', id)
  event('stopped', '', 'stale')
  hidden.mockReturnValue(false)
  document.dispatchEvent(new Event('visibilitychange'))
  await nextTick()
  expect(voiceSource.value?.player?.paused).toBe(true)
  voiceSource.value!.player!.toggle()
  expect(last()).toEqual({ op: 'resume', id })
  voiceSource.value!.player!.show()
  expect(source.show).toHaveBeenCalledOnce()
  other.close()
  const back = pane('ios-source', true, false, source)
  expect(back.voice.inlinePlayback).toBe(true)
  expect(voiceSource.value?.player).toBeUndefined()
  expect(post.mock.calls.map(([m]) => m.op)).toEqual(['speak', 'pause', 'resume'])
  back.close()
  hidden.mockReturnValue(true)
  document.dispatchEvent(new Event('visibilitychange'))
  event('stopped', '', id)
  event('end', '', id)
  expect(voiceSource.value).toBeUndefined()
  expect(post).toHaveBeenCalledTimes(3)
})

test.each(['stop', 'end', 'pagehide'])('iOS detached Listen releases its queue on %s', async reason => {
  const source = iosSource()
  const p = pane('ios-away', true, false, source)
  await p.voice.read('message', 'Read this once.')
  const { id } = last()
  p.close()
  if (reason === 'stop') voiceSource.value!.stop()
  else if (reason === 'pagehide') window.dispatchEvent(new Event('pagehide'))
  else event('end', '', id)
  expect(voiceSource.value).toBeUndefined()
  expect(post.mock.calls.map(([m]) => m.op)).toEqual(reason === 'end' ? ['speak'] : ['speak', 'stop'])
  if (reason !== 'end') expect(last().id).toBe(id)
})

test('iOS player capability keeps dictation and conversation tied to their pane', async () => {
  const source = iosSource()
  const p = pane('ios-dictate', true, false, source)
  p.voice.start(true)
  expect(last()).toMatchObject({ op: 'listen', continuous: true })
  expect(voiceSource.value).toBeUndefined()
  p.close()
  expect(post.mock.calls.map(([m]) => m.op)).toEqual(['listen', 'cancel'])
  const turn = pane('ios-turn', true, false, source)
  turn.voice.start()
  event('recording')
  turn.voice.submit()
  event('final', 'Hello')
  turn.state.reply = { key: 'new', text: 'Good morning' }
  await nextTick()
  expect(last().op).toBe('speak')
  expect(last()).not.toHaveProperty('standalone')
  expect(voiceSource.value).toBeUndefined()
  turn.close()
  expect(last().op).toBe('stop')
})

test('iOS queues long Listen audio once and accepts completion while locked', async ({ onTestFinished }) => {
  const p = backgroundPane('locked')
  onTestFinished(p.close)
  await p.voice.read('long', 'a'.repeat(2000) + ' tail')
  expect(last()).toMatchObject({ op: 'speak', remaining: ['tail'] })
  await p.hide()
  event('chunk')
  expect(p.voice.playing).toBe('long')
  event('end')
  await p.hide(false)
  expect(p.voice.playing).toBe('')
  expect(post).toHaveBeenCalledTimes(1)
})

test('iOS keeps Listen highlights aligned across native chunk boundaries', async ({ onTestFinished }) => {
  const highlights = new Map<string, Set<Range>>()
  vi.stubGlobal('CSS', { highlights })
  vi.stubGlobal('Highlight', class extends Set<Range> {
    constructor(...ranges: Range[]) { super(ranges) }
  })
  vi.stubGlobal('ciaoVoicePhrases', true)
  const p = backgroundPane('ios-markers')
  onTestFinished(p.close)
  const body = document.createElement('div')
  body.innerHTML = `<p>${'word '.repeat(390)}</p><p>This sentence belongs to the second part of the answer.</p>`
  await p.voice.read('long', body.textContent!, body)
  const { remaining, remainingPhrases } = last()
  expect(remaining).toEqual([body.lastElementChild!.textContent])
  expect(remainingPhrases).toEqual([remaining])
  event('chunk')
  event('phrase', '0')
  expect(String([...highlights.values()][0].values().next().value)).toBe(remaining[0])
  event('end')
  expect(highlights.size).toBe(0)
  expect(post).toHaveBeenCalledTimes(1)
})

test('iOS appends the saved answer to live speech and waits for Resume after backgrounding', async ({ onTestFinished }) => {
  const p = backgroundPane('background-answer')
  onTestFinished(p.close)
  p.voice.start()
  event('recording')
  p.voice.submit()
  event('final', 'question')
  p.state.streaming = true
  p.state.liveText = 'Here is the first sentence. '
  await nextTick()
  expect(last().op).toBe('speak')
  const id = last().id
  p.state.streaming = false
  p.state.reply = { key: 'answer', text: 'Here is the first sentence. Here is the rest.' }
  await nextTick()
  expect(last()).toEqual({ op: 'appendSpeech', id, remaining: ['Here is the rest.'] })
  await p.hide()
  event('chunk')
  await p.hide(false)
  expect(p.voice.phase).toBe('speaking')
  event('end')
  expect(p.voice.phase).toBe('paused')
  expect(last().op).toBe('appendSpeech')
  p.voice.submit()
  expect(last().op).toBe('listen')
})

test('iOS still stops a hidden read when its chat closes', async ({ onTestFinished }) => {
  const p = backgroundPane('closed-read')
  onTestFinished(p.close)
  await p.voice.read('old', 'Earlier message')
  const id = last().id
  await p.hide()
  p.state.active = false
  await nextTick()
  expect(last()).toEqual({ op: 'stop', id })
})

test('a second manual answer waits until Resume after the first finishes under lock', async ({ onTestFinished }) => {
  const p = backgroundPane('queued-locked')
  onTestFinished(p.close)
  p.voice.start()
  event('recording')
  p.voice.submit()
  event('final', 'question')
  p.state.reply = { key: 'one', text: 'First answer.' }
  await nextTick()
  expect(last().text).toBe('First answer.')
  await p.hide()
  p.state.reply = { key: 'two', text: 'Second answer.' }
  await nextTick()
  event('end')
  await p.hide(false)
  expect(last().text).toBe('First answer.')
  p.voice.submit()
  expect(last()).toMatchObject({ op: 'speak', text: 'Second answer.' })
})

test('a tap can dictate a follow-up after returning mid-answer', async ({ onTestFinished }) => {
  const p = backgroundPane('returned-follow-up')
  onTestFinished(p.close)
  p.voice.start()
  event('recording')
  p.voice.submit()
  event('final', 'question')
  p.state.reply = { key: 'one', text: 'First answer.' }
  await nextTick()
  await p.hide()
  await p.hide(false)
  p.voice.dictateFollowUp()
  expect(last()).toMatchObject({ op: 'listen', manual: true })
})

function batchPane(platform: 'mac' | 'ios') {
  if (platform === 'mac') vi.stubGlobal('__CIAOBOT_DESKTOP__', true)
  else vi.stubGlobal('ciaobotNative', { platform: 'ios' })
  vi.stubGlobal('webkit', { messageHandlers: {
    ciaoVoice: { postMessage: post }, ciaobotDictationModel: { postMessage: vi.fn() },
  } })
  return pane('batch', false)
}

test.each(['mac', 'ios'] as const)('Stop and leave waits for a %s batch draft, even after Send', async platform => {
  const p = batchPane(platform)
  p.voice.start(true, { text: 'ask them now', start: 4, end: 8 })
  const id = last().id
  if (platform === 'ios') p.voice.sendDictation()
  const leave = p.voice.confirmDictationExit()
  pendingConfirm.value!.resolve(true)
  await nextTick()
  expect(last()).toEqual({ op: 'finish', id })
  expect(post.mock.calls.filter(([m]) => m.op === 'finish')).toHaveLength(1)
  p.voice.sendDictation()
  event('final', 'wrong', 'stale')
  expect(draft).not.toHaveBeenCalled()
  event('final', 'Ada', id)
  expect(await leave).toBe(true)
  expect(draft.mock.calls).toEqual([['ask Ada now', 'recover']])
  expect(send).not.toHaveBeenCalled()
  p.close()
})

test.each(['error', 'cancel', 'unmount'])('aborts pending batch navigation on %s', async reason => {
  const p = batchPane('ios')
  p.voice.start(true)
  const id = last().id
  p.voice.updateTranscript('manual')
  const leave = p.voice.confirmDictationExit()
  pendingConfirm.value!.resolve(true)
  await nextTick()
  if (reason === 'error') event('error', 'failed', id)
  else if (reason === 'cancel') p.voice.requestEnd()
  else p.close()
  expect(await leave).toBe(false)
  event('final', 'late', id)
  expect(draft.mock.calls).toEqual([['manual', 'recover']])
  if (reason !== 'unmount') p.close()
})

test.each([
  ['ios', 'fluid', true], ['ios', '', false], ['mac', 'fluid', false],
] as const)('hidden %s only accepts a pending iOS Fluid final as a draft (engine: %s)', async (platform, engine, keep) => {
  const p = batchPane(platform)
  p.voice.start(true)
  const id = last().id
  event('recording', engine)
  p.voice.sendDictation()
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  try {
    document.dispatchEvent(new Event('visibilitychange'))
    await nextTick()
    event('final', 'later', id)
    expect(draft.mock.calls).toEqual(keep ? [['later']] : [])
    expect(send).not.toHaveBeenCalled()
  } finally {
    hidden.mockRestore()
    p.close()
  }
})

test('iOS Stop before the Fluid recording event keeps the background final without restarting capture', async () => {
  const p = batchPane('ios')
  p.voice.start(true)
  const id = last().id
  p.voice.submit()
  expect(last()).toEqual({ op: 'finish', id })
  event('recording', 'fluid', id)
  expect(p.voice.finishing).toBe(true)
  expect(p.voice.inlineRecording).toBe(false)
  expect(p.voice.recordingSince).toBeUndefined()
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  try {
    document.dispatchEvent(new Event('visibilitychange'))
    await nextTick()
    expect(last()).toEqual({ op: 'finish', id })
    event('final', 'later', id)
    event('final', 'duplicate', id)
    expect(draft.mock.calls).toEqual([['later']])
    expect(send).not.toHaveBeenCalled()
  } finally {
    hidden.mockRestore()
    p.close()
  }
})

test('deactivating a hidden iOS pane cancels its pending Fluid final', async () => {
  const p = batchPane('ios')
  p.voice.start(true)
  const id = last().id
  event('recording', 'fluid')
  p.voice.submit()
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  try {
    document.dispatchEvent(new Event('visibilitychange'))
    await nextTick()
    expect(last()).toEqual({ op: 'finish', id })
    p.state.active = false
    await nextTick()
    expect(last()).toEqual({ op: 'cancel', id })
    event('final', 'late', id)
    expect(draft).not.toHaveBeenCalled()
  } finally {
    hidden.mockRestore()
    p.close()
  }
})

test('standalone dictation stays open through long pauses', () => {
  vi.useFakeTimers()
  const p = pane('phone')
  p.voice.start(true)
  event('partial', 'One moment')
  vi.advanceTimersByTime(60000)
  expect(p.voice.phase).toBe('dictating')
  expect(conversation).not.toHaveBeenCalled()
  p.voice.submit()
  expect(last().op).toBe('finish')
  p.close()
})

test('conversation stays awake through thinking and releases on teardown', async () => {
  vi.useFakeTimers()
  const p = pane('awake')
  p.voice.start()
  expect(conversation).toHaveBeenCalledWith({ op: 'conversation', active: true })
  event('recording')
  p.voice.submit()
  event('final', 'One moment')
  p.state.streaming = true
  await nextTick()
  expect(conversation).toHaveBeenCalledTimes(1)
  p.close()
  expect(conversation).toHaveBeenLastCalledWith({ op: 'conversation', active: false })
})

test.each(['', 'It starts soon. '])('settling cleared live text speaks only the unheard tail after "%s"', async prefix => {
  const p = pane('cleared')
  p.voice.start()
  event('recording')
  p.voice.submit()
  event('final', 'What time?')
  p.state.streaming = true
  p.state.liveText = prefix + 'Three o’clock.'
  await nextTick()
  if (prefix) {
    expect(last().text).toBe(prefix.trim())
    event('end')
  }
  p.state.liveText = ''
  await nextTick()
  p.state.streaming = false
  p.state.reply = { key: 'answer', text: prefix + 'Three o’clock.' }
  await nextTick()
  expect(last()).toMatchObject({ op: 'speak', text: 'Three o’clock.' })
  p.voice.end()
  p.close()
})

test('streams finished sentences and hands off to the remaining result without replay', async () => {
  vi.stubGlobal('ciaoVoiceTurns', true)
  const p = pane('sentences')
  p.voice.start()
  event('recording')
  p.voice.submit()
  event('final', 'Check this')
  p.state.streaming = true
  p.state.liveText = 'Dr. Jones spent 3.'
  await nextTick()
  expect(post).toHaveBeenCalledTimes(2)
  p.state.liveText += '50 euros. **Next'
  await nextTick()
  expect(last()).toMatchObject({ op: 'speak', text: 'Dr. Jones spent 3.50 euros.' })
  expect(last()).not.toHaveProperty('monitor')
  p.state.liveText += ' stop** is Rome. One'
  await nextTick()
  expect(post).toHaveBeenCalledTimes(3)
  event('end')
  expect(last().text).toBe('Next stop is Rome.')
  const id = last().id
  p.state.streaming = false
  p.state.reply = { key: 'done', text: 'Dr. Jones spent 3.50 euros.\n\n**Next stop** is Rome. One more thing' }
  await nextTick()
  expect(last().id).toBe(id)
  event('end')
  expect(last().text).toBe('One more thing')
  event('end')
  expect(last().op).toBe('listen')
  p.voice.end()
  p.close()
})

test('starts on a stable sentence even if the next token is delayed', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('ciaoVoiceTurns', true)
  const p = pane('stable')
  p.voice.start()
  event('recording')
  p.voice.submit()
  event('final', 'What time?')
  p.state.streaming = true
  p.state.liveText = 'It starts at noon.'
  await nextTick()
  vi.advanceTimersByTime(350)
  expect(last().text).toBe(p.state.liveText)
  event('end')
  p.state.streaming = false
  p.state.reply = { key: 'done', text: p.state.liveText }
  await nextTick()
  expect(post.mock.calls.map(([m]) => m.op)).toEqual(['listen', 'finish', 'speak', 'listen'])
  p.voice.end()
  p.close()
})

test('waiting between sentences never captures or repeats a committed progress note', async () => {
  vi.useFakeTimers()
  const p = pane('gap')
  p.voice.start()
  event('recording')
  p.voice.submit()
  event('final', 'Find it')
  p.state.streaming = true
  p.state.liveText = 'Checking now. More'
  await nextTick()
  expect(last().text).toBe('Checking now.')
  event('end')
  p.state.update = p.state.liveText.trim()
  p.state.liveText = ''
  await nextTick()
  vi.advanceTimersByTime(30000)
  expect(post).toHaveBeenCalledTimes(3)
  p.state.liveText = 'Found it! More'
  await nextTick()
  expect(last().text).toBe('Found it!')
  p.state.streaming = false
  p.state.reply = { key: 'done', text: 'Checking now. More\n\nFound it! More details.' }
  await nextTick()
  event('end')
  expect(last().text).toBe('More details.')
  p.voice.end()
  p.close()
})

test('skipping during generation suppresses the rest, including the settled answer', async () => {
  vi.stubGlobal('ciaoVoiceTurns', true)
  const p = pane('skip-stream')
  p.voice.start()
  event('recording')
  p.voice.submit()
  event('final', 'Explain')
  p.state.streaming = true
  p.state.liveText = 'First. Second'
  await nextTick()
  p.voice.interrupt()
  expect(last().op).toBe('stop')
  p.state.liveText += '. Third.'
  await nextTick()
  p.state.streaming = false
  p.state.reply = { key: 'done', text: p.state.liveText }
  await nextTick()
  expect(post.mock.calls.filter(([m]) => m.op === 'speak')).toHaveLength(1)
  expect(last().op).toBe('listen')
  p.voice.end()
  p.close()
})

test('dictates a queued draft while the agent is working without starting voice mode', () => {
  const p = pane('queued-draft')
  p.state.streaming = true
  p.voice.start(true)
  expect(last().op).toBe('listen')
  p.voice.submit()
  event('final', 'Add this')
  expect(draft).toHaveBeenCalledWith('Add this')
  expect(send).not.toHaveBeenCalled()
  p.close()
})

test('an empty failed follow-up restores the conversation hold while waiting', async () => {
  const p = pane('follow-up-error')
  p.voice.start()
  event('recording')
  p.voice.submit()
  event('final', 'First')
  p.state.streaming = true
  await nextTick()
  p.voice.dictateFollowUp()
  conversation.mockClear()
  event('error', 'No speech')
  expect(p.voice.phase).toBe('thinking')
  expect(conversation).toHaveBeenCalledWith({ op: 'conversation', active: true })
  p.voice.end()
  p.close()
})

test('a manual follow-up queues its words once after the current turn', async () => {
  const p = pane('follow-up')
  p.voice.start()
  event('recording')
  p.voice.submit()
  event('final', 'First')
  p.state.streaming = true
  await nextTick()
  p.voice.dictateFollowUp()
  expect(last()).toMatchObject({ op: 'listen', manual: true })
  event('recording')
  p.voice.submit()
  event('final', 'Second one')
  expect(send.mock.calls).toEqual([['First'], ['Second one']])
  expect(p.voice.phase).toBe('thinking')
  p.voice.end()
  p.close()
})

test('repeat follow-ups queue once each', async () => {
  const p = pane('many')
  p.voice.start()
  event('recording')
  p.voice.submit()
  event('final', 'First')
  p.state.streaming = true
  await nextTick()
  for (const text of ['Second', 'Third']) {
    p.voice.dictateFollowUp()
    expect(last()).toMatchObject({ op: 'listen', manual: true })
    event('recording')
    p.voice.submit()
    const id = last().id
    event('final', text)
    event('final', 'duplicate', id)
    expect(p.voice.phase).toBe('thinking')
  }
  expect(send.mock.calls).toEqual([['First'], ['Second'], ['Third']])
  expect(post.mock.calls.filter(([m]) => m.op === 'listen')).toHaveLength(3)
  p.voice.end()
  p.close()
})

test('a committed update speaks immediately and hands off to the final without recording between them', async () => {
  vi.stubGlobal('ciaoVoiceTurns', true)
  const p = pane('slow')
  p.voice.start()
  event('recording')
  p.voice.submit()
  event('final', 'Check the calendar')
  p.state.streaming = true
  p.state.update = 'I’m checking the calendar.'
  await nextTick()
  expect(last()).toMatchObject({ op: 'speak', text: p.state.update })
  expect(last()).not.toHaveProperty('monitor')
  expect(p.voice.phase).toBe('speaking')
  const cue = last().id
  event('ready')
  expect(p.voice.caption).toBe(p.state.update)
  p.state.streaming = false
  p.state.reply = { key: 'answer', text: 'You are free at three.' }
  await nextTick()
  event('end', '', cue)
  expect(post.mock.calls.map(([m]) => m.op)).toEqual(['listen', 'finish', 'speak', 'speak'])
  expect(last()).toMatchObject({ text: p.state.reply.text })
  expect(last()).not.toHaveProperty('monitor')
  event('end')
  expect(last().op).toBe('listen')
  p.voice.end()
  p.close()
})

test('rapid committed updates queue behind the current speech before the final', async ({ onTestFinished }) => {
  const p = backgroundPane('rapid-updates')
  onTestFinished(p.close)
  p.voice.start()
  event('recording')
  p.voice.submit()
  event('final', 'Check this.')
  p.state.streaming = true
  for (const text of ['Checking now.', 'I found it.', 'Testing the fix.']) {
    p.state.update = text
    await nextTick()
  }
  p.state.streaming = false
  p.state.reply = { key: 'final', text: 'It passed.' }
  await nextTick()
  const speech = post.mock.calls.flatMap(([m]) => m.op === 'speak' ? [m.text] : m.remaining ?? [])
  expect(speech).toEqual(['Checking now.', 'I found it.', 'Testing the fix.', 'It passed.'])
  p.voice.end()
})

test('two visible updates and the final are read once, including the full multi-sentence update', async ({ onTestFinished }) => {
  const p = backgroundPane('automatic-updates')
  onTestFinished(p.close)
  p.voice.start()
  event('recording')
  p.voice.submit()
  event('final', 'Check the audio.')
  const first = 'I found the cause. I will check how long replies play.'
  const second = 'The phone can keep playing. I am testing the microphone now.'
  p.state.streaming = true
  p.state.liveText = first + ' '
  await nextTick()
  expect(last().text).toBe(first)
  p.state.liveText = ''
  p.state.update = first
  await nextTick()
  event('end')
  p.state.update = second
  await nextTick()
  expect(last().text).toBe(second)
  event('end')
  p.state.streaming = false
  p.state.reply = { key: 'final', text: `${first}\n\n${second}\n\nIt passed.` }
  await nextTick()
  expect(post.mock.calls.filter(([m]) => m.op === 'speak').map(([m]) => m.text)).toEqual([first, second, 'It passed.'])
  p.voice.end()
})

test('a quiet wait stays silent until the agent writes something, cancelled on leave or muted output', async () => {
  vi.useFakeTimers()
  const p = pane('waiting')
  p.voice.start()
  event('recording')
  p.voice.submit()
  event('final', 'Long request')
  p.state.streaming = true
  await nextTick()
  vi.advanceTimersByTime(60000)
  expect(post.mock.calls.map(([message]) => message.op)).toEqual(['listen', 'finish'])
  p.state.update = 'I found three options.'
  await nextTick()
  expect(last().text).toBe(p.state.update)
  p.voice.toggleSound()
  expect(last().op).toBe('stop')
  p.state.update = 'One more update.'
  await nextTick()
  vi.advanceTimersByTime(30000)
  expect(last().op).toBe('stop')
  p.voice.toggleSound()
  p.voice.end()
  p.close()
})

test('browser speech synthesis does not expose native-only Listen', () => {
  vi.stubGlobal('speechSynthesis', { speak: vi.fn() })
  const p = pane('browser', false)
  expect(p.voice.canRead).toBe(false)
  p.close()
})

test('a draft allows dictating but blocks automatic voice submissions', () => {
  const p = pane('draft')
  p.state.hasDraft = true
  p.voice.start()
  expect(p.voice.open).toBe(false)
  p.voice.start(true)
  p.voice.submit()
  event('final', 'a phrase')
  expect(draft).toHaveBeenCalledWith('a phrase')
  expect(send).not.toHaveBeenCalled()
  p.close()
})

test('a turn starting and ending during dictation preserves the active draft capture', async () => {
  const p = pane('incoming')
  p.state.hasDraft = true
  p.voice.start(true)
  const id = last().id
  p.state.streaming = true
  await nextTick()
  event('partial', 'more', id)
  expect(p.voice.caption).toBe('')
  p.state.streaming = false
  await nextTick()
  p.voice.submit()
  event('final', 'more detail', id)
  expect(draft).toHaveBeenCalledWith('more detail')
  expect(send).not.toHaveBeenCalled()
  p.close()
})

test('muting while waiting suppresses automatic capture', async () => {
  const p = pane('muted')
  p.voice.start()
  event('recording')
  p.voice.submit()
  event('final', 'Hello')
  p.voice.mute()
  p.state.reply = { key: 'next', text: 'Hello again' }
  await nextTick()
  expect(last().op).toBe('speak')
  expect(last()).not.toHaveProperty('monitor')
  event('end')
  expect(p.voice.phase).toBe('paused')
  p.voice.end()
  p.close()
})

test('cancel drops hidden speech and keeps user edits', () => {
  const p = pane('discard')
  p.voice.start(true)
  event('partial', 'Keep me')
  p.voice.updateTranscript('Typed')
  p.voice.requestEnd()
  expect(p.voice.open).toBe(false)
  expect(draft.mock.calls).toEqual([['Typed', 'recover']])
  p.close()
})

test('Cancel disarms Send before a late final', async () => {
  const p = pane('cancel-send')
  p.voice.start(true)
  event('partial', 'Wait')
  p.voice.sendDictation()
  const id = last().id
  const cancel = p.voice.requestEnd()
  event('final', 'Wait a moment', id)
  expect(pendingConfirm.value).toBeNull()
  await cancel
  expect(draft).not.toHaveBeenCalled()
  expect(send).not.toHaveBeenCalled()
  p.close()
})

test.each([false, true])('iOS Apple timeout cancels pending Send and preserves the selection (edited: %s)', edited => {
  vi.stubGlobal('ciaobotNative', { platform: 'ios' })
  const p = pane('apple-timeout')
  const text = 'Keep this wording'
  p.state.hasDraft = true
  p.voice.start(true, { text, start: 5, end: 9 })
  const id = last().id
  event('recording', '', id)
  if (edited) p.voice.updateTranscript(text + ' please')
  p.voice.sendDictation()
  expect(last()).toEqual({ op: 'finish', id })
  event('error', 'Dictation timed out.', id)
  event('final', 'late replacement', id)
  expect(p.voice.open).toBe(false)
  expect(p.voice.inlineFinal).toBe(false)
  expect(p.voice.error).toBe('Dictation timed out.')
  expect(draft.mock.calls).toEqual(edited ? [[text + ' please', 'recover']] : [])
  expect(send).not.toHaveBeenCalled()
  p.close()
})

// Android has no live words. An error carries the phrases it finished.
function stopped(words: string, id = last().id) {
  window.dispatchEvent(new CustomEvent('ciao-voice', { detail: { id, type: 'error', text: 'Recognizer stopped', words } }))
}

test.each(['recording', 'stop', 'send'])('Android dictation that stops early keeps its words as an unsent draft: %s', stage => {
  const p = pane('android-stopped')
  p.voice.start(true, { text: 'For Sam:', start: 8, end: 8 })
  const id = last().id
  event('recording')
  if (stage === 'stop') p.voice.submit()
  if (stage === 'send') p.voice.sendDictation()
  stopped('book the train', id)
  stopped('book the train', id)
  expect(draft.mock.calls).toEqual([['For Sam: book the train', 'recover']])
  expect(send).not.toHaveBeenCalled()
  expect(p.voice.open).toBe(false)
  expect(p.voice.error).toBe('Recognizer stopped')
  p.close()
})

test.each([false, true])('an Android voice turn that stops early is not sent (after Send: %s)', sent => {
  const p = pane('android-turn')
  p.voice.start()
  event('recording')
  if (sent) p.voice.submit()
  stopped('book the train')
  expect(send).not.toHaveBeenCalled()
  expect(draft.mock.calls).toEqual([['book the train', 'recover']])
  expect(p.voice.open).toBe(false)
  expect(p.voice.error).toBe('Recognizer stopped')
  p.close()
})

test.each([true, false])('words that arrive after Android hides the page are kept once (dictation: %s)', async dictation => {
  const p = pane('android-hidden')
  p.voice.start(dictation)
  const id = last().id
  event('recording')
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  document.dispatchEvent(new Event('visibilitychange'))
  await nextTick()
  expect(draft).not.toHaveBeenCalled()
  stopped('book the train', id)
  stopped('book the train', id)
  expect(draft.mock.calls).toEqual([['book the train', 'recover']])
  expect(send).not.toHaveBeenCalled()
  hidden.mockRestore()
  p.close()
})

test('an explicit cancel discards words that arrive late', () => {
  const p = pane('android-cancel')
  p.voice.start(true)
  const id = last().id
  event('recording')
  p.voice.end()
  expect(post).toHaveBeenCalledWith({ op: 'cancel', id })
  stopped('book the train', id)
  expect(draft).not.toHaveBeenCalled()
  expect(p.voice.error).toBe('')
  p.close()
})

test('a failed finish drops partial words without sending', () => {
  const p = pane('failed-finish')
  p.voice.start(true)
  event('partial', 'Save this')
  p.voice.sendDictation()
  event('error', 'Recording stopped')
  expect(draft).not.toHaveBeenCalled()
  expect(p.voice.open).toBe(false)
  expect(send).not.toHaveBeenCalled()
  p.close()
})

test('losing focus drops the partial and cancels a pending direct send', async () => {
  const p = pane('partial')
  p.voice.start(true)
  const id = last().id
  event('partial', 'Keep me')
  p.voice.sendDictation()
  p.state.active = false
  await nextTick()
  event('final', 'Too late', id)
  p.close()
  expect(draft).not.toHaveBeenCalled()
  expect(send).not.toHaveBeenCalled()
})

test('dictation edits only; late recognition cannot send after closing', () => {
  const p = pane('dictate')
  p.voice.start(true)
  p.voice.submit()
  event('final', 'Take notes')
  expect(draft).toHaveBeenCalledWith('Take notes')
  p.voice.start()
  const id = last().id
  p.close()
  event('final', 'Ignore me', id)
  expect(send).not.toHaveBeenCalled()
})

test('a remounted chat pauses the open session, and End forgets it', async () => {
  const p = pane('resume')
  p.voice.start()
  expect(last().op).toBe('listen')
  event('recording')
  p.voice.submit()
  event('final', 'Dinner?')
  expect(send).toHaveBeenCalledWith('Dinner?')
  p.close()
  const q = pane('resume')
  q.state.reply = { key: 'new', text: '**Rice** and beans.' }
  await nextTick()
  expect(q.voice.open).toBe(true)
  expect(q.voice.phase).toBe('paused')
  expect(post.mock.calls.some(([m]) => m.op === 'speak')).toBe(false)
  q.voice.submit()
  expect(last()).toMatchObject({ op: 'listen', manual: true })
  q.voice.end()
  expect(last().op).toBe('end')
  q.close()
  post.mockClear()
  const r = pane('resume')
  expect(post).not.toHaveBeenCalled()
  r.close()
})

test('uncovering a window after the first answer waits for a new gesture before capturing', async () => {
  const p = pane('covered')
  p.voice.start()
  event('final', 'Hello')
  p.state.reply = { key: 'first', text: 'Hi there' }
  await nextTick()
  event('end')
  expect(last().op).toBe('listen')
  const hidden = vi.spyOn(document, 'hidden', 'get')
  for (const value of [true, false]) {
    hidden.mockReturnValue(value)
    document.dispatchEvent(new Event('visibilitychange'))
    await nextTick()
  }
  hidden.mockRestore()
  expect(last().op).toBe('cancel')
  expect(p.voice.phase).toBe('paused')
  p.voice.submit()
  expect(last().op).toBe('listen')
  p.voice.end()
  p.close()
})

test('progress yields to the current caption on ready or Apple fallback without stopping playback', async () => {
  const p = pane('download')
  p.voice.start()
  event('recording')
  p.voice.submit()
  event('final', 'Ask')
  p.state.reply = { key: 'r', text: '**Hello**' }
  await nextTick()
  event('loading', 'Downloading 25%')
  event('loading', 'Downloading 50%')
  expect(p.voice.caption).toBe('Downloading 50%')
  expect(p.voice.phase).toBe('speaking')
  event('ready')
  expect(p.voice.caption).toBe('Hello')
  event('loading', 'Generating…')
  event('fallback', 'Using Apple instead')
  expect(p.voice.error).toBe('Using Apple instead')
  expect(p.voice.caption).toBe('Hello')
  // Automatic narration belongs to Skip, not the message's Listen button.
  expect(p.voice.playing).toBe('')
  p.voice.read('r', 'Hello')
  expect(last().op).toBe('speak')
  expect(last()).not.toHaveProperty('monitor')
  expect(p.voice.playing).toBe('r')
  p.voice.end()
  p.close()
})

test.each(['apple', 'android'] as const)('standalone Listen uses saved %s output and can stop while loading', async output => {
  const p = pane('settings')
  p.voice.output = output
  await nextTick()
  p.close()
  const q = pane('saved')
  q.voice.read('a', 'Hello')
  expect(last()).toMatchObject({ op: 'speak', output })
  q.voice.output = 'phonon'
  await nextTick()
  q.voice.read('b', 'Bye')
  expect(last().output).toBe('phonon')
  event('loading', 'Downloading…')
  expect(q.voice.progress).toBe('Downloading…')
  q.voice.read('b', 'Bye')
  expect(last().op).toBe('stop')
  expect(q.voice.progress).toBe('')
  q.close()
})

test('Listen previews and seeks between passages of one paragraph, including backwards', async ({ onTestFinished }) => {
  const highlights = new Map<string, Set<Range>>()
  vi.stubGlobal('CSS', { highlights })
  vi.stubGlobal('Highlight', class extends Set<Range> {
    constructor(...ranges: Range[]) { super(ranges) }
  })
  vi.stubGlobal('ciaoVoicePhrases', true)
  vi.stubGlobal('ciaoVoicePause', true)
  const p = pane('seek')
  const body = document.createElement('div')
  const first = 'First ' + 'word '.repeat(58) + 'ends.'
  body.innerHTML = `<p>${first} <strong>Another</strong> sentence here.</p><p><a>Last.</a></p>`
  document.body.append(body)
  onTestFinished(() => { p.close(); body.remove() })
  const paragraph = body.querySelector('p')!
  const second = body.querySelector('strong')!
  const mark = (name = 'ciao-listen') => [...(highlights.get(name) ?? [])][0]
  const pointer = (el: Element, type: string, x: number) =>
    el.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX: x, clientY: 5 }))
  await p.voice.read('reply', body.textContent!, body)
  const original = last().id
  event('phrase', '0')
  const firstRange = mark()!
  event('phrase', '1')
  const secondRange = mark()!
  for (const [i, range] of [firstRange, secondRange].entries())
    range.getClientRects = () => [new DOMRect(i * 100, 0, 100, 10)] as unknown as DOMRectList
  event('phrase', '0')
  pointer(second, 'mousemove', 120)
  expect(mark('ciao-listen-preview')).toBe(secondRange)
  expect(mark()).toBe(firstRange)
  pointer(body, 'mouseleave', 120)
  expect(mark('ciao-listen-preview')).toBeUndefined()
  pointer(body.querySelector('a')!, 'click', 120)
  const selection = document.getSelection()!
  selection.selectAllChildren(second)
  pointer(second, 'click', 120)
  selection.removeAllRanges()
  expect(last().id).toBe(original)
  p.voice.toggleReading()
  pointer(second, 'click', 120)
  expect(last()).toMatchObject({ op: 'speak', phrases: ['Another sentence here.', 'Last.'] })
  expect(p.voice.readingPaused).toBe(false)
  event('phrase', '0')
  event('end', '', original)
  expect(mark()).toBe(secondRange)
  pointer(paragraph, 'click', 20)
  expect(last().phrases).toEqual([first, 'Another sentence here.', 'Last.'])
  event('phrase', '0')
  expect(mark()).toBe(firstRange)
  pointer(second, 'mousemove', 120)
  event('end')
  pointer(second, 'mousemove', 120)
  expect(highlights.size).toBe(0)
  expect(body.classList.contains('listen-target')).toBe(false)
})

test('Listen keeps prose together and marks the correct repeated table cell', async ({ onTestFinished }) => {
  const highlights = new Map<string, Set<Range>>()
  vi.stubGlobal('CSS', { highlights })
  vi.stubGlobal('Highlight', class extends Set<Range> {
    constructor(...ranges: Range[]) { super(ranges) }
  })
  vi.stubGlobal('ciaoVoicePhrases', true)
  vi.stubGlobal('ciaoVoicePause', true)
  const p = pane('table')
  onTestFinished(p.close)
  const body = document.createElement('div')
  const sentence = 'The agent should consider whether the work has a useful future continuation before concluding a substantive conversation.'
  body.innerHTML = `<p>${sentence}</p><table><tr><th>What happened</th><th>Action</th></tr>
    <tr><td><strong>Sent</strong></td><td>Check tomorrow</td></tr><tr><td>Sent</td><td>Check tomorrow</td></tr></table>`
  await p.voice.read('table', `${sentence}\n\n| What happened | Action |\n|---|---|\n| **Sent** | Check tomorrow |\n| Sent | Check tomorrow |`, body)
  const { phrases, text } = last()
  expect.soft(phrases[0]).toBe(sentence)
  expect.soft(text).not.toContain('|')
  event('phrase', '0')
  p.voice.toggleReading()
  event('phrase', '6')
  expect([...(highlights.get('ciao-listen') ?? [])][0]?.toString()).toBe(sentence)
  p.voice.toggleReading()
  expect([...(highlights.get('ciao-listen') ?? [])][0]?.startContainer.parentElement).toBe(body.querySelector('tr:last-child td:last-child'))
  event('end')
})

async function manualTurn(key: string, turns = true) {
  vi.stubGlobal('ciaoManualVoice', true)
  vi.stubGlobal('ciaoVoiceTurns', turns)
  const p = pane(key)
  p.voice.start()
  event('recording')
  p.voice.submit()
  event('final', 'Which offer?')
  p.state.streaming = true
  await nextTick()
  return p
}

test('the last sentence is read to its end when the turn finishes while it plays', async ({ onTestFinished }) => {
  vi.useFakeTimers()
  const p = await manualTurn('last-sentence')
  onTestFinished(p.close)
  p.state.liveText = 'Take the Bianchi offer.'
  await nextTick()
  vi.advanceTimersByTime(300)
  expect(last()).toMatchObject({ op: 'speak', text: 'Take the Bianchi offer.' })
  const calls = post.mock.calls.length
  Object.assign(p.state, { streaming: false, liveText: '', reply: { key: 'new', text: 'Take the Bianchi offer.' } })
  await nextTick()
  await nextTick()
  expect(post).toHaveBeenCalledTimes(calls)
  expect(p.voice.phase).toBe('speaking')
  event('end')
  expect(last()).toMatchObject({ op: 'listen', manual: true })
})

test('voice mode marks the answer it reads, from the sentence already playing', async ({ onTestFinished }) => {
  const highlights = new Map<string, Set<Range>>()
  vi.stubGlobal('CSS', { highlights })
  vi.stubGlobal('Highlight', class extends Set<Range> {
    constructor(...ranges: Range[]) { super(ranges) }
  })
  vi.stubGlobal('ciaoVoicePhrases', true)
  const p = await manualTurn('marked')
  onTestFinished(p.close)
  await vi.dynamicImportSettled()
  const marked = () => [...(highlights.get('ciao-listen') ?? [])][0]?.toString()
  const rendered = () => {
    const body = document.createElement('div')
    body.innerHTML = '<p>Take the <strong>Bianchi</strong> offer.</p><p>It starts in January. Rossi starts in March.</p>'
    document.body.replaceChildren(body)
    return body
  }
  let body = rendered()
  Object.assign(p.state, { replyBody: (key: string) => key === 'new' ? body : null })
  p.state.liveText = 'Take the **Bianchi** offer. '
  await nextTick()
  expect(last()).not.toHaveProperty('phrases')
  expect(marked()).toBeUndefined()
  const text = 'Take the **Bianchi** offer.\n\nIt starts in January. Rossi starts in March.'
  Object.assign(p.state, { streaming: false, liveText: '', reply: { key: 'new', text } })
  await nextTick()
  expect(marked()).toBe('Take the Bianchi offer.')
  body = rendered()
  p.state.reply = { key: 'new', text }
  await nextTick()
  expect(marked()).toBe('Take the Bianchi offer.')
  event('end')
  expect(last()).toMatchObject({ op: 'speak', phrases: ['It starts in January. Rossi starts in March.'] })
  expect(last()).not.toHaveProperty('monitor')
  event('phrase', '0')
  expect(marked()).toBe('It starts in January. Rossi starts in March.')
  event('end')
  expect(marked()).toBeUndefined()
  expect(last().op).toBe('listen')
})

test('Listen tracks playback markers across inline markup, repeats and stale requests', async ({ onTestFinished }) => {
  const highlights = new Map<string, Set<Range>>()
  vi.stubGlobal('CSS', { highlights })
  vi.stubGlobal('Highlight', class extends Set<Range> {
    constructor(...ranges: Range[]) { super(ranges) }
  })
  const p = pane('markers')
  onTestFinished(p.close)
  const body = document.createElement('div')
  body.innerHTML = '<p>Take <strong>the train</strong>. Take the train.</p><p>Walk home.</p>'
  p.voice.read('old', 'Take the train.', body)
  expect(last()).not.toHaveProperty('phrases')
  event('end')
  vi.stubGlobal('ciaoVoicePhrases', true)
  const range = () => [...(highlights.get('ciao-listen') ?? [])][0]
  await p.voice.read('r', 'Take **the train**. Take the train.\n\nWalk home.', body)
  const { id, text, phrases } = last()
  expect(phrases).toEqual(['Take the train. Take the train.', 'Walk home.'])
  expect(phrases.join(' ')).toBe(text)
  event('ready')
  expect(range()).toBeUndefined()
  event('phrase', '0')
  expect(range().toString()).toBe('Take the train. Take the train.')
  event('phrase', '1')
  expect(range().startContainer).toBe(body.lastChild!.firstChild)
  event('end')
  expect(range()).toBeUndefined()
  body.innerHTML = '<p>Walk home.</p>'
  await p.voice.read('b', 'Walk home.', body)
  event('phrase', '0', id)
  expect(range()).toBeUndefined()
  event('phrase', '0')
  expect(range().toString()).toBe('Walk home.')
  p.voice.read('b', 'Walk home.', body)
  expect(highlights.size).toBe(0)
  const pending = p.voice.read('r', 'Walk home.', body)
  p.voice.end()
  await pending
  expect(last().op).toBe('end')
})

test('one-off Listen never enables the microphone and can be stopped', () => {
  const p = pane('single')
  p.voice.read('a', 'Hello')
  expect(last().op).toBe('speak')
  expect(last()).not.toHaveProperty('monitor')
  event('interrupt', 'noise')
  expect(p.voice.playing).toBe('a')
  event('end')
  expect(p.voice.playing).toBe('')
  p.voice.read('a', 'Hello')
  p.voice.read('a', 'Hello')
  expect(post.mock.calls.map(([m]) => m.op)).toEqual(['speak', 'speak', 'stop'])
  p.close()
})

test('a pending approval cancels capture and cannot be answered by speech', async () => {
  const p = pane('approval')
  p.voice.start()
  const id = last().id
  p.state.blocked = true
  await nextTick()
  event('final', 'Yes', id)
  expect(send).not.toHaveBeenCalled()
  expect(last().op).toBe('cancel')
  p.close()
})

test('a failed turn cannot reopen the mic without an answer', async () => {
  const p = pane('failed')
  p.voice.start()
  event('recording')
  p.voice.submit()
  event('final', 'Hello')
  p.state.streaming = true
  await nextTick()
  p.state.streaming = false
  await nextTick()
  expect(p.voice.phase).toBe('error')
  p.voice.end()
  p.close()
})

test('a delayed send can be left without losing its pending bubble or starting recording', () => {
  const p = pane('queued')
  p.voice.start()
  event('recording')
  p.voice.submit()
  event('final', 'Hello')
  p.voice.end()
  expect(p.voice.open).toBe(false)
  expect(send).toHaveBeenCalledTimes(1)
  p.close()
})

test('non-secure LAN origins still allocate distinct capture IDs', () => {
  vi.stubGlobal('crypto', {})
  const p = pane('lan')
  p.voice.start()
  const id = last().id
  p.voice.end()
  p.voice.start()
  expect(last().id).not.toBe(id)
  p.voice.end()
  p.close()
})

test('a chat armed by Home opens in voice mode once ready, without replaying its last reply', async () => {
  armVoiceMode('armed')
  const p = pane('armed')
  await nextTick()
  expect(p.voice.open).toBe(true)
  expect(last()).toEqual({ op: 'listen', language: 'auto', manual: true, id: expect.any(String) })
  p.voice.end()
  p.close()
  post.mockClear()
  // The arm is claimed once: reopening the chat stays quiet.
  const again = pane('armed')
  await nextTick()
  expect(again.voice.open).toBe(false)
  expect(post).not.toHaveBeenCalled()
  again.close()
})

test('an already mounted chat claims an arm once its history has loaded', async () => {
  const p = pane('late')
  p.state.loading = true
  await nextTick()
  armVoiceMode('other')
  armVoiceMode('late')
  await nextTick()
  expect(p.voice.open).toBe(false)
  p.state.loading = false
  await nextTick()
  expect(p.voice.open).toBe(true)
  expect(last().op).toBe('listen')
  p.voice.end()
  p.close()
  expect(takeArmedVoice('other')).toBe(true)
})

test('an expired arm never opens the microphone', async () => {
  armVoiceMode('stale', Date.now() - 61_000)
  const p = pane('stale')
  await nextTick()
  expect(p.voice.open).toBe(false)
  expect(post).not.toHaveBeenCalled()
  p.close()
})

test('the native voice start event arms the named chat only', () => {
  const stop = listenForVoiceHandoff()
  window.dispatchEvent(new CustomEvent(VOICE_START_EVENT, { detail: { chatId: 42 } }))
  window.dispatchEvent(new CustomEvent(VOICE_START_EVENT, { detail: { chatId: 'from-panel' } }))
  stop()
  window.dispatchEvent(new CustomEvent(VOICE_START_EVENT, { detail: { chatId: 'after-stop' } }))
  expect(takeArmedVoice('from-panel')).toBe(true)
  expect(takeArmedVoice('42')).toBe(false)
  expect(takeArmedVoice('after-stop')).toBe(false)
})

test('a composer without a chat replaces voice mode for Ctrl+Alt+V', () => {
  vi.stubGlobal('webkit', { messageHandlers: { ciaoVoice: { postMessage: post } } })
  const start = vi.fn()
  const state = reactive({ active: true, blocked: false, hasDraft: false, loading: false, streaming: false })
  let voice!: ReturnType<typeof useChatVoice>
  const wrapper = mount(defineComponent({ setup() {
    voice = useChatVoice('composer', state, send, draft, start)
    return () => h('div')
  } }))
  window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyV', ctrlKey: true, altKey: true }))
  expect(start).toHaveBeenCalledTimes(1)
  expect(voice.open).toBe(false)
  expect(post).not.toHaveBeenCalled()
  wrapper.unmount()
})
