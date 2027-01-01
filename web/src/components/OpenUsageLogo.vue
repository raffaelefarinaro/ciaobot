<script setup lang="ts">
import { computed } from 'vue'
import type { OpenUsageAccount } from '../stores/openUsage'
// Simple Icons 13.21.0, CC0 1.0 (https://github.com/simple-icons/simple-icons/tree/13.21.0).
// Keep marks as separate local files so Home only downloads the ones it displays.
import claude from './openUsageIcons/claude.svg?no-inline'
import codex from './openUsageIcons/openai.svg?no-inline'
import ollama from './openUsageIcons/ollama.svg?no-inline'

const props = defineProps<{ account: OpenUsageAccount; compact?: boolean }>()
const icons = new Map(Object.entries({ claude, codex, ollama }))
const icon = computed(() => icons.get(props.account.provider.toLowerCase()))
</script>

<template>
  <span class="provider" :class="{ compact }" :title="account.label">
    <span v-if="icon" aria-hidden="true" class="mark" :class="{ claude: icon === claude }"
      :style="{ '--logo': `url(${icon})` }"></span>
    <template v-if="!compact || !icon">{{ account.label }}</template>
    <sup v-else-if="/\d+$/.test(account.label)">{{ account.label.match(/\d+$/)?.[0] }}</sup>
  </span>
</template>

<style scoped>
.provider { display: inline-flex; align-items: center; gap: var(--space-2); font-weight: 650; overflow-wrap: anywhere; }
.mark { flex: none; width: 24px; height: 24px; background: currentColor; mask: var(--logo) center / contain no-repeat; }
.claude { color: #d97757; }
.compact { justify-content: center; gap: 2px; font-size: var(--text-xs); }
.compact .mark { width: 20px; height: 20px; }
</style>
