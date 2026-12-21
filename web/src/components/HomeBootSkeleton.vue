<script setup lang="ts">
import { t } from '@/i18n'
</script>

<template>
  <div class="home-boot-skeleton" role="status" :aria-label="t('Loading your workspaces')">
    <div class="boot-grid" aria-hidden="true">
      <div class="sk-block boot-tile" />
      <div class="boot-pins">
        <span v-for="n in 3" :key="n" class="sk-block" />
      </div>
      <div>
        <div v-for="n in 3" :key="n" class="boot-row">
          <span class="sk-line" style="width: 45%" />
          <span class="sk-line sk-line--sub" style="width: 68%" />
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.boot-grid {
  display: grid;
  gap: var(--space-5);
  max-width: var(--page-max);
  margin: auto;
  padding: var(--space-5) var(--page-gutter);
}
.boot-tile { height: 8rem; }
.boot-row { display: grid; gap: var(--space-2); padding-block: var(--space-3); }
.boot-pins { display: flex; gap: var(--space-2); }
.boot-pins span { flex: 1; min-height: var(--touch); }
@container chat-pane (min-width: 941px) {
  .boot-grid { grid-template-columns: minmax(0,1fr) 256px; column-gap: 32px; }
  .boot-pins { grid-area: 1 / 2 / 3; flex-direction: column; align-self: start; }
}
</style>
