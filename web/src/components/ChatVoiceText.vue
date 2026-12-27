<template>
  <div class="voice-text" :class="{ 'voice-text--embedded': embedded, 'voice-text--stacked': stacked, editing }"
    :data-manual-voice-ready="mac?.manual && !muted && (mac.idle || phase === 'thinking' || phase === 'speaking') ? '' : undefined">
    <div v-if="showPause" class="countdown" :style="{ animationDuration: `${countdown}ms` }" aria-hidden="true"></div>
    <DictationWave v-else-if="!editing && !mac?.preparing && !mac?.finishing && (dictating || showMic || progressAudio)"
      :levels="muted ? [] : levels.mic" :output-only="progressAudio"
      :output="phase === 'speaking' || progressAudio ? levels.output : undefined" />
    <textarea v-if="editing" ref="editor" class="chat-input editor" rows="3" :aria-label="t('Transcript')"
      :value="caption" autocorrect="off" autocapitalize="off" spellcheck="false"
      @input="emit('update:caption', ($event.target as HTMLTextAreaElement).value)" />
    <component v-else :is="canExtend ? 'button' : 'div'" class="transcript"
      :type="canExtend ? 'button' : undefined" :aria-label="canExtend ? t('Keep talking') : undefined"
      :class="{ capturing }" :title="canExtend ? t('Keep talking before sending') : undefined"
      @keydown="scrollCaption"
      @pointerdown="hold" @pointerup="release" @pointercancel="stopHolding" @lostpointercapture="stopHolding"
      @blur="stopHolding" @contextmenu="canExtend && $event.preventDefault()"
      @click="canExtend && !$event.detail && emit('extend')">
      <span class="status-line">
        <span class="status" role="status" :class="[phase, { 'sr-only': visibleCaption && !(embedded && micPaused) && !preparing && phase !== 'thinking' && phase !== 'error' }]">{{ status }}<span v-if="(preparing || phase === 'thinking') && !(embedded && mac?.manual)" class="paused-note">{{ t('Mic paused') }}</span></span>
        <span v-if="recordingSince !== undefined" :key="recordingSince" ref="pill" aria-hidden="true"></span>
      </span>
      <span v-if="visibleCaption" ref="captionEl" class="caption" aria-live="polite"
        :tabindex="canExtend ? undefined : 0" @scroll="trackScroll">{{ visibleCaption }}</span>
      <span v-if="showPause || holding" class="pause-hint">{{ holding ? t('Still listening…') : t('Speak or hold here') }}</span>
      <span v-else-if="mac?.manual && !muted && !mac.preparing && !mac.finishing" class="pause-hint">
        {{ capturing && mac.holding ? t('Release to send') : capturing ? (touch ? t('Tap Send when you finish') : t('Enter or Space to send'))
          : mac.turns && (phase === 'thinking' || phase === 'speaking') ? (touch ? t('Hold to talk') : t('Hold Space to talk'))
          : mac.idle || phase === 'thinking' || phase === 'speaking' ? (touch ? t('Tap the microphone to speak') : t('Enter or Space to speak')) : '' }}
      </span>
    </component>
  </div>
</template>

<script setup lang="ts">
import { t } from '../i18n'
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useResizeObserver } from '@vueuse/core'
import DictationWave from './DictationWave.vue'
import { attachRecordingPill } from '../lib/recordingPill'
import type { MacVoiceControls } from '../composables/useChatVoice'
import { isIosClient } from '../lib/pwaPlatform'

const props = defineProps<{
  mac?: MacVoiceControls
  followUp?: boolean
  editing?: boolean
  reviewing?: boolean
  embedded?: boolean
  phase: 'listening' | 'dictating' | 'thinking' | 'speaking' | 'paused' | 'error'
  caption: string
  countdown?: number
  /** The chat shows the words being read, so they are not repeated here. */
  marking?: boolean
  levels: { mic: number[]; output: number[] }
  muted: boolean
}>()
const emit = defineEmits<{
  'update:caption': [string]
  extend: []
}>()

