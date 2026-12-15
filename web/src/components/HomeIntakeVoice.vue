<template>
  <ChatVoiceButtons
    :dictation-only="comment"
    :has-draft="hasDraft"
    :dictating="voice.inline"
    :available="!blocked && !voice.micBusy"
    @dictate="voice.inline ? voice.submit() : startDictation()"
    @cancel="voice.requestEnd"
    @start="emit('start')"
  />
</template>

<script setup lang="ts">
// Home and /quick offer voice mode; comment bubbles only dictate. Load this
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
  /** Sessions are keyed per composer: `home`, `quick` or `comment`. */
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

const comment = props.variant === 'comment'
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
  state: {
    dictationOnly: comment,
    active: true,
    get blocked() { return props.blocked },
    get hasDraft() { return props.hasDraft },
    loading: false,
    streaming: false,
  },
  resize: () => { if (!comment) resizeComposerInput(props.input) },
  focus: () => props.input?.focus(),
  send: () => false,
  submit: () => emit('submit'),
  start: () => emit('start'),
})
const { startDictation } = dictation
// The chat composer's live ink, on Home's textarea: words typed during
// capture read apart from speech. Repainted after every text change.
const inkRanges = computed(() => !comment && voice.inline && dictation.composition.value === undefined ? voice.typedRanges : undefined)
watch([() => props.input, inkRanges, dictation.inputText], ([el, ranges], [previous]) => {
  if (previous && previous !== el) removeLiveInk(previous)
  if (el) renderLiveInk(el, ranges)
}, { flush: 'post' })
onBeforeUnmount(() => { if (props.input) removeLiveInk(props.input) })

defineExpose({
  /** The textarea's text: the live transcript while dictating, else the draft. */
  text: dictation.inputText,
  inline: computed(() => voice.inline),
  open: computed(() => voice.open),
  startComposition: dictation.startComposition,
  finishComposition: dictation.finishComposition,
  sendDictation: () => voice.sendDictation(),
  discard: () => { if (voice.inline) voice.end() },
  corrections: dictation.corrections,
  clearCorrections: dictation.clearCorrections,
})
</script>
