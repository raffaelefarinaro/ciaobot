<template>
  <div class="controls" :class="{ 'draft-tools': dictating || editing, 'controls--embedded': embedded }">
    <button v-if="!embedded && (dictating || editing)" class="btn-icon" type="button" :aria-label="t('Cancel')" :title="t('Cancel dictation')" @click="emit('end')">
      <AppIcon name="close" :size="20" />
    </button>
    <!-- Before the microphone, so that one never moves under the finger. -->
    <button v-if="phase === 'speaking'" class="btn-icon" type="button"
      :aria-label="t('Interrupt')" :title="t('Skip narration')" @click="emit('interrupt')">
      {{ t('Skip') }}
    </button>
    <button v-if="pressing || ((phase === 'thinking' || (mac?.manual && phase === 'speaking')) && !(mac?.manual && muted))" class="btn-icon" type="button"
      :class="{ 'voice-hold': holds, 'voice-send': pressing, 'voice-talk': embedded && mac?.manual && !pressing }" :data-voice-hold="holds ? '' : undefined"
      :aria-label="t('Dictate follow-up')" :title="t('Dictate follow-up')"
      @pointerdown="press" @pointerup="release(true)" @pointercancel="release(false)" @lostpointercapture="release(false)"
      @contextmenu="holds && $event.preventDefault()" @click="tapFollowUp">
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path v-if="holds" d="M9 5a3 3 0 0 1 6 0v7a3 3 0 0 1-6 0ZM5 11v1a7 7 0 0 0 14 0v-1M12 19v3" />
        <path v-else d="M2 2l20 20M9 9v3a3 3 0 0 0 5 2M15 10V5a3 3 0 0 0-6 0M5 11v1a7 7 0 0 0 12 5M12 19v3" />
      </svg>
    </button>
    <button v-if="editing" class="btn-icon" type="button" :aria-label="t('Continue dictating')" :title="t('Continue dictating')" @click="emit('resume')">
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M9 5a3 3 0 0 1 6 0v7a3 3 0 0 1-6 0ZM5 11v1a7 7 0 0 0 14 0v-1M12 19v3" />
      </svg>
    </button>
    <button v-else-if="reviewing || (!mac?.manual && !embedded && capturing)" class="btn-icon edit-action" type="button"
      :disabled="!reviewing && !caption.trim()" :aria-label="t('Edit transcript')" :title="t('Edit transcript')"
      @pointerdown="canExtend && emit('extend')" @click="emit('edit')">
      <svg class="pencil" viewBox="0 0 24 24" aria-hidden="true">
        <path d="M15 5l4 4M4 20l4.5-1L21 6.5a1.4 1.4 0 0 0 0-2l-1.5-1.5a1.4 1.4 0 0 0-2 0L5 15.5Z" />
      </svg>
      <span class="edit-text">{{ t('Edit') }}</span>
    </button>
    <button v-if="!reviewing && ((!embedded && showMic) || micPaused)" class="btn-icon" type="button" :aria-label="muteLabel" :title="muteLabel" @click="emit('mute')">
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path v-if="muted" d="M2 2l20 20M9 9v3a3 3 0 0 0 5 2M15 10V5a3 3 0 0 0-6 0M5 11v1a7 7 0 0 0 12 5M12 19v3" />
        <path v-else d="M9 5a3 3 0 0 1 6 0v7a3 3 0 0 1-6 0ZM5 11v1a7 7 0 0 0 14 0v-1M12 19v3" />
      </svg>
    </button>
    <button v-if="!pressing && !reviewing && phase !== 'speaking' && phase !== 'thinking' && !dictating && !micPaused" type="button" class="btn-icon"
      :class="{ 'voice-send': embedded && (phase === 'listening' || speakNext) }"
      :disabled="mac?.preparing || mac?.finishing"
      :aria-label="submitLabel" :title="submitLabel" @click="emit('submit')">
      <svg v-if="speakNext" viewBox="0 0 24 24" aria-hidden="true">
        <path d="M9 5a3 3 0 0 1 6 0v7a3 3 0 0 1-6 0ZM5 11v1a7 7 0 0 0 14 0v-1M12 19v3" />
      </svg>
      <span v-else-if="phase === 'paused'">{{ t('Resume') }}</span>
      <AppIcon v-else-if="phase === 'error'" name="refresh" :size="18" />
      <svg v-else-if="embedded" viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 14-7-4 14-3-6zM12 13l7-8" /></svg>
      <AppIcon v-else class="up" name="arrow" :size="18" />
    </button>
    <Teleport :to="headerTarget || 'body'" :disabled="!embedded || !headerTarget">
    <div :class="embedded ? 'controls voice-header-tools' : 'standalone-tools'">
    <button v-if="embedded" class="btn-icon end" type="button"
      :aria-label="dictating || editing ? t('Cancel') : t('End voice mode')"
      :title="dictating || editing ? t('Cancel dictation') : t('End voice mode')" @click="emit('end')">
      <AppIcon name="close" :size="20" />
    </button>
    <DialogRoot v-model:open="settings">
      <DialogTrigger v-if="!compact" class="btn-icon voice-settings" :aria-label="t('Voice settings')" :title="t('Voice settings')">
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M3 6h18M3 12h18M3 18h18M9 3v6m8 0v6M6 15v6" />
        </svg>
      </DialogTrigger>
      <DialogPortal>
        <DialogOverlay class="modal-backdrop voice-backdrop">
          <DialogContent class="modal-sheet voice-sheet" aria-modal="true">
            <div class="row">
              <DialogTitle>{{ t('Voice') }}</DialogTitle>
              <DialogClose class="btn-icon done">{{ t('Done') }}</DialogClose>
            </div>
            <DialogDescription v-if="singlePicker || mac?.manual">
              {{ t('Settings') }} → {{ t('Voice') }}
            </DialogDescription>
            <DialogDescription v-else>
              {{ t('Apple transcribes speech on this device and reads non-English replies.') }}
              {{ t('Toby uses about 65 MB of local voice data (Phonon Q8).') }}
            </DialogDescription>
            <div v-if="embedded && (showMic || micPaused) && !reviewing" class="row">{{ t('Microphone') }}
              <SettingsSwitch :aria-label="muteLabel" :checked="!muted" @toggle="emit('mute')" />
            </div>
            <DialogClose v-if="embedded && canExtend && !reviewing" class="btn-icon" :aria-label="t('Edit transcript')" @click="emit('edit')">{{ t('Edit transcript') }}</DialogClose>
            <div v-if="mac" class="row">{{ t('Hands-free mode for future conversations') }}
              <SettingsSwitch :aria-label="t('Hands-free mode for future conversations')" :checked="mac.handsFree" @toggle="emit('handsFree')" />
            </div>
            <div v-if="!dictating" class="row">{{ t('Spoken replies') }}
              <SettingsSwitch :aria-label="soundLabel" :checked="sound" @toggle="emit('sound')" />
            </div>
            <label v-if="!singlePicker" class="row">{{ t('Output') }}
              <select v-model="output" :aria-label="t('Output')">
                <option value="phonon">{{ library ? t('Phonon · by language') : t('Phonon · Toby (English)') }}</option>
                <option value="apple">Apple</option>
              </select>
            </label>
            <label class="row">{{ t('Language') }}
              <select :aria-label="t('Language')" :value="language" @change="emit('update:language', ($event.target as HTMLSelectElement).value)">
                <option v-for="(name, code) in languages" :key="code" :value="code">{{ t(name) }}</option>
              </select>
            </label>
            <label class="row">{{ t('Speech rate') }}
              <select :aria-label="t('Speech rate')" :value="rate" @change="emit('update:rate', Number(($event.target as HTMLSelectElement).value))">
                <option v-for="speed in rates" :key="speed" :value="speed">{{ speed }}×</option>
              </select>
            </label>
            <div v-if="!mac?.manual || mac.turns" class="row">{{ t('Listen after replies') }}
              <SettingsSwitch :aria-label="t('Listen after replies')" :checked="follow" @toggle="emit('update:follow', !follow)" />
            </div>
          </DialogContent>
        </DialogOverlay>
      </DialogPortal>
    </DialogRoot>
    </div>
    </Teleport>
    <template v-if="dictating || editing">
      <div v-if="!reviewing || editing" class="draft-actions">
        <button :disabled="emptyEdit" class="btn-icon draft-action" type="button"
          :aria-label="t('Use text')" :title="t('Insert text into draft')" @click="emit('submit')">{{ t('Use text') }}</button>
        <button :disabled="emptyEdit" class="btn-icon send-action accept" type="button" :aria-label="t('Send')" :title="t('Send message with dictation')" @click="emit('send')">
          <AppIcon class="up" name="arrow" :size="22" />
          <span>{{ t('Send') }}</span>
        </button>
      </div>
    </template>
    <button v-else-if="!embedded" class="btn-icon end" type="button" :aria-label="t('End voice mode')" @click="emit('end')">{{ t('End') }}</button>
  </div>
