// @vitest-environment jsdom
import { afterEach, expect, test, vi } from 'vitest'
import { defineComponent, h, nextTick, reactive } from 'vue'
import { flushPromises, mount } from '@vue/test-utils'
import { useChatVoice } from './useChatVoice'
import { pendingConfirm } from '../lib/confirm'

const post = vi.fn()
const send = vi.fn(() => true)
const draft = vi.fn()
function pane(key: string, native = true) {
  if (native) vi.stubGlobal('webkit', { messageHandlers: { ciaoVoice: { postMessage: post } } })
  const state = reactive({ active: true, blocked: false, hasDraft: false, loading: false, streaming: false, update: '',
    project: { workspace: 'work', project_id: 'p', name: 'CiaoBot' },
    liveText: '', reply: { key: 'old', text: 'Old reply' } })
  let voice!: ReturnType<typeof useChatVoice>
  const wrapper = mount(defineComponent({ setup() {
    voice = useChatVoice(key, state, send, draft)
    return () => h('div')
  } }))
  return { voice, state, close: () => wrapper.unmount() }
}
function last() { return post.mock.calls.at(-1)![0] }
function event(type: string, text = '', id = last().id) {
  window.dispatchEvent(new CustomEvent('ciao-voice', { detail: { id, type, text } }))
}
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.clearAllMocks(); localStorage.clear() })

test('only a native client with the model installed sends a recognizer selection', async () => {
  vi.stubGlobal('ciaoFluidSpeechPro', true)
  const p = pane('fluid')
  p.voice.start(true)
  const id = last().id
  expect(last()).toEqual({ op: 'listen', recognizer: 'fluid', language: 'auto', id })
  event('partial', 'In progress')
  p.voice.recognizer = 'apple'
  await nextTick()
  expect(last().id).toBe(id)
  event('final', 'Finished', id)
  expect(draft).toHaveBeenCalledWith('Finished')
  p.voice.start()
  expect(last()).toMatchObject({ op: 'listen', recognizer: 'apple' })
  p.voice.end()
  p.close()
  vi.stubGlobal('ciaoFluidSpeechPro', false)
  const old = pane('old')
  old.voice.start(true)
  expect(last()).not.toHaveProperty('recognizer')
  old.close()
})

test('Fluid sends project-local corrections only to a capable listen request', async () => {
  vi.stubGlobal('ciaoFluidSpeechPro', true)
  vi.stubGlobal('ciaoVoiceTextProcessing', true)
  const p = pane('aliases')
  p.voice.aliases = ' Chow bot = CiaoBot\nsee eye = CI'
  await nextTick()
  p.close()
  const q = pane('another-chat')
  q.voice.start(true)
  expect(last()).toMatchObject({ aliases: { 'Chow bot': 'CiaoBot', 'see eye': 'CI' } })
  q.state.project.workspace = 'other'
  q.voice.start(true)
  expect(last().aliases).toEqual({ CiaoBot: 'CiaoBot' })
  q.state.project = { workspace: 'work', project_id: 'different', name: 'Other' }
  q.voice.start(true)
  expect(last().aliases).toEqual({ Other: 'Other' })
  q.voice.recognizer = 'apple'
  q.voice.start(true)
  expect(last()).toEqual({ op: 'listen', recognizer: 'apple', language: 'auto', id: expect.any(String) })
  q.close()
})

test('Fluid keeps literal aliases but only fetches and sends vocabulary for Auto or English', async () => {
  vi.stubGlobal('ciaoFluidSpeechPro', true)
  vi.stubGlobal('ciaoVoiceTextProcessing', true)
  vi.stubGlobal('ciaoVoiceBoosting', true)
  const fetch = vi.fn().mockResolvedValue(Response.json({ terms: ['CareName'] }))
  vi.stubGlobal('fetch', fetch)
  localStorage.setItem('ciao.voice.language', 'it-IT')
  const p = pane('boost-language')
  try {
    p.voice.aliases = 'open code = OpenCode'
    p.voice.start(true)
    expect(fetch).not.toHaveBeenCalled()
    expect(last()).not.toHaveProperty('vocabulary')
    expect(last().aliases['open code']).toBe('OpenCode')
    for (const language of ['en', 'en-GB', 'auto']) {
      p.voice.language = language
      await flushPromises()
      p.voice.start(true)
      expect(last().vocabulary).toEqual(['OpenCode', 'CiaoBot', 'CareName'])
    }
    expect(fetch).toHaveBeenCalledTimes(1)
    p.voice.language = 'fr-FR'
    p.voice.start(true)
    expect(last()).not.toHaveProperty('vocabulary')
    expect(last().aliases['open code']).toBe('OpenCode')
  } finally {
    p.close()
  }
})

