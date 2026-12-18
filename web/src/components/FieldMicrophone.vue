<template>
  <span ref="host" class="field-mic" :class="{ recording: voice.inline }">
    <ChatVoiceButtons dictation-only :available="!voice.micBusy" :dictating="voice.inline" @dictate="toggle" />
  </span>
  <DictationWave v-if="voice.inline" :levels="voice.levels.mic" />
</template>

<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { useComposerDictation, type WritingField } from '../composables/useComposerDictation'
import { removeLiveInk, renderLiveInk } from '../lib/liveInk'
import ChatVoiceButtons from './ChatVoiceButtons.vue'
import DictationWave from './DictationWave.vue'

const emit = defineEmits<{ recording: [active: boolean]; incomplete: [] }>()
const host = ref<HTMLElement>()
const input = shallowRef<WritingField>()
const draft = ref('')
const dictation = useComposerDictation(input, draft)
const voice = dictation.connect({
  key: 'composer:field',
  state: { dictationOnly: true, active: true, blocked: false, hasDraft: false, loading: false, streaming: false },
  resize() {},
  refocus: false,
  // The owner may already have moved to the next field.
  focus() {},
  send: () => false,
  submit() {},
})
let writing = false
let composing = false
let finishing: Promise<boolean> | undefined
let resolveFinish: ((ok: boolean) => void) | undefined
let lastValue = ''
let original = ''
let mounted = true
let failed = false
let deadline: ReturnType<typeof setTimeout> | undefined
const FINAL_WAIT_MS = 8000
function edit(e: Event) {
  const el = input.value
  if (!el || e.target !== el || writing || composing) return
  if (!voice.inline) {
    failed = false
    return
  }
  lastValue = el.value
  dictation.inputText.value = el.value
}
function publish(text: string) {
  const el = input.value
  if (!mounted || !el || composing || el.matches(':disabled') || el.readOnly || !el.isConnected) return
  // A reset, task switch or route change supersedes the recording.
  if (el.value !== lastValue) {
    if (voice.inline) voice.end()
    return
  }
  if (el instanceof HTMLInputElement) text = text.replace(/[\r\n]+/g, ' ')
  if (el.maxLength >= 0 && text.length > el.maxLength) {
    // Never truncate an existing suffix to make room for speech.
    failed = true
    draft.value = lastValue
    if (voice.inline) voice.end()
    el.setCustomValidity(`Dictation exceeds the ${el.maxLength} character limit.`)
    el.reportValidity()
    el.setCustomValidity('')
    return
  }
  if (el.value === text) return
  writing = true
  try {
    el.value = lastValue = text
    el.dispatchEvent(new Event('input', { bubbles: true }))
  } finally { writing = false }
}
watch(dictation.inputText, publish)
watch([dictation.liveInk, dictation.inputText], ([ink]) => {
  if (input.value) renderLiveInk(input.value, ink)
}, { flush: 'post' })
function outside(event: Event) {
  if (!host.value?.parentElement?.contains(event.target as Node)) void finish()
}
watch(() => voice.inline, (active, _, cleanup) => {
  emit('recording', active)
  if (active) {
    document.addEventListener('pointerdown', outside, true)
    cleanup(() => document.removeEventListener('pointerdown', outside, true))
    return
  }
  clearTimeout(deadline)
  const complete = !failed && !voice.error && input.value?.value === draft.value
  failed = !complete
  if (!complete && original !== lastValue) emit('incomplete')
  resolveFinish?.(complete)
  resolveFinish = finishing = undefined
}, { flush: 'post' })
function finish(): Promise<boolean> {
  if (finishing) return finishing
  if (!voice.inline) return Promise.resolve(!failed)
  const pending = finishing = new Promise<boolean>(resolve => { resolveFinish = resolve })
  deadline = setTimeout(() => {
    failed = true
    voice.saveDictation()
    voice.error = 'Dictation timed out. Check the text before continuing.'
  }, FINAL_WAIT_MS)
  voice.submit()
  return pending
}
function toggle() {
  if (voice.inline) return void finish()
  const el = input.value
  if (!el || el.matches(':disabled') || el.readOnly || voice.micBusy || composing) return
  failed = false
  draft.value = original = lastValue = el.value
  dictation.startDictation()
}
onMounted(() => {
  input.value = host.value?.parentElement?.querySelector<WritingField>(':scope > textarea, :scope > input[type=text], :scope > input:not([type])') ?? undefined
})
onBeforeUnmount(() => {
  mounted = false
  clearTimeout(deadline)
  resolveFinish?.(false)
  if (input.value) removeLiveInk(input.value)
})
defineExpose({
  toggle, finish, edit,
  startComposition() { composing = true; dictation.startComposition() },
  finishComposition() {
    dictation.finishComposition()
    composing = false
    nextTick(() => { if (voice.inline) publish(dictation.inputText.value) })
  },
})
</script>

<style>
.dictation-field > .field-mic {
  position: absolute;
  inset-inline-end: 4px;
  top: 4px;
  width: var(--field-mic-size);
  height: var(--field-mic-size);
  display: grid;
  place-items: center;
  border: none;
  border-radius: 6px;
  color: var(--fg2);
  background: transparent;
  cursor: pointer;
  padding: 0;
}
.dictation-field:has(> input) > .field-mic { top: 50%; transform: translateY(-50%); }
.dictation-field > .field-mic:hover { color: var(--fg); background: var(--bg3); }
.dictation-field > .field-mic.recording { color: var(--error-text); }
.dictation-field:has(> :is(input, textarea):is(:disabled, [readonly])) > .field-mic { display: none; }
.dictation-field > svg.waves { top: -2px; transform: scaleY(-1); opacity: 1; }
.dictation-field:has(> input) > .waves { top: 1px; height: 8px; transform: none; }
.dictation-field:has(> textarea[rows="1"]) > .field-mic { top: 0; }
</style>

<style scoped>
.field-mic :deep(button) {
  display: grid;
  place-items: center;
  width: 100%;
  height: 100%;
  color: inherit;
  background: transparent;
  border: none;
  padding: 0;
  border-radius: inherit;
  cursor: pointer;
}
.field-mic :deep(button:disabled) { opacity: .5; cursor: default; }
</style>
