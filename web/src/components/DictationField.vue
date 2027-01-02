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
  --field-extra-inset: 0px;
  --field-mic-width: var(--field-mic-size);
}
.dictation-field:has(> .field-mic > button + button) { --field-mic-width: calc(2 * var(--field-mic-size)); }
.dictation-field > :is(input, textarea) {
  display: block;
  width: 100%;
  box-sizing: border-box;
  /* Even a scoped padding shorthand on a title must leave the mic clear. */
  padding-inline-end: calc(var(--field-mic-width) + 9px + var(--field-extra-inset)) !important;
}
/* Reserve the compact wave slot up front. Stop must replace the microphone
   under the finger, even when the form is vertically centered. */
.dictation-field:has(> textarea) { margin-block-start: 24px; }
@media (pointer: coarse) {
  .dictation-field { --field-mic-size: var(--touch); }
  .dictation-field:has(> .field-mic) > :is(input, textarea) { min-height: var(--touch); }
}
</style>
