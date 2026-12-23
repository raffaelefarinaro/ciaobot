<template>
  <span :class="[upload ? 'composer-upload' : 'composer-upload-ready', { 'reserve-remove': upload && upload.itemId == null }]" :title="phase">
    <span class="sr-only" role="status">{{ phase }}</span>
    <template v-if="upload">
      <progress class="sr-only" max="100" :value="percent" :aria-label="phase"></progress>
      <TransferFill :percent="transfer?.fill ?? 0" />
      <span v-if="percent != null" class="composer-upload-pct" aria-hidden="true">{{ percent }}%</span>
      <svg v-else width="16" height="16" viewBox="0 0 20 20" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8">
        <path d="M3 2h14M3 18h14M5 2v3q0 2 5 5t5 5v3M15 2v3q0 2-5 5t-5 5v3" />
      </svg>
    </template>
    <AppIcon v-else name="check" :size="16" />
  </span>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { t } from '../i18n'
import type { ComposerUpload } from '../composables/useComposerInputs'
import AppIcon from './AppIcon.vue'
import TransferFill from './TransferFill.vue'

const props = defineProps<{ upload?: ComposerUpload; label: string }>()
const transfer = computed<{ id: number; fill: number } | undefined>(previous => {
  const u = props.upload
  if (!u) return undefined
  const prior = previous?.id === u.id ? previous.fill : 0
  const measured = u.total <= 0 ? 0 : u.loaded >= u.total ? 100 : Math.min(99, Math.round(u.loaded / u.total * 100))
  return { id: u.id, fill: Math.max(prior, measured) }
})
const percent = computed(() => props.upload && props.upload.total > 0 && transfer.value && transfer.value.fill < 100
  ? transfer.value.fill : undefined)
const phase = computed(() => {
  const upload = props.upload
  if (!upload) return `${props.label}: ${t('Completed')}`
  return (percent.value == null ? t('Processing {name}…') : t('Loading {name}…'))
    .replace('{name}', () => props.label)
})
</script>

<style scoped>
.composer-upload, .composer-upload-ready {
  display: flex;
  justify-content: flex-end;
  flex: none;
  color: var(--upload-mint);
}
.composer-upload, .composer-upload-ready {
  width: 4ch;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.composer-upload { color: inherit; }
/* Chat adds its remove button only once the server returns a reference. */
.reserve-remove { margin-right: calc(24px + var(--space-2)); }
.image-preview:not(:only-child) .reserve-remove { margin-right: calc(24px + var(--space-1)); }
</style>