</template>

<script setup lang="ts">
import { t } from '../i18n'
import { computed, onBeforeUnmount, ref } from 'vue'
import {
  DialogClose, DialogContent, DialogDescription, DialogOverlay, DialogPortal, DialogRoot, DialogTitle, DialogTrigger,
} from 'reka-ui'
import { useOverlayBackEntry } from '../composables/useOverlayBackEntry'
import type { MacVoiceControls, VoiceOutput } from '../composables/useChatVoice'
import AppIcon from './AppIcon.vue'
import SettingsSwitch from './settings/SettingsSwitch.vue'
import { hasVoiceModels } from '../lib/voiceModels'
import { isIosClient } from '../lib/pwaPlatform'

const output = defineModel<VoiceOutput>('output', { required: true })
const settings = defineModel<boolean>('settings', { default: false })
const props = defineProps<{
  mac?: MacVoiceControls
  editing?: boolean
  reviewing?: boolean
  embedded?: boolean
  /** Phones reach the settings from the composer's options menu. */
  compact?: boolean
  headerTarget?: HTMLElement | null
  phase: 'listening' | 'dictating' | 'thinking' | 'speaking' | 'paused' | 'error'
  caption: string
  muted: boolean
  sound: boolean
  follow: boolean
  language: string
  rate: number
}>()
const emit = defineEmits<{
  handsFree: []; hold: [boolean | null]
  edit: []; resume: []; followUp: []
  mute: []; sound: []; end: []; submit: []; send: []; interrupt: []; extend: []
  'update:follow': [boolean]; 'update:language': [string]; 'update:rate': [number]
}>()

