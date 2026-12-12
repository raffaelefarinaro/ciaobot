// @vitest-environment jsdom
import { afterEach, expect, test, vi } from 'vitest'
import { defineComponent, h, nextTick, reactive } from 'vue'
import { mount } from '@vue/test-utils'
import { useChatVoice } from './useChatVoice'

const post = vi.fn()
const send = vi.fn(() => true)
const draft = vi.fn()
function pane(key: string) {
  vi.stubGlobal('webkit', { messageHandlers: { ciaoVoice: { postMessage: post } } })
  const state = reactive({ active: true, blocked: false, loading: false, streaming: false,
    reply: { key: 'old', text: 'Old reply' } })
  let voice!: ReturnType<typeof useChatVoice>
  const wrapper = mount(defineComponent({ setup() {
    voice = useChatVoice(key, state, send, draft, vi.fn())
    return () => h('div')
  } }))
  return { voice, state, close: () => wrapper.unmount() }
}
function last() { return post.mock.calls.at(-1)![0] }
function event(type: string, text = '', id = last().id) {
  window.dispatchEvent(new CustomEvent('ciao-voice', { detail: { id, type, text } }))
}
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks() })

test('dictation edits only; late recognition cannot send after closing', () => {
  const p = pane('dictate')
  p.voice.start(true)
  event('final', 'Take notes')
  expect(draft).toHaveBeenCalledWith('Take notes')
  p.voice.start()
  const id = last().id
  p.close()
  event('final', 'Ignore me', id)
  expect(send).not.toHaveBeenCalled()
})

test('reopens to the new settled reply, resumes once, and End forgets the session', async () => {
  const p = pane('resume')
  p.voice.start()
  expect(last().op).toBe('listen')
  event('final', 'Dinner?')
  expect(send).toHaveBeenCalledWith('Dinner?')
  p.close()
  const q = pane('resume')
  q.state.reply = { key: 'new', text: '**Rice** and beans.' }
  await nextTick()
  expect(last()).toMatchObject({ op: 'speak', text: 'Rice and beans.' })
  event('end')
  expect(last().op).toBe('listen')
  q.state.active = false
  await nextTick()
  expect(last().op).toBe('cancel')
  q.state.active = true
  await nextTick()
  expect(last().op).toBe('listen')
  q.voice.end()
  expect(last().op).toBe('end')
  q.close()
  post.mockClear()
  const r = pane('resume')
  expect(post).not.toHaveBeenCalled()
  r.close()
})

test('one-off Listen never enables the microphone and can be stopped', () => {
  const p = pane('single')
  p.voice.read('a', 'Hello')
  expect(last().op).toBe('speak')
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
  event('final', 'Hello')
  p.voice.interrupt()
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
