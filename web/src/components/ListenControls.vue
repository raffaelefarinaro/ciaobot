<script setup lang="ts">
import { t } from '../i18n'
import { vStatusChange } from './workflowMotion'

defineProps<{ paused: boolean; canPause: boolean }>()
defineEmits<{ toggle: []; stop: [] }>()
</script>

<template>
  <div class="listen-controls" role="group" :aria-label="t('Listen to message')">
    <span class="listen-status" role="status" :class="{ paused }">
      <svg viewBox="0 0 24 24" width="23" height="22" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true">
        <path d="M2 10v4m5-9v14M12 2v20M17 7v10m5-8v6"/>
      </svg>
      <span v-status-change="paused">{{ paused ? t('Paused') : t('Reading') }}</span>
    </span>
    <button v-if="canPause" type="button" class="listen-toggle" @click="$emit('toggle')">
      <svg :key="Number(paused)" viewBox="0 0 20 20" width="16" height="16" fill="currentColor" aria-hidden="true">
        <path :d="paused ? 'M4 2L18 10L4 18Z' : 'M4 2H8V18H4ZM12 2H16V18H12Z'"/>
      </svg>
      {{ paused ? t('Play') : t('Pause') }}
    </button>
    <button type="button" :aria-label="t('Stop reading')" @click="$emit('stop')">
      <svg viewBox="0 0 20 20" width="16" height="16" fill="currentColor" aria-hidden="true">
        <rect x="3" y="3" width="14" height="14" rx="1"/>
      </svg>
      {{ t('Stop') }}
    </button>
  </div>
</template>

<style scoped>
@import './listenMotion.css';
.listen-controls {
  display: flex;
  align-items: center;
  gap: 5px;
  padding: 0 1px 6px 11px;
  color: var(--fg);
  font-size: var(--text-base);
  font-weight: 550;
  border-bottom: 1px solid var(--border);
}
.listen-status {
  display: flex;
  align-items: center;
  gap: 9px;
  margin-right: auto;
  min-width: 0;
}
.listen-status span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.listen-status svg { color: var(--accent); flex: none; }
.listen-status.paused svg { color: var(--fg2); }
button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 7px;
  flex: none;
  min-height: var(--touch);
  padding: 0 13px;
  border: 0;
  border-radius: var(--radius-lg);
  background: transparent;
  color: var(--fg2);
  font: inherit;
  cursor: pointer;
}
.listen-toggle {
  min-width: 94px;
  background: color-mix(in srgb, var(--accent) 13%, transparent);
  color: var(--accent);
}
button:hover { background: var(--bg3); color: var(--fg); }
button:focus-visible { outline: 2px solid var(--accent); }
@container (max-width: 420px) {
  .listen-controls { padding-left: 4px; gap: 0; }
  button { padding: 0 8px; }
  .listen-toggle { min-width: 80px; }
}
</style>
