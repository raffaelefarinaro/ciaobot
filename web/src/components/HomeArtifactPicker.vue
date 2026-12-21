<script setup lang="ts">
import { t } from '@/i18n'
import type { Artifact } from '../lib/artifacts'
import { formatTime } from '../lib/time'

defineProps<{ items: Artifact[]; busy: boolean }>()
defineEmits<{ save: [item: Artifact] }>()
</script>

<template>
  <p v-if="!items.length" class="hint">{{ t('All active artifacts are saved to Home.') }}</p>
  <button v-for="item in items" :key="item.id" :aria-disabled="busy" @click="!busy && $emit('save', item)">
    <span aria-hidden="true">＋</span>
    <strong>{{ item.title }}</strong>
    <time :datetime="item.updated_at">{{ formatTime(item.updated_at) }}</time>
  </button>
</template>

<style scoped>
button {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  width: 100%;
  min-height: var(--touch);
  padding: var(--space-2);
  border: none;
  border-radius: var(--radius);
  background: transparent;
  color: var(--fg);
  font: inherit;
  text-align: left;
  cursor: pointer;
}
button:hover, button:focus-visible { background: var(--bg2); }
button[aria-disabled=true] { cursor: wait; color: var(--fg2); }
span { color: var(--accent); }
strong { flex: 1; overflow-wrap: anywhere; }
time { color: var(--fg2); font-size: var(--text-sm); }
</style>
