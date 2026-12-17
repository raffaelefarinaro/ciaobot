<template>
  <div class="voice-text" :class="{ 'voice-text--embedded': embedded, editing }">
    <div v-if="showPause" class="countdown" :style="{ animationDuration: `${countdown}ms` }" aria-hidden="true"></div>
    <svg v-else-if="!editing && (dictating || showMic || progressAudio)" class="waves" aria-hidden="true"
      viewBox="0 0 600 14" preserveAspectRatio="none">
      <path v-if="phase === 'speaking' || progressAudio" class="output" :d="trace(levels.output, true)" />
      <path v-if="!progressAudio" class="mic" :d="trace(muted ? [] : levels.mic, false)" />
    </svg>
    <textarea v-if="editing" ref="editor" class="chat-input editor" rows="3" aria-label="Transcript"
      :value="caption" autocorrect="off" autocapitalize="off" spellcheck="false"
      @input="emit('update:caption', ($event.target as HTMLTextAreaElement).value)" />
    <component v-else :is="canExtend ? 'button' : 'div'" class="transcript"
      :type="canExtend ? 'button' : undefined" :aria-label="canExtend ? 'Keep talking' : undefined"
      :class="{ capturing }" :title="canExtend ? 'Keep talking before sending' : undefined"
      @keydown="scrollCaption"
      @pointerdown="hold" @pointerup="release" @pointercancel="stopHolding" @lostpointercapture="stopHolding"
      @blur="stopHolding" @contextmenu="canExtend && $event.preventDefault()"
      @click="canExtend && !$event.detail && emit('extend')">
      <span class="status" role="status" :class="[phase, { 'sr-only': visibleCaption && !preparing && phase !== 'thinking' && phase !== 'error' }]">{{ status }}<span v-if="preparing || phase === 'thinking'" class="paused-note">Mic paused</span></span>
      <span v-if="visibleCaption" ref="captionEl" class="caption" aria-live="polite"
        :tabindex="canExtend ? undefined : 0" @scroll="trackScroll">{{ visibleCaption }}</span>
      <span v-if="showPause || holding" class="pause-hint">{{ holding ? 'Still listening…' : 'Speak or hold here' }}</span>
    </component>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useResizeObserver } from '@vueuse/core'

const props = defineProps<{
  followUp?: boolean
  editing?: boolean
  reviewing?: boolean
  embedded?: boolean
  phase: 'listening' | 'dictating' | 'thinking' | 'speaking' | 'paused' | 'error'
  caption: string
  countdown?: number
  levels: { mic: number[]; output: number[] }
  muted: boolean
}>()
const emit = defineEmits<{
  'update:caption': [string]
  extend: []
}>()

const dictating = computed(() => props.phase === 'dictating')
const capturing = computed(() => dictating.value || (props.phase === 'listening' && !props.muted))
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
  if (micPaused.value) return 'Unmute to continue.'
  if (props.phase === 'thinking' && !progressAudio.value) return ''
  return props.caption.trim()
})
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
const status = computed(() => micPaused.value ? 'Microphone muted' : ({
  listening: 'Listening…',
  dictating: props.followUp ? 'Dictating follow-up…' : 'Dictating…', thinking: 'Thinking ',
  speaking: preparing.value ? 'Preparing ' : 'Speaking…',
  paused: 'Paused', error: 'Voice unavailable',
})[props.phase])

// Mirror the newest level at the centre. Keep duplex audio on opposite sides.
function trace(samples: number[], output: boolean) {
  const duplex = props.phase === 'speaking'
  const base = duplex ? 6 : 1
  let path = `M0 ${base}`
  let prev = base
  for (let i = -14; i <= 15; i++) {
    const age = Math.abs(i)
    const level = (samples.at(-1 - age) ?? 0) * Math.min(1, (15 - age) / 5)
    const y = base + level * (duplex ? (output ? -5 : 5) : 6)
    const x = 300 + 20 * i
    path += ` C${x - 10} ${prev} ${x - 10} ${y} ${x} ${y}`
    prev = y
  }
  return path
}
</script>

<style scoped>
.voice-text {
  --voice-output: color-mix(in srgb, var(--accent2) 55%, var(--fg));
  min-width: 0;
}
.voice-text--embedded {
  padding: 10px 12px;
}
.voice-text--embedded .transcript { height: auto; min-height: calc(var(--touch) - 20px); }
.voice-text--embedded .transcript.capturing { justify-content: center; }
.waves, .countdown {
  position: absolute; inset: -1px var(--radius-composer) auto; pointer-events: none;
}
.waves {
  top: -2px;
  transform-origin: top center;
  transform: scaleY(-1.35);
  width: calc(100% - 2 * var(--radius-composer)); height: 14px;
  fill: none; stroke-width: 1.5; opacity: .68;
  mask-image: linear-gradient(to right, transparent, black 22% 78%, transparent);
}
.waves path { vector-effect: non-scaling-stroke; stroke: currentColor; }
.mic { color: var(--accent); }
.output { color: var(--voice-output); }
.countdown {
  height: 2px; border-radius: 2px; background: var(--accent);
  transform-origin: left; animation: drain linear forwards;
}
@keyframes drain { to { transform: scaleX(0); } }
@media (prefers-reduced-motion: reduce) {
  .waves { height: 3px; }
  .countdown { animation-timing-function: steps(5); }
}
.status { flex: none; max-width: 100%; color: var(--fg2); overflow-wrap: anywhere; }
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
@media (max-width: 767px) {
  .voice-text--embedded .transcript { font-size: max(16px, var(--text-base)); line-height: 1.25; }
  .voice-text--embedded .editor { padding-inline: 0; }
}
</style>