// Hold to talk while the agent works. The apps that support it start recording
// on the press; a short press leaves it on, like a click elsewhere.
const holds = computed(() => !!props.mac?.manual && props.mac.turns)
const pressing = ref(false)
let pressed = false
let releasedAt = 0
function press(event: PointerEvent) {
  pressed = false
  if (!holds.value || event.button !== 0 || event.isPrimary === false) return
  ;(event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId)
  pressed = pressing.value = true
  emit('hold', true)
}
/** `lifted` is false when the system took the touch away: keep recording until Send. */
function release(lifted: boolean) {
  if (!pressing.value) return
  pressing.value = false
  releasedAt = performance.now()
  emit('hold', lifted ? false : null)
}
function tapFollowUp() {
  // The press already started this recording. Keyboard and VoiceOver only click.
  // A press whose click never came must not swallow a later one.
  if (!pressed || performance.now() - releasedAt > 500) emit('followUp')
  pressed = false
}
onBeforeUnmount(() => release(false))

useOverlayBackEntry(() => settings.value, async () => { settings.value = false; return true })
const library = hasVoiceModels()
const singlePicker = library && (globalThis as { ciaobotSingleVoiceModel?: boolean }).ciaobotSingleVoiceModel === true
const languages: Record<string, string> = {
  auto: library ? 'Auto (detect reply language)' : 'Auto (device language)', 'en-US': 'English (US)', 'it-IT': 'Italian', 'tr-TR': 'Turkish',
  'de-DE': 'German', 'fr-FR': 'French', 'es-ES': 'Spanish', 'en-GB': 'English (UK)',
  ...(library ? {
    'ar-SA': 'Arabic', 'nl-NL': 'Dutch', 'fi-FI': 'Finnish', 'hi-IN': 'Hindi', 'ja-JP': 'Japanese',
    'ko-KR': 'Korean', 'nb-NO': 'Norwegian', 'pl-PL': 'Polish', 'pt-BR': 'Portuguese', 'sv-SE': 'Swedish',
  } : {}),
}
const rates = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2]
const dictating = computed(() => props.phase === 'dictating')
const emptyEdit = computed(() => props.editing && !props.caption.trim())
const capturing = computed(() => dictating.value || (props.phase === 'listening' && !props.muted))
const canExtend = computed(() => capturing.value && !props.editing && !!props.caption.trim())
const preparing = computed(() => props.phase === 'speaking' && /^Preparing (Phonon|voice)\b/.test(props.caption))
const micPaused = computed(() => props.muted && (props.mac?.manual || props.phase === 'listening' || props.phase === 'paused'))
const showMic = computed(() => (props.phase === 'listening' && !props.muted) || (props.phase === 'speaking' && !preparing.value))
const soundLabel = computed(() => props.sound ? t('Mute replies') : t('Enable replies'))
const muteLabel = computed(() => props.muted ? t('Unmute') : t('Mute'))
// On iOS each manual turn starts with a tap, so the next one is a microphone, not Resume.
const speakNext = computed(() => isIosClient() && props.phase === 'paused' && !!props.mac?.manual && props.mac.idle && !props.muted)
const submitLabel = computed(() => {
  if (props.phase === 'error') return t('Try again')
  if (speakNext.value) return t('Speak')
  if (props.phase === 'paused') return t('Resume')
  return t('Send')
})
</script>

