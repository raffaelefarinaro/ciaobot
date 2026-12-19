<template>
  <!--
    Automations' first-load shape: the section heading the page puts over its
    rows, then the page's own ListRow geometry (title over one muted line, the
    next run at the end), so the overview arrives in place rather than as
    generic bars.
  -->
  <SkeletonLoader :label="t('Loading automations')" variant="custom">
    <div class="page-grid automations-page" :class="{ 'page-grid--single': !withRail }">
      <div class="page-main">
        <section class="ov-section automations-skeleton">
          <div class="ov-head ov-head--stacked">
            <h2><span class="sk-line" style="width: 148px; height: 17px"></span></h2>
            <p class="ov-intro"><span class="sk-line sk-line--sub" style="width: 56%"></span></p>
          </div>
          <ListRow
            v-for="n in count"
            :key="n"
            class="ov-item automation-row"
            disabled
            data-sk-automation-row
          >
            <template #heading>
              <span class="list-row-title"><span class="sk-line" style="width: 42%"></span></span>
            </template>
            <template #sub>
              <span class="sk-line sk-line--sub" style="width: 62%"></span>
            </template>
            <template #end>
              <span class="sk-line sk-line--sub" style="width: 58px"></span>
            </template>
          </ListRow>
        </section>
      </div>
      <!-- The schedules overview's Recent runs window, in the rail's own box;
           the Loops page is single-column and has no rail. -->
      <aside v-if="withRail" class="page-rail">
        <div class="sk-docked-window">
          <div class="sk-docked-head"><span class="sk-line" style="width: 88px"></span></div>
          <div v-for="n in 3" :key="n" class="sk-docked-row" data-sk-recent-run>
            <span class="sk-line" style="width: 68%"></span>
            <span class="sk-line sk-line--sub" style="width: 44%"></span>
          </div>
        </div>
      </aside>
    </div>
  </SkeletonLoader>
</template>

<script setup lang="ts">
import { t } from '../i18n'
import SkeletonLoader from './SkeletonLoader.vue'
import ListRow from './ListRow.vue'

withDefaults(defineProps<{ count?: number, withRail?: boolean }>(), { count: 5, withRail: true })
</script>

<style scoped src="./overviewSections.css"></style>

<style scoped>
.automations-skeleton .ov-head h2 { display: flex; align-items: center; }
.automations-skeleton .ov-intro { display: flex; }
/* The rail's DockedWindow box, copied here because DockedWindow's rules are
   scoped to that component and this shape is not its content. */
.sk-docked-window {
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
  padding: 16px;
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  background: var(--bg2);
  box-shadow: 0 12px 32px -14px rgb(0 0 0 / 45%);
}
:global(:root.theme-light .sk-docked-window) { box-shadow: 0 10px 28px -14px rgb(26 26 46 / 28%); }
.sk-docked-head {
  display: flex;
  align-items: center;
  min-height: 44px;
  margin: -16px -16px 6px;
  padding: 0 16px;
  border-bottom: 1px solid var(--border);
}
.sk-docked-row {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  padding: 13px 0;
  border-bottom: 1px solid var(--border);
}
.sk-docked-row:last-child { border-bottom: 0; }
</style>
