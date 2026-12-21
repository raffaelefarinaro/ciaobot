<template>
  <span :class="[upload ? 'composer-upload' : 'composer-upload-ready', { 'reserve-remove': upload && upload.itemId == null }]" :title="phase">
    <span class="sr-only" role="status">{{ phase }}</span>
    <template v-if="upload">
      <progress class="sr-only" max="100" :value="percent" :aria-label="phase"></progress>
      <span class="upload-water" aria-hidden="true" :style="{ '--fill': `${transfer?.fill ?? 0}%` }">
        <svg viewBox="0 0 600 36" preserveAspectRatio="none">
          <path d="M0 14 C54 6 65 4 116 4 S224 25 300 14 C354 6 365 4 416 4 S524 25 600 14 V36 H0Z" />
        </svg>
        <svg viewBox="0 0 600 36" preserveAspectRatio="none">
          <path d="M0 19 C60 2 98 10 154 20 S242 35 300 19 C360 2 398 10 454 20 S542 35 600 19 V36 H0Z" />
        </svg>
      </span>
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
.upload-water {
  position: absolute;
  inset: 0;
  z-index: -1;
  pointer-events: none;
  overflow: hidden;
  border-radius: var(--radius-pill);
  background: color-mix(in srgb, var(--upload-mint) 17%, transparent);
  clip-path: inset(0 0 0 calc(100% - var(--fill)) round 12px 0 0 12px);
}
.upload-water svg {
  position: absolute;
  inset: 0;
  width: 200%;
  height: 100%;
  fill: var(--upload-mint);
  opacity: .08;
}
.upload-water svg + svg { opacity: .115; }
@media (prefers-reduced-motion: no-preference) {
  .upload-water { transition: clip-path 120ms linear; }
  .upload-water svg { animation: flow 7.5s linear infinite; }
  .upload-water svg + svg { animation-duration: 5s; }
}
@keyframes flow {
  from { transform: translateX(0); }
  to { transform: translateX(-50%); }
}
</style>
