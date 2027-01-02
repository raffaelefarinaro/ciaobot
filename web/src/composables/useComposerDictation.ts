import { t } from '../i18n'
import { computed, inject, nextTick, onScopeDispose, ref, shallowRef, watch, type Ref } from 'vue'
import { showVoiceSource } from '../lib/voiceSource'
import { writeChatDraft } from '../lib/chatDrafts'
import { useProjectStore } from '../stores/projects'
import type { LiveDictation } from '../lib/liveDictation'
import { finishLiveInk } from '../lib/liveInk'
import { useChatVoice, type VoiceState } from './useChatVoice'
import type { useWindowVoice } from './useWindowVoice'

/** Below this width the on-screen keyboard would cover the page on refocus. */
const REFOCUS_MIN_WIDTH = 768

// Only text inputs have the same selection API as a textarea.
export type WritingField = HTMLTextAreaElement | HTMLInputElement
type DraftRange = { text: string; start: number; end: number; direction?: HTMLTextAreaElement['selectionDirection'] }

export interface ComposerDictationOptions {
  /** The voice session key (a chat id, or a composer that has no chat yet). */
  key: string
  state: VoiceState
  resize(): void
  focus(): void
  /** Form fields can finish after focus has moved on. */
  refocus?: boolean
  /** Voice mode hands a heard turn to the composer's send. */
  send(text: string): boolean
  /** The dictation ended with Send. */
  submit(): void
  /** Save the draft now, for text recovered from an interrupted dictation. */
  persist?(): void
  /** Replaces voice mode's own start for Ctrl+Alt+V (a composer without a chat). */
  start?(): void
  /** The chat a voice error toast belongs to. */
  chatId?: string
  /** Let the final transcript settle in the visible composer before lifting it. */
  liftOnSend?: boolean
}

/**
 * Native dictation straight into a composer's textarea (Ciaobot for Mac and
 * iPhone). The textarea, its focus, selection and draft stay mounted while
 * the microphone runs; manual edits rebase the insertion point, and only the
 * stopped take is written to `draft`. Shared by the chat composer and Home's
 * (and /quick's) intake composer.
 */
