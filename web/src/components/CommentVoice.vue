<template>
  <ChatVoiceButtons
    dictation-only
    :has-draft="hasDraft"
    :dictating="voice.inline"
    :available="!blocked && !voice.micBusy"
    @dictate="voice.inline ? voice.submit() : startDictation()"
    @cancel="voice.requestEnd"
  />
</template>

<script setup lang="ts">
// Native dictation for a comment bubble. Loaded lazily only when the comment
// composer is used, so Home and chat never download it up front.
import { computed, toRef } from 'vue'
import ChatVoiceButtons from './ChatVoiceButtons.vue'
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
const { startDictation } = dictation

defineExpose({
  text: dictation.inputText,
  inline: computed(() => voice.inline),
  startComposition: dictation.startComposition,
  finishComposition: dictation.finishComposition,
  sendDictation: () => voice.sendDictation(),
  discard: () => { if (voice.inline) voice.end() },
})
</script>
