<template>
  <!-- Workspace › Overview's first-load cards: the workspace card (tile, name,
       hint, the Name field and the Accent swatches) and the two model cards
       under it, in the same .card boxes the loaded page uses. -->
  <SkeletonLoader label="Loading workspace" variant="custom">
    <div class="card">
      <div class="settings-card-header">
        <div class="overview-title">
          <span class="sk-tile"></span>
          <p class="section-title"><span class="sk-line" style="width: 92px"></span></p>
        </div>
        <p class="hint"><span class="sk-line sk-line--sub" style="width: 46%"></span></p>
      </div>
      <div class="overview-body">
        <div class="set-subrow">
          <span class="ws-label set-subrow-label"><span class="sk-line sk-line--label"></span></span>
          <span class="set-subrow-control"><span class="sk-input"></span></span>
        </div>
        <div class="set-subrow">
          <span class="ws-label set-subrow-label"><span class="sk-line sk-line--label"></span></span>
          <span class="set-subrow-control sk-swatches"><span v-for="n in 5" :key="n" class="sk-dot"></span></span>
        </div>
      </div>
    </div>
    <div v-for="n in 2" :key="n" class="card">
      <div class="settings-card-header">
        <p class="section-title"><span class="sk-line" style="width: 132px"></span></p>
        <p class="hint"><span class="sk-line sk-line--sub" style="width: 58%"></span></p>
      </div>
      <div class="set-subrow">
        <span class="ws-label set-subrow-label"><span class="sk-line sk-line--label"></span></span>
        <span class="set-subrow-control"><span class="sk-input"></span></span>
      </div>
    </div>
  </SkeletonLoader>
</template>

<script setup lang="ts">
import SkeletonLoader from '../SkeletonLoader.vue'
</script>

<style scoped src="./settingsPanels.css"></style>

<style scoped>
.overview-title {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}
.overview-title .section-title { margin: 0; }
.overview-body .set-subrow { padding-left: 0; }
.sk-swatches { display: flex; align-items: center; gap: var(--space-2); }
</style>
