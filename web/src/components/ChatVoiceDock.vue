<template>
  <ComposerSurface class="voice-dock" role="group" :aria-label="dictating ? 'Dictation' : 'Voice mode'">
    <div v-if="showPause" class="countdown" :style="{ animationDuration: `${countdown}ms` }" aria-hidden="true"></div>
    <svg v-else-if="dictating || showMic || progressAudio" class="waves" aria-hidden="true"
      viewBox="0 0 600 14" preserveAspectRatio="none">
      <path v-if="phase === 'speaking' || progressAudio" class="output" :d="trace(levels.output, true)" />
      <path v-if="!progressAudio" class="mic" :d="trace(muted ? [] : levels.mic, false)" />
    </svg>
    <div class="row top">
      <component :is="canExtend ? 'button' : 'div'" class="transcript"
        :type="canExtend ? 'button' : undefined" :aria-label="canExtend ? 'Keep talking' : undefined"
        :title="canExtend ? (dictating ? 'Keep dictating' : 'Keep talking before sending') : undefined"
        @pointerdown="hold" @pointerup="release" @pointercancel="stopHolding" @lostpointercapture="stopHolding"
        @blur="stopHolding" @contextmenu="canExtend && $event.preventDefault()"
        @click="canExtend && !$event.detail && emit('extend')">
        <span class="status" role="status" :class="[phase, { 'sr-only': visibleCaption && !preparing && phase !== 'thinking' && phase !== 'error' }]">{{ status }}<span v-if="preparing || phase === 'thinking'" class="paused-note">Mic paused</span></span>
        <span v-if="visibleCaption" ref="captionEl" class="caption" aria-live="polite">{{ visibleCaption }}</span>
        <span v-if="transcribing" class="pause-hint" role="status">Transcribing…</span>
        <span v-else-if="showPause || holding" class="pause-hint">{{ holding ? 'Still listening…' : 'Speak or hold here' }}</span>
      </component>
      <div class="controls">
        <button v-if="showMic || micPaused" class="btn-icon" type="button" :aria-label="muteLabel" :title="muteLabel" @click="emit('mute')">
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path v-if="muted" d="M2 2l20 20M9 9v3a3 3 0 0 0 5 2M15 10V5a3 3 0 0 0-6 0M5 11v1a7 7 0 0 0 12 5M12 19v3" />
            <path v-else d="M9 5a3 3 0 0 1 6 0v7a3 3 0 0 1-6 0ZM5 11v1a7 7 0 0 0 14 0v-1M12 19v3" />
          </svg>
        </button>
        <button v-if="phase === 'speaking'" class="btn-icon" type="button"
          aria-label="Interrupt" title="Skip narration" @click="emit('interrupt')">
          Skip
        </button>
        <button v-else-if="phase !== 'thinking' && !dictating && !micPaused" type="button" class="btn-icon"
          :aria-label="submitLabel" :title="submitLabel" @click="emit('submit')">
          <span v-if="phase === 'paused'">Resume</span>
          <AppIcon v-else-if="phase === 'error'" name="refresh" :size="18" />
          <AppIcon v-else class="up" name="arrow" :size="18" />
        </button>
        <DialogRoot v-model:open="settings">
          <DialogTrigger class="btn-icon" aria-label="Voice settings" title="Voice settings">
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M3 6h18M3 12h18M3 18h18M9 3v6m8 0v6M6 15v6" />
            </svg>
          </DialogTrigger>
          <DialogPortal>
            <DialogOverlay class="modal-backdrop voice-backdrop">
              <DialogContent class="modal-sheet voice-sheet" aria-modal="true">
                <div class="row">
                  <DialogTitle>Voice</DialogTitle>
                  <DialogClose class="btn-icon done">Done</DialogClose>
                </div>
                <DialogDescription>
                  <template v-if="fluidAvailable">Apple shows live captions. Choose the model for your next recording’s final transcript.</template>
                  <template v-else>Apple transcribes your speech and reads non-English replies.</template>
                  Toby uses about 65 MB of local voice data (Phonon Q8).
                </DialogDescription>
                <label v-if="fluidAvailable" class="row">Transcription
                  <select v-model="recognizer" aria-label="Transcription">
                    <option value="fluid">Fluid Speech Pro · Core ML</option>
                    <option value="apple">Apple Speech</option>
                  </select>
                </label>
                <p v-if="boosting && projectName && recognizer === 'fluid' && supportsVoiceVocabulary(language)">
                  Fluid uses names and common terms from Memory Care to recognize this project’s vocabulary.
                </p>
                <template v-if="textProcessing && recognizer === 'fluid'">
                  <p>Say “scratch that” on its own to undo the last phrase.</p>
                  <label v-if="projectName" class="aliases">
                    Speech aliases for {{ projectName }}
                    <span>Correct a misheard name with one heard = intended pair per line. Saved on this device.</span>
                    <textarea v-model="aliasDraft" rows="3" placeholder="open code = OpenCode"
                      autocapitalize="off" autocorrect="off" spellcheck="false"
                      :aria-invalid="!!aliasError" />
                    <span v-if="aliasError" role="alert">{{ aliasError }} Changes not saved.</span>
                  </label>
                </template>
                <div v-if="!dictating" class="row">Spoken replies
                  <SettingsSwitch :aria-label="soundLabel" :checked="sound" @toggle="emit('sound')" />
                </div>
                <label class="row">Output
                  <select v-model="output" aria-label="Output">
                    <option value="phonon">Phonon · Toby (English)</option>
                    <option value="apple">Apple</option>
                  </select>
                </label>
                <label class="row">Language
                  <select aria-label="Language" :value="language" @change="emit('update:language', ($event.target as HTMLSelectElement).value)">
                    <option v-for="(name, code) in languages" :key="code" :value="code">{{ name }}</option>
                  </select>
                </label>
                <label class="row">Speech rate
                  <select aria-label="Speech rate" :value="rate" @change="emit('update:rate', Number(($event.target as HTMLSelectElement).value))">
                    <option v-for="speed in rates" :key="speed" :value="speed">{{ speed }}×</option>
                  </select>
                </label>
                <div class="row">Listen after replies
                  <SettingsSwitch aria-label="Listen after replies" :checked="follow" @toggle="emit('update:follow', !follow)" />
                </div>
              </DialogContent>
            </DialogOverlay>
          </DialogPortal>
        </DialogRoot>
        <template v-if="dictating">
          <button class="btn-icon" type="button" aria-label="Cancel" title="Cancel dictation" @click="emit('end')">
            <AppIcon name="close" :size="20" />
          </button>
          <button class="btn-icon" type="button" aria-label="Use text" title="Insert text into draft" @click="emit('submit')">Use text</button>
          <button class="btn-icon accept" type="button" aria-label="Send" title="Send message with dictation" @click="emit('send')">Send</button>
        </template>
        <button v-else class="btn-icon end" type="button" aria-label="End voice mode" @click="emit('end')">End</button>
      </div>
    </div>
  </ComposerSurface>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import {
  DialogClose, DialogContent, DialogDescription, DialogOverlay, DialogPortal, DialogRoot, DialogTitle, DialogTrigger,
} from 'reka-ui'
import { useOverlayBackEntry } from '../composables/useOverlayBackEntry'
import type { VoiceOutput, VoiceRecognizer } from '../composables/useChatVoice'
import { supportsVoiceVocabulary } from '../composables/useVoiceVocabulary'
import { voiceAliases } from '../lib/voiceAliases'
import AppIcon from './AppIcon.vue'
import ComposerSurface from './ComposerSurface.vue'
import SettingsSwitch from './settings/SettingsSwitch.vue'

