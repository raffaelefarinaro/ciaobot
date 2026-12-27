<template>
  <template v-if="embedded">
    <Teleport v-if="textTarget" :to="textTarget">
      <ChatVoiceText
        :mac="mac"
        :embedded="true"
        :editing="editing"
        :reviewing="reviewing"
        :follow-up="followUp"
        :phase="phase"
        :levels="levels"
        :caption="caption"
        :countdown="countdown"
        :muted="muted"
        :marking="marking"
        @update:caption="emit('update:caption', $event)"
        @extend="emit('extend')"
      />
    </Teleport>
    <Teleport v-if="actionsTarget" :to="actionsTarget">
      <ChatVoiceControls
        :mac="mac"
        @hands-free="emit('handsFree')"
        @hold="emit('hold', $event)"
        :header-target="textTarget"
        v-model:output="output"
        v-model:settings="settings"
        :compact="compact"
        :embedded="true"
        :editing="editing"
        :reviewing="reviewing"
        :phase="phase"
        :caption="caption"
        :muted="muted"
        :sound="sound"
        :follow="follow"
        :language="language"
        :rate="rate"
        @edit="emit('edit')"
        @resume="emit('resume')"
        @follow-up="emit('followUp')"
        @mute="emit('mute')"
        @sound="emit('sound')"
        @end="emit('end')"
        @submit="emit('submit')"
        @send="emit('send')"
        @interrupt="emit('interrupt')"
        @extend="emit('extend')"
        @update:follow="emit('update:follow', $event)"
        @update:language="emit('update:language', $event)"
        @update:rate="emit('update:rate', $event)"
      />
    </Teleport>
  </template>
  <ComposerSurface v-else class="voice-dock" role="group" :aria-label="dictating ? t('Dictation') : t('Voice mode')">
    <div class="top" :class="{ editing }">
      <ChatVoiceText
        :mac="mac"
        :editing="editing"
        :reviewing="reviewing"
        :follow-up="followUp"
        :phase="phase"
        :levels="levels"
        :caption="caption"
        :countdown="countdown"
        :muted="muted"
        @update:caption="emit('update:caption', $event)"
        @extend="emit('extend')"
      />
      <ChatVoiceControls
        :mac="mac"
        @hands-free="emit('handsFree')"
        @hold="emit('hold', $event)"
        v-model:output="output"
        :editing="editing"
        :reviewing="reviewing"
        :phase="phase"
        :caption="caption"
        :muted="muted"
        :sound="sound"
        :follow="follow"
        :language="language"
        :rate="rate"
        @edit="emit('edit')"
        @resume="emit('resume')"
        @follow-up="emit('followUp')"
        @mute="emit('mute')"
        @sound="emit('sound')"
        @end="emit('end')"
        @submit="emit('submit')"
        @send="emit('send')"
        @interrupt="emit('interrupt')"
        @extend="emit('extend')"
        @update:follow="emit('update:follow', $event)"
        @update:language="emit('update:language', $event)"
        @update:rate="emit('update:rate', $event)"
      />
    </div>
  </ComposerSurface>
</template>

<script setup lang="ts">
import { t } from '../i18n'
import { computed } from 'vue'
import type { MacVoiceControls, VoiceOutput } from '../composables/useChatVoice'
import ChatVoiceControls from './ChatVoiceControls.vue'
import ChatVoiceText from './ChatVoiceText.vue'
import ComposerSurface from './ComposerSurface.vue'

const output = defineModel<VoiceOutput>('output', { required: true })
const settings = defineModel<boolean>('settings', { default: false })
const props = defineProps<{
  compact?: boolean
  marking?: boolean
  mac?: MacVoiceControls
  followUp?: boolean
  editing?: boolean
  reviewing?: boolean
  embedded?: boolean
  textTarget?: HTMLElement | null
  actionsTarget?: HTMLElement | null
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
  handsFree: []; hold: [boolean | null]
  edit: []; resume: []; followUp: []; 'update:caption': [string]
  mute: []; sound: []; end: []; submit: []; send: []; interrupt: []; extend: []
  'update:follow': [boolean]; 'update:language': [string]; 'update:rate': [number]
}>()
const dictating = computed(() => props.phase === 'dictating')
</script>

<style scoped>
.voice-dock {
  margin-block-start: 20px;
  position: relative;
  container: voice / inline-size;
  padding: 8px 8px 8px 16px;
  border-color: var(--border-strong);
}
.top {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  column-gap: 8px;
  align-items: center;
  font-size: var(--text-base);
  line-height: 1.5;
}
.top.editing { grid-template-columns: minmax(0, 1fr); }
.top.editing .controls { padding-top: 6px; border-top: 1px solid var(--border); }
@container voice (max-width: 520px) {
  .top { grid-template-columns: minmax(0, 1fr); padding-top: 9px; }
}
</style>
