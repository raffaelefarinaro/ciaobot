import { locale, t } from '../i18n'
import { dictationLanguage } from '../lib/voiceLanguages'
import { effectScope, onBeforeUnmount, onMounted, onScopeDispose, reactive, ref, shallowRef, watch } from 'vue'
import { voiceSource } from '../lib/voiceSource'
import { useStorage } from '@vueuse/core'
import { askConfirm, pendingConfirm } from '../lib/confirm'
import { LiveDictation } from '../lib/liveDictation'
import type { listenHighlight } from '../lib/listenHighlight'
import { armedVoice, takeArmedVoice } from '../lib/voiceHandoff'
import { isIosClient } from '../lib/pwaPlatform'
import { MAX_PLAIN_TEXT, plainText } from '../lib/searchText'

export type VoiceOutput = 'phonon' | 'apple'
export type MacVoiceControls = Pick<ReturnType<typeof useChatVoice>, 'manual' | 'turns' | 'holding' | 'handsFree' | 'preparing' | 'finishing' | 'idle'> & { recordingSince?: number }
type Phase = 'listening' | 'dictating' | 'thinking' | 'speaking' | 'paused' | 'error'
export type VoiceState = {
  dictationOnly?: boolean
  archived?: boolean
  active: boolean
  blocked: boolean
  hasDraft: boolean
  streaming: boolean
  queued?: boolean
  liveText?: string
  commentary?: boolean
  update?: string
  loading: boolean
  reply?: { key: string; text: string }
  /** The rendered answer, to mark the phrase being read. */
  replyBody?: (key: string) => Element | null | undefined
  revealReading?: (range: Range) => void
}
type NativeVoice = { postMessage: (message: Record<string, unknown>) => void }
type VoiceEvent = { id: string; type: string; text?: string; mic?: number | string; output?: number | string; reason?: string }
function appendLevel(history: number[], value: number | string | undefined) {
  if (value === undefined || !Number.isFinite(Number(value))) return
  history.push(Math.max(0, Math.min(1, Number(value))))
  if (history.length > 38) history.shift()
}
type Narration = { prefix: string; source: string; prior: string[]; skipped: boolean
  /** The passage being read, and what a follow-up cut off of it. */
  part?: string; rest?: string }
