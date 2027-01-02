<template>
  <div class="controls" :class="{ 'controls--embedded': embedded }" :data-phase="phase">
    <!-- Before the microphone, so that one never moves under the finger. -->
    <button v-if="phase === 'speaking'" class="btn-icon" type="button"
      :aria-label="t('Interrupt')" :title="t('Skip narration')" @click="emit('interrupt')">
      <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="5" width="14" height="14" rx="2.5" fill="currentColor" stroke="none" /></svg>
    </button>
    <button v-if="pressing || ((phase === 'thinking' || phase === 'speaking') && !muted)" class="btn-icon" type="button"
      :class="{ 'voice-hold': holds, 'voice-send': pressing, 'voice-talk': embedded && !pressing }" :data-voice-hold="holds ? '' : undefined"
      :aria-label="t('Dictate follow-up')" :title="t('Dictate follow-up')"
      @pointerdown="press" @pointerup="release(true)" @pointercancel="release(false)" @lostpointercapture="release(false)"
      @contextmenu="holds && $event.preventDefault()" @click="tapFollowUp">
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path v-if="holds" d="M9 5a3 3 0 0 1 6 0v7a3 3 0 0 1-6 0ZM5 11v1a7 7 0 0 0 14 0v-1M12 19v3" />
        <path v-else d="M2 2l20 20M9 9v3a3 3 0 0 0 5 2M15 10V5a3 3 0 0 0-6 0M5 11v1a7 7 0 0 0 12 5M12 19v3" />
      </svg>
    </button>
    <button v-if="!pressing && micPaused" class="btn-icon" type="button" :aria-label="t('Unmute')" :title="t('Unmute')" @click="emit('mute')">
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M2 2l20 20M9 9v3a3 3 0 0 0 5 2M15 10V5a3 3 0 0 0-6 0M5 11v1a7 7 0 0 0 12 5M12 19v3" />
      </svg>
    </button>
    <button v-if="!pressing && phase !== 'speaking' && phase !== 'thinking' && phase !== 'dictating' && !micPaused" type="button" class="btn-icon"
      :class="{ 'voice-send': embedded && (phase === 'listening' || speakNext) }"
      :disabled="mac?.preparing || mac?.finishing"
      :aria-label="submitLabel" :title="submitLabel" @click="emit('submit')">
      <svg v-if="speakNext" viewBox="0 0 24 24" aria-hidden="true">
        <path d="M9 5a3 3 0 0 1 6 0v7a3 3 0 0 1-6 0ZM5 11v1a7 7 0 0 0 14 0v-1M12 19v3" />
      </svg>
      <svg v-else-if="phase === 'paused'" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 4 20 12 7 20Z" fill="currentColor" /></svg>
      <AppIcon v-else-if="phase === 'error'" name="refresh" :size="18" />
      <svg v-else viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20V4M5 11l7-7 7 7" /></svg>
    </button>
  </div>
</template>

<script setup lang="ts">
import { t } from '../i18n'
import { computed, onBeforeUnmount, ref } from 'vue'
import type { MacVoiceControls } from '../composables/useChatVoice'
import AppIcon from './AppIcon.vue'
import { isIosClient } from '../lib/pwaPlatform'

const props = defineProps<{
  mac?: MacVoiceControls
  embedded?: boolean
  phase: 'listening' | 'dictating' | 'thinking' | 'speaking' | 'paused' | 'error'
  caption: string
  muted: boolean
}>()
const emit = defineEmits<{
  hold: [boolean | null]
  followUp: []
  mute: []
  submit: []
  interrupt: []
}>()

// Hold to talk while the agent works. The apps that support it start recording
// on the press; a short press leaves it on, like a click elsewhere.
const holds = computed(() => !!props.mac?.turns)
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

const micPaused = computed(() => props.muted && (props.phase === 'listening' || props.phase === 'paused'))
// On iOS each manual turn starts with a tap, so the next one is a microphone, not Resume.
const speakNext = computed(() => isIosClient() && props.phase === 'paused' && !!props.mac?.idle && !props.muted)
const submitLabel = computed(() => {
  if (props.phase === 'error') return t('Try again')
  if (speakNext.value) return t('Speak')
  if (props.phase === 'paused') return t('Resume')
  return t('Send')
})
</script>

<style scoped>
.controls { display: flex; gap: 6px; justify-content: flex-end; align-items: center; flex: none; }
.controls--embedded { flex-wrap: nowrap; }
.controls button { flex: none; min-width: var(--touch); min-height: var(--touch); white-space: nowrap; }
.controls .btn-icon {
  color: var(--fg); background: var(--bg3); border-radius: 50%;
  width: var(--touch); height: var(--touch); padding: 0;
}
.controls .btn-icon:not(.voice-send):not(.voice-talk):hover { background: var(--border-strong); }
.controls .btn-icon.voice-send {
  width: var(--touch); height: var(--touch); padding: 0;
  background: var(--accent); color: var(--on-accent); border-radius: 50%;
}
.controls .btn-icon.voice-talk {
  width: var(--touch); height: var(--touch); padding: 0; border-radius: 50%;
  color: var(--accent); background: color-mix(in srgb, var(--accent) 12%, transparent);
}
.controls .voice-hold { touch-action: none; user-select: none; -webkit-user-select: none; -webkit-touch-callout: none; }
.controls .btn-icon.voice-send:hover { background: var(--accent-strong); }
.controls button svg:not(.app-icon) {
  width: 20px; height: 20px; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round;
}
.controls .voice-send svg:not(.app-icon) { width: 24px; height: 24px; stroke-width: 2.5; }
.controls button:disabled { opacity: .5; cursor: default; }
@media (prefers-reduced-motion: no-preference) {
  .controls:not([data-phase="dictating"], [data-phase="error"]) button svg {
    transition: opacity 150ms var(--ease), transform 150ms var(--ease);
    @starting-style { opacity: .4; transform: scale(.8); }
  }
}
</style>