export function useComposerDictation(
  input: Ref<WritingField | null | undefined>,
  /** The composer's own draft. Only the final result of a dictation lands here. */
  draft: Ref<string>,
  createVoice: typeof useWindowVoice = useChatVoice,
) {
  const store = useProjectStore()
  // Assigned by connect(). A chat panel binds its text early, before the
  // state its voice session watches exists.
  let voice!: ReturnType<typeof useChatVoice>
  let options!: ComposerDictationOptions
  // The composer and both pickers edit the same text. Only the final result
  // belongs in the draft, whose changes may be saved synchronously.
  const dictation = shallowRef<DraftRange>()
  let speechSelection = { start: 0, end: 0 }
  const inputText = computed<string>({
    get: () => dictation.value && voice.inline ? voice.caption : draft.value,
    set(text) {
      if (dictation.value && voice.inline) voice.updateTranscript(text)
      else draft.value = text
    },
  })
  // Keep spelling evidence only while this exact draft is in the composer.
  // A draft that is a prop (Home) catches up to dictation's own write a
  // render later, so only text dictation did not write drops the evidence.
  let corrections: LiveDictation['corrections'] = []
  let written: string | undefined
  function clearCorrections() {
    corrections = []
    written = undefined
  }
  watch(draft, text => { if (text !== written) clearCorrections() }, { flush: 'sync' })
  const composition = ref<string>()

  let pendingReveal: Animation | undefined
  onScopeDispose(() => pendingReveal?.cancel())
  async function submitFinal(text: string) {
    const el = input.value
    const workspace = store.activeWorkspace
    if (!options.liftOnSend || !el?.animate || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      options.submit()
      return
    }
    // Home writes through a prop. Wait for both the native final and the
    // removal of the recording mirror before measuring the real textarea.
    await nextTick()
    if (!el.isConnected || input.value !== el || workspace !== store.activeWorkspace || draft.value !== text || el.value !== text
      || !options.state.active || options.state.blocked || document.hidden || voice.open) return
    // Keep the hold in the keyframes: WebKit can leave finished pending
    // forever when the animation has a positive endDelay.
    const fade = 170
    const duration = fade + 240
    const reveal = el.animate([
      { opacity: .25 }, { opacity: 1, offset: fade / duration }, { opacity: 1 },
    ], duration)
    pendingReveal = reveal
    const cancel = () => reveal.cancel()
    const stop = watch([draft, input, () => store.activeWorkspace, () => voice.open, () => options.state.active, () => options.state.blocked],
      cancel, { flush: 'sync' })
    document.addEventListener('visibilitychange', cancel)
    window.addEventListener('pagehide', cancel)
    el.addEventListener('compositionstart', cancel)
    try {
      await reveal.finished
    } catch {
      return // An edit, a separate Send or navigation superseded this take.
    } finally {
      if (pendingReveal === reveal) pendingReveal = undefined
      stop()
      document.removeEventListener('visibilitychange', cancel)
      window.removeEventListener('pagehide', cancel)
      el.removeEventListener('compositionstart', cancel)
    }
    if (el.isConnected && workspace === store.activeWorkspace && el.value === text && draft.value === text && options.state.active
      && !options.state.blocked && !document.hidden && !voice.open) options.submit()
  }

  function startDictation() {
    const el = input.value
    const text = inputText.value
    const focused = el && document.activeElement === el
    const range = {
      text,
      start: focused ? el.selectionStart ?? text.length : text.length,
      end: focused ? el.selectionEnd ?? text.length : text.length,
    }
    voice.start(true, range)
    if (voice.inline) {
      // A blurred input appends. Its stale native caret is not a manual edit.
      if (!focused) el?.setSelectionRange(range.start, range.end)
      dictation.value = { ...range, direction: el?.selectionDirection ?? undefined }
      speechSelection = { ...range }
    }
  }
  function followsSpeech(el: WritingField) {
    return el.selectionStart === speechSelection.start && el.selectionEnd === speechSelection.end
  }
  // Anchor a manual selection in the unchanged suffix to the end of the
  // textarea when the final replaces the original selection.
  function rebaseSelection(el: WritingField, text: string): DraftRange {
    const before = el.value
    const delta = text.length - before.length
    let suffix = before.length
    while (suffix > speechSelection.end && suffix + delta > 0 && before[suffix - 1] === text[suffix + delta - 1]) suffix--
    const move = (offset: number) => offset >= suffix ? offset + delta : Math.min(offset, suffix + delta)
    return { text, start: move(el.selectionStart ?? before.length), end: move(el.selectionEnd ?? before.length), direction: el.selectionDirection ?? undefined }
  }
  const dictating = computed(() => voice.open && voice.phase === 'dictating')
  const confirmDictationExit = () => voice.confirmDictationExit()
  function compositionCommitted() {
    voice.setComposing(false)
  }
  function startComposition() {
    const el = input.value
    if (!voice.inline || !el) return
    composition.value = el.value
    voice.setComposing(true)
    // Registered after v-model, so its synthetic input has committed the
    // replacement before we deliver a final. A capture-phase microtask can
    // run too early between native event listeners.
    el.addEventListener('compositionend', compositionCommitted, { once: true })
  }
  // Merge only the IME replacement before Vue's compositionend listener
  // dispatches input, retaining any speech received during composition.
  function finishComposition() {
    const before = composition.value
    composition.value = undefined
    const el = input.value
    if (!el || before === undefined || !voice.inline || before === voice.caption) return
    let start = 0
    while (start < before.length && before[start] === el.value[start]) start++
    let tail = 0
    while (tail < Math.min(before.length, el.value.length) - start && before.at(-1 - tail) === el.value.at(-1 - tail)) tail++
    const caret = el.selectionEnd
    el.value = voice.caption.slice(0, start) + el.value.slice(start, el.value.length - tail) + voice.caption.slice(before.length - tail)
    el.setSelectionRange(caret, caret)
  }

  /** Start the composer's voice session. Call once, during setup. */
  function connect(connected: ComposerDictationOptions) {
    options = connected
    const chatId = options.chatId
    const show = inject(showVoiceSource, (id: string) => { void store.switchChat(id) })
    const chat = chatId ? store.chats.find(c => c.chat_id === chatId) : undefined
    const projectId = chat?.project_id
    const workspace = store.activeWorkspace
    voice = createVoice(options.key, options.state, options.send, (text, action, heard) => {
      if (!dictation.value) {
        if (action === 'recover') {
          inputText.value = [inputText.value, text].filter(Boolean).join(' ')
          options.persist?.()
          return
        }
        // A deferred voice turn already left its text in the composer.
        if (!inputText.value) inputText.value = text
        nextTick(() => { options.resize(); options.focus() })
        return
      }
      const previous = corrections
      if (voice.inlineFinal && action !== 'recover' && input.value && options.state.active && !document.hidden) {
        finishLiveInk(input.value, text, voice.selectionEnd)
      }
      written = text
      draft.value = text
      corrections = action === 'recover' ? [] : [...previous, ...(heard ?? [])]
      const el = input.value
      dictation.value = el && (el.value === text || !followsSpeech(el))
        ? rebaseSelection(el, text)
        : { text, start: voice.selectionEnd, end: voice.selectionEnd }
      if (action === 'recover') options.persist?.()
      if (action === 'send' && !options.state.blocked) void submitFinal(text)
    }, options.start, chatId ? {
      title: chat?.title,
      show: () => show(chatId),
      persist: text => writeChatDraft(chatId, text, undefined, { projectId, workspace }),
    } : undefined)
    if (voice.inline) {
      speechSelection = { start: voice.speechCaret, end: voice.selectionEnd }
      dictation.value = { text: voice.caption, ...speechSelection }
    }
    watch(dictating, (active, _, cleanup) => {
      if (!active) return
      const unregister = store.registerWorkspaceSwitchGuard(async () => confirmDictationExit() ?? true)
      const warn = (event: BeforeUnloadEvent) => {
        event.preventDefault()
        event.returnValue = true
      }
      window.addEventListener('beforeunload', warn)
      window.addEventListener('pagehide', voice.saveDictation)
      cleanup(() => {
        unregister()
        window.removeEventListener('beforeunload', warn)
        window.removeEventListener('pagehide', voice.saveDictation)
      })
    }, { flush: 'sync', immediate: true })
    // Programmatic edits (e.g. attachment tokens) can replace the native
    // value. Preserve the keyboard selection independently of the marker.
    let restoreSelection: (() => void) | undefined
    watch(inputText, text => {
      const el = input.value
      if (!voice.inline || !el || composition.value !== undefined) return
      const { scrollTop } = el
      const selection = el.value !== text && !followsSpeech(el) ? rebaseSelection(el, text) : undefined
      speechSelection = { start: voice.speechCaret, end: voice.selectionEnd }
      if (el.value === text) return
      restoreSelection = () => {
        options.resize()
        if (!selection) {
          el.setSelectionRange(voice.selectionEnd, voice.selectionEnd)
          if (voice.selectionEnd === text.length) el.scrollTop = el.scrollHeight
        } else {
          el.setSelectionRange(selection.start, selection.end, selection.direction)
          el.scrollTop = scrollTop
        }
      }
    })
    watch(inputText, () => {
      restoreSelection?.()
      restoreSelection = undefined
    }, { flush: 'post' })
    watch(() => voice.open, open => {
      if (open || !dictation.value) return
      const range = dictation.value
      dictation.value = undefined
      const composing = composition.value !== undefined
      composition.value = undefined
      const el = input.value
      if (!el || composing || !options.state.active || document.hidden) return
      options.resize()
      if (options.refocus !== false && window.innerWidth >= REFOCUS_MIN_WIDTH) el.focus()
      if (inputText.value === range.text) el.setSelectionRange(range.start, range.end, range.direction)
    }, { flush: 'post' })

    watch(() => voice.error, body => {
      if (body) store.pushToast({ chat_id: options.chatId ?? '', title: t('Voice'), body })
    }, { flush: 'sync' })
    return voice
  }

  return {
    connect,
    /** Valid after connect(). */
    get voice() { return voice },
    inputText,
    liveInk: computed(() => voice.inlineSignal && composition.value === undefined
      ? { typedRanges: voice.typedRanges, speechCaret: voice.speechCaret }
      : undefined),
    dictating,
    startDictation,
    startComposition,
    finishComposition,
    confirmDictationExit,
    /** Spelling corrections heard in the current draft, for its send. */
    corrections: () => corrections,
    clearCorrections,
  }
}
