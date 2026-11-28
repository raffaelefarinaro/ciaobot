<template>
  <!--
    A Settings list's first-load shape: the same `.set-list` rows the loaded
    page draws (a title over one muted line, an action group at the right) or,
    for a form card, the field stack. Both use settingsPanels.css's own
    dimensions, so the rows do not resize when they fill in.
  -->
  <SkeletonLoader :label="label" variant="custom">
    <div v-if="variant === 'fields'" class="settings-fields-skeleton" data-sk-fields>
      <div v-for="n in count" :key="n" class="settings-field sk-field-row">
        <span class="sk-line sk-line--label"></span>
        <span class="sk-input"></span>
      </div>
    </div>
    <div v-else class="set-list settings-rows-skeleton" data-sk-rows>
      <div v-for="n in count" :key="n" class="set-row sk-settings-row" data-sk-row>
        <div class="set-row-head">
          <span class="sk-tile" aria-hidden="true"></span>
          <div class="set-row-main">
            <span class="set-row-title"><span class="sk-line sk-line--title" style="width: 36%"></span></span>
            <p class="set-row-sub"><span class="sk-line sk-line--sub" style="width: 58%"></span></p>
          </div>
          <div class="set-row-actions">
            <span class="sk-pill"></span>
            <span class="sk-btn"></span>
          </div>
        </div>
      </div>
    </div>
  </SkeletonLoader>
</template>

<script setup lang="ts">
import SkeletonLoader from '../SkeletonLoader.vue'

withDefaults(defineProps<{
  /** What is loading, as a screen reader should hear it. */
  label: string
  /** How many rows or fields. */
  count?: number
  /** `rows`: a settings list. `fields`: a form's field stack. */
  variant?: 'rows' | 'fields'
}>(), { count: 3, variant: 'rows' })
</script>

<style scoped src="./settingsPanels.css"></style>

<style scoped>
.settings-rows-skeleton { border-top: 1px solid var(--border); }
.sk-settings-row:last-child { border-bottom: 1px solid var(--border); }
.settings-fields-skeleton {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding-block: var(--space-2);
}
.sk-field-row {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
</style>
