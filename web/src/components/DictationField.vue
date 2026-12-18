<template>
  <slot v-if="!native || disabled" />
  <div v-else class="dictation-field" @keydown="shortcut" @input.capture="mic?.edit($event)"
    @compositionstart.capture="mic?.startComposition()" @compositionend.capture="mic?.finishComposition()"
    @focusout="blur">
    <slot />
    <FieldMicrophone ref="mic" @recording="recordingChanged" @incomplete="emit('incomplete')" />
  </div>
</template>

<script setup lang="ts">
import { defineAsyncComponent, onBeforeUnmount, ref } from 'vue'
import { hasNativeVoice } from '../lib/voiceHandoff'

defineProps<{ disabled?: boolean }>()
const emit = defineEmits<{ recording: [active: boolean]; incomplete: [] }>()
const native = hasNativeVoice()
const FieldMicrophone = defineAsyncComponent(() => import('./FieldMicrophone.vue'))
const mic = ref<InstanceType<typeof FieldMicrophone>>()
let recording = false
function recordingChanged(active: boolean) {
  recording = active
  emit('recording', active)
}
onBeforeUnmount(() => { if (recording) recordingChanged(false) })
function shortcut(e: KeyboardEvent) {
  if (e.ctrlKey && e.altKey && e.code === 'KeyV' && !e.shiftKey && !e.metaKey && !e.isComposing) {
    e.preventDefault()
    if (!e.repeat) mic.value?.toggle()
  }
}
function blur(e: FocusEvent) {
  if (!(e.relatedTarget instanceof Node && (e.currentTarget as HTMLElement).contains(e.relatedTarget))) {
    void mic.value?.finish()
  }
}
defineExpose({ finish: () => mic.value?.finish() ?? Promise.resolve(true) })
</script>

<style>
.dictation-field {
  position: relative;
  min-width: 0;
  width: 100%;
  --field-mic-size: 32px;
  --field-extra-inset: 0px;
}
.dictation-field > :is(input, textarea) {
  display: block;
  width: 100%;
  box-sizing: border-box;
  /* Even a scoped padding shorthand on a title must leave the mic clear. */
  padding-inline-end: calc(var(--field-mic-size) + 9px + var(--field-extra-inset)) !important;
}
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
.dictation-field:has(> textarea) { margin-block-start: 12px; }
.dictation-field > svg.waves { top: -2px; transform: scaleY(-1); opacity: 1; }
.dictation-field:has(> input) > .waves { top: 1px; height: 8px; transform: none; }
.dictation-field:has(> textarea[rows="1"]) > .field-mic { top: 0; }
@media (pointer: coarse) {
  .dictation-field { --field-mic-size: var(--touch); }
  .dictation-field:has(> .field-mic) > :is(input, textarea) { min-height: var(--touch); }
}
</style>
