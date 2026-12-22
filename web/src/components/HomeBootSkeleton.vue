<script setup lang="ts">
import { t } from '@/i18n'
</script>

<template>
  <div class="home-boot-skeleton" role="status" :aria-label="t('Loading your workspaces')">
    <div class="boot-grid" aria-hidden="true">
      <div class="sk-block boot-tile" />
      <div class="boot-rail">
        <div class="boot-pins">
          <span v-for="n in 3" :key="n" class="sk-block" />
        </div>
        <div class="sk-block boot-glance" />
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
.boot-rail { display: flex; flex-direction: column; gap: 12px; padding: var(--space-4); border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--bg2); }
.boot-pins { display: flex; gap: var(--space-2); }
.boot-pins span { flex: 1; min-height: var(--touch); }
.boot-glance { height: 16rem; }
@container chat-pane (min-width: 941px) {
  .boot-grid { grid-template-columns: minmax(0,1fr) 256px; grid-template-rows: auto auto 1fr; column-gap: 32px; }
  .boot-rail { grid-area: 1 / 2 / 4; align-self: start; }
  .boot-pins { flex-direction: column; }
  .boot-pins span { flex: none; height: 4rem; }
}
@container chat-pane (max-width: 940px) {
  .boot-glance { height: 2.75rem; }
}
@media (max-width: 767px) {
  .boot-pins { display: none; }
}
</style>