test('boosting shares active Fluid requests, never waits for Care, and refreshes on a later recording', async () => {
  vi.stubGlobal('ciaoFluidSpeechPro', true)
  vi.stubGlobal('ciaoVoiceTextProcessing', true)
  vi.stubGlobal('ciaoVoiceBoosting', true)
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({
    terms: [' opencode ', 'ciaobot', '', 42, 'x'.repeat(101), 'CareName', ...Array.from({ length: 150 }, (_, i) => `term${i}`)],
  })).mockResolvedValueOnce(Response.json({ terms: ['Refreshed'] }))
  vi.stubGlobal('fetch', fetch)
  const p = pane('boost')
  const q = pane('boost-peer')
  p.voice.aliases = 'open code = OpenCode'
  p.voice.start(true)
  expect(last().vocabulary).toEqual(['OpenCode', 'CiaoBot'])
  expect(fetch).toHaveBeenCalledWith('/api/projects/p/voice-vocabulary', expect.objectContaining({ cache: 'no-store', method: 'GET' }))
  await flushPromises()
  q.voice.start(true)
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(last().vocabulary).toHaveLength(128)
  expect(last().vocabulary.slice(0, 4)).toEqual(['OpenCode', 'CiaoBot', 'CareName', 'term0'])
  expect(last().aliases).toEqual({ 'open code': 'OpenCode', CiaoBot: 'CiaoBot' })
  expect(JSON.stringify(localStorage)).not.toContain('CareName')
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(Date.now() + 6 * 60_000)
  p.voice.start(true)
  await flushPromises()
  q.voice.start(true)
  expect(fetch).toHaveBeenCalledTimes(2)
  expect(last().vocabulary).toEqual(['OpenCode', 'CiaoBot', 'Refreshed'])
  p.close()
  q.close()
})

test('boosting isolates late responses, tolerates failures, and skips Apple and inactive panes', async () => {
  vi.stubGlobal('ciaoFluidSpeechPro', true)
  vi.stubGlobal('ciaoVoiceBoosting', true)
  let resolve!: (response: Response) => void
  const fetch = vi.fn().mockReturnValueOnce(new Promise<Response>(done => { resolve = done }))
    .mockResolvedValueOnce(Response.json({ terms: ['NewName'] })).mockRejectedValue(new Error('offline'))
  vi.stubGlobal('fetch', fetch)
  localStorage.setItem('ciao.voice.recognizer', 'apple')
  const p = pane('scoped')
  p.voice.start(true)
  expect(last()).not.toHaveProperty('vocabulary')
  p.state.active = false
  p.voice.recognizer = 'fluid'
  await nextTick()
  expect(fetch).not.toHaveBeenCalled()
  p.state.active = true
  await nextTick()
  p.state.project.workspace = 'elsewhere'
  await flushPromises()
  resolve(Response.json({ terms: ['OldName'] }))
  await flushPromises()
  p.voice.start(true)
  expect(last().vocabulary).toEqual(['CiaoBot', 'NewName'])
  expect(last()).not.toHaveProperty('aliases')
  p.state.project = { project_id: 'q', workspace: 'elsewhere', name: 'Next' }
  p.voice.start(true)
  expect(last().vocabulary).toEqual(['Next'])
  await flushPromises()
  p.voice.start(true)
  expect(last().vocabulary).toEqual(['Next'])
  expect(fetch).toHaveBeenCalledTimes(3)
  p.close()
})