const touch = isIosClient()
const dictating = computed(() => props.phase === 'dictating')
const capturing = computed(() => dictating.value || (props.phase === 'listening' && !props.muted))
// Manual turns have no live words, so the dictation timer shows they are recording.
const recordingSince = computed(() => props.mac?.manual && capturing.value ? props.mac.recordingSince : undefined)
const pill = ref<HTMLElement>()
watch(pill, (el, _, onCleanup) => {
  if (el) onCleanup(attachRecordingPill(el, { since: recordingSince.value!, levels: props.levels.mic }))
}, { flush: 'post' })
const canExtend = computed(() => capturing.value && !props.editing && !!props.caption.trim())
const holding = ref(false)
const showPause = computed(() => canExtend.value && !!props.countdown && !holding.value)
let renewal: ReturnType<typeof setInterval> | undefined
function hold(event: PointerEvent) {
  if (!canExtend.value || holding.value || event.button !== 0 || event.isPrimary === false) return
  ;(event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId)
  holding.value = true
  emit('extend')
  renewal = setInterval(() => emit('extend'), 800)
}
function stopHolding() {
  clearInterval(renewal)
  holding.value = false
}
function release() {
  if (holding.value) emit('extend')
  stopHolding()
}
watch(canExtend, allowed => { if (!allowed) stopHolding() })
onBeforeUnmount(stopHolding)
const preparing = computed(() => props.phase === 'speaking' && /^Preparing (Phonon|voice)\b/.test(props.caption))
const progressAudio = computed(() => props.phase === 'thinking' && props.levels.output.some(level => level > 0))
const micPaused = computed(() => props.muted && (props.phase === 'listening' || props.phase === 'paused'))
const showMic = computed(() => (props.phase === 'listening' && !props.muted) || (props.phase === 'speaking' && !preparing.value))
const visibleCaption = computed(() => {
  if (micPaused.value) return t('Unmute to continue.')
  if (props.phase === 'thinking' && (!progressAudio.value || props.marking)) return ''
  if (props.marking && props.phase === 'speaking' && !preparing.value) return ''
  const caption = props.caption.trim()
  return preparing.value ? t(caption) : caption
})
// Words take their own line above the controls. Otherwise everything is one row.
const stacked = computed(() => props.editing || (!!visibleCaption.value && !micPaused.value))
const editor = ref<HTMLTextAreaElement>()
watch(editor, el => {
  if (!el) return
  el.focus({ preventScroll: true })
  el.setSelectionRange(el.value.length, el.value.length)
  el.scrollTop = el.scrollHeight
}, { flush: 'post' })
const captionEl = ref<HTMLElement>()
let following = true
let frame = 0
let writtenTop = 0
function stopScroll() {
  cancelAnimationFrame(frame)
  frame = 0
}
onBeforeUnmount(stopScroll)
function trackScroll() {
  const el = captionEl.value
  if (!el || (frame && el.scrollTop === writtenTop)) return
  following = el.scrollHeight - el.clientHeight - el.scrollTop <= 2
  if (!following) stopScroll()
}
function scrollCaption(event: KeyboardEvent) {
  const el = captionEl.value
  if (!el || event.metaKey || event.altKey || event.ctrlKey) return
  const page = el.clientHeight
  const targets: Record<string, number> = {
    ArrowUp: el.scrollTop - page / 2, ArrowDown: el.scrollTop + page / 2,
    PageUp: el.scrollTop - page, PageDown: el.scrollTop + page,
    Home: 0, End: el.scrollHeight - page,
  }
  if (!Object.hasOwn(targets, event.key) || el.scrollHeight <= page) return
  event.preventDefault()
  stopScroll()
  el.scrollTop = targets[event.key]
  trackScroll()
}
function advance() {
  frame = 0
  const el = captionEl.value
  if (!el) return
  const bottom = el.scrollHeight - el.clientHeight
  const distance = bottom - el.scrollTop
  if (distance <= 0) return
  if (distance <= 2 || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
    el.scrollTop = bottom
    return
  }
  el.scrollTop += Math.ceil(distance / 4)
  writtenTop = el.scrollTop
  frame = requestAnimationFrame(advance)
}
watch([captionEl, () => props.phase, () => props.phase === 'speaking' && visibleCaption.value], ([el]) => {
  stopScroll()
  following = true
  if (el) el.scrollTop = capturing.value ? el.scrollHeight - el.clientHeight : 0
}, { flush: 'post' })
function followCaption() {
  if (capturing.value && following && !frame) advance()
}
watch(visibleCaption, followCaption, { flush: 'post' })
useResizeObserver(captionEl, followCaption)
const status = computed(() => micPaused.value ? t('Microphone muted') : ({
  listening: props.mac?.preparing ? t('Preparing dictation…') : props.mac?.finishing ? t('Transcribing…') : t('Listening…'),
  dictating: props.followUp ? t('Dictating follow-up…') : t('Dictating…'), thinking: `${t('Thinking')} `,
  speaking: preparing.value ? `${t('Preparing')} ` : t('Speaking…'),
  paused: t('Paused'), error: t('Voice unavailable'),
})[props.phase])

