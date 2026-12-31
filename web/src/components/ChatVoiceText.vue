<template>
  <div class="voice-text" :class="{ 'voice-text--embedded': embedded }"
    :data-manual-voice-ready="mac && !muted && (mac.idle || phase === 'thinking' || phase === 'speaking') ? '' : undefined">
    <DictationWave v-if="!mac?.preparing && !mac?.finishing && (dictating || showMic || progressAudio)"
      :levels="muted ? [] : levels.mic"
      :output="phase === 'speaking' || progressAudio ? levels.output : undefined" />
    <div class="chat-input voice-input">
      <span class="status-line">
        <span class="status" role="status" :class="[phase]">{{ status }}</span>
        <span v-if="recordingSince !== undefined" :key="recordingSince" ref="pill" aria-hidden="true"></span>
      </span>
      <span v-if="visibleCaption" ref="captionEl" class="caption" aria-live="polite">{{ visibleCaption }}</span>
      <span v-if="hint" class="pause-hint">{{ hint }}</span>
    </div>
  </div>
</template>

<script setup lang="ts">
import { t } from '../i18n'
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import DictationWave from './DictationWave.vue'
import { attachRecordingPill } from '../lib/recordingPill'
import type { MacVoiceControls } from '../composables/useChatVoice'
import { isIosClient } from '../lib/pwaPlatform'

const props = defineProps<{
  mac?: MacVoiceControls
  embedded?: boolean
  phase: 'listening' | 'dictating' | 'thinking' | 'speaking' | 'paused' | 'error'
  caption: string
  /** The chat shows the words being read, so they are not repeated here. */
  marking?: boolean
  levels: { mic: number[]; output: number[] }
  muted: boolean
}>()

const touch = isIosClient()
const dictating = computed(() => props.phase === 'dictating')
const capturing = computed(() => dictating.value || (props.phase === 'listening' && !props.muted))
// Manual turns have no live words, so the dictation timer shows they are recording.
const recordingSince = computed(() => capturing.value && props.phase === 'listening' ? props.mac?.recordingSince : undefined)
const pill = ref<HTMLElement>()
const captionEl = ref<HTMLElement>()
watch(pill, (el, _, onCleanup) => {
  if (el) onCleanup(attachRecordingPill(el, { since: recordingSince.value!, levels: props.levels.mic }))
}, { flush: 'post' })
const preparing = computed(() => props.phase === 'speaking' && /^Preparing (Phonon|voice)\b/.test(props.caption))
const progressAudio = computed(() => props.phase === 'thinking' && props.levels.output.some(level => level > 0))
const micPaused = computed(() => props.muted && (props.phase === 'listening' || props.phase === 'paused'))
const showMic = computed(() => (props.phase === 'listening' && !props.muted) || (props.phase === 'speaking' && !preparing.value))
const visibleCaption = computed(() => {
  if (micPaused.value) return ''
  if (props.phase === 'thinking' && (!progressAudio.value || props.marking)) return ''
  if (props.marking && props.phase === 'speaking' && !preparing.value) return ''
  const caption = props.caption.trim()
  if (!caption) return ''
  return preparing.value ? t(caption) : caption
})
const status = computed(() => micPaused.value ? t('Microphone muted') : ({
  listening: props.mac?.preparing ? t('Preparing dictation…') : props.mac?.finishing ? t('Transcribing…') : t('Listening…'),
  dictating: t('Dictating…'),
  thinking: t('Thinking'),
  speaking: t('Speaking…'),
  paused: t('Paused'),
  error: t('Voice unavailable'),
})[props.phase])
const hint = computed(() => {
  if (micPaused.value) return t('Unmute to continue.')
  if (!props.mac || props.muted || props.mac.preparing || props.mac.finishing) return ''
  if (capturing.value && props.mac.holding) return t('Release to send')
  if (capturing.value) return touch ? t('Tap Send when you finish') : t('Enter or Space to send')
  if (props.mac.turns && (props.phase === 'thinking' || props.phase === 'speaking')) {
    return touch ? t('Hold to talk') : t('Hold Space to talk')
  }
  if (props.mac.idle || props.phase === 'thinking' || props.phase === 'speaking') {
    return touch ? t('Tap the microphone to speak') : t('Enter or Space to speak')
  }
  return ''
})
let frame = 0
function stopScroll() {
  cancelAnimationFrame(frame)
  frame = 0
}
onBeforeUnmount(stopScroll)
watch([captionEl, visibleCaption], ([el]) => {
  stopScroll()
  if (!el) return
  el.scrollTop = el.scrollHeight - el.clientHeight
}, { flush: 'post' })
</script>

<style scoped>
.voice-text {
  min-width: 0;
  flex: 1;
  display: flex;
}
.voice-text--embedded { width: 100%; }
.voice-text .voice-input {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  justify-content: center;
  gap: 2px;
  width: 100%;
  min-width: 0;
}
.status-line {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.status {
  flex: none;
  max-width: 100%;
  color: var(--fg);
  font-weight: 500;
  overflow-wrap: anywhere;
}
.status.error { color: var(--error-text); }
.caption {
  min-width: 0;
  color: var(--fg2);
  overflow-wrap: anywhere;
  max-height: 3lh;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: none;
  overflow-anchor: none;
  touch-action: pan-y pinch-zoom;
}
.caption::-webkit-scrollbar { display: none; }
.pause-hint {
  color: var(--fg2);
  font-size: var(--text-sm);
  line-height: 1.4;
  text-wrap: balance;
}
</style>