test.each([true, false])('cleared discards the partial and waits for a user gesture (dictation %s)', dictating => {
  const p = pane('clear')
  p.voice.start(dictating)
  const id = last().id
  event('partial', 'Discard this')
  if (dictating) p.voice.sendDictation()
  event('loading')
  event('cleared')
  expect(post.mock.calls.filter(([message]) => message.op === 'listen')).toHaveLength(1)
  expect(p.voice.open).toBe(!dictating)
  expect(p.voice.caption).not.toContain('Discard this')
  expect(p.voice.progress).toBe('')
  if (!dictating) {
    expect(p.voice.phase).toBe('paused')
    p.voice.submit()
    expect(last().op).toBe('listen')
    expect(last().id).not.toBe(id)
  }
  event('final', 'Discard this', id)
  p.close()
  expect(send).not.toHaveBeenCalled()
  expect(draft).not.toHaveBeenCalled()
})

test('Fluid fallback preserves the draft preview and delivers only the final transcript', () => {
  vi.stubGlobal('ciaoFluidSpeechPro', true)
  const p = pane('fluid-fallback')
  p.voice.start(true)
  const id = last().id
  event('partial', 'Keep this')
  event('loading', 'Transcribing…')
  expect(p.voice.progress).toBe('Transcribing…')
  event('fallback', 'Using Apple Speech')
  expect(p.voice.caption).toBe('Keep this')
  expect(p.voice.error).toBe('Using Apple Speech')
  event('final', 'Keep this too', id)
  event('final', 'Late text', id)
  expect(draft.mock.calls).toEqual([['Keep this too']])
  expect(p.voice.progress).toBe('')
  p.close()
})

test('Mac and iPhone leave three visible seconds after filtering short pauses', () => {
  vi.useFakeTimers()
  const p = pane('phone')
  p.voice.start(true)
  event('partial', 'One moment')
  event('silence', '3350')
  vi.advanceTimersByTime(350)
  expect(p.voice.countdown).toBe(3000)
  p.close()
})

test.each([true, false])('silence is native timed, extendable, and scoped to this capture (dictation %s)', dictating => {
  vi.useFakeTimers()
  const p = pane('silence')
  p.voice.start(dictating)
  const id = last().id
  event('partial', 'Keep this')
  event('silence', '2500')
  vi.advanceTimersByTime(300)
  expect(p.voice.countdown).toBe(0)
  event('silence', '2500')
  vi.advanceTimersByTime(350)
  expect(p.voice.countdown).toBe(2150)
  p.voice.extend()
  expect(last()).toEqual({ op: 'extend', id })
  expect(p.voice.countdown).toBe(0)
  expect(p.voice.caption).toBe('Keep this')
  event('silence', '2500')
  vi.advanceTimersByTime(400)
  event('silence', '2500')
  expect(p.voice.countdown).toBe(0)
  vi.advanceTimersByTime(3000)
  expect(send).not.toHaveBeenCalled()
  expect(draft).not.toHaveBeenCalled()
  event('final', 'Keep this too')
  event('silence', '2500', id)
  vi.advanceTimersByTime(500)
  expect(p.voice.countdown).toBe(0)
  expect(dictating ? draft : send).toHaveBeenCalledWith('Keep this too')
  p.voice.end()
  p.close()
})

test('streams finished sentences and hands off to the remaining result without replay', async () => {
  const p = pane('sentences')
  p.voice.start()
  event('final', 'Check this')
  p.state.streaming = true
  p.state.liveText = 'Dr. Jones spent 3.'
  await nextTick()
  expect(post).toHaveBeenCalledTimes(1)
  p.state.liveText += '50 euros. **Next'
  await nextTick()
  expect(last()).toMatchObject({ op: 'speak', text: 'Dr. Jones spent 3.50 euros.', monitor: true })
  p.state.liveText += ' stop** is Rome. One'
  await nextTick()
  expect(post).toHaveBeenCalledTimes(2)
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
  const p = pane('stable')
  p.voice.start()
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
  expect(post.mock.calls.map(([m]) => m.op)).toEqual(['listen', 'speak', 'listen'])
  p.voice.end()
  p.close()
})

