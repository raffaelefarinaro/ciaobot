import { onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { useStorage } from '@vueuse/core'
import { MAX_PLAIN_TEXT, plainText } from '../lib/searchText'

type Phase = 'listening' | 'dictating' | 'thinking' | 'speaking' | 'paused' | 'error'
type VoiceState = {
  active: boolean
  blocked: boolean
  streaming: boolean
  loading: boolean
  reply?: { key: string; text: string }
}
type NativeVoice = { postMessage: (message: Record<string, unknown>) => void }
type Session = { heard: string; muted: boolean; waiting: false | 'queued' | 'running' }
// A navigation can remount a panel. A fresh app launch must never open a microphone.
const sessions = new Map<string, Session>()
// A request ID only correlates callbacks in this document. LAN HTTP origins
// don't expose crypto.randomUUID().
let sequence = 0
function requestID() { return `voice-${Date.now()}-${++sequence}` }

function speechChunks(text: string): string[] {
  const chunks: string[] = []
  while (text.length) {
    let length = Math.min(MAX_PLAIN_TEXT, text.length)
    if (length < text.length) {
      const boundary = text.lastIndexOf(' ', length)
      if (boundary > length / 2) length = boundary
      if (/[\uD800-\uDBFF]/.test(text[length - 1])) length--
    }
    const chunk = plainText(text.slice(0, length))
    if (chunk) chunks.push(chunk)
    text = text.slice(length)
  }
  return chunks
}

export function useChatVoice(
  key: string, state: VoiceState, send: (text: string) => boolean, draft: (text: string) => void,
  stopTurn: () => void,
) {
  const bridge = (window as Window & { webkit?: { messageHandlers?: { ciaoVoice?: NativeVoice } } })
    .webkit?.messageHandlers?.ciaoVoice
  const visible = ref(!document.hidden)
  const voice = reactive({
    available: !!bridge, canRead: !!bridge || !!window.speechSynthesis,
    open: false, phase: 'paused' as Phase, caption: '', muted: false, playing: '', error: '',
    sound: useStorage('ciao.voice.sound', true), follow: useStorage('ciao.voice.follow', true),
    language: useStorage('ciao.voice.language', 'auto'), rate: useStorage('ciao.voice.rate', 1),
    start, end, read, submit, interrupt, mute, toggleSound,
  })
  let session: Session | undefined
  let current = ''
  let capture = false
  let chunks: string[] = []
  let afterSpeech: (() => void) | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const active = () => state.active && visible.value
  const ready = () => active() && !state.blocked && !state.loading
  const latest = () => state.reply?.key ?? ''

  function cancel() {
    clearTimeout(timer)
    const id = current
    current = ''
    chunks = []
    afterSpeech = undefined
    voice.playing = ''
    if (!id) return
    if (bridge) bridge.postMessage({ op: capture ? 'cancel' : 'stop', id })
    else window.speechSynthesis?.cancel()
  }
  function leave() {
    cancel()
    session = undefined
    voice.open = false
    voice.error = ''
  }
  function end() {
    sessions.delete(key)
    leave()
    bridge?.postMessage({ op: 'end' })
  }
  function fail(text: string) {
    cancel()
    if (!voice.open) { voice.error = text; return }
    voice.phase = 'error'
    voice.caption = text
  }
  function listen(dictation = false) {
    cancel()
    if (!bridge || !ready() || state.streaming) return
    if (voice.muted) {
      voice.phase = 'paused'
      voice.caption = 'Microphone muted'
      return
    }
    voice.phase = dictation ? 'dictating' : 'listening'
    voice.caption = ''
    capture = true
    current = requestID()
    bridge.postMessage({ op: 'listen', id: current, language: voice.language })
  }
  function nextChunk() {
    const text = chunks.shift()
    if (!text) {
      voice.playing = ''
      const done = afterSpeech
      afterSpeech = undefined
      done?.()
      return
    }
    capture = false
    const id = current = requestID()
    if (voice.open) {
      voice.phase = 'speaking'
      voice.caption = text
    }
    if (bridge) {
      bridge.postMessage({ op: 'speak', id, text, language: voice.language, rate: voice.rate })
    } else {
      const utterance = new SpeechSynthesisUtterance(text)
      if (voice.language !== 'auto') utterance.lang = voice.language
      utterance.rate = voice.rate
      utterance.onend = () => receive({ id, type: 'end' })
      utterance.onerror = () => receive({ id, type: 'error' })
      window.speechSynthesis.speak(utterance)
    }
  }
  function speak(id: string, text: string, done: () => void) {
    cancel()
    voice.error = ''
    voice.playing = id
    chunks = speechChunks(text)
    afterSpeech = done
    nextChunk()
  }
  function read(id: string, text: string) {
    if (!active() || !voice.canRead) return
    if (voice.playing === id) { interrupt(); return }
    if (voice.open && !session) end()
    speak(id, text, () => { if (session) reconcile() })
  }
  function reconcile() {
    if (!session || !ready()) return
    if (state.streaming) {
      session.waiting = 'running'
      cancel()
      voice.phase = 'thinking'
      voice.caption = ''
      return
    }
    const reply = state.reply
    if (reply && reply.key !== session.heard) {
      session.waiting = false
      const finish = () => {
        if (!session) return
        session.heard = reply.key
        if (voice.follow) listen()
        else end()
      }
      if (voice.sound) speak(reply.key, reply.text, finish)
      else finish()
    } else if (session.waiting === 'running') {
      session.waiting = false
      fail('The turn ended without a reply. Tap to resume listening.')
    } else if (session.waiting === 'queued') {
      voice.phase = 'thinking'
      voice.caption = ''
      clearTimeout(timer)
      timer = setTimeout(() => {
        if (session?.waiting) fail('Still waiting for a reply. Check the chat before trying again.')
      }, 30000)
    } else if (!current) listen()
  }
  function start(dictation = false) {
    if (!bridge || !ready() || state.streaming) return
    sessions.delete(key)
    leave()
    voice.open = true
    voice.muted = false
    if (!dictation) {
      session = { heard: latest(), muted: false, waiting: false }
      sessions.set(key, session)
    }
    listen(dictation)
  }
  function receive({ id, type, text }: { id: string; type: string; text?: string }) {
    if (!id || current !== id || !active()) return
    if (type === 'error') { fail(text || 'Audio unavailable. Check device permissions.'); return }
    if (!capture && type === 'end') { current = ''; nextChunk(); return }
    if (!capture || !ready() || state.streaming || voice.muted) return
    if (type === 'partial') {
      voice.caption = text || ''
      return
    }
    if (type !== 'final') return
    current = ''
    clearTimeout(timer)
    const words = text?.trim()
    if (!words) { fail('No speech detected. Try again.'); return }
    if (!session) { end(); draft(words); return }
    session.waiting = 'queued'
    voice.phase = 'thinking'
    voice.caption = ''
    if (!send(words)) { end(); draft(words); return }
    reconcile()
  }
  function submit() {
    if (voice.phase === 'error' || voice.phase === 'paused') {
      if (voice.muted) mute()
      else listen(!session)
    } else if (current && capture) {
      bridge?.postMessage({ op: 'finish', id: current })
    }
  }
  function interrupt() {
    if (voice.phase === 'thinking' && !current) {
      if (state.streaming) stopTurn()
      else end()
      return
    }
    const done = afterSpeech
    cancel()
    done?.()
  }
  function mute() {
    if (!session) return
    session.muted = voice.muted = !voice.muted
    if (!voice.playing && voice.phase !== 'thinking') listen()
  }
  function toggleSound() {
    voice.sound = !voice.sound
    if (!voice.sound && voice.playing) interrupt()
  }
  function onEvent(event: Event) {
    const detail = (event as CustomEvent).detail
    if (detail) receive(detail)
  }
  function visibility() { visible.value = !document.hidden }
  function shortcut(e: KeyboardEvent) {
    if (!active() || !bridge || e.defaultPrevented || e.repeat || e.isComposing) return
    if (e.code === 'KeyV' && e.ctrlKey && e.altKey && !e.shiftKey && !e.metaKey) {
      e.preventDefault()
      if (voice.open) end()
      else start()
    }
  }
  watch([active, () => state.blocked, () => state.loading, () => state.streaming, latest], () => {
    if (!active() || state.blocked || state.loading) { leave(); return }
    if (!session) {
      session = sessions.get(key)
      if (!session) return
      voice.open = true
      voice.muted = session.muted
    }
    reconcile()
  }, { flush: 'post' })
  watch(() => voice.language, () => {
    if (current && capture) listen(!session)
  })
  onMounted(() => {
    window.addEventListener('ciao-voice', onEvent)
    document.addEventListener('visibilitychange', visibility)
    window.addEventListener('keydown', shortcut)
    if (ready() && sessions.has(key)) {
      session = sessions.get(key)!
      voice.open = true
      voice.muted = session.muted
      reconcile()
    }
  })
  onBeforeUnmount(() => {
    window.removeEventListener('ciao-voice', onEvent)
    document.removeEventListener('visibilitychange', visibility)
    window.removeEventListener('keydown', shortcut)
    leave()
  })
  return voice
}
