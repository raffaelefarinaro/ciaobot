<template>
    <DropdownMenuPortal>
      <DropdownMenuContent
        as-child
        side="top"
        align="start"
        :side-offset="8"
        :collision-padding="8"
        :aria-label="t('Composer options')"
        @close-auto-focus="onCloseAutoFocus"
      >
        <div class="composer-options-menu">
          <DropdownMenuItem v-if="canMute" class="composer-option" @select="emit('mute')">
            <span class="composer-option-icon" aria-hidden="true">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                <path d="M2 2l20 20M9 9v3a3 3 0 0 0 5 2M15 10V5a3 3 0 0 0-6 0M5 11v1a7 7 0 0 0 12 5M12 19v3" />
              </svg>
            </span>
            <span class="composer-option-text">
              <span class="composer-option-title">{{ t('Mute') }}</span>
              <span class="composer-option-detail">{{ t('Discards this recording') }}</span>
            </span>
          </DropdownMenuItem>
          <DropdownMenuItem class="composer-option" @select="selectModel">
            <span class="composer-option-icon" aria-hidden="true">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                <rect x="7" y="7" width="10" height="10" />
                <path d="M3 10h4M3 14h4M17 10h4M17 14h4" />
              </svg>
            </span>
            <span class="composer-option-text">
              <span class="composer-option-title">{{ t('Model') }}</span>
              <span class="composer-option-detail">{{ modelDetail }}</span>
            </span>
            <span class="composer-option-chevron" aria-hidden="true">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m9 6 6 6-6 6" /></svg>
            </span>
          </DropdownMenuItem>

          <DropdownMenuItem v-if="attachInPlace" class="composer-option" @select="emit('attach-copy')">
            <span class="composer-option-icon" aria-hidden="true">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" /></svg>
            </span>
            <span class="composer-option-text">
              <span class="composer-option-title">{{ t('Attach a copy') }}</span>
              <span class="composer-option-detail">{{ t('Copies the file into the chat') }}</span>
            </span>
          </DropdownMenuItem>
          <DropdownMenuItem v-if="attachInPlace" class="composer-option" @select="emit('attach-in-place')">
            <span class="composer-option-icon" aria-hidden="true">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" /></svg>
            </span>
            <span class="composer-option-text">
              <span class="composer-option-title">{{ t('Use in place') }}</span>
              <span class="composer-option-detail">{{ t('Inserts the path; nothing is copied') }}</span>
            </span>
          </DropdownMenuItem>
          <DropdownMenuItem v-else class="composer-option" @select="emit('attach-copy')">
            <span class="composer-option-icon" aria-hidden="true">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" /></svg>
            </span>
            <span class="composer-option-text">
              <span class="composer-option-title">{{ t('Attach files') }}</span>
              <span class="composer-option-detail">{{ t('Images and documents') }}</span>
            </span>
          </DropdownMenuItem>

          <DropdownMenuItem v-if="loopLabel" class="composer-option" @select="emit('open-loop')">
            <span class="composer-option-icon" aria-hidden="true">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M17 2l4 4-4 4" /><path d="M3 11v-1a4 4 0 0 1 4-4h14" /><path d="M7 22l-4-4 4-4" /><path d="M21 13v1a4 4 0 0 1-4 4H3" /></svg>
            </span>
            <span class="composer-option-text">
              <span class="composer-option-title">{{ t('Loop') }}</span>
              <span class="composer-option-detail">{{ loopLabel }}</span>
            </span>
            <span class="composer-option-chevron" aria-hidden="true">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m9 6 6 6-6 6" /></svg>
            </span>
          </DropdownMenuItem>
          <DropdownMenuItem v-if="loopLabel && loopCount === 1" class="composer-option composer-option--quiet-danger" @select="emit('stop-loop')">
            <span class="composer-option-text">
              <span class="composer-option-title">{{ t('Stop loop') }}</span>
            </span>
          </DropdownMenuItem>

          <div v-if="runningAgents || runningShells" class="composer-option-status">
            <span class="composer-option-icon" aria-hidden="true">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 16 7 16 9 8 13 20 15 14 21 14" /></svg>
            </span>
            <span class="composer-option-text">
              <span class="composer-option-title">{{ t('Running work') }}</span>
              <span class="composer-option-detail">{{ runningDetail }}</span>
            </span>
          </div>

          <template v-if="!inVoice && (voiceAvailable || canStartVoice)">
            <div class="composer-option-divider" role="separator"></div>
            <DropdownMenuItem v-if="voiceAvailable" class="composer-option" :disabled="!dictating && !preparing && voiceBusy" @select="emit('dictate')">
              <span class="composer-option-icon" aria-hidden="true">
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                  <rect v-if="dictating" x="6" y="6" width="12" height="12" rx="2" fill="currentColor" stroke="none" />
                  <path v-else d="M9 5a3 3 0 0 1 6 0v7a3 3 0 0 1-6 0ZM5 11v1a7 7 0 0 0 14 0v-1M12 19v3" />
                </svg>
              </span>
              <span class="composer-option-text">
                <span class="composer-option-title">{{ dictationTitle }}</span>
                <span v-if="!dictating && !preparing" class="composer-option-detail">{{ t('Speak your message') }}</span>
              </span>
            </DropdownMenuItem>
            <DropdownMenuItem v-if="canStartVoice" class="composer-option" :disabled="voiceBusy" @select="emit('start-voice')">
              <span class="composer-option-icon" aria-hidden="true">
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 10v4m4-8v12m5-15v18m5-14v10m4-7v4" /></svg>
              </span>
              <span class="composer-option-text">
                <span class="composer-option-title">{{ t('Start voice mode') }}</span>
                <span class="composer-option-detail">{{ t('Talk with Ciao') }}</span>
              </span>
            </DropdownMenuItem>
          </template>
        </div>
      </DropdownMenuContent>
    </DropdownMenuPortal>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { t } from '../i18n'
