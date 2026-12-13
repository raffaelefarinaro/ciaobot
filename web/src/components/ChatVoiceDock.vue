<template>
  <ComposerSurface class="voice-dock" role="group" :aria-label="dictating ? 'Dictation' : 'Voice mode'">
    <div class="row top" :class="{ dictating }">
      <svg v-if="dictating" class="dictation-meter" aria-hidden="true" viewBox="0 0 28 24">
        <path v-for="i in 7" :key="i" class="mic" :d="dictationBar(i)" />
      </svg>
      <div v-else class="signal">
        <span class="status" role="status" :class="phase">{{ status }}<span v-if="preparing || phase === 'thinking'" class="paused-note">Mic paused</span></span>
        <svg v-if="showMic" class="waves" aria-hidden="true" viewBox="0 0 100 20">
          <path v-if="phase === 'speaking'" class="output" :d="trace(levels.output, -1)" />
          <path class="mic" :d="trace(muted ? [] : levels.mic, phase === 'speaking' ? 1 : 0)" />
        </svg>
      </div>
      <div class="transcript">
        <svg v-if="progressAudio" class="waves" aria-hidden="true" viewBox="52 0 48 20">
          <path class="output" :d="trace(levels.output, 0)" />
        </svg>
        <div v-if="visibleCaption" ref="captionEl" class="caption" aria-live="polite">{{ visibleCaption }}</div>
        <span v-else-if="dictating" role="status" class="placeholder">{{ status }}</span>
      </div>
      <div class="controls">
        <button v-if="showMic || micPaused" class="btn-icon" type="button" :aria-label="muteLabel" :title="muteLabel" @click="emit('mute')">
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path v-if="muted" d="M2 2l20 20M9 9v3a3 3 0 0 0 5 2M15 10V5a3 3 0 0 0-6 0M5 11v1a7 7 0 0 0 12 5M12 19v3" />
            <path v-else d="M9 5a3 3 0 0 1 6 0v7a3 3 0 0 1-6 0ZM5 11v1a7 7 0 0 0 14 0v-1M12 19v3" />
          </svg>
        </button>
        <button v-if="phase === 'speaking' || phase === 'thinking'" class="btn-icon" type="button"
          :aria-label="stopLabel" :title="stopLabel" @click="emit('interrupt')">
          {{ phase === 'speaking' && !preparing ? 'Skip' : 'Stop' }}
        </button>
        <button v-else-if="!dictating && !micPaused" type="button" class="btn-icon"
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
                  Apple transcribes your speech and reads non-English replies.
                  Toby uses about 65 MB of local voice data (Phonon Q8).
                </DialogDescription>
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
          <button class="btn-icon accept" type="button" aria-label="Use text" title="Insert text into draft" @click="emit('submit')">
            <AppIcon name="check" :size="20" />
          </button>
        </template>
        <button v-else class="btn-icon end" type="button" aria-label="End voice mode" @click="emit('end')">End</button>
      </div>
    </div>
  </ComposerSurface>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import {
  DialogClose, DialogContent, DialogDescription, DialogOverlay, DialogPortal, DialogRoot, DialogTitle, DialogTrigger,
} from 'reka-ui'
import { useOverlayBackEntry } from '../composables/useOverlayBackEntry'
import type { VoiceOutput } from '../composables/useChatVoice'
import AppIcon from './AppIcon.vue'
import ComposerSurface from './ComposerSurface.vue'
import SettingsSwitch from './settings/SettingsSwitch.vue'

const output = defineModel<VoiceOutput>('output', { required: true })
const props = defineProps<{
  phase: 'listening' | 'dictating' | 'thinking' | 'speaking' | 'paused' | 'error'
  caption: string
  levels: { mic: number[]; output: number[] }
  muted: boolean
  sound: boolean
  follow: boolean
  language: string
  rate: number
}>()
const emit = defineEmits<{
  mute: []; sound: []; end: []; submit: []; interrupt: []
  'update:follow': [boolean]; 'update:language': [string]; 'update:rate': [number]
}>()

