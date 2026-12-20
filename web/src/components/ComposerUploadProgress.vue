<template>
  <span class="composer-upload" :title="phase">
    <span class="composer-upload-label sr-only" role="status">{{ phase }}</span>
    <span class="composer-upload-pct" aria-hidden="true">{{ processing ? '…' : `${percent}%` }}</span>
    <progress class="composer-upload-bar" max="100" :value="percent" :aria-label="phase"></progress>
  </span>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { t } from '../i18n'
import type { ComposerUpload } from '../composables/useComposerInputs'

const props = defineProps<{ upload: ComposerUpload }>()
const processing = computed(() => props.upload.total <= 0 || props.upload.loaded >= props.upload.total)
const percent = computed(() => processing.value ? undefined : Math.min(99, Math.round(props.upload.loaded / props.upload.total * 100)))
const phase = computed(() => (processing.value ? t('Processing {name}…') : t('Loading {name}…'))
  .replace('{name}', () => props.upload.label))
</script>

<style scoped>
.composer-upload {
  flex: none;
  padding-inline-end: var(--space-1);
  font-variant-numeric: tabular-nums;
}
.composer-upload-bar {
  position: absolute;
  bottom: 1px;
  left: 14px;
  width: calc(100% - 28px);
  height: 3px;
  appearance: none;
  border: 0;
  border-radius: var(--radius-pill);
  background: var(--bg3);
  overflow: hidden;
  pointer-events: none;
}
.composer-upload-bar::-webkit-progress-bar { background: transparent; }
.composer-upload-bar::-webkit-progress-value { background: var(--accent); }
.composer-upload-bar::-moz-progress-bar { background: var(--accent); }
.composer-upload-bar:indeterminate { background: var(--accent); }
</style>