const output = defineModel<VoiceOutput>('output', { required: true })
const recognizer = defineModel<VoiceRecognizer>('recognizer')
const aliases = defineModel<string>('aliases', { default: '' })
const props = defineProps<{
  fluidAvailable?: boolean
  textProcessing?: boolean
  boosting?: boolean
  projectName?: string
  transcribing?: boolean
  phase: 'listening' | 'dictating' | 'thinking' | 'speaking' | 'paused' | 'error'
  caption: string
  countdown?: number
  levels: { mic: number[]; output: number[] }
  muted: boolean
  sound: boolean
  follow: boolean
  language: string
  rate: number
}>()
const emit = defineEmits<{
  mute: []; sound: []; end: []; submit: []; send: []; interrupt: []; extend: []
  'update:follow': [boolean]; 'update:language': [string]; 'update:rate': [number]
}>()

const settings = ref(false)
const invalidDraft = ref<{ text: string; error: string }>()
const aliasError = computed(() => invalidDraft.value?.error)
const aliasDraft = computed({
  get: () => invalidDraft.value?.text ?? aliases.value,
  set(text: string) {
    const { error } = voiceAliases(text)
    invalidDraft.value = error ? { text, error } : undefined
    if (!error) aliases.value = text
  },
})
watch([aliases, settings, recognizer, () => props.projectName], () => { invalidDraft.value = undefined })
useOverlayBackEntry(() => settings.value, async () => { settings.value = false; return true })
const languages = {
  auto: 'Auto (device language)', 'en-US': 'English (US)', 'it-IT': 'Italian', 'tr-TR': 'Turkish',
  'de-DE': 'German', 'fr-FR': 'French', 'es-ES': 'Spanish', 'en-GB': 'English (UK)',
}
const rates = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2]
const dictating = computed(() => props.phase === 'dictating')
const canExtend = computed(() => !props.transcribing && (dictating.value || props.phase === 'listening') && !props.muted && !!props.caption.trim())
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
const captionEl = ref<HTMLElement>()
watch([visibleCaption, () => props.phase, () => props.transcribing, showPause, holding], () => {
  const el = captionEl.value
  if (!el) return
  // Keep new dictation in view, but start a spoken reply at its first line.
  el.scrollTop = dictating.value || props.phase === 'listening' ? el.scrollHeight : 0
}, { flush: 'post' })
const status = computed(() => micPaused.value ? 'Microphone muted' : ({
  listening: 'Listening…',
  dictating: 'Dictating…', thinking: 'Thinking ',
  speaking: preparing.value ? 'Preparing ' : 'Speaking…',
  paused: 'Paused', error: 'Voice unavailable',
})[props.phase])
const soundLabel = computed(() => props.sound ? 'Mute replies' : 'Enable replies')
const muteLabel = computed(() => props.muted ? 'Unmute' : 'Mute')
const submitLabel = computed(() => {
  if (props.phase === 'error') return 'Try again'
  if (props.phase === 'paused') return 'Resume'
  return 'Send'
})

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
.voice-dock {
  position: relative;
  container: voice / inline-size;
  padding: 8px 8px 8px 16px;
  border-color: var(--border-strong);
}
.row { display: flex; align-items: center; justify-content: space-between; }
.top {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  column-gap: 8px;
  font-size: var(--text-base);
  line-height: 1.5;
}
.status { flex: none; max-width: 100%; color: var(--fg2); overflow-wrap: anywhere; }
.paused-note { display: block; font-size: var(--text-sm); }
.controls { display: flex; gap: 6px; justify-content: flex-end; align-items: center; }
.controls button { flex: none; min-width: var(--touch); min-height: var(--touch); white-space: nowrap; }
.status.error { color: var(--error-text); }
.top .btn-icon { color: var(--fg2); font-size: var(--text-base); padding-inline: 6px; }
.top .end { color: var(--fg); font-weight: 600; }
.voice-dock button svg:not(.app-icon) {
  width: 20px; height: 20px; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: square;
}
.voice-dock { --voice-output: color-mix(in srgb, var(--accent2) 55%, var(--fg)); }
.waves, .countdown {
  position: absolute; inset: -1px var(--radius-composer) auto; pointer-events: none;
}
.waves {
  width: calc(100% - 2 * var(--radius-composer)); height: 14px;
  fill: none; stroke-width: 1.5; opacity: .68;
  mask-image: linear-gradient(to right, transparent, black 22% 78%, transparent);
}
.waves path { vector-effect: non-scaling-stroke; stroke: currentColor; filter: drop-shadow(0 2px 3px currentColor); }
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
.transcript { display: flex; align-items: center; gap: 12px; height: 2lh; min-width: 0; }
button.transcript {
  font: inherit; color: inherit; border: none; padding: 0; background: none; text-align: start; cursor: pointer;
  flex-direction: column; justify-content: center; align-items: stretch; gap: 0;
  -webkit-touch-callout: none; user-select: none; -webkit-user-select: none;
}
.pause-hint { font-size: var(--text-sm); color: var(--fg2); line-height: 1.4; }
.transcript:has(.pause-hint) { flex-direction: column; justify-content: center; align-items: stretch; gap: 0; }
.transcript:has(.pause-hint) .caption { max-height: 1lh; }
.caption {
  overflow-wrap: anywhere; min-width: 0;
  max-height: 2lh; overflow-y: auto; overscroll-behavior: contain; scrollbar-width: none;
}
.caption::-webkit-scrollbar { display: none; }
.top .accept { color: var(--on-accent); background: var(--accent); padding-inline: 12px; font-weight: 600; }
.top .accept:hover { background: var(--accent-strong); }
.up { transform: rotate(-90deg); }
.voice-sheet { max-width: 460px; padding: 16px 20px; max-height: min(90dvh, var(--app-h, 100dvh)); }
.voice-sheet .row { min-height: 56px; flex: none; gap: 8px; flex-wrap: wrap; }
.voice-sheet .row + .row { border-top: 1px solid var(--border); }
.voice-sheet h2 { margin: 0; font-size: calc(var(--text-lg) * 1.25); }
.voice-sheet p { color: var(--fg2); margin: 0 0 12px; line-height: 1.5; }
.voice-sheet select { max-width: 100%; min-height: var(--touch); width: auto; }
.aliases { display: grid; gap: 6px; overflow-wrap: anywhere; margin-bottom: 12px; }
.aliases span { font-size: var(--text-sm); color: var(--fg2); line-height: 1.5; }
.aliases textarea { width: 100%; min-width: 0; resize: vertical; font-size: max(16px, 1em); }
.aliases [role="alert"] { color: var(--error-text); }
.done { color: var(--accent); font-weight: 600; }
@container voice (max-width: 400px) {
  .top { grid-template-columns: minmax(0, 1fr); }
  .controls { flex-wrap: wrap; min-width: 0; }
}
@container voice (max-width: 440px) {
  .transcript:has(.paused-note) .caption { display: none; }
  .transcript:has(.error) .status { display: none; }
}
@media (max-width: 600px) {
  .voice-backdrop { align-items: flex-end; }
  .voice-sheet { max-width: none; border-radius: var(--radius-composer) var(--radius-composer) 0 0; padding-bottom: calc(16px + var(--safe-bottom)); }
}
</style>
