<template>
  <div class="drop-overlay" :class="{ 'drop-overlay--zones': host !== 'remote' }">
    <template v-if="host === 'remote'">{{ t('Drop files to attach a copy to the project') }}</template>
    <div v-else class="drop-zones">
      <div ref="copy" class="drop-zone" :class="{ 'drop-zone--active': hover !== 'in-place' }">
        <span class="drop-zone__title">{{ t('Attach a copy') }}</span>
        <span class="drop-zone__text">{{ t('Copies the file into the project and attaches it. Images go in as images.') }}</span>
      </div>
      <div v-if="host === 'native'" ref="inPlace" class="drop-zone" :class="{ 'drop-zone--active': hover === 'in-place' }">
        <span class="drop-zone__title">{{ t('Use in place') }}</span>
        <span class="drop-zone__text">{{ t('Insert the file or folder’s path into your message. Nothing is copied.') }}</span>
      </div>
      <p v-else class="drop-zone__note">{{ t('To use a file where it is, drop it in the Ciaobot app. A browser tab cannot see where a file lives, so it can only attach a copy.') }}</p>
    </div>
  </div>
</template>

<script setup lang="ts">
import { t } from '../i18n'
import { ref } from 'vue'
import { dropZoneAt, type DropHost, type DropZone } from '../lib/nativeDrop'

defineProps<{ host: DropHost; hover: DropZone | null }>()
const copy = ref<HTMLElement>()
const inPlace = ref<HTMLElement>()

function zoneAt(event: DragEvent): DropZone | null {
  return dropZoneAt(event.clientX, event.clientY, [
    { zone: 'in-place', rect: inPlace.value?.getBoundingClientRect() },
    { zone: 'copy', rect: copy.value?.getBoundingClientRect() },
  ])
}
defineExpose({ zoneAt })
</script>

<style scoped>
.drop-overlay {
  position: absolute;
  inset: 0;
  background: color-mix(in srgb, var(--accent) 10%, transparent);
  border: 2px dashed var(--accent);
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--accent);
  font-size: 18px;
  z-index: 10;
  pointer-events: none;
}
.drop-overlay--zones { align-items: flex-end; padding: 16px 16px 24px; font-size: inherit; }
.drop-zones {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  width: 100%;
  max-width: 760px;
  padding: 12px;
  border-radius: var(--radius-lg);
  background: var(--bg);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.18);
}
.drop-zone {
  flex: 1 1 240px;
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-height: 88px;
  padding: 14px 16px;
  border: 2px dashed var(--border-strong);
  border-radius: var(--radius);
  background: var(--bg2);
  color: var(--fg2);
}
.drop-zone--active {
  border-color: var(--accent);
  border-style: solid;
  background: color-mix(in srgb, var(--accent) 14%, var(--bg2));
  color: var(--fg);
}
.drop-zone__title { font-size: 15px; font-weight: 600; color: var(--fg); }
.drop-zone__text,
.drop-zone__note { font-size: 13px; line-height: 1.4; }
.drop-zone__note { flex: 1 1 240px; margin: 0; align-self: center; color: var(--fg2); }
@media (prefers-reduced-motion: no-preference) {
  .drop-zone { transition: background 120ms var(--ease), border-color 120ms var(--ease); }
}
</style>
