<script setup lang="ts">
import { t } from '@/i18n'
defineProps<{ disabled: boolean }>()
defineEmits<{ confirm: [] }>()
</script>

<template>
  <div class="image-review" role="alert">
    {{ t('Check the image numbers in your message and reattach any missing images before sending.') }}
    <button type="button" :disabled="disabled" @click="$emit('confirm')">{{ t('Confirm') }}</button>
  </div>
</template>

<style scoped>
.image-review {
  font-size: var(--text-sm);
  padding: var(--space-2);
  flex-basis: 100%;
}
button {
  color: var(--accent2);
  background: transparent;
  border: 0;
  min-height: var(--touch);
  cursor: pointer;
}
</style>
