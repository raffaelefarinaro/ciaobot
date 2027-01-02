<script setup lang="ts">
import { t } from '@/i18n'
defineProps<{ disabled: boolean }>()
defineEmits<{ confirm: [] }>()
</script>

<template>
  <div class="image-review" role="alert">
    <span>{{ t('Check the image numbers in your message and reattach any missing images before sending.') }}</span>
    <button class="btn-small" type="button" :disabled="disabled" @click="$emit('confirm')">{{ t('Confirm') }}</button>
  </div>
</template>

<style scoped>
.image-review {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: var(--space-2);
  font-size: var(--text-sm);
  line-height: 1.45;
  padding: var(--space-2) var(--space-3);
  background: color-mix(in srgb, var(--warning) 6%, var(--bg2));
  border: 1px solid color-mix(in srgb, var(--warning) 22%, var(--bg2));
  border-radius: var(--radius);
  overflow-wrap: anywhere;
}
span { flex: 1 1 14em; }
button {
  max-width: 100%;
  min-height: var(--touch);
}
</style>