test('waiting between sentences never captures or repeats a committed progress note', async () => {
  vi.useFakeTimers()
  const p = pane('gap')
  p.voice.start()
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
  expect(post).toHaveBeenCalledTimes(2)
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
  const p = pane('skip-stream')
  p.voice.start()
  event('final', 'Explain')
  p.state.streaming = true
  p.state.liveText = 'First. Second'
  await nextTick()
  p.voice.interrupt()
  expect(last().op).toBe('stop')
  p.state.active = false
  await nextTick()
  p.state.active = true
  await nextTick()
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

test('barge-in keeps native capture when the answer settles under it', async () => {
  const p = pane('barge-stream')
  p.voice.start()
  event('final', 'Read')
  p.state.streaming = true
  p.state.liveText = 'First sentence. Second'
  await nextTick()
  event('interrupt', 'Wait')
  p.state.streaming = false
  p.state.reply = { key: 'done', text: p.state.liveText }
  await nextTick()
  expect(p.voice.caption).toBe('Wait')
  event('final', 'Wait a moment')
  expect(send).toHaveBeenLastCalledWith('Wait a moment')
  p.voice.end()
  p.close()
})

test('mute during a live interruption never leaves a cancelled recorder showing Listening', async () => {
  const p = pane('mute-live')
  p.voice.start()
  event('final', 'Read')
  p.state.streaming = true
  p.state.liveText = 'First sentence. Second'
  await nextTick()
  event('interrupt', 'Wait')
  p.voice.mute()
  expect(last().op).toBe('cancel')
  expect(p.voice.phase).toBe('paused')
  p.voice.mute()
  expect(last().op).toBe('listen')
  p.voice.end()
  p.close()
})

test('a follow-up sent before the old result queues only once and waits for its own reply', async () => {
  const p = pane('queue-live')
  p.voice.start()
  event('final', 'Read')
  p.state.streaming = true
  p.state.liveText = 'Here we go. Next'
  await nextTick()
  event('interrupt', 'Wait')
  event('final', 'Wait a moment')
  expect(send.mock.calls).toEqual([['Read'], ['Wait a moment']])
  p.state.streaming = false
  p.state.reply = { key: 'first', text: p.state.liveText }
  await nextTick()
  expect(p.voice.phase).toBe('thinking')
  p.state.liveText = ''
  p.state.streaming = true
  await nextTick()
  p.state.reply = { key: 'second', text: 'Okay.' }
  p.state.streaming = false
  await nextTick()
  expect(last().text).toBe('Okay.')
  p.voice.end()
  p.close()
})

test('dictates a queued draft while the agent is working without starting voice mode', () => {
  const p = pane('queued-draft')
  p.state.streaming = true
  p.voice.start(true)
  expect(last().op).toBe('listen')
  event('final', 'Add this')
  expect(draft).toHaveBeenCalledWith('Add this')
  expect(send).not.toHaveBeenCalled()
  p.close()
})

test('a slow turn speaks a committed update without opening the mic or delaying the real reply', async () => {
  vi.useFakeTimers()
  const p = pane('slow')
  p.voice.start()
  event('final', 'Check the calendar')
  p.state.streaming = true
  p.state.update = 'I’m checking the calendar.'
  await nextTick()
  vi.advanceTimersByTime(4000)
  expect(last()).toMatchObject({ op: 'speak', text: p.state.update })
  expect(last()).not.toHaveProperty('monitor')
  expect(p.voice.phase).toBe('thinking')
  const cue = last().id
  event('ready')
  expect(p.voice.caption).toBe(p.state.update)
  p.state.streaming = false
  p.state.reply = { key: 'answer', text: 'You are free at three.' }
  await nextTick()
  event('end', '', cue)
  expect(post.mock.calls.map(([m]) => m.op)).toEqual(['listen', 'speak', 'speak'])
  expect(last()).toMatchObject({ text: p.state.reply.text, monitor: true })
  event('end')
  expect(last().op).toBe('listen')
  p.voice.end()
  p.close()
})

test('one acknowledgement during a quiet wait, cancelled on leave or muted output', async () => {
  vi.useFakeTimers()
  const p = pane('waiting')
  p.voice.start()
  event('final', 'Long request')
  p.state.streaming = true
  await nextTick()
  vi.advanceTimersByTime(4000)
  expect(last()).toMatchObject({ op: 'speak', text: 'I’m working on it.' })
  event('end')
  vi.advanceTimersByTime(30000)
  expect(post).toHaveBeenCalledTimes(2)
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
  expect(p.voice.caption).toBe('more')
  p.state.streaming = false
  await nextTick()
  event('final', 'more detail', id)
  expect(draft).toHaveBeenCalledWith('more detail')
  expect(send).not.toHaveBeenCalled()
  p.close()
})

test('muting while waiting suppresses reply monitoring and automatic capture', async () => {
  const p = pane('muted')
  p.voice.start()
  event('final', 'Hello')
  p.voice.mute()
  p.state.reply = { key: 'next', text: 'Hello again' }
  await nextTick()
  expect(last().op).toBe('speak')
  expect(last().monitor).toBe(false)
  event('end')
  expect(p.voice.phase).toBe('paused')
  p.voice.end()
  p.close()
})

test('only confirmed interruptions take over a reply, retaining the first words', async () => {
  const p = pane('duplex')
  p.voice.start()
  event('final', 'Explain')
  p.state.reply = { key: 'r', text: 'A long answer' }
  await nextTick()
  expect(last()).toMatchObject({ op: 'speak', monitor: true, output: 'phonon' })
  const id = last().id
  window.dispatchEvent(new CustomEvent('ciao-voice', { detail: { id, type: 'level', mic: '0.6', output: 0.9 } }))
  expect(p.voice.levels.mic.at(-1)).toBe(0.6)
  expect(p.voice.levels.output.at(-1)).toBe(0.9)
  expect(p.voice.phase).toBe('speaking')
  p.voice.mute()
  expect(last()).toEqual({ op: 'monitor', id, enabled: false })
  event('interrupt', 'Noise')
  expect(p.voice.phase).toBe('speaking')
  p.voice.mute()
  expect(last()).toEqual({ op: 'monitor', id, enabled: true })
  event('loading', 'Generating…')
  event('interrupt', 'Actually')
  event('ready')
  event('end')
  expect(p.voice.caption).toBe('Actually')
  expect(p.voice.phase).toBe('listening')
  expect(p.voice.levels.output).toHaveLength(0)
  event('final', 'Actually stop')
  expect(send.mock.calls).toEqual([['Explain'], ['Actually stop']])
  expect(p.voice.phase).toBe('thinking')
  p.voice.end()
  p.close()
})

test('discard needs confirmation and a cancelled prompt keeps recording', async () => {
  const p = pane('discard')
  p.voice.start(true)
  event('partial', 'Keep me')
  const cancel = p.voice.requestEnd()
  pendingConfirm.value!.resolve(false)
  await cancel
  expect(p.voice.open).toBe(true)
  event('partial', 'More words')
  const discard = p.voice.requestEnd()
  pendingConfirm.value!.resolve(true)
  await discard
  expect(p.voice.open).toBe(false)
  expect(draft).not.toHaveBeenCalled()
  p.close()
})

test('Cancel disarms Send before a final can race the confirmation', async () => {
  const p = pane('cancel-send')
  p.voice.start(true)
  event('partial', 'Wait')
  p.voice.sendDictation()
  const cancel = p.voice.requestEnd()
  event('final', 'Wait a moment')
  expect(pendingConfirm.value).toBeNull()
  await cancel
  expect(draft.mock.calls).toEqual([['Wait a moment', 'recover']])
  expect(send).not.toHaveBeenCalled()
  p.close()
})

test('a failed finish keeps partial words without sending', () => {
  const p = pane('failed-finish')
  p.voice.start(true)
  event('partial', 'Save this')
  p.voice.sendDictation()
  event('error', 'Recording stopped')
  expect(draft.mock.calls).toEqual([['Save this', 'recover']])
  expect(p.voice.open).toBe(false)
  expect(send).not.toHaveBeenCalled()
  p.close()
})

test('losing focus saves the partial once and cancels a pending direct send', async () => {
  const p = pane('partial')
  p.voice.start(true)
  const id = last().id
  event('partial', 'Keep me')
  p.voice.sendDictation()
  p.state.active = false
  await nextTick()
  event('final', 'Too late', id)
  p.close()
  expect(draft.mock.calls).toEqual([['Keep me', 'recover']])
  expect(send).not.toHaveBeenCalled()
})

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

test('standalone Listen uses the saved output and can stop while loading', async () => {
  const p = pane('settings')
  p.voice.output = 'apple'
  await nextTick()
  p.close()
  const q = pane('saved')
  q.voice.read('a', 'Hello')
  expect(last()).toMatchObject({ op: 'speak', output: 'apple' })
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
