<template>
  <button v-if="dictating && (!dictationOnly || cancelOnly)" type="button" class="image-btn dictate" :aria-label="t('Cancel')" :title="t('Cancel dictation')"
    @mousedown.prevent @click="emit('cancel')">
    <svg width="18" height="18" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" aria-hidden="true">
      <path d="m6 6 12 12M6 18 18 6" />
    </svg>
  </button>
  <button v-if="paused && !cancelOnly" type="button" class="image-btn dictate" :aria-label="t('Resume')" :title="t('Resume')"
    :disabled="!available" @mousedown.prevent @click="emit('resume')">
    <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M6 4v16l13-8Z" /></svg>
  </button>
  <button v-if="!cancelOnly" type="button" class="image-btn dictate" :class="{ recording: dictating && !paused }"
    :aria-label="dictating ? t('Stop dictation') : t('Dictate')" :title="dictating ? t('Stop dictation') : t('Dictate')"
    :disabled="!available" @mousedown.prevent @click="emit('dictate')">
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
      <rect v-if="dictating" x="5" y="5" width="14" height="14" rx="2" fill="currentColor" />
      <path v-else d="M9 5a3 3 0 0 1 6 0v7a3 3 0 0 1-6 0ZM5 11v1a7 7 0 0 0 14 0v-1M12 19v3" />
    </svg>
  </button>
  <button v-if="!dictationOnly && !hasDraft && !dictating && canStartVoice" type="button" class="voice-start" :class="secondary ? 'image-btn' : 'send-btn'" :aria-label="t('Start voice mode')" :title="t('Start voice mode')"
    :disabled="!available" @click="emit('start')">
    <svg width="20" height="20" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" stroke-linecap="square" aria-hidden="true">
      <path d="M3 10v4m4-8v12m5-15v18m5-14v10m4-7v4" />
    </svg>
  </button>
</template>

<script setup lang="ts">
import { t } from '../i18n'
withDefaults(defineProps<{ available: boolean; hasDraft?: boolean; dictating?: boolean; paused?: boolean; dictationOnly?: boolean; cancelOnly?: boolean; secondary?: boolean; canStartVoice?: boolean }>(), { canStartVoice: true })
const emit = defineEmits<{ dictate: []; start: []; cancel: []; resume: [] }>()
</script>

<style scoped>
.dictate { padding: 0; border: 0; background: transparent; }
.dictate.recording { color: var(--error-text); }
.dictate:disabled { opacity: 0.4; cursor: not-allowed; }
</style>
