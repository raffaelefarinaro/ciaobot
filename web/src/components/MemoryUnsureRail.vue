<template>
  <DockedWindow class="unsure-rail" :title="t('How this works')" id="unsure-rail-title">
    <div class="unsure-rail-counts" role="group" :aria-label="t('Unsure list')">
      <div class="unsure-rail-kv">
        <span>{{ t('Open findings') }}</span>
        <span class="unsure-rail-value">{{ counts ? counts.waiting.toLocaleString(formatLocale) : '—' }}</span>
      </div>
      <div class="unsure-rail-kv">
        <span>{{ t('Checked findings') }}</span>
        <span class="unsure-rail-value">{{ counts ? counts.ticked.toLocaleString(formatLocale) : '—' }}</span>
      </div>
    </div>
    <p class="unsure-rail-text">
      {{ t('Open a source to check the evidence. For a question, choose an answer or write your own.') }}
      {{ t('Sending an answer gives Ciaobot context and leaves memory unchanged.') }}
    </p>
    <p class="unsure-rail-text">
      {{ t('A proposed change shows what Workspace Care will write and where. Approve it to queue the change.') }}
      {{ t('Use Discuss when there is no change to approve, or Skip to come back later.') }}
    </p>
    <p class="unsure-rail-text">
      {{ t('On findings,') }} <kbd>A</kbd> {{ t('approves or opens a discussion,') }} <kbd>D</kbd> {{ t('dismisses, and') }} <kbd>S</kbd> {{ t('skips. On a phone, swipe right for the same action as') }} <kbd>A</kbd>{{ t(', or left to dismiss.') }}
    </p>
  </DockedWindow>
</template>

<script setup lang="ts">
import { formatLocale, t } from '../i18n'
import { computed } from 'vue'
import { useProjectStore } from '../stores/projects'
import { useUnsureStore } from '../stores/unsure'
import DockedWindow from './DockedWindow.vue'

/** Memory · Unsure's rail window: the two counts and what a click does. */
const store = useProjectStore()
const unsure = useUnsureStore()
const counts = computed(() => (unsure.list?.workspace === store.activeWorkspace ? unsure.list.counts : null))
</script>

<style scoped>
.unsure-rail-counts { display: flex; flex-direction: column; }
.unsure-rail-kv {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  min-height: 40px;
  border-bottom: 1px solid var(--border);
  color: var(--fg);
}
.unsure-rail-value {
  color: var(--fg2);
  font-family: var(--font-mono);
  font-size: var(--text-sm);
  font-variant-numeric: tabular-nums;
}
.unsure-rail-text kbd {
  padding: 0 4px;
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-xs);
  font-family: var(--font-mono);
  font-size: var(--text-xs);
}
.unsure-rail-text {
  margin: 10px 0 0;
  color: var(--fg2);
  font-size: var(--text-sm);
  line-height: 1.5;
}
</style>