const settings = ref(false)
useOverlayBackEntry(() => settings.value, async () => { settings.value = false; return true })
const languages = {
  auto: 'Auto (device language)', 'en-US': 'English (US)', 'it-IT': 'Italian', 'tr-TR': 'Turkish',
  'de-DE': 'German', 'fr-FR': 'French', 'es-ES': 'Spanish', 'en-GB': 'English (UK)',
}
const rates = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2]
const dictating = computed(() => props.phase === 'dictating')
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
watch([visibleCaption, () => props.phase], () => {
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
const stopLabel = computed(() => props.phase === 'thinking' ? 'Stop response' : 'Interrupt')
const submitLabel = computed(() => {
  if (props.phase === 'error') return 'Try again'
  if (props.phase === 'paused') return 'Resume'
  return 'Send'
})

function dictationBar(i: number) {
  const level = props.levels.mic.at(i - 8) ?? 0
  const height = 1 + Math.round(level * (10 - Math.abs(i - 4) * 2))
  return `M${4 * i - 2} ${12 - height}v${2 * height}`
}

// One small meter. Smooth adjacent samples rather than mirroring every peak.
function trace(samples: number[], side: -1 | 0 | 1) {
  let path = ''
  for (let i = 0; i < 25; i++) {
    const level = ((samples.at(i - 25) ?? 0) * 2 + (samples.at(i - 26) ?? 0)) / 3
    const amplitude = Math.round(level * 8)
    const y = side ? 10 + side : 10 - amplitude
    path += `M${2 + 4 * i} ${y}v${side ? side * amplitude : 2 * amplitude}`
  }
  return path
}
</script>

<style scoped>
.voice-dock {
  container: voice / inline-size;
  padding: 8px 8px 8px 16px;
  border-color: var(--border-strong);
}
.row { display: flex; align-items: center; justify-content: space-between; }
.top {
  display: grid;
  grid-template-columns: 7em minmax(0, 1fr) max(11.5em, 184px);
  column-gap: 16px;
  font-size: var(--text-base);
  line-height: 1.5;
}
.signal { display: grid; align-content: center; min-height: 3em; }
.status { font-weight: 550; overflow-wrap: anywhere; }
.paused-note { display: block; color: var(--fg2); font-weight: 400; }
.controls { display: flex; justify-content: flex-end; align-items: center; }
.controls button { min-width: var(--touch); min-height: var(--touch); }
.status.error { color: var(--error-text); }
.top .btn-icon { color: var(--fg2); font-size: var(--text-base); padding-inline: 6px; }
.top .end { color: var(--fg); font-weight: 600; }
.voice-dock button svg:not(.app-icon) {
  width: 20px; height: 20px; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: square;
}
.voice-dock { --voice-output: color-mix(in srgb, var(--accent2) 55%, var(--fg)); }
.waves {
  width: min(100%, 96px); height: 1.5em;
  fill: none; stroke-width: 2.5; stroke-linecap: round; opacity: .72;
}
.transcript .waves { flex: none; width: 40px; margin-right: 8px; }
.mic { stroke: var(--accent); }
.output { stroke: var(--voice-output); }
.transcript { display: flex; align-items: center; height: 2lh; min-width: 0; }
.caption {
  overflow-wrap: anywhere; min-width: 0;
  max-height: 2lh; overflow-y: auto; overscroll-behavior: contain; scrollbar-width: thin;
}
.top.dictating { grid-template-columns: 28px minmax(0, 1fr) auto; column-gap: 12px; }
.dictation-meter { width: 100%; stroke-width: 2.5; stroke-linecap: round; }
.dictating .placeholder { color: var(--fg2); }
.dictating .controls { min-width: 0; }
.dictating .transcript { grid-area: auto; padding: 0; }
.dictating .accept { color: var(--on-accent); background: var(--accent); border-radius: 50%; }
.dictating .accept:hover { background: var(--accent-strong); }
.up { transform: rotate(-90deg); }
.voice-sheet { max-width: 460px; padding: 16px 20px; max-height: min(90dvh, var(--app-h, 100dvh)); }
.voice-sheet .row { min-height: 56px; flex: none; gap: 8px; flex-wrap: wrap; }
.voice-sheet .row + .row { border-top: 1px solid var(--border); }
.voice-sheet h2 { margin: 0; font-size: calc(var(--text-lg) * 1.25); }
.voice-sheet p { color: var(--fg2); margin: 0 0 12px; line-height: 1.5; }
.voice-sheet select { max-width: 100%; min-height: var(--touch); width: auto; }
.done { color: var(--accent); font-weight: 600; }
@container voice (max-width: 540px) {
  .top { grid-template-columns: minmax(0, 1fr) auto; column-gap: 4px; }
  .transcript { grid-area: 2 / 1 / 3 / -1; padding-right: 8px; }
  .controls { min-width: calc(4 * var(--touch)); }
}
@container voice (max-width: 275px) {
  .top { grid-template-columns: minmax(0, 1fr); }
  .controls { flex-wrap: wrap; min-width: 0; }
  .top.dictating { grid-template-columns: 24px minmax(0, 1fr); column-gap: 8px; }
  .dictating .controls { grid-column: 1 / -1; }
}
@media (max-width: 600px) {
  .voice-backdrop { align-items: flex-end; }
  .voice-sheet { max-width: none; border-radius: var(--radius-composer) var(--radius-composer) 0 0; padding-bottom: calc(16px + var(--safe-bottom)); }
}
</style>
