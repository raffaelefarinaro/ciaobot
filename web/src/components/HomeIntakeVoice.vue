<template>
  <ChatVoiceButtons
    :has-draft="hasDraft"
    :dictating="voice.inline"
    :paused="voice.dictationPaused" @resume="voice.resumeDictation"
    :cancel-only="voice.preparing || voice.finishing"
    :available="!blocked && !voice.micBusy"
    :can-start-voice="voice.voiceModeAvailable"
    @dictate="voice.inline ? voice.submit() : startDictation()"
    @cancel="voice.requestEnd"
    @start="emit('start')"
  />
</template>

<script setup lang="ts">
// Home's and /quick's Dictate and Start voice mode. `HomeIntake` loads this
// chunk only when the native voice bridge (Ciaobot for Mac and iPhone) is
// present, so Home in a browser never downloads the dictation code.
import { computed, onBeforeUnmount, toRef, watch } from 'vue'
import ChatVoiceButtons from './ChatVoiceButtons.vue'
import { useComposerDictation } from '../composables/useComposerDictation'
import { resizeComposerInput } from '../composables/useComposerInputs'
import { removeLiveInk, renderLiveInk } from '../lib/liveInk'

const props = defineProps<{
  /** The intake textarea dictation types into. */
  input?: HTMLTextAreaElement
  draft: string
  /** Sessions are keyed per composer: `home` or `quick`. */
  variant: string
  blocked: boolean
  hasDraft: boolean
}>()
const emit = defineEmits<{
  'update:draft': [text: string]
  /** Dictation ended with Send: send the draft. */
  submit: []
  /** Start voice mode, from the button or Ctrl+Alt+V. */
  start: []
}>()

const draft = computed({
  get: () => props.draft,
  set: text => emit('update:draft', text),
})
const input = toRef(props, 'input')
const dictation = useComposerDictation(input, draft)
// No chat exists here yet, so this composer only dictates: Start voice mode
// creates the chat, which opens in voice mode.
const voice = dictation.connect({
  key: `composer:${props.variant}`,
  liftOnSend: props.variant !== 'quick',
  state: {
    active: true,
    get blocked() { return props.blocked },
    get hasDraft() { return props.hasDraft },
    loading: false,
    streaming: false,
  },
  resize: () => resizeComposerInput(props.input),
  focus: () => props.input?.focus(),
  send: () => false,
  submit: () => emit('submit'),
  start: () => emit('start'),
})
const { startDictation } = dictation
// Keep the insertion marker aligned as the user edits Home's textarea.
watch([() => props.input, dictation.liveInk, dictation.inputText], ([el, ink], [previous]) => {
  if (previous && previous !== el) removeLiveInk(previous)
  if (el) renderLiveInk(el, ink)
}, { flush: 'post' })
onBeforeUnmount(() => { if (props.input) removeLiveInk(props.input) })

defineExpose({
  voiceActions: computed(() => {
    if (!props.input || props.blocked || !voice.available || voice.open || voice.micBusy) return
    return {
      dictate: startDictation,
      voice: voice.voiceModeAvailable && !props.hasDraft ? () => emit('start') : undefined,
    }
  }),
  /** The textarea's text, including manual edits during capture. */
  text: dictation.inputText,
  inline: computed(() => voice.inline),
  inlineRecording: computed(() => voice.inlineRecording),
  inlineSignal: computed(() => voice.inlineSignal),
  recordingSince: computed(() => voice.recordingSince),
  finishing: computed(() => voice.finishing),
  preparing: computed(() => voice.preparing),
  levels: computed(() => voice.levels.mic),
  open: computed(() => voice.open),
  startComposition: dictation.startComposition,
  finishComposition: dictation.finishComposition,
  sendDictation: () => voice.sendDictation(),
  corrections: dictation.corrections,
  clearCorrections: dictation.clearCorrections,
})
</script>