import {
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuPortal,
} from 'reka-ui'

const props = withDefaults(defineProps<{
  modelDetail: string
  attachInPlace?: boolean
  inVoice?: boolean
  canMute?: boolean
  voiceAvailable?: boolean
  dictating?: boolean
  preparing?: boolean
  canStartVoice?: boolean
  voiceBusy?: boolean
  runningAgents?: number
  runningShells?: number
  loopLabel?: string
  loopCount?: number
}>(), {
  attachInPlace: false,
  inVoice: false,
  voiceAvailable: false,
  dictating: false,
  preparing: false,
  canStartVoice: false,
  voiceBusy: false,
  runningAgents: 0,
  runningShells: 0,
  loopLabel: '',
  loopCount: 0,
})

const emit = defineEmits<{
  model: []
  'attach-copy': []
  'attach-in-place': []
  'open-loop': []
  'stop-loop': []
  dictate: []
  mute: []
  'start-voice': []
}>()

// Opening the model picker from this menu hands focus to the picker's search
// field. Letting the menu restore focus to its trigger after unmount would
// yank focus back out and Reka would read that as dismissing the new picker.
let pickerTakesFocus = false
function selectModel(): void {
  pickerTakesFocus = true
  emit('model')
}
function onCloseAutoFocus(event: Event): void {
  if (!pickerTakesFocus) return
  pickerTakesFocus = false
  event.preventDefault()
}

const dictationTitle = computed(() => {
  if (props.preparing) return t('Cancel dictation')
  if (props.dictating) return t('Stop dictation')
  return t('Dictate')
})

const runningDetail = computed(() => {
  const parts: string[] = []
  if (props.runningAgents) parts.push(props.runningAgents === 1 ? t('1 agent') : t('{n} agents').replace('{n}', String(props.runningAgents)))
  if (props.runningShells) parts.push(props.runningShells === 1 ? t('1 shell') : t('{n} shells').replace('{n}', String(props.runningShells)))
  return parts.join(' · ')
})
</script>

<style scoped>
.composer-options-menu {
  z-index: 320;
  box-sizing: border-box;
  width: min(280px, calc(100vw - 16px));
  max-height: var(--reka-popper-available-height, 70dvh);
  overflow-y: auto;
  padding: 5px;
  border: 1px solid var(--border-strong);
  border-radius: 12px;
  background: var(--bg-elev);
  color: var(--fg);
  box-shadow: 0 16px 36px -12px rgb(0 0 0 / 60%);
}
.composer-option {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 48px;
  padding: 7px 9px;
  border-radius: 8px;
  cursor: pointer;
  outline: none;
  user-select: none;
}
.composer-option[data-highlighted] { background: var(--bg3); }
.composer-option[data-disabled] { opacity: 0.45; cursor: not-allowed; }
.composer-option-icon {
  display: inline-grid;
  place-items: center;
  flex: none;
  width: 24px;
  height: 24px;
  color: var(--fg2);
}
.composer-option-text {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
  flex: 1;
}
.composer-option-title {
  color: var(--fg);
  font-size: var(--text-base);
  font-weight: 600;
  line-height: 1.3;
}
.composer-option-detail {
  overflow: hidden;
  color: var(--fg2);
  font-size: var(--text-sm);
  line-height: 1.3;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.composer-option-chevron {
  display: inline-grid;
  place-items: center;
  flex: none;
  color: var(--fg3);
}
.composer-option--quiet-danger .composer-option-title { color: var(--fg2); }
.composer-option--quiet-danger[data-highlighted] .composer-option-title { color: var(--error-text); }
.composer-option-divider {
  height: 1px;
  margin: 4px 9px;
  background: var(--border);
}
.composer-option-status {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 8px 9px;
  color: var(--fg2);
}
.composer-option-status .composer-option-title { color: var(--fg2); }
@media (pointer: coarse) {
  .composer-option { min-height: 52px; }
}
</style>
