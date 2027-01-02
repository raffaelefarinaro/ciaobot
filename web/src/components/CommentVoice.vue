<template>
  <Teleport v-if="voice.inlineSignal && input?.parentElement" :to="input.parentElement">
    <DictationWave :levels="voice.levels.mic" :since="voice.recordingSince" :processing="voice.finishing" />
  </Teleport>
  <ChatVoiceButtons
    :dictation-only="!voice.inline"
    :dictating="voice.inline"
    :paused="voice.dictationPaused" @resume="voice.resumeDictation"
    :cancel-only="voice.preparing || voice.finishing"
    :available="!blocked && !voice.micBusy"
    @dictate="toggleDictation"
    @cancel="voice.requestEnd"
  />
</template>

<script setup lang="ts">
// Native dictation for a comment bubble. Loaded lazily only when the comment
// composer is used, so Home and chat never download it up front.
import { computed, onBeforeUnmount, toRef, watch } from 'vue'
import ChatVoiceButtons from './ChatVoiceButtons.vue'
import DictationWave from './DictationWave.vue'
import { removeLiveInk, renderLiveInk } from '../lib/liveInk'
import { useComposerDictation } from '../composables/useComposerDictation'

const props = defineProps<{
  input?: HTMLTextAreaElement
  draft: string
  blocked: boolean
  hasDraft: boolean
}>()
const emit = defineEmits<{
  'update:draft': [text: string]
  submit: []
}>()

const draft = computed({
  get: () => props.draft,
  set: text => emit('update:draft', text),
})
const input = toRef(props, 'input')
const dictation = useComposerDictation(input, draft)
const voice = dictation.connect({
  key: 'composer:comment',
  state: {
    dictationOnly: true,
    active: true,
    get blocked() { return props.blocked },
    get hasDraft() { return props.hasDraft },
    loading: false,
    streaming: false,
  },
  resize: () => {},
  focus: () => props.input?.focus(),
  send: () => false,
  submit: () => emit('submit'),
})
function toggleDictation() {
  if (voice.preparing) voice.requestEnd()
  else if (voice.inline) voice.submit()
  else dictation.startDictation()
}

watch([input, dictation.liveInk, dictation.inputText], ([el, ink], [previous]) => {
  if (previous && previous !== el) removeLiveInk(previous)
  if (el) renderLiveInk(el, ink)
}, { flush: 'post' })
onBeforeUnmount(() => { if (input.value) removeLiveInk(input.value) })

defineExpose({
  text: dictation.inputText,
  inline: computed(() => voice.inline),
  inlineRecording: computed(() => voice.inlineRecording),
  preparing: computed(() => voice.preparing),
  toggleDictation,
  startComposition: dictation.startComposition,
  finishComposition: dictation.finishComposition,
  sendDictation: () => voice.sendDictation(),
  discard: () => { if (voice.inline) voice.end() },
})
</script>
