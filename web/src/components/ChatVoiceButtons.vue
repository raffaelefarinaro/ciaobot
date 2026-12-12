<template>
  <button type="button" class="image-btn dictate" aria-label="Dictate" title="Dictate"
    :disabled="!available" @mousedown.prevent @click="emit('dictate')">
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
      <path d="M9 5a3 3 0 0 1 6 0v7a3 3 0 0 1-6 0ZM5 11v1a7 7 0 0 0 14 0v-1M12 19v3" />
    </svg>
  </button>
  <button v-if="!hasDraft" type="button" class="send-btn voice-start" aria-label="Start voice mode" title="Start voice mode"
    :disabled="!available" @click="emit('start')">
    <svg width="20" height="20" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" stroke-linecap="square" aria-hidden="true">
      <path d="M3 10v4m4-8v12m5-15v18m5-14v10m4-7v4" />
    </svg>
  </button>
</template>

<script setup lang="ts">
defineProps<{ available: boolean; hasDraft?: boolean }>()
const emit = defineEmits<{ dictate: []; start: [] }>()
</script>

<style scoped>
.dictate { padding: 0; border: 0; background: transparent; }
.dictate:disabled { opacity: 0.4; cursor: not-allowed; }
</style>