<style scoped>
.controls { display: flex; gap: 6px; justify-content: flex-end; align-items: center; }
.controls--embedded { min-width: 0; max-width: 100%; flex-wrap: wrap; margin-inline-start: auto; }
.draft-actions { display: flex; gap: 6px; }
.edit-action .pencil, .send-action .up { display: none; }
.controls button { flex: none; min-width: var(--touch); min-height: var(--touch); white-space: nowrap; }
.controls .btn-icon { color: var(--fg2); font-size: var(--text-base); padding-inline: 6px; }
.controls .end { color: var(--fg); font-weight: 600; }
.standalone-tools { display: contents; }
.controls.voice-header-tools { display: contents; }
.controls .btn-icon.voice-send {
  width: var(--touch); height: var(--touch); padding: 0;
  background: var(--accent); color: var(--on-accent); border-radius: 50%;
}
.controls .btn-icon.voice-talk {
  width: var(--touch); height: var(--touch); padding: 0; border-radius: 50%;
  color: var(--accent); background: color-mix(in srgb, var(--accent) 12%, transparent);
}
.controls .voice-hold { touch-action: none; user-select: none; -webkit-user-select: none; -webkit-touch-callout: none; }
.controls .voice-send:hover { background: var(--accent-strong); }
.controls .voice-send svg { stroke-linejoin: round; }
.controls button svg:not(.app-icon) {
  width: 20px; height: 20px; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: square;
}
.controls .accept { color: var(--on-accent); background: var(--accent); padding-inline: 12px; font-weight: 600; }
.controls .accept:hover { background: var(--accent-strong); }
.up { transform: rotate(-90deg); }
.voice-sheet { max-width: 460px; padding: 16px 20px; max-height: min(90dvh, var(--app-h, 100dvh)); }
.voice-sheet .row { min-height: 56px; flex: none; gap: 8px; flex-wrap: wrap; }
.voice-sheet .row + .row { border-top: 1px solid var(--border); }
.voice-sheet h2 { margin: 0; font-size: calc(var(--text-lg) * 1.25); }
.voice-sheet p { color: var(--fg2); margin: 0 0 12px; line-height: 1.5; }
.voice-sheet select { max-width: 100%; min-height: var(--touch); width: auto; }
.voice-sheet .row { display: flex; align-items: center; justify-content: space-between; }
.done { color: var(--accent); font-weight: 600; }
.controls button:disabled { opacity: .5; cursor: default; }
@container voice (max-width: 520px) {
  .controls { flex-wrap: wrap; min-width: 0; gap: 2px; }
  .draft-tools {
    justify-content: flex-start;
    margin: 8px 0 0 -8px;
    border-top: 1px solid var(--border);
    padding-top: 8px;
  }
  .draft-tools .edit-text, .send-action span { display: none; }
  .draft-tools .pencil, .draft-tools .send-action .up { display: block; }
  .draft-actions { margin-inline-start: auto; gap: 8px; }
  .draft-tools .draft-action {
    background: var(--bg);
    border: 1px solid var(--border-strong);
    color: var(--fg);
    font-weight: 600;
    padding-inline: 14px;
    border-radius: 999px;
  }
  .draft-tools .send-action {
    background: var(--accent);
    color: var(--on-accent);
    border-radius: 50%;
    width: var(--touch);
    padding: 0;
  }
  .controls--embedded.draft-tools {
    justify-content: flex-end;
    margin: 0;
    border-top: 0;
    padding-top: 0;
  }
  .controls--embedded .draft-actions { margin-inline-start: 0; gap: 4px; flex-wrap: wrap; justify-content: flex-end; }
}
@container voice (max-width: 290px) {
  .controls { justify-content: space-between; gap: 0; }
  .controls .btn-icon { padding-inline: 2px; }
  .controls .accept { padding-inline: 6px; }
}
@media (max-width: 600px) {
  .voice-backdrop { align-items: flex-end; }
  .voice-sheet { max-width: none; border-radius: var(--radius-composer) var(--radius-composer) 0 0; padding-bottom: calc(16px + var(--safe-bottom)); }
}
</style>
