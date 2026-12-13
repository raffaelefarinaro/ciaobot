<template>
  <ComposerSurface class="voice-dock" role="group" :aria-label="dictating ? 'Dictation' : 'Voice mode'">
    <div class="row top">
      <span class="status" role="status" :class="phase">{{ status }}</span>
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
                If Phonon isn’t bundled with the app, this device downloads about 103 MB the first time you use it.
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
      <button v-if="!dictating" class="btn-icon end" type="button" aria-label="End voice mode" @click="emit('end')">End</button>
    </div>
    <div v-if="dictating || showMic || progressAudio" class="waves" aria-hidden="true">
      <svg viewBox="0 0 450 60" preserveAspectRatio="none">
        <path v-if="phase === 'speaking' || progressAudio" class="output" :d="trace(levels.output, progressAudio ? 0 : -1)" />
        <path v-if="!progressAudio" class="mic" :d="trace(muted ? [] : levels.mic, phase === 'speaking' ? 1 : 0)" />
      </svg>
    </div>
    <div v-if="visibleCaption" ref="captionEl" class="caption" aria-live="polite">{{ visibleCaption }}</div>
    <div v-if="dictating" class="row actions">
      <button class="btn-icon" type="button" aria-label="Cancel" @click="emit('end')">
        <AppIcon name="close" :size="18" /> Cancel
      </button>
      <button type="button" class="btn-primary" aria-label="Use text" @click="emit('submit')">
        <AppIcon class="up" name="arrow" :size="20" /> Use text
      </button>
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
  if (preparing.value || (props.phase === 'thinking' && !progressAudio.value)) return ''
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
  dictating: 'Dictating…', thinking: 'Thinking · Mic paused',
  speaking: preparing.value ? `${props.caption} · Mic paused` : 'Speaking…',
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

// Mirror recent samples out from the centre. During playback keep the two
// channels on opposite sides of the baseline so neither obscures the other.
function trace(samples: number[], side: -1 | 0 | 1) {
  let path = ''
  for (let i = -37; i <= 37; i++) {
    const age = Math.abs(i)
    const amplitude = Math.round((samples.at(-1 - age) ?? 0) * 25 * Math.min(1, (38 - age) / 8))
    const y = side ? 30 + side * 2 : 30 - amplitude
    path += `M${225 + 6 * i} ${y}v${side ? side * amplitude : 2 * amplitude}`
  }
  return path
}
</script>

<style scoped>
.voice-dock {
  container: voice / inline-size;
  padding: 6px 8px 6px 14px;
  border-color: color-mix(in srgb, var(--accent) 55%, var(--border-strong));
}
.row { display: flex; align-items: center; justify-content: space-between; }
.status { margin-right: auto; font-weight: 550; overflow-wrap: anywhere; }
.status::before {
  content: ''; display: inline-block; width: 8px; height: 8px; margin-right: 8px;
  background: var(--accent); border-radius: 50%; vertical-align: middle;
}
.status.error { color: var(--error-text); }
.status.error::before { background: currentColor; }
.top .btn-icon { color: var(--fg2); font-size: var(--text-base); padding-inline: 6px; }
.top .end { color: var(--fg); font-weight: 600; }
.status.thinking::before, .status.paused::before { background: var(--fg2); }
.voice-dock button svg:not(.app-icon) {
  width: 20px; height: 20px; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: square;
}
.voice-dock { --voice-output: color-mix(in srgb, var(--accent2) 55%, var(--fg)); }
.status.speaking::before { background: var(--voice-output); }
.waves { height: 32px; margin: 0 auto; width: min(100%, 400px); }
.waves svg { width: 100%; height: 100%; fill: none; stroke-width: 2.5; stroke-linecap: round; }
.mic { stroke: var(--accent); }
.output { stroke: var(--voice-output); }
.caption {
  text-align: center; overflow-wrap: anywhere; font-size: var(--text-base);
  line-height: 1.5; margin: 4px auto 8px; max-width: 570px;
  max-height: 2lh; overflow-y: auto; overscroll-behavior: contain; scrollbar-width: thin;
}
.actions { border-top: 1px solid var(--border-strong); padding-top: 8px; gap: 4px; flex-wrap: wrap; }
.actions button { gap: 6px; font-size: var(--text-base); }
.actions .btn-primary { min-width: var(--touch); min-height: var(--touch); padding: 8px 12px; }
.up { transform: rotate(-90deg); }
.voice-sheet { max-width: 460px; padding: 16px 20px; max-height: min(90dvh, var(--app-h, 100dvh)); }
.voice-sheet .row { min-height: 56px; flex: none; gap: 8px; flex-wrap: wrap; }
.voice-sheet .row + .row { border-top: 1px solid var(--border); }
.voice-sheet h2 { margin: 0; font-size: calc(var(--text-lg) * 1.25); }
.voice-sheet p { color: var(--fg2); margin: 0 0 12px; line-height: 1.5; }
.voice-sheet select { max-width: 100%; min-height: var(--touch); width: auto; }
.done { color: var(--accent); font-weight: 600; }
@container voice (max-width: 260px) {
  .status { flex-basis: 100%; }
  .top { flex-wrap: wrap; }
}
@media (max-width: 600px) {
  .voice-backdrop { align-items: flex-end; }
  .voice-sheet { max-width: none; border-radius: var(--radius-composer) var(--radius-composer) 0 0; padding-bottom: calc(16px + var(--safe-bottom)); }
}
</style>
