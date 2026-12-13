import { onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { useStorage } from '@vueuse/core'
import { askConfirm, pendingConfirm } from '../lib/confirm'
import { MAX_PLAIN_TEXT, plainText } from '../lib/searchText'
import { voiceAliases } from '../lib/voiceAliases'
import { supportsVoiceVocabulary, useVoiceVocabulary } from './useVoiceVocabulary'

export type VoiceOutput = 'phonon' | 'apple'
export type VoiceRecognizer = 'fluid' | 'apple'
type Phase = 'listening' | 'dictating' | 'thinking' | 'speaking' | 'paused' | 'error'
type VoiceState = {
  project?: { workspace: string; project_id: string; name: string } | null
  active: boolean
  blocked: boolean
  hasDraft: boolean
  streaming: boolean
  liveText?: string
  update?: string
  loading: boolean
  reply?: { key: string; text: string }
}
type NativeVoice = { postMessage: (message: Record<string, unknown>) => void }
type VoiceEvent = { id: string; type: string; text?: string; mic?: number | string; output?: number | string; reason?: string }
function appendLevel(history: number[], value: number | string | undefined) {
  if (value === undefined || !Number.isFinite(Number(value))) return
  history.push(Math.max(0, Math.min(1, Number(value))))
  if (history.length > 38) history.shift()
}
type Narration = { prefix: string; source: string; prior: string[]; skipped: boolean }
type Session = {
  heard: string; muted: boolean; waiting: false | 'queued' | 'running'
  needsGesture?: boolean; narration?: Narration
}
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

// Require a boundary after punctuation: a token ending in "3." may become "3.50".
// The settled result flushes anything without a safe boundary.
function completeSentences(text: string) {
  let end = 0
  for (const match of text.matchAll(/[.!?]+["'”’*_)]*(?=\s)|[。！？]/gu)) {
    const offset = match.index!
    const previous = text.slice(Math.max(0, offset - 12), offset)
    if (match[0] === '.' && /(?:\b(?:Dr|Mr|Mrs|Ms|Prof|St|vs|e\.g|i\.e)|\b[A-Z]|(?:^|\n)\s*\d+)$/u.test(previous)) continue
    end = offset + match[0].length
  }
  return text.slice(0, end)
}

// A result may contain just the answer or several preceding text steps, joined
// with different paragraph spacing. Only consume a matching leading segment.
function unspoken(text: string, narration: Narration) {
  let rest = text.trimStart()
  for (const part of [...narration.prior, narration.prefix]) {
    let index = 0
    for (const word of part.trim().split(/\s+/)) {
      while (/\s/.test(rest.charAt(index))) index++
      if (!rest.startsWith(word, index)) { index = 0; break }
      index += word.length
    }
    if (index) rest = rest.slice(index).trimStart()
  }
  return rest
}

export function useChatVoice(
  key: string, state: VoiceState, send: (text: string) => boolean,
  draft: (text: string, action?: 'send' | 'recover') => void,
) {
  const bridge = (window as Window & { webkit?: { messageHandlers?: { ciaoVoice?: NativeVoice } } })
    .webkit?.messageHandlers?.ciaoVoice
  const visible = ref(!document.hidden)
  const fluidAvailable = !!bridge && (window as Window & { ciaoFluidSpeechPro?: boolean }).ciaoFluidSpeechPro === true
  const textProcessing = fluidAvailable && (window as Window & { ciaoVoiceTextProcessing?: boolean }).ciaoVoiceTextProcessing === true
  const boosting = fluidAvailable && (window as Window & { ciaoVoiceBoosting?: boolean }).ciaoVoiceBoosting === true
  const aliasKey = () => {
    const p = state.project
    return `ciao.voice.aliases.${JSON.stringify([p?.workspace, p?.project_id])}`
  }
  const voice = reactive({
    available: !!bridge, canRead: !!bridge,
    fluidAvailable, textProcessing, boosting,
    aliases: useStorage(aliasKey, '', undefined, { flush: 'sync', writeDefaults: false }),
    recognizer: useStorage<VoiceRecognizer>('ciao.voice.recognizer', 'fluid', undefined, {
      serializer: { read: value => value === 'fluid' ? 'fluid' : 'apple', write: value => value },
    }),
    levels: { mic: [] as number[], output: [] as number[] },
    open: false, phase: 'paused' as Phase, caption: '', muted: false, playing: '', error: '',
    progress: '', countdown: 0,
    output: useStorage<VoiceOutput>('ciao.voice.output', 'phonon', undefined, {
      serializer: { read: value => value === 'apple' ? 'apple' : 'phonon', write: value => value },
    }),
    sound: useStorage('ciao.voice.sound', true), follow: useStorage('ciao.voice.follow', true),
    language: useStorage('ciao.voice.language', 'auto'), rate: useStorage('ciao.voice.rate', 1),
    start, end, requestEnd, read, submit, sendDictation, saveDictation, confirmDictationExit,
    interrupt, mute, toggleSound, extend,
  })
  let session: Session | undefined
  let current = ''
  let capture = false
  let finishAction: 'draft' | 'send' | undefined
  let exitPrompt: typeof pendingConfirm.value = null
  let automaticReply = false
  // Only explicit Listen owns the message-row Stop button.
  let replyKey = ''
  let chunks: string[] = []
  let afterSpeech: (() => void) | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let sentenceTimer: ReturnType<typeof setTimeout> | undefined
  let live: Narration | undefined
  const active = () => state.active && visible.value
  const vocabularyFor = useVoiceVocabulary(() =>
    boosting && active() && voice.recognizer === 'fluid' && supportsVoiceVocabulary(voice.language)
      ? state.project : undefined)
  const ready = (dictation = false) => active() && !state.blocked && !state.loading && (dictation || !state.hasDraft)
  const latest = () => state.reply?.key ?? ''

  // A progress cue is output-only. Its completion must never start capture
  // or mark a reply as heard. Only read finished, user-visible text steps.
  let cue: { id: string; text: string } | undefined
  let cueTimer: ReturnType<typeof setTimeout> | undefined
  let lastCue = ''
  let nextCueAt = 0
  function clearCue(replacing = false) {
    clearTimeout(cueTimer)
    cueTimer = undefined
    if (cue && !replacing) bridge?.postMessage({ op: 'stop', id: cue.id })
    cue = undefined
    lastCue = ''
    nextCueAt = 0
  }
  function scheduleCue() {
    if (!session || !ready() || !state.streaming || voice.phase !== 'thinking' || !voice.sound ||
        cue || cueTimer !== undefined || session.needsGesture || live?.skipped || live?.prefix || live?.prior.length) return
    if (lastCue && (!state.update || state.update === lastCue)) return
    const delay = nextCueAt ? nextCueAt - Date.now() : 4000
    if (delay > 0) {
      nextCueAt = Date.now() + delay
      cueTimer = setTimeout(() => { cueTimer = undefined; scheduleCue() }, delay)
      return
    }
    const update = state.update?.trim()
    const sentence = update?.match(/^.{1,180}?[.!?](?=\s|$)/u)?.[0]
    const text = sentence || (update && update.length <= 180 ? update : '')
    if (!text && lastCue) return
    const acknowledgement: Record<string, string> = {
      'it-IT': 'Ci sto lavorando.', 'tr-TR': 'Üzerinde çalışıyorum.', 'es-ES': 'Estoy en ello.',
      'de-DE': 'Ich arbeite daran.', 'fr-FR': 'Je m’en occupe.',
    }
    cue = { id: requestID(), text: text || acknowledgement[voice.language] || 'I’m working on it.' }
    lastCue = state.update || cue.text
    nextCueAt = Date.now() + 20000
    bridge?.postMessage({ op: 'speak', ...cue, language: voice.language, rate: voice.rate, output: voice.output })
  }
  watch(() => state.update, scheduleCue)

  // Native owns the endpoint. Only show the remaining time after a quiet
  // beat so that word-by-word deadline renewals don't flash the indicator.
  let quietTimer: ReturnType<typeof setTimeout> | undefined
  function silence(ms = 0) {
    clearTimeout(quietTimer)
    voice.countdown = 0
    if (!Number.isFinite(ms) || ms <= 0) return
    const delay = Math.min(350, ms / 2)
    quietTimer = setTimeout(() => { voice.countdown = ms - delay }, delay)
  }
  function extend() {
    if (!capture || !current || !voice.caption || !active() || voice.muted) return
    silence()
    bridge?.postMessage({ op: 'extend', id: current })
  }
  function cancel() {
    exitPrompt?.resolve(false)
    exitPrompt = null
    finishAction = undefined
    silence()
    clearCue()
    clearTimeout(sentenceTimer)
    clearTimeout(timer)
    const id = current
    current = ''
    automaticReply = false
    replyKey = ''
    voice.levels.mic.length = voice.levels.output.length = 0
    chunks = []
    afterSpeech = undefined
    voice.playing = ''
    voice.progress = ''
    if (!id) return
    bridge?.postMessage({ op: capture ? 'cancel' : 'stop', id })
  }
  function leave(preserve = true) {
    if (preserve && voice.open && voice.phase === 'dictating' && voice.caption.trim()) {
      draft(voice.caption.trim(), 'recover')
    }
    live = undefined
    cancel()
    session = undefined
    voice.open = false
    voice.error = ''
  }
  function end() {
    sessions.delete(key)
    leave(false)
    bridge?.postMessage({ op: 'end' })
  }
  function saveDictation() {
    if (!voice.open || voice.phase !== 'dictating') return
    leave()
    bridge?.postMessage({ op: 'end' })
  }
  function requestEnd() {
    if (voice.phase === 'dictating' && voice.caption.trim()) return confirmDictationExit(true)
    end()
  }
  function confirmDictationExit(discard = false) {
    if (!voice.open || voice.phase !== 'dictating') return
    const id = current
    // A native final can arrive while the dialog is open, even after Send.
    if (finishAction === 'send') finishAction = 'draft'
    const answer = discard
      ? askConfirm('Your dictated words will be lost. Your original draft will stay.', {
          title: 'Discard dictation?', confirmLabel: 'Discard', cancelLabel: 'Keep dictating', destructive: true,
        })
      : askConfirm('The words recognized so far will stay in this chat as an unsent draft.', {
          title: 'Stop dictation and leave?', confirmLabel: 'Stop and leave', cancelLabel: 'Keep dictating',
        })
    const prompt = exitPrompt = pendingConfirm.value
    return answer.then(confirmed => {
      if (exitPrompt !== prompt || !id || id !== current) return false
      exitPrompt = null
      if (!confirmed) return false
      if (discard) end()
      else saveDictation()
      return true
    })
  }
  function fail(text: string) {
    if (voice.open && voice.phase === 'dictating' && voice.caption.trim()) {
      saveDictation()
      voice.error = text
      return
    }
    cancel()
    if (!voice.open) { voice.error = text; return }
    voice.phase = 'error'
    voice.caption = text
  }
  function listen(dictation = false) {
    cancel()
    if (!bridge || !ready(dictation) || (!dictation && state.streaming && !live?.skipped)) return
    if (voice.muted || session?.needsGesture) {
      voice.phase = 'paused'
      voice.caption = voice.muted ? 'Microphone muted' : 'Select Resume to keep talking.'
      return
    }
    voice.phase = dictation ? 'dictating' : 'listening'
    voice.caption = ''
    capture = true
    current = requestID()
    const aliases = (textProcessing || boosting) && voice.recognizer === 'fluid' && state.project
      ? voiceAliases(voice.aliases, state.project.name).aliases : undefined
    const vocabulary = vocabularyFor(aliases)
    // Older native clients validate the entire payload, including its keys.
    bridge.postMessage({ op: 'listen', id: current, language: voice.language,
      ...(fluidAvailable ? { recognizer: voice.recognizer } : {}),
      ...(textProcessing && aliases && Object.keys(aliases).length ? { aliases } : {}),
      ...(vocabulary.length ? { vocabulary } : {}) })
  }
  function nextChunk() {
    voice.progress = ''
    const text = chunks[0]
    if (!text) {
      replyKey = ''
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
    bridge?.postMessage({ op: 'speak', id, text, language: voice.language, rate: voice.rate, output: voice.output,
      ...(automaticReply ? { monitor: !voice.muted } : {}) })
  }
  function speak(id: string, text: string, done: () => void, conversational = false) {
    cancel()
    automaticReply = conversational
    voice.error = ''
    if (conversational) replyKey = id
    else voice.playing = id
    chunks = speechChunks(text)
    afterSpeech = done
    nextChunk()
  }
  function read(id: string, text: string) {
    if (!active() || !voice.canRead) return
    if (voice.playing === id) { interrupt(); return }
    if (voice.open && !session) leave()
    speak(id, text, () => { if (session) reconcile() })
  }
  function narrate(stable = false) {
    clearTimeout(sentenceTimer)
    if (!live || !session || !state.streaming || !ready() || !voice.sound || live.skipped) return
    const text = state.liveText ?? ''
    if (live.source && !text.startsWith(live.source)) {
      // A tool committed this step. ACP may include its entire text (even an
      // incomplete tail) before the next step in the result.
      live.prior.push(live.source)
      live.prefix = ''
    }
    live.source = text
    // Backpressure: while native is playing, let further deltas accumulate in
    // the chat store. Do not replace a speaking request on every text update.
    if (current) return
    const pending = text.slice(live.prefix.length)
    const part = completeSentences(stable ? pending + ' ' : pending)
    if (!part) {
      // Allow time for a decimal, URL or punctuation split across deltas.
      if (!stable && /[.!?]["'”’*_)]*$/.test(pending) && !/\d\.$/.test(pending)) {
        sentenceTimer = setTimeout(() => narrate(true), 250)
      }
      return
    }
    live.prefix += part
    clearCue(true)
    speak('stream', part, () => {
      voice.phase = 'thinking'
      voice.caption = ''
      voice.levels.mic.length = voice.levels.output.length = 0
      narrate()
    }, true)
  }
  watch(() => voice.open && state.liveText, () => narrate(), { flush: 'post' })
  function reconcile() {
    if (!session || !ready()) return
    if (state.streaming) {
      if (live) { narrate(); return }
      live = session.narration ??= { prefix: '', source: '', prior: [], skipped: false }
      session.waiting = 'running'
      cancel()
      voice.phase = 'thinking'
      voice.caption = ''
      narrate()
      scheduleCue()
      return
    }
    const reply = state.reply
    const previous = session.narration
    session.narration = undefined
    live = undefined
    if (previous?.skipped) {
      session.heard = latest()
      if (session.waiting === 'queued') { reconcile(); return }
      session.waiting = false
      if (capture && current) return
      if (voice.follow) listen()
      else end()
      return
    }
    if (reply && reply.key !== session.heard) {
      session.waiting = false
      const finish = () => {
        if (!session) return
        session.heard = reply.key
        if (voice.follow) listen()
        else end()
      }
      // Native speak replaces current playback atomically. An explicit Stop
      // here would revoke the next conversational microphone request.
      if (voice.sound) {
        const remaining = previous ? unspoken(reply.text, previous) : reply.text
        if (previous && automaticReply && current) {
          replyKey = reply.key
          chunks.push(...speechChunks(remaining))
          afterSpeech = finish
          return
        }
        clearCue(true)
        speak(reply.key, remaining, finish, true)
      }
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
    if (!bridge || !ready(dictation) || (!dictation && state.streaming)) return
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
  function receive({ id, type, text, mic, output, reason }: VoiceEvent) {
    if (cue && id === cue.id) {
      if (type === 'ready') voice.caption = cue.text
      if (type === 'level') appendLevel(voice.levels.output, output)
      if (type === 'end' || type === 'error') {
        cue = undefined
        voice.caption = ''
        voice.levels.output.length = 0
        scheduleCue()
      }
      return
    }
    if (!id || current !== id || !active()) return
    if (capture && type === 'cleared') {
      current = ''
      voice.caption = ''
      if (!session) { end(); return }
      session.needsGesture = true
      cancel()
      voice.phase = 'paused'
      voice.caption = 'Select Resume to keep talking.'
      return
    }
    if (capture && (type === 'loading' || type === 'fallback')) {
      // Preserve the live transcript for draft recovery while the final pass runs.
      voice.progress = type === 'loading' ? text || 'Transcribing…' : ''
      if (type === 'fallback') voice.error = text || 'Fluid Speech Pro unavailable. Using Apple Speech.'
      return
    }
    if (type === 'level') {
      if (!voice.muted && (capture || automaticReply)) appendLevel(voice.levels.mic, mic)
      if (!capture && voice.open) appendLevel(voice.levels.output, output)
      return
    }
    if (!capture && (type === 'loading' || type === 'ready' || type === 'fallback')) {
      // Keep playback interruptible while native prepares the current chunk.
      voice.progress = type === 'loading' ? text || 'Preparing voice…' : ''
      if (voice.open) voice.caption = voice.progress || chunks[0]
      if (type === 'fallback') voice.error = text || 'Phonon unavailable. Using Apple instead.'
      return
    }
    if (type === 'interrupt') {
      if (!automaticReply || !session || voice.muted || !ready()) return
      // Native keeps the same recognizer and ID so the first second isn't lost.
      if (live) live.skipped = true
      else session.heard = replyKey
      replyKey = ''
      voice.playing = ''
      voice.progress = ''
      chunks = []
      afterSpeech = undefined
      automaticReply = false
      capture = true
      voice.levels.output.length = 0
      voice.phase = 'listening'
      voice.caption = text ?? ''
      return
    }
    if (type === 'error' && reason === 'activation' && session && capture) {
      current = ''
      session.needsGesture = true
      listen()
      return
    }
    if (type === 'error') { fail(text || 'Audio unavailable. Check device permissions.'); return }
    if (!capture && type === 'end') { current = ''; chunks.shift(); nextChunk(); return }
    if (!capture || !ready(!session) || voice.muted) return
    if (type === 'silence') { silence(Number(text)); return }
    if (type === 'partial') {
      voice.caption = text || ''
      return
    }
    if (type !== 'final') return
    silence()
    current = ''
    voice.levels.mic.length = 0
    clearTimeout(timer)
    const words = text?.trim()
    if (!words) { fail('No speech detected. Try again.'); return }
    if (!session) {
      const action = exitPrompt ? 'recover' : finishAction === 'send' ? 'send' : undefined
      end()
      if (action) draft(words, action)
      else draft(words)
      return
    }
    session.waiting = 'queued'
    voice.phase = 'thinking'
    voice.caption = ''
    if (!send(words)) { end(); draft(words); return }
    reconcile()
  }
  function sendDictation() {
    if (voice.open && voice.phase === 'dictating') finishCapture('send')
  }
  function finishCapture(action: 'draft' | 'send') {
    if (!current || !capture || finishAction) return
    finishAction = action
    silence()
    bridge?.postMessage({ op: 'finish', id: current })
  }
  function submit() {
    if (voice.phase === 'error' || voice.phase === 'paused') {
      if (session) session.needsGesture = false
      if (voice.muted) mute()
      else listen(!session)
    } else finishCapture('draft')
  }
  function interrupt() {
    if (live && automaticReply) live.skipped = true
    const done = afterSpeech
    cancel()
    done?.()
  }
  function mute() {
    if (!session) return
    session.muted = voice.muted = !voice.muted
    if (!voice.muted) session.needsGesture = false
    if (automaticReply && current) {
      voice.levels.mic.length = 0
      bridge?.postMessage({ op: 'monitor', id: current, enabled: !voice.muted })
    }
    if (!voice.playing && !replyKey && voice.phase !== 'thinking') listen()
  }
  function toggleSound() {
    voice.sound = !voice.sound
    if (!voice.sound && voice.phase === 'thinking') {
      clearCue()
      voice.caption = ''
      voice.levels.output.length = 0
    }
    if (!voice.sound && (voice.playing || replyKey)) interrupt()
  }
  function onEvent(event: Event) {
    const detail = (event as CustomEvent).detail
    if (detail) receive(detail)
  }
  function visibility() {
    // WebKit revokes capture when the native window is fully covered.
    // Returning to the window isn't itself a trusted microphone gesture.
    if (document.hidden && session) session.needsGesture = true
    visible.value = !document.hidden
  }
  function shortcut(e: KeyboardEvent) {
    if (!active() || !bridge || e.defaultPrevented || e.repeat || e.isComposing) return
    if (e.code === 'KeyV' && e.ctrlKey && e.altKey && !e.shiftKey && !e.metaKey) {
      e.preventDefault()
      if (voice.open) void requestEnd()
      else start()
    }
  }
  watch([active, () => state.blocked, () => state.loading, () => state.hasDraft, () => state.streaming, latest], () => {
    if (!active() || state.blocked || state.loading) { leave(); return }
    if (voice.open && !session) return
    if (state.hasDraft) {
      if (session) leave()
      return
    }
    if (!session) {
      session = sessions.get(key)
      if (!session) return
      voice.open = true
      voice.muted = session.muted
    }
    reconcile()
  }, { flush: 'post' })
  watch(() => voice.language, () => {
    if (voice.open && voice.phase === 'dictating' && voice.caption.trim()) {
      saveDictation()
      return
    }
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
