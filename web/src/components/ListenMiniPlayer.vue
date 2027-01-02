<script setup lang="ts">
import { t } from '../i18n'
import { vStatusChange } from './workflowMotion'

defineProps<{ title: string; paused: boolean }>()
defineEmits<{ toggle: []; stop: []; show: [] }>()
</script>

<template>
  <div class="listen-mini-player" data-testid="ios-mini-player" role="group" :aria-label="t('Listen to message')">
    <button type="button" class="listen-source" :aria-label="t('Open chat {title}').replace('{title}', () => title)"
      @click="$emit('show')">
      <svg viewBox="0 0 24 24" width="23" height="22" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true">
        <path d="M2 10v4m5-9v14M12 2v20M17 7v10m5-8v6"/>
      </svg>
      <span class="listen-info">
        <span class="listen-title">{{ title }}</span>
        <span role="status" v-status-change="paused">{{ paused ? t('Paused') : t('Reading') }}</span>
      </span>
    </button>
    <button type="button" class="listen-toggle" :aria-label="paused ? t('Play') : t('Pause')" @click="$emit('toggle')">
      <svg :key="Number(paused)" viewBox="0 0 20 20" width="18" height="18" fill="currentColor" aria-hidden="true">
        <path :d="paused ? 'M4 2L18 10L4 18Z' : 'M4 2H8V18H4ZM12 2H16V18H12Z'"/>
      </svg>
    </button>
    <button type="button" class="listen-stop" :aria-label="t('Stop reading')" @click="$emit('stop')">
      <svg viewBox="0 0 20 20" width="18" height="18" fill="currentColor" aria-hidden="true">
        <rect x="3" y="3" width="14" height="14" rx="1"/>
      </svg>
    </button>
  </div>
</template>

<style scoped>
@import './listenMotion.css';
.listen-mini-player {
  flex: none;
  display: flex;
  align-items: center;
  gap: var(--space-1);
  padding: calc(var(--chrome-top) + var(--space-1)) calc(var(--safe-right) + var(--space-2))
    var(--space-1) calc(var(--safe-left) + var(--space-2));
  background: var(--bg2);
  color: var(--fg);
  border-bottom: 1px solid var(--border);
  font-size: var(--text-base);
  font-weight: 600;
}
button {
  display: flex;
  align-items: center;
  justify-content: center;
  min-width: var(--touch);
  min-height: var(--touch);
  padding: 0;
  color: var(--fg2);
  background: transparent;
  border: 0;
  border-radius: var(--radius-pill);
  font: inherit;
  cursor: pointer;
}
.listen-source {
  flex: 1;
  justify-content: flex-start;
  gap: var(--space-3);
  padding-inline: var(--space-2);
  border-radius: var(--radius);
  color: var(--fg);
  text-align: start;
}
.listen-source svg { flex: none; color: var(--accent); }
.listen-info {
  display: grid;
  min-width: 0;
  line-height: 1.25;
}
.listen-info span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.listen-info [role="status"] { color: var(--fg2); font-size: var(--text-sm); font-weight: 500; }
.listen-toggle {
  color: var(--accent);
  background: color-mix(in srgb, var(--accent) 13%, transparent);
}
button:focus-visible { outline: 2px solid var(--accent); }
button:active { background: var(--bg3); }
@media (hover: hover) {
  button:hover { background: var(--bg3); color: var(--fg); }
}
</style>
