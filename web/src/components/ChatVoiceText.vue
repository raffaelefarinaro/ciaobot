<template>
  <div class="voice-text" :class="{ 'voice-text--embedded': embedded }"
    :data-manual-voice-ready="mac && !muted && (mac.idle || phase === 'thinking' || phase === 'speaking') ? '' : undefined">
    <div class="chat-input voice-input" :title="mac?.finishing ? undefined : hint || status">
      <span class="status" role="status" v-status-change="status" :class="[phase, { 'sr-only': waveform || mac?.sendPending }]">{{ status }}</span>
      <button v-if="mac?.sendPending" type="button" class="keep-listening" aria-keyshortcuts="Escape"
        @pointerdown.prevent="mac.keepListening?.()" @click="mac.keepListening?.()">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true">
          <path d="M3 10v4m4.5-8v12M12 3v18m4.5-14v10M21 10v4"/>
        </svg>
        {{ t('Keep listening') }}
        <kbd v-if="!touch" aria-hidden="true">Esc</kbd>
      </button>
      <template v-else>
        <div v-if="waveform" class="signal">
          <DictationWave v-if="mac && (mac.holding || mac.finishing)" embedded :levels="levels.mic" :processing="mac.finishing" />
          <svg v-else ref="wave" class="waves" height="32" aria-hidden="true">
            <path :class="output ? 'output' : 'mic'" :d="trace" />
          </svg>
          <span v-if="mac?.holding && hint" class="hold-hint">{{ hint }}</span>
          <span v-if="recordingSince !== undefined" :key="recordingSince" ref="pill" class="time" aria-hidden="true"></span>
        </div>
        <span v-if="visibleCaption" ref="captionEl" class="caption" aria-live="polite">{{ visibleCaption }}</span>
        <span v-if="hint && !mac?.holding" class="pause-hint" :class="{ 'sr-only': waveform }">{{ hint }}</span>
      </template>
    </div>
  </div>
</template>

<script setup lang="ts">
import { t } from '../i18n'
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { attachRecordingPill } from '../lib/recordingPill'
import DictationWave from './DictationWave.vue'
import type { MacVoiceControls } from '../composables/useChatVoice'
import { isIosClient } from '../lib/pwaPlatform'
import { vStatusChange } from './workflowMotion'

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
  if (el) onCleanup(attachRecordingPill(el, { since: recordingSince.value! }))
}, { flush: 'post' })
const preparing = computed(() => props.phase === 'speaking' && /^Preparing (Phonon|voice)\b/.test(props.caption))
const progressAudio = computed(() => props.phase === 'thinking' && props.levels.output.some(level => level > 0))
const micPaused = computed(() => props.muted && (props.phase === 'listening' || props.phase === 'paused'))
const showMic = computed(() => (props.phase === 'listening' && !props.muted) || (props.phase === 'speaking' && !preparing.value))
const waveform = computed(() => !props.mac?.preparing && (dictating.value || showMic.value || progressAudio.value))
const output = computed(() => props.phase === 'speaking' || progressAudio.value)
const wave = ref<SVGSVGElement>()
const width = ref(144)
watch(wave, (el, _, cleanup) => {
  if (!el || typeof ResizeObserver === 'undefined') return
  const observer = new ResizeObserver(([entry]) => { width.value = entry.contentRect.width })
  observer.observe(el)
  cleanup(() => observer.disconnect())
}, { flush: 'post' })
// A quiet sample is a round dot. Fan the most recent audio out from the
// centre, keeping the dot spacing and stroke constant at every pane width.
const trace = computed(() => {
  const samples = output.value ? props.levels.output : props.levels.mic
  const half = Math.max(1, Math.floor((width.value - 6) / 14))
  let path = ''
  for (let i = -half; i <= half; i++) {
    const age = Math.round(Math.abs(i) * Math.min(1, 37 / half))
    const level = samples.at(-1 - age) ?? 0
    const amplitude = Math.sqrt(level) * 13 * Math.min(1, (half - Math.abs(i) + 1) / 3)
    path += `M${width.value / 2 + i * 7} ${16 - amplitude}v${2 * amplitude + .01}`
  }
  return path
})
const visibleCaption = computed(() => {
  if (micPaused.value) return ''
  if (props.phase === 'thinking' && (!progressAudio.value || props.marking)) return ''
  if (props.marking && props.phase === 'speaking' && !preparing.value) return ''
  const caption = props.caption.trim()
  if (!caption) return ''
  return preparing.value ? t(caption) : caption
})
const status = computed(() => micPaused.value ? t('Microphone muted') : ({
  listening: props.mac?.preparing ? t('Preparing dictation…') : props.mac?.finishing ? t('Transcribing audio')
    : props.mac?.sendPending ? t('Sending soon…') : t('Listening…'),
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
  if (capturing.value && props.mac.autoListening) return t('Sends after a pause')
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
.voice-text--embedded { container: voice-center / inline-size; }
.voice-text .voice-input {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  justify-content: center;
  gap: 2px;
  width: 100%;
  min-width: 0;
  min-height: var(--touch);
  padding: 0;
  text-align: center;
  line-height: 1.25;
}
.signal {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  padding-inline: 8px 2px;
}
svg.waves {
  flex: 1;
  min-width: 0;
  height: 32px;
  fill: none;
  stroke: currentColor;
  stroke-width: 3.5;
  stroke-linecap: round;
  color: var(--fg2);
  mask-image: linear-gradient(to right, #0005, black 18%, black 82%, #0005);
}
.output { color: var(--accent); }
.voice-input .time {
  background: none;
  padding: 0;
  gap: 3px;
  color: var(--fg);
}
.time::before {
  content: '';
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--accent);
}
.keep-listening {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 7px;
  overflow: hidden;
  isolation: isolate;
  width: 100%;
  min-height: var(--touch);
  border: 0;
  border-radius: var(--radius-pill);
  padding: 3px 10px;
  color: var(--fg);
  background: color-mix(in srgb, var(--accent) 9%, var(--bg2));
  font: inherit;
  font-weight: 600;
  font-size: var(--text-sm);
  cursor: pointer;
  overflow-wrap: anywhere;
}
.keep-listening svg { color: var(--accent); flex: none; }
.keep-listening kbd { font: inherit; font-weight: 400; color: var(--fg2); }
.hold-hint { flex: 1 0 40%; font-size: var(--text-sm); overflow-wrap: anywhere; }
.keep-listening:hover { background: color-mix(in srgb, var(--accent) 15%, var(--bg2)); }
.keep-listening:active { background: var(--bg3); }
.keep-listening:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
@media (prefers-reduced-motion: no-preference) {
  svg.waves path { transition: color 140ms var(--ease); }
  svg.waves { animation: reveal-wave 230ms cubic-bezier(.16,1,.3,1); }
  @keyframes reveal-wave { from { clip-path: inset(0 42%); } to { clip-path: inset(0); } }
  .keep-listening::before {
    content: '';
    position: absolute;
    inset: 0;
    z-index: -1;
    background: color-mix(in srgb, var(--accent) 15%, transparent);
    transform-origin: left;
    animation: grace 1.28s linear forwards;
  }
  @keyframes grace { to { transform: scaleX(0); } }
}
@container voice-center (width < 258px) {
  .keep-listening kbd { display: none; }
}
@container voice-center (width < 178px) {
  .keep-listening svg { display: none; }
  .keep-listening { padding-inline: 5px; }
  .signal { padding-inline: 2px; gap: 4px; }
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
.pause-hint:not(.sr-only) {
  color: var(--fg2);
  font-size: var(--text-sm);
  line-height: 1.4;
  text-wrap: balance;
}
</style>
