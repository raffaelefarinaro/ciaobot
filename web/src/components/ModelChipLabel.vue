<template>
  <svg v-if="model && ['claude', 'opencode', 'codex'].includes(provider)" class="composer-provider-mark" :data-provider="provider" width="16" height="16" viewBox="0 0 24 24" fill="currentColor" fill-rule="evenodd" aria-hidden="true">
    <use :href="`${marks}#${provider}`" />
  </svg>
  <span v-else class="composer-chip-provider">{{ providerLabel }}</span>
  <span v-if="model || thinking" class="composer-chip-label">{{ [model, thinking].filter(Boolean).join(' · ') }}</span>
</template>

<script setup lang="ts">
import marks from './providerMarks.svg?no-inline'

defineProps<{ provider: string; providerLabel: string; model: string; thinking?: string }>()
</script>
