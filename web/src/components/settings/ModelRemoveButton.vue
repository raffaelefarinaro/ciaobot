<template>
  <button type="button" class="model-remove"><AppIcon name="trash" :size="18" />{{ t('Remove') }}</button>
</template>

<script setup lang="ts">
// The remove action of a downloaded model, shared by dictation and voice models. The native
// apps confirm it themselves, so callers pass their `data-*` op through as attributes.
import { t } from '../../i18n'
import AppIcon from '../AppIcon.vue'
</script>

<style scoped>
.model-remove {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  min-height: 32px;
  margin-inline: auto calc(-1 * var(--space-2));
  padding: 0 var(--space-2);
  border: 0;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--error-text);
  font: inherit;
  font-size: var(--text-sm);
  cursor: pointer;
}
.model-remove:enabled:hover { background: color-mix(in srgb, var(--error) 12%, transparent); }
.model-remove:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.model-remove:disabled { opacity: 0.5; cursor: default; }
@media (pointer: coarse) {
  .model-remove { min-height: var(--touch); }
}
</style>