/** A press shorter than this is a tap: recording stays on until Send. */
const HOLD_MS = 350
/** How long a microphone that opened by itself waits for the first words. */
const UNATTENDED_MS = 60_000
/** The Mac app's threshold for speech (iOS uses a slightly lower one). */
const SPEECH_LEVEL = 0.11
type Session = {
  manual: boolean
  heard: string; muted: boolean; waiting: false | 'queued' | 'running'
  needsGesture?: boolean; narration?: Narration
  /** Manual turns: finished answers not read to the end yet, oldest first. */
  unread?: { key: string; text: string }[]
  /** The newest finished answer, read or not. */
  last?: { key: string; text: string }
  /** A turn finished since the last message was sent. */
  answered?: boolean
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

// A comment can sit over an already active composer. Native capture is shared.
const openVoices = reactive(new Map<symbol, boolean>())

type Draft = (text: string, action?: 'send' | 'recover', corrections?: LiveDictation['corrections']) => void
type Pane = { state: VoiceState; send(text: string): boolean; draft: Draft }
type Source = { show(): void; persist(text: string): void; title?: string }
function supportsIosPlayer() {
  return isIosClient() && (window as Window & { ciaoIOSPlaybackControls?: boolean }).ciaoIOSPlaybackControls === true
}
let detached: ReturnType<typeof windowVoice> | undefined

// Keep only the native request and its watchers across keyed ChatPanel mounts.
// Drop the old pane's send and editor callbacks as soon as it goes away.
function windowVoice(key: string, source: Source) {
  const ios = supportsIosPlayer()
  const scope = effectScope(true)
  const pane = shallowRef<Pane>()
  const away: VoiceState = { active: false, loading: false, streaming: false, hasDraft: false, blocked: false }
  const state = new Proxy(away, {
    get: (_, field: keyof VoiceState) => (pane.value?.state ?? away)[field],
  })
  const voice = scope.run(() => createVoice(key, state, text => pane.value?.send(text) ?? false,
    (text, action, hints) => {
      if (pane.value) pane.value.draft(text, action, hints)
      else source.persist(text)
    }, undefined, source.show))!
  const owner = {
    chatId: key,
    get player() {
      if (ios && voice.playing && !state.active) {
        return { paused: voice.readingPaused, toggle: voice.toggleReading, show: source.show, title: source.title }
      }
    },
    stop: () => voice.inline ? voice.saveDictation() : voice.interrupt(),
    editDetached(change: (text: string) => string) {
      if (!pane.value && voice.inline) voice.updateTranscript(change(voice.caption))
    },
  }
  function warn(event: BeforeUnloadEvent) {
    event.preventDefault()
    event.returnValue = true
  }
  const controller = {
    key,
    attach(binding: Pane) {
      if (detached === controller) {
        detached = undefined
        window.removeEventListener('beforeunload', warn)
      }
      pane.value = binding
      onBeforeUnmount(() => {
        if (pane.value !== binding) return
        if (voiceSource.value !== owner) { scope.stop(); return }
        detached = controller
        pane.value = undefined
        if (voice.inline) window.addEventListener('beforeunload', warn)
        voice.setComposing(false)
      })
      return voice
    },
  }
  scope.run(() => {
    watch(() => (!ios && voice.inline) || (!voice.open && !!voice.playing), active => {
      if (active) voiceSource.value = owner
      else if (voiceSource.value === owner) {
        voiceSource.value = undefined
        if (detached === controller) {
          detached = undefined
          window.removeEventListener('beforeunload', warn)
          // Let the native final finish writing its draft before cleanup.
          queueMicrotask(() => scope.stop())
        }
      }
    }, { flush: 'sync' })
  })
  return controller
}

export function useChatVoice(
  key: string, state: VoiceState, send: Pane['send'], draft: Draft,
  // A composer without a chat (Home) starts voice mode its own way.
  startConversation?: () => void,
  source?: Source,
) {
  const mac = window as Window & { ciaoVoiceSourceFocus?: boolean; ciaoBackgroundVoice?: boolean }
  if (source && (supportsIosPlayer() || (mac.ciaoVoiceSourceFocus === true && mac.ciaoBackgroundVoice === true && !isIosClient()))) {
    const controller = detached?.key === key ? detached : windowVoice(key, source)
    return controller.attach({ state, send, draft })
  }
  return createVoice(key, state, send, draft, startConversation)
}

function createVoice(
  key: string, state: VoiceState, send: Pane['send'], draft: Draft,
  startConversation?: () => void, showSource?: () => void,
) {
  const bridge = (window as Window & { webkit?: { messageHandlers?: { ciaoVoice?: NativeVoice } } })
    .webkit?.messageHandlers?.ciaoVoice
  const visible = ref(!document.hidden)
  const macBackground = !!bridge && !isIosClient() &&
    (window as Window & { ciaoBackgroundVoice?: boolean }).ciaoBackgroundVoice === true
  const nativeQueue = !!bridge && isIosClient() &&
    (window as Window & { ciaoBackgroundPlayback?: boolean }).ciaoBackgroundPlayback === true
  const iosPlayer = !!bridge && supportsIosPlayer()
  let backgroundReading = false
  let awaitingResume = false
  // Returning to this chat may reload its history. Keep the outstanding
  // voice answer through that refresh without renewing microphone access.
  let pendingAnswer = false
  const owner = Symbol(key)
  const supportsManual = !!bridge && (window as Window & { ciaoManualVoice?: boolean }).ciaoManualVoice === true
  // Apps that can reopen the microphone after an answer and start on a press.
  const supportsTurns = supportsManual && (window as Window & { ciaoVoiceTurns?: boolean }).ciaoVoiceTurns === true
  const handsFree = useStorage('ciao.voice.handsFree', false)
  function newSession(): Session {
    return { manual: supportsManual && !handsFree.value, heard: latest(), muted: false, waiting: false }
  }
  const voice = reactive({
    get micBusy() {
      if (voiceSource.value && voiceSource.value.chatId !== key) return true
      for (const [id, comment] of openVoices) {
        if (id !== owner && (comment || state.dictationOnly)) return true
      }
      return false
    },
    available: !!bridge, canRead: !!bridge,
    supportsManual, turns: supportsTurns, holding: false, hold, handsFree, manual: false, finishing: false, idle: false,
    canPauseReading: iosPlayer || !!(window as Window & { ciaoVoicePause?: boolean }).ciaoVoicePause,
    get inlinePlayback(): boolean { return !!this.playing && (!iosPlayer || state.active) },
    readingPaused: false, toggleReading, dictationPaused: false,
    get inlineRecording(): boolean { return this.inline && !this.preparing && !this.dictationPaused },
    editing: false, reviewing: false, followUp: false, edit, updateTranscript, resumeDictation, dictateFollowUp,
    inline: false, inlineFinal: false, preparing: false, recordingSince: undefined as number | undefined, setComposing,
    selectionEnd: 0, speechCaret: 0, typedRanges: [] as LiveDictation['typedRanges'],
    levels: { mic: [] as number[], output: [] as number[] },
    /** The phrase being read is marked in the chat, on screen. */
    marking: false,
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
  watch(() => voice.open, open => {
    if (open && !state.dictationOnly) loadMarker()
    if (open) openVoices.set(owner, !!state.dictationOnly)
    else openVoices.delete(owner)
  }, { flush: 'sync' })
  let session: Session | undefined
  let conversationActive = false
  function setConversation(active: boolean) {
    if (active === conversationActive) return
    conversationActive = active
    bridge?.postMessage({ op: 'conversation', active })
  }
  let current = ''
  let capture = false
  let inline: LiveDictation | undefined
  let composing = false
  let pendingFinal: VoiceEvent | undefined
  function setComposing(active: boolean) {
    if (!inline) return
    composing = active
    flushFinal()
  }
  function flushFinal() {
    if (composing || !finishAction || !pendingFinal) return
    const result = pendingFinal
    pendingFinal = undefined
    receive(result)
  }
  type Selection = { text: string; start: number; end: number }
  let original = ''
  function showDraft(text: string) {
    if (!inline) return
    voice.selectionEnd = inline.selectionEnd
    voice.speechCaret = inline.speechCaret
    voice.typedRanges = inline.typedRanges
    voice.caption = text
  }
  let prefix = ''
  let edited = false
  const hasTranscript = () => voice.open && (voice.phase === 'dictating' || voice.reviewing)
  let finishAction: 'draft' | 'send' | undefined
  let overlayStop = false
  let exitPrompt: typeof pendingConfirm.value = null
  let finishExit: ((saved: boolean) => void) | undefined
  // On iOS only Fluid inference can finish a recording in the background. The model bridge
  // alone doesn't identify the engine chosen for this recording.
  let iosFluid = false
  const pendingIosFinal = () => iosFluid && (!!inline || (voice.manual && capture)) && !!finishAction &&
    state.active && !state.blocked && !state.loading
  let automaticReply = false
  // A manual turn's finished answer is playing. A later turn waits for it.
  let reading = false
  let playingSince: number | undefined
  let playingRate = 1
  let unattended: ReturnType<typeof setTimeout> | undefined
  let loud: number[] = []
  let heldSince: number | undefined
  // Only explicit Listen owns the message-row Stop button.
  let replyKey = ''
  let chunks: string[] = []
  let previousId = ''
  // Keep only an existing standalone request alive. Starting one still needs a visible pane.
  const standaloneMac = () => macBackground && !session && (!!inline || !!voice.playing)
  const standaloneIos = () => iosPlayer && !session && !!voice.playing
  const keepStandalone = () => (standaloneMac() || standaloneIos()) && (state.active || !!showSource) && !state.blocked
  function sourceFocus(focused: boolean) {
    if (!showSource || !standaloneMac() || !current) return
    if (!focused && finishAction === 'send') finishAction = 'draft'
    bridge?.postMessage({ op: 'sourceFocus', id: current, focused })
  }
  if (showSource) watch(() => state.active, sourceFocus, { flush: 'sync' })
  type Tracker = NonNullable<ReturnType<typeof listenHighlight>>
  let highlight: Tracker | undefined
  let readGeneration = 0
  let markers: ReturnType<Tracker['prepare']> | undefined
  // Chunks still to play before the marked answer starts.
  let unmarked = 0
  function clearHighlight() {
    highlight?.clear()
    highlight = markers = undefined
    unmarked = 0
    voice.marking = false
  }
  function nextMarkers() {
    markers = undefined
    if (unmarked) {
      unmarked--
      return
    }
    markers = highlight?.prepare()
    voice.marking = !!markers?.visible
  }
  // New history can rebuild the answer while it is read.
  watch([() => state.reply, () => state.loading, () => state.active], () => {
    if (highlight) voice.marking = highlight.refresh()
  }, { flush: 'post' })
  function showPhrase(index: number) {
    if (markers) voice.marking = markers.show(index)
  }
  // Loaded when voice mode opens: an answer must not wait for it.
  let marker: typeof listenHighlight | undefined
  const canMark = () => !!(window as Window & { ciaoVoicePhrases?: boolean }).ciaoVoicePhrases &&
    !!globalThis.CSS?.highlights && typeof Highlight !== 'undefined'
  function loadMarker() {
    if (!marker && canMark()) void import('../lib/listenHighlight').then(m => { marker = m.listenHighlight }, () => {})
  }
  /** Mark a manual turn's answer. Apps reject markers while they monitor the microphone. */
  function markAnswer(key: string, text: string, playing = ''): Tracker | undefined {
    const body = voice.manual && marker && canMark() ? state.replyBody?.(key) : undefined
    return body ? marker!(body, { rest: speechChunks(text).join(' '), playing, find: () => state.replyBody?.(key) }) : undefined
  }
  let afterSpeech: (() => void) | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let sentenceTimer: ReturnType<typeof setTimeout> | undefined
  let live: Narration | undefined
  const active = () => state.active && visible.value
  const ready = (dictation = false) => active() && !state.blocked && !state.loading && (dictation || !state.hasDraft)
  const latest = () => state.reply?.key ?? ''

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
    if (!session || voice.editing || !capture || !current || !voice.caption || !active() || voice.muted) return
    silence()
    bridge?.postMessage({ op: 'extend', id: current })
  }
  function cancel() {
    readGeneration++
    backgroundReading = false
    voice.readingPaused = false
    voice.dictationPaused = overlayStop = false
    previousId = ''
    pendingMarker = undefined
    clearHighlight()
    exitPrompt?.resolve(false)
    exitPrompt = null
    finishExit?.(false)
    finishExit = undefined
    iosFluid = false
    finishAction = undefined
    voice.finishing = voice.idle = false
    reading = false
    playingSince = undefined
    attended()
    dropHold()
    silence()
    clearTimeout(sentenceTimer)
    clearTimeout(timer)
    const id = current
    current = ''
    inline = undefined
    composing = false
    pendingFinal = undefined
    original = ''
    voice.inline = false
    voice.recordingSince = undefined
    voice.preparing = false
    voice.typedRanges = []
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
    awaitingResume = false
    pendingAnswer = false
    if (session?.manual) session.needsGesture = true
    if (session) session.unread = undefined
    const recovered = preserve && hasTranscript()
      ? inline ? (voice.caption !== original ? voice.caption : undefined) : voice.caption.trim() || undefined
      : undefined
    if (voice.reviewing || voice.followUp) sessions.delete(key)
    voice.editing = voice.reviewing = voice.followUp = false
    prefix = ''
    live = undefined
    setConversation(false)
    cancel()
    session = undefined
    voice.manual = false
    voice.open = false
    voice.error = ''
    if (recovered !== undefined) draft(recovered, 'recover')
  }
  function end() {
    sessions.delete(key)
    leave(false)
    bridge?.postMessage({ op: 'end' })
  }
  function saveDictation() {
    if (!hasTranscript()) return
    leave()
    bridge?.postMessage({ op: 'end' })
  }
  function requestEnd() {
    if (voice.manual) return end()
    // Standalone capture has only manual edits in the field until Stop.
    if (inline) return saveDictation()
    if (hasTranscript() && voice.caption.trim()) return confirmDictationExit(true)
    if (voice.followUp) return cancelFollowUp()
    end()
  }
  function confirmDictationExit(discard = false) {
    if (!discard && showSource && standaloneMac()) return
    if (!hasTranscript()) return
    if (finishExit && !discard) return Promise.resolve(false)
    // A native final can arrive while the dialog is open, even after Send.
    if (finishAction === 'send') finishAction = 'draft'
    const answer = discard
      ? askConfirm(t('Your dictated words will be lost. Your original draft will stay.'), {
          title: 'Discard dictation?', confirmLabel: 'Discard', cancelLabel: voice.reviewing ? 'Keep editing' : 'Keep dictating', destructive: true,
        })
      : askConfirm(t('The words recognized so far will stay in this chat as an unsent draft.'), {
          title: 'Stop dictation and leave?', confirmLabel: 'Stop and leave', cancelLabel: voice.reviewing ? 'Keep editing' : 'Keep dictating',
        })
    const prompt = exitPrompt = pendingConfirm.value
    return answer.then(confirmed => {
      if (exitPrompt !== prompt || !hasTranscript()) return false
      exitPrompt = null
      if (!confirmed) return false
      if (discard && voice.followUp) cancelFollowUp()
      else if (discard) end()
      else if (inline && !voice.preparing && current && capture) {
        // Keep the composer mounted until its final is persisted or capture fails.
        return new Promise<boolean>(resolve => {
          finishExit = resolve
          finishCapture('draft')
        })
      } else saveDictation()
      return true
    })
  }
  function fail(text: string) {
    if (voice.followUp && !voice.caption.trim() && !voice.editing) {
      cancelFollowUp()
      voice.error = text
      return
    }
    if (voice.reviewing) {
      cancel()
      voice.editing = true
      voice.error = text
      return
    }
    if (inline || (hasTranscript() && voice.caption.trim())) {
      saveDictation()
      voice.error = text
      return
    }
    cancel()
    // An empty recording must not lose the answers it interrupted.
    if (session && !capture) session.unread = undefined
    if (!voice.open) { voice.error = text; return }
    setConversation(false)
    voice.phase = 'error'
    voice.caption = text
  }
  function listen(dictation = false, selection?: Selection) {
    cancel()
    if (!bridge || !ready(dictation) || (!dictation && state.streaming && !live?.skipped)) return
    setConversation(!!session)
    if (voice.muted || session?.needsGesture) {
      voice.phase = 'paused'
      voice.caption = voice.muted ? t('Microphone muted') : t('Select Resume to keep talking.')
      return
    }
    voice.phase = dictation && !voice.manual ? 'dictating' : 'listening'
    if (dictation && !session) {
      original = selection?.text ?? ''
      inline = new LiveDictation(selection ?? { text: '', start: 0, end: 0 })
      voice.inlineFinal = false
      showDraft(original)
      voice.inline = true
      voice.recordingSince = performance.now()
    } else voice.caption = prefix
    edited = false
    capture = true
    current = requestID()
    if (voice.manual) voice.preparing = true
    bridge.postMessage({ op: 'listen', id: current,
      // A manual turn uses the dictation model, so it needs the same language choice.
      language: session && !voice.manual ? voice.language : dictationLanguage(voice.language, locale.value),
      ...(!session ? { continuous: true, ...(macBackground ? { background: true } : {}) }
        : voice.manual ? { manual: true } : {}) })
  }
  function nextChunk() {
    voice.progress = ''
    const text = chunks[0]
    if (!text) {
      previousId = ''
      voice.readingPaused = false
      pendingMarker = undefined
      clearHighlight()
      replyKey = ''
      voice.playing = ''
      const done = afterSpeech
      afterSpeech = undefined
      done?.()
      return
    }
    capture = false
    playingSince = undefined
    playingRate = voice.rate
    const id = current = requestID()
    if (voice.open) {
      voice.phase = 'speaking'
      voice.caption = text
    }
    nextMarkers()
    bridge?.postMessage({ op: 'speak', id, text, language: voice.language, rate: voice.rate, output: voice.output,
      ...(standaloneIos() ? { standalone: true } : {}),
      ...(standaloneMac() ? { background: true, ...(previousId ? { previousId } : {}) } : {}),
      ...(nativeQueue && chunks.length > 1 ? { remaining: chunks.slice(1),
        ...(highlight ? { remainingPhrases: highlight.phrases.slice(1) } : {}) } : {}),
      ...(markers ? { phrases: markers.phrases } : {}),
      ...(automaticReply && !voice.manual && replyKey !== 'update' ? { monitor: !voice.muted } : {}) })
    if (!state.active) sourceFocus(false)
  }
  function appendSpeech(text: string, tracker?: Tracker) {
    const remaining = tracker?.chunks ?? speechChunks(text)
    if (tracker) {
      clearHighlight()
      highlight = tracker
      unmarked = Math.max(0, chunks.length - 1)
      // The sentence already playing has no markers of its own.
      voice.marking = tracker.passage()
    }
    chunks.push(...remaining)
    if (nativeQueue && remaining.length) bridge?.postMessage({ op: 'appendSpeech', id: current, remaining,
      ...(tracker ? { remainingPhrases: tracker.phrases } : {}) })
  }
  function speak(id: string, text: string, done: () => void, conversational = false, tracker?: Tracker) {
    cancel()
    highlight = tracker
    automaticReply = conversational
    voice.error = ''
    if (conversational) replyKey = id
    else voice.playing = id
    chunks = tracker?.chunks ?? speechChunks(text)
    afterSpeech = done
    nextChunk()
  }
  let pendingMarker: number | undefined
  function toggleReading() {
    if (!voice.canPauseReading || !voice.playing || capture || (!active() && !(standaloneIos() && visible.value))) return
    setReadingPaused(!voice.readingPaused)
    // The end of a native request can race Pause. Hold the next request
    // until Play instead of restarting the completed audio.
    if (!current) {
      if (!voice.readingPaused) nextChunk()
      return
    }
    bridge?.postMessage({ op: voice.readingPaused ? 'pause' : 'resume', id: current })
  }
  function setReadingPaused(paused: boolean) {
    voice.readingPaused = paused
    if (!paused && pendingMarker != null) {
      showPhrase(pendingMarker)
      pendingMarker = undefined
    }
  }
  async function read(id: string, text: string, body?: Element | null) {
    if (!active() || !voice.canRead || voice.micBusy) return
    if (voice.manual && current && capture) return
    if (voice.playing === id) { interrupt(); return }
    // Older Mac bridges reject unknown keys. Load the range mapper only
    // for explicit Listen on a client that advertises playback markers.
    let tracker: Tracker | undefined
    if (body && canMark()) {
      const generation = ++readGeneration
      const module = await import('../lib/listenHighlight').catch(() => null)
      if (generation !== readGeneration || !active() || voice.micBusy) return
      tracker = module?.listenHighlight(body)
      if (!tracker?.chunks.length) tracker = undefined
    }
    if (voice.open && (!session || voice.reviewing || voice.followUp)) leave()
    // Choosing a message to read replaces the answer that was playing.
    if (reading) session?.unread?.shift()
    speak(id, text, () => {
      if (session?.manual && !session.waiting && !state.streaming && !session.unread?.length) {
        session.answered = false
        afterReply(false)
      }
      else if (session) reconcile()
    }, false, tracker)
    tracker?.enableSeeking(() => {
      voice.readingPaused = false
      pendingMarker = undefined
      chunks = tracker.chunks
      // A new speak ID replaces the native queue and retires late markers.
      nextChunk()
    }, () => state.replyBody?.(id))
  }
  function narrate(stable = false) {
    clearTimeout(sentenceTimer)
    if (voice.reviewing || voice.followUp || !live || !session || session.needsGesture ||
        !state.streaming || !ready() || !voice.sound || live.skipped) return
    // A short step can commit between Vue renders. Read the same main-agent
    // text shown under Working, using the streaming prefix to avoid a replay.
    const committed = !state.liveText?.trim()
    const text = (committed ? state.update : state.liveText) ?? ''
    if (committed && live.prior.some(step => step.trim() === text.trim())) return
    if (text.trim() && live.source && !text.startsWith(live.source.trimEnd())) {
      // A tool committed this step. ACP may include its entire text (even an
      // incomplete tail) before the next step in the result.
      live.prior.push(live.source)
      live.prefix = ''
    }
    if (text.trim()) live.source = text
    if (live.rest && !current) {
      const rest = live.rest
      live.rest = undefined
      say(rest)
      return
    }
    // The stream can clear before the saved reply arrives. Retain the actual
    // spoken prefix until a new step replaces it or the reply settles.
    if (!text.trim()) return
    // Deltas accumulate in the store. A committed step can disappear on
    // the next tool call, so queue it before that happens.
    if (current && (!committed || !automaticReply || reading || capture)) return
    const pending = text.slice(live.prefix.length)
    const part = committed && !live.prefix ? pending.trimEnd()
      : completeSentences(stable || committed ? pending + ' ' : pending)
    if (!part) {
      // Allow time for a decimal, URL or punctuation split across deltas.
      if (!stable && /[.!?]["'”’*_)]*$/.test(pending) && !/\d\.$/.test(pending)) {
        sentenceTimer = setTimeout(() => narrate(true), 250)
      }
      return
    }
    live.prefix += part
    if (current) appendSpeech(part)
    else say(part, committed || state.commentary)
  }
  function say(part: string, progress = false) {
    if (live) live.part = part
    speak(progress ? 'update' : 'stream', part, () => {
      voice.phase = 'thinking'
      voice.caption = ''
      voice.levels.mic.length = voice.levels.output.length = 0
      narrate()
    }, true)
  }
  watch([() => voice.open && state.liveText, () => voice.open && state.update], () => narrate(), { flush: 'post' })
  /** Where to pick up `text` again: the last sentence end that has surely played. */
  function played(text: string) {
    if (playingSince === undefined) return 0
    // Slower than any voice, so a word may repeat but none is lost. A digit or
    // a Chinese, Japanese or Korean character takes longer to say than a letter.
    let time = (performance.now() - playingSince) / 1000 * 11 * playingRate
    let length = 0
    while (length < text.length && time > 0) time -= /[\d\u3000-\u9fff\uac00-\ud7af\uff00-\uffef]/.test(text[length++]) ? 4 : 1
    return completeSentences(text.slice(0, length)).length
  }
  /** Recording over an answer pauses it: keep what was not heard yet. */
  function keepPlace() {
    if (!session || capture || !current || !automaticReply || !voice.sound) return
    const answer = reading ? session.unread?.[0] : undefined
    if (answer) {
      answer.text = [chunks[0].slice(played(chunks[0])), ...chunks.slice(1)].join(' ').trim()
      if (!answer.text) session.unread?.shift()
    }
    else if (live?.part) live.rest = live.part.slice(played(live.part)).trim() || undefined
  }
  /**
   * Manual turns answer in order. Take a finished answer as soon as it
   * arrives: the next one replaces it in `state.reply`, perhaps while an
   * earlier one is still playing or the person is talking.
   */
  function collect() {
    const reply = state.reply
    if (!session?.manual || !reply || reply.key === session.heard) return
    const { narration, last } = session
    session.narration = live = undefined
    session.heard = reply.key
    session.last = { ...reply }
    session.answered = true
    if (!state.streaming && !state.queued) session.waiting = false
    if (!voice.sound || (session.needsGesture && !awaitingResume) || narration?.skipped) return
    // The saved text of the same turn can still grow. Read only what is new.
    const turn = (key = '') => key.includes(':') ? key.slice(0, key.indexOf(':')) : undefined
    let text = last && turn(last.key) && turn(last.key) === turn(reply.key) && reply.text.startsWith(last.text)
      ? reply.text.slice(last.text.length) : reply.text
    if (narration) text = [narration.rest, unspoken(text, narration)].filter(Boolean).join(' ')
    // The last sentence can still be playing when the turn ends. Keep the answer
    // until it is heard, or the next turn would cut it off.
    const playing = !!narration && !!current && !capture && automaticReply
    if (playing || speechChunks(text).length) (session.unread ??= []).push({ key: reply.key, text })
  }
  /** Read the oldest unread answer. True while one is playing. */
  function readNext(): boolean {
    // A message the person chose to hear plays to its end first.
    if (reading || voice.playing) return true
    if (!voice.sound && session) session.unread = undefined
    const answer = session?.unread?.[0]
    if (!answer) return false
    const done = () => {
      reading = false
      if (!session) return
      session.unread?.shift()
      voice.phase = 'thinking'
      voice.caption = ''
      reconcile()
    }
    if (automaticReply && current) {
      // Finish the sentence being read first.
      replyKey = answer.key
      appendSpeech(answer.text, markAnswer(answer.key, answer.text, chunks.join(' ')))
      // What a follow-up keeps now includes that sentence.
      afterSpeech = done
    } else {
      speak(answer.key, answer.text, done, true, markAnswer(answer.key, answer.text))
    }
    reading = true
    return true
  }
  function attended() {
    clearTimeout(unattended)
    unattended = undefined
    loud = []
  }
  /** Open the next turn without a press. It still records until Send. */
  function listenAgain() {
    listen()
    if (!current || !capture) return
    unattended = setTimeout(() => {
      if (!unattended || finishAction) return
      cancel()
      voice.phase = 'paused'
      voice.caption = ''
      voice.idle = true
      reconcile()
    }, UNATTENDED_MS)
  }
  function afterReply(again = true) {
    if (voice.manual) {
      cancel()
      if (again && supportsTurns && voice.follow && !voice.muted && !session?.needsGesture && !state.queued && ready()) {
        listenAgain()
        return
      }
      voice.phase = 'paused'
      voice.caption = ''
      voice.idle = !session?.needsGesture
    } else if (voice.follow) listen()
    else end()
  }
  function reconcile() {
    if (backgroundReading) return
    if (session && ready()) collect()
    if (voice.reviewing || voice.followUp || !session || !ready()) return
    voice.manual = session.manual
    if (voice.manual && current && capture) return
    if ((voice.manual || awaitingResume) && session.needsGesture) {
      if (pendingAnswer) {
        if (reading) return
        if (session.unread?.length) {
          pendingAnswer = false
          readNext()
          return
        }
        if (session.answered) pendingAnswer = false
      }
      voice.phase = 'paused'
      voice.caption = ''
      return
    }
    if (voice.phase !== 'error') setConversation(true)
    if (voice.manual && readNext()) return
    if (session.waiting && state.queued && !state.streaming) {
      // Between queued turns the store briefly has no active stream.
      cancel()
      session.heard = latest()
      session.waiting = 'queued'
      session.narration = live = undefined
      voice.phase = 'thinking'
      voice.caption = ''
      return
    }
    if (state.streaming) {
      if (live) { narrate(); return }
      live = session.narration ??= { prefix: '', source: '', prior: [], skipped: false }
      session.waiting = 'running'
      cancel()
      voice.phase = 'thinking'
      voice.caption = ''
      narrate()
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
      afterReply()
      return
    }
    if (reply && reply.key !== session.heard) {
      session.waiting = false
      const finish = () => {
        if (!session) return
        session.heard = reply.key
        afterReply()
      }
      // Native speak replaces current playback atomically. An explicit Stop
      // here would revoke the next conversational microphone request.
      if (voice.sound) {
        const remaining = previous ? unspoken(reply.text, previous) : reply.text
        if (previous && automaticReply && current) {
          replyKey = reply.key
          appendSpeech(remaining)
          afterSpeech = finish
          return
        }
        speak(reply.key, remaining, finish, true)
      }
      else finish()
    } else if (session.waiting === 'running') {
      session.waiting = false
      fail(t('The turn ended without a reply. Tap to resume listening.'))
    } else if (session.waiting === 'queued') {
      voice.phase = 'thinking'
      voice.caption = ''
      clearTimeout(timer)
      timer = setTimeout(() => {
        if (session?.waiting) fail(t('Still waiting for a reply. Check the chat before trying again.'))
      }, 30000)
    } else if (voice.manual && session.answered) {
      session.answered = false
      afterReply()
    } else if (!current && !voice.idle) listen()
  }
  function start(dictation = false, selection?: Selection) {
    if (!bridge || voice.micBusy || !ready(dictation) || (!dictation && state.streaming)) return
    sessions.delete(key)
    leave()
    voice.open = true
    voice.muted = false
    if (!dictation) {
      session = newSession()
      voice.manual = session.manual
      sessions.set(key, session)
    }
    listen(dictation, selection)
  }
  function receive(event: VoiceEvent) {
    const { id, type, text, mic, output, reason } = event
    // Native releases its idle hold on errors, even when the conversation
    // survives (a failed follow-up or editable take).
    if (type === 'error' && conversationActive && id && id === current) {
      conversationActive = false
      if (voice.reviewing || voice.followUp) setConversation(true)
    }
    if (!id || current !== id) return
    if (nativeQueue && !capture && type === 'chunk' && chunks.length > 1) {
      chunks.shift()
      playingSince = undefined
      pendingMarker = undefined
      nextMarkers()
      if (voice.open) voice.caption = chunks[0]
      return
    }
    if (backgroundReading && (type === 'end' || type === 'error')) {
      // Never follow a background read with another message or a microphone request.
      if (reading) session?.unread?.shift()
      current = ''
      cancel()
      if (session) {
        if (!session.manual) session.heard = latest()
        if (live && !pendingAnswer) live.skipped = true
        voice.phase = 'paused'
        voice.caption = ''
        if (pendingAnswer && type === 'end') reconcile()
      }
      if (type === 'error') voice.error = text || t('Audio unavailable. Check device permissions.')
      return
    }
    const backgroundFinal = !visible.value && pendingIosFinal() && (type === 'final' || type === 'error')
    const standalone = keepStandalone()
    if (!active() && !backgroundFinal && !standalone) return
    if (standalone) {
      if (type === 'showSource' && macBackground) { showSource?.(); return }
      if (type === 'revealReading' && voice.playing) {
        const tracker = highlight
        requestAnimationFrame(() => {
          if (tracker === highlight) tracker?.reveal(range => state.revealReading?.(range))
        })
        return
      }
      if (type === 'paused' || type === 'resumed') {
        if (inline) {
          voice.dictationPaused = type === 'paused'
          voice.levels.mic.length = 0
        } else setReadingPaused(type === 'paused')
        return
      }
      if (inline && type === 'finishDraft') {
        overlayStop = true
        voice.preparing = false
        if (finishAction) finishAction = 'draft'
        finishCapture('draft')
        return
      }
      if (!capture && type === 'stopped') {
        current = ''
        cancel()
        return
      }
    }
    // Older bridges begin capture immediately and never send these events.
    if ((inline || (voice.manual && capture)) && (type === 'preparing' || type === 'recording')) {
      voice.preparing = type === 'preparing'
      voice.recordingSince = voice.preparing || finishAction ? undefined : voice.recordingSince ?? performance.now()
      iosFluid = type === 'recording' && text === 'fluid' && isIosClient()
      return
    }
    if (type === 'phrase' && text && /^\d+$/.test(text)) {
      if (voice.readingPaused) pendingMarker = Number(text)
      else showPhrase(Number(text))
      return
    }
    if (voice.editing && type !== 'final' && type !== 'error') return
    if (type === 'level') {
      if (!voice.muted && (capture || automaticReply)) appendLevel(voice.levels.mic, mic)
      if (unattended && capture && Number(mic) >= SPEECH_LEVEL) {
        // Sound that goes on is a person, not a door. From then on only Send ends it.
        const now = performance.now()
        loud = [...loud.filter(at => now - at < 2000), now]
        if (loud.length >= 5 && now - loud[0] >= 300) attended()
      }
      if (!capture && voice.open) appendLevel(voice.levels.output, output)
      // Not every voice reports that it is ready.
      if (!capture && Number(output) > 0) playingSince ??= performance.now()
      return
    }
    if (!capture && (type === 'loading' || type === 'ready' || type === 'fallback')) {
      // Keep playback interruptible while native prepares the current chunk.
      // This caption stays English: the voice components match its opening words.
      voice.progress = type === 'loading' ? text || 'Preparing voice…' : ''
      if (type === 'ready') playingSince ??= performance.now()
      if (voice.open) voice.caption = voice.progress || chunks[0]
      if (type === 'fallback') voice.error = text || t('Phonon unavailable. Using Apple instead.')
      return
    }
    if (type === 'interrupt') {
      if (voice.manual || !automaticReply || replyKey === 'update' || !session || voice.muted || !ready()) return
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
    if (type === 'error' && reason === 'activation' && session && capture && !voice.reviewing && !voice.followUp) {
      current = ''
      session.needsGesture = true
      listen()
      return
    }
    if (type === 'error') { fail(text || t('Audio unavailable. Check device permissions.')); return }
    if (!capture && type === 'end') {
      if (standaloneMac()) previousId = id
      current = ''
      pendingMarker = undefined
      chunks.shift()
      if (!voice.readingPaused || !chunks.length) nextChunk()
      return
    }
    if (!capture || (!ready(!session) && !backgroundFinal && !standalone) || voice.muted) return
    if (voice.manual && (type !== 'final' || finishAction !== 'send')) return
    if (type === 'silence') { if (session) silence(Number(text)); return }
    if (type === 'partial') {
      if (!inline) voice.caption = appendTake(text)
      return
    }
    if (type !== 'final') return
    if (inline && (!finishAction || composing)) {
      // A recognizer may end early. Keep the first final private until Stop
      // or Send and allow any IME replacement to rebase the insertion first.
      pendingFinal ??= event
      if (finishAction === 'send') finishAction = 'draft'
      return
    }
    silence()
    current = ''
    voice.finishing = false
    voice.levels.mic.length = 0
    clearTimeout(timer)
    if (voice.reviewing) {
      if (!edited && text?.trim()) voice.caption = appendTake(text)
      voice.editing = true
      return
    }
    let words = text?.trim()
    if (inline) {
      if (words) showDraft(inline.recognize(words))
      voice.inlineFinal = !inline.awaitingSpeech
      if (!voice.inlineFinal && finishAction === 'send') finishAction = 'draft'
      words = voice.caption
      if (finishExit) {
        const resolve = finishExit
        finishExit = undefined
        saveDictation()
        resolve(true)
        return
      }
      if (!words.trim()) {
        const cleared = edited && original !== ''
        end()
        if (cleared) draft(words)
        return
      }
    }
    if (!words) { fail(t('No speech detected. Try again.')); return }
    if (!session || (voice.followUp && (finishAction === 'draft' || exitPrompt))) {
      const action = exitPrompt ? 'recover' : finishAction === 'send' ? 'send' : undefined
      const hints = !exitPrompt && edited ? inline?.corrections : undefined
      end()
      if (hints?.length) draft(words, action, hints)
      else if (action) draft(words, action)
      else draft(words)
      return
    }
    sendVoice(words)
  }
  function sendVoice(words: string) {
    if (!session) return
    if (voice.manual) {
      // The answer it interrupted, or that arrived meanwhile, is read first.
      voice.followUp = false
      voice.muted = session.muted
      collect()
      session.answered = false
      // That turn is over, with or without an answer.
      if (!state.streaming) session.narration = live = undefined
    } else if (voice.followUp) {
      voice.followUp = false
      voice.muted = session.muted
      session.heard = latest()
      // If the old turn settled during capture, send starts a fresh turn.
      // Otherwise ignore its eventual result and wait for the queued answer.
      if (!state.streaming) session.narration = live = undefined
      else {
        live = session.narration ??= { prefix: '', source: '', prior: [], skipped: true }
        live.skipped = true
      }
    }
    session.waiting = 'queued'
    voice.phase = 'thinking'
    voice.caption = ''
    if (!send(words)) { end(); draft(words); return }
    reconcile()
  }
  function dictateFollowUp() {
    if (!session || !ready() || voice.micBusy) return
    if (voice.manual) {
      if (voice.muted || (session.needsGesture && !backgroundReading) || !['thinking', 'speaking'].includes(voice.phase)) return
      if (backgroundReading) {
        awaitingResume = false
        session.needsGesture = false
      }
      // Retire playback before opening input. Keep ownership of the mic
      // through stream updates, including a reply settling during capture.
      keepPlace()
      voice.followUp = true
      listen(true)
      return
    }
    if (voice.phase !== 'thinking') return
    // This click authorizes just this recording. Keep the session's mute preference.
    voice.followUp = true
    voice.muted = false
    session.needsGesture = false
    listen(true)
  }
  function cancelFollowUp() {
    if (!session) return
    cancel()
    voice.followUp = voice.editing = voice.reviewing = false
    prefix = ''
    voice.muted = session.muted
    voice.phase = 'thinking'
    voice.caption = ''
    reconcile()
  }
  function appendTake(text = '') {
    return prefix + (text && /\S$/.test(prefix) ? ' ' : '') + text
  }
  function edit() {
    if (voice.manual || !current || !capture || inline || voice.editing) return
    // Take ownership before finish: even a pending Send must now return to review.
    voice.reviewing = voice.editing = true
    finishCapture('draft')
  }
  function updateTranscript(text: string) {
    if (inline && current && capture) {
      if (finishAction === 'send') finishAction = 'draft'
      edited = true
      inline.edit(text)
      showDraft(text)
      return
    }
    if (!voice.editing) return
    // Let finish complete to preserve native follow-up activation, but ignore its text.
    edited = true
    voice.caption = text
  }
  function resumeDictation() {
    if (voice.dictationPaused && current && inline && active() && !finishAction) {
      bridge?.postMessage({ op: 'resume', id: current })
      return
    }
    if (!voice.editing || !ready(!session) || (session && !voice.followUp && state.streaming && !live?.skipped)) return
    prefix = voice.caption
    voice.editing = false
    listen(!session || voice.followUp)
  }
  function acceptEdit(action: 'draft' | 'send') {
    const words = voice.caption.trim()
    if (!words || !ready(!session) || exitPrompt) return
    if (session && action === 'send') {
      cancel()
      voice.reviewing = voice.editing = false
      prefix = ''
      session.heard = latest()
      sendVoice(words)
    } else {
      end()
      if (action === 'send') draft(words, action)
      else draft(words)
    }
  }
  function sendDictation() {
    if (voice.editing) return acceptEdit('send')
    if (voice.open && voice.phase === 'dictating') finishCapture('send')
  }
  function finishCapture(action: 'draft' | 'send') {
    if (voice.preparing || (inline && action === 'send' && (overlayStop || finishExit || exitPrompt || !active()))) return
    if (inline && !composing && finishAction === 'draft' && action === 'send') {
      finishAction = 'send'
      return
    }
    if (!current || !capture || finishAction) return
    finishAction = action
    voice.finishing = voice.manual
    voice.recordingSince = undefined
    silence()
    if (inline && composing) finishAction = 'draft'
    if (pendingFinal) return flushFinal()
    bridge?.postMessage({ op: 'finish', id: current })
  }
  function submit() {
    if (voice.editing) return acceptEdit('draft')
    if (voice.phase === 'error' || voice.phase === 'paused') {
      if (session) session.needsGesture = false
      if (voice.muted) mute()
      else resumeListening()
    } else if (voice.manual) {
      if (voice.phase === 'listening' && !voice.muted) finishCapture('send')
    } else finishCapture('draft')
  }
  /**
   * Press and hold to talk, release to send. A short press, or a release
   * before the microphone is ready, leaves the recording on until Send.
   */
  function hold(pressed: boolean | null) {
    if (pressed) {
      dictateFollowUp()
      startHold()
    } else if (pressed === null) dropHold() // The system took the touch away.
    else releaseHold()
  }
  function startHold() {
    if (!supportsTurns || !voice.manual || !capture || !current) return
    heldSince = performance.now()
    voice.holding = true
  }
  function dropHold() {
    heldSince = undefined
    voice.holding = false
  }
  function releaseHold() {
    const since = heldSince
    dropHold()
    if (since !== undefined && performance.now() - since >= HOLD_MS && voice.phase === 'listening') finishCapture('send')
  }
  function released(e: KeyboardEvent) {
    if (e.key !== ' ' || heldSince === undefined) return
    e.preventDefault()
    releaseHold()
  }
  function resumeListening() {
    pendingAnswer = false
    if (awaitingResume) {
      awaitingResume = false
      if (session?.manual && session.unread?.length) { reconcile(); return }
    }
    if ((voice.manual || nativeQueue) && state.streaming) {
      voice.followUp = true
      listen(true)
    } else listen(!session)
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
    if (voice.manual && voice.followUp && voice.muted) {
      cancelFollowUp()
      return
    }
    if (!voice.manual && automaticReply && replyKey !== 'update' && current) {
      voice.levels.mic.length = 0
      bridge?.postMessage({ op: 'monitor', id: current, enabled: !voice.muted })
    }
    if (!voice.playing && !replyKey && voice.phase !== 'thinking') {
      if (voice.manual && !voice.muted) resumeListening()
      else listen()
    }
  }
  function toggleSound() {
    voice.sound = !voice.sound
    if (!voice.sound && voice.phase === 'thinking') {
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
    if (document.hidden && standaloneMac() && finishAction === 'send') finishAction = 'draft'
    // WebKit revokes capture when the native window is fully covered.
    // Returning to the window isn't itself a trusted microphone gesture.
    // A manual turn already sent with a tap keeps its place: native returns the
    // words once the page is visible, and the reply can then be read aloud.
    const sent = !!session && pendingIosFinal()
    if (document.hidden && isIosClient() && session?.manual && session.waiting &&
        !sent && !(current && capture) && !reading && !voice.playing && !live?.skipped && voice.sound) {
      pendingAnswer = awaitingResume = true
      conversationActive = false
      if (current && !nativeQueue) cancel()
    }
    if (document.hidden && nativeQueue && current && !capture && (voice.playing || automaticReply)) {
      backgroundReading = true
      awaitingResume = !!session
      conversationActive = false
    }
    if (document.hidden && session && !sent) session.needsGesture = true
    if (document.hidden && sent) conversationActive = false
    if (document.hidden && !sent && pendingIosFinal()) finishAction = 'draft'
    visible.value = !document.hidden
  }
  function pageHide() {
    if (!standaloneMac() && !standaloneIos()) return
    if (inline) saveDictation()
    else leave()
  }
  function shortcut(e: KeyboardEvent) {
    // A held Space repeats. It must not scroll the page.
    if (e.repeat && e.key === ' ' && voice.holding) { e.preventDefault(); return }
    if (!active() || !bridge || e.defaultPrevented || e.repeat || e.isComposing) return
    if (voice.manual && (e.key === 'Enter' || e.key === ' ')) {
      if (e.keyCode === 229 || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey ||
          !ready() || voice.micBusy || voice.muted || session?.needsGesture || pendingConfirm.value ||
          !manualKeyTarget(e) ||
          document.querySelector('[aria-modal="true"], dialog[open]')) return
      if (voice.phase === 'error' || (voice.phase === 'paused' && !voice.idle)) return
      // The iOS app opens the microphone only for a tap. A key can still send.
      if (isIosClient() && voice.phase !== 'listening') return
      e.preventDefault()
      if (voice.phase === 'thinking' || voice.phase === 'speaking') dictateFollowUp()
      else if (e.key === ' ' && unattended && supportsTurns) {
        // The microphone opened by itself just before this press.
        attended()
        startHold()
        return
      } else submit()
      if (e.key === ' ' && voice.followUp) startHold()
      return
    }
    if (e.code === 'KeyV' && e.ctrlKey && e.altKey && !e.shiftKey && !e.metaKey) {
      e.preventDefault()
      if (voice.open) void requestEnd()
      else if (startConversation) startConversation()
      else start()
    }
  }
  function manualKeyTarget(e: KeyboardEvent) {
    const focus = document.activeElement
    // WebKit focuses the non-interactive toolbar when its Start button disappears.
    if (focus === document.body) return !document.body.isContentEditable && (e.target === focus || e.target === document || e.target === window)
    return e.target === focus && focus instanceof HTMLElement && !focus.isContentEditable &&
      focus.matches('.composer-bar--voice[role="group"][tabindex="-1"]')
  }
  // A chat created by Home's or /quick's Start voice mode opens in voice mode.
  function claimArmed() {
    if (voiceSource.value && voiceSource.value.chatId !== key) return
    if (!sessions.has(key) && takeArmedVoice(key)) sessions.set(key, newSession())
    return sessions.get(key)
  }
  // Archive can unmount the panel before post-render watchers run. Unlike
  // navigation, it must not leave a resumable conversation behind.
  watch(() => state.archived, archived => {
    if (!archived) return
    sessions.delete(key)
    leave()
  }, { flush: 'sync' })
  // Pane deactivation must still trigger cleanup while the document is hidden.
  watch([() => state.active, visible, () => state.blocked, () => state.loading, () => state.hasDraft, () => state.streaming, () => state.queued, latest, armedVoice], () => {
    if (keepStandalone()) return
    // A same-chat history refresh can temporarily remove the final message.
    // Don't retire a sent turn or its playback while the store refills.
    if (state.loading && active() && !state.blocked && !state.hasDraft && isIosClient() &&
        session?.manual && (session.waiting || reading) && !(current && capture)) return
    if ((backgroundReading || (awaitingResume && (!visible.value || state.loading))) && state.active && !state.blocked) {
      if (awaitingResume && !state.loading) collect()
      return
    }
    if (!visible.value && pendingIosFinal()) return
    if (!active() || state.blocked || state.loading) { leave(); return }
    if (voice.open && !session) return
    if (state.hasDraft) {
      if (session) leave()
      return
    }
    if (!session) {
      session = claimArmed()
      if (!session) return
      voice.open = true
      voice.muted = session.muted
    }
    reconcile()
  }, { flush: 'post' })
  watch(() => voice.language, () => {
    // Changing language should never discard a private, unsubmitted take.
    if (voice.reviewing || voice.manual) return
    if (hasTranscript() && voice.caption.trim()) {
      saveDictation()
      return
    }
    if (current && capture) listen(!session || voice.followUp)
  })
  onMounted(() => {
    window.addEventListener('ciao-voice', onEvent)
    if (macBackground || iosPlayer) window.addEventListener('pagehide', pageHide)
    document.addEventListener('visibilitychange', visibility)
    if (!state.dictationOnly) {
      window.addEventListener('keydown', shortcut)
      window.addEventListener('keyup', released)
      window.addEventListener('blur', dropHold)
    }
    if (ready() && claimArmed()) {
      session = sessions.get(key)!
      voice.open = true
      voice.muted = session.muted
      reconcile()
    }
  })
  function dispose() {
    openVoices.delete(owner)
    window.removeEventListener('ciao-voice', onEvent)
    window.removeEventListener('pagehide', pageHide)
    document.removeEventListener('visibilitychange', visibility)
    window.removeEventListener('keydown', shortcut)
    window.removeEventListener('keyup', released)
    window.removeEventListener('blur', dropHold)
    leave()
  }
  if (showSource) onScopeDispose(dispose)
  else onBeforeUnmount(dispose)
  return voice
}