</script>

<style scoped>
.voice-text {
  min-width: 0;
}
.voice-text--embedded { padding-inline: 4px; }
.voice-text--stacked { padding: 10px 12px 4px; }
.voice-text--embedded .transcript {
  width: 100%; height: auto; min-height: var(--touch);
  flex-direction: column; align-items: stretch; justify-content: center; gap: 0;
}
.voice-text--stacked .transcript { min-height: 0; }
.voice-text--embedded .status { color: var(--fg); }
.voice-text--embedded:not(.voice-text--stacked) .status { white-space: nowrap; }
.voice-text--embedded .pause-hint { text-wrap: balance; }
.countdown {
  position: absolute; inset: -1px var(--radius-composer) auto; pointer-events: none;
  height: 2px; border-radius: 2px; background: var(--accent);
  transform-origin: left; animation: drain linear forwards;
}
@keyframes drain { to { transform: scaleX(0); } }
@media (prefers-reduced-motion: reduce) {
  .countdown { animation-timing-function: steps(5); }
}
.status { flex: none; max-width: 100%; color: var(--fg2); overflow-wrap: anywhere; }
/* Only a recording pairs the status with its timer; otherwise the row's gap applies. */
.status-line { display: contents; }
.capturing .status-line { display: flex; align-items: center; gap: 8px; min-width: 0; }
.paused-note { display: block; font-size: var(--text-sm); }
.status.error { color: var(--error-text); }
.transcript { display: flex; align-items: center; gap: 12px; height: 3lh; min-width: 0; }
.transcript.capturing { flex-direction: column; align-items: stretch; gap: 0; }
button.transcript {
  font: inherit; color: inherit; border: none; padding: 0; background: none; text-align: start; cursor: pointer;
  -webkit-touch-callout: none; user-select: none; -webkit-user-select: none;
}
.pause-hint { font-size: var(--text-sm); color: var(--fg2); line-height: 1.4; }
.capturing .caption { height: 2lh; max-height: none; }
.caption {
  overflow-wrap: anywhere; min-width: 0;
  max-height: 3lh; overflow-y: auto; overscroll-behavior: contain; scrollbar-width: none;
  overflow-anchor: none; touch-action: pan-y pinch-zoom;
}
.caption::-webkit-scrollbar { display: none; }
.voice-text .editor { font-size: max(16px, var(--text-base)); line-height: 1.5; padding: 0 8px 0 0; }
@container voice (max-width: 520px) {
  /* Match the composer's 7px shell + 10px top and 12px inline text inset. */
  .top .transcript { margin-inline: 3px 11px; }
  .top .editor { padding-inline: 3px 11px; }
  .top .transcript, .top .editor { font-size: max(16px, var(--text-base)); line-height: 1.45; }
}
@container voice (max-width: 440px) {
  .transcript:has(.paused-note) .caption { display: none; }
  .transcript:has(.error) .status { display: none; }
}
/* The timer already says it is recording; the smallest phones have no room for both. */
@container voice (max-width: 300px) {
  .voice-text--embedded .status-line:has([aria-hidden]) .status {
    position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%);
  }
}
@media (max-width: 767px) {
  .voice-text--embedded .transcript { font-size: max(16px, var(--text-base)); line-height: 1.25; }
  .voice-text--embedded .editor { padding-inline: 0; }
}
</style>
