<template>
  <Teleport v-if="textTarget" :to="textTarget">
    <button class="btn-icon voice-end" type="button"
      :aria-label="t('End voice mode')" :title="t('End voice mode')" @click="emit('end')">
      <AppIcon name="close" :size="21" />
    </button>
    <ChatVoiceText
      :mac="mac"
      embedded
      :phase="phase"
      :caption="caption"
      :levels="levels"
      :muted="muted"
      :marking="marking"
    />
  </Teleport>
  <Teleport v-if="actionsTarget" :to="actionsTarget">
    <ChatVoiceControls
      :mac="mac"
      embedded
      :phase="phase"
      :caption="caption"
      :muted="muted"
      @hold="emit('hold', $event)"
      @follow-up="emit('followUp')"
      @mute="emit('mute')"
      @submit="emit('submit')"
      @interrupt="emit('interrupt')"
    />
  </Teleport>
</template>

<script setup lang="ts">
import type { MacVoiceControls } from '../composables/useChatVoice'
import { t } from '../i18n'
import AppIcon from './AppIcon.vue'
import ChatVoiceControls from './ChatVoiceControls.vue'
import ChatVoiceText from './ChatVoiceText.vue'

defineProps<{
  marking?: boolean
  mac?: MacVoiceControls
  textTarget?: HTMLElement | null
  actionsTarget?: HTMLElement | null
  phase: 'listening' | 'dictating' | 'thinking' | 'speaking' | 'paused' | 'error'
  caption: string
  levels: { mic: number[]; output: number[] }
  muted: boolean
}>()
const emit = defineEmits<{
  hold: [boolean | null]
  followUp: []
  mute: []
  end: []
  submit: []
  interrupt: []
}>()
</script>

<style scoped>
.voice-end {
  flex: none;
  width: var(--touch);
  height: var(--touch);
  border-radius: 50%;
  background: var(--bg3);
  color: var(--fg);
}
.voice-end:hover { background: var(--border-strong); }
</style>
