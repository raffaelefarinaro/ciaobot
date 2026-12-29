<template>
  <Teleport v-if="textTarget" :to="textTarget">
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
      @end="emit('end')"
      @submit="emit('submit')"
      @interrupt="emit('interrupt')"
    />
  </Teleport>
</template>

<script setup lang="ts">
import type { MacVoiceControls } from '../composables/useChatVoice'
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
