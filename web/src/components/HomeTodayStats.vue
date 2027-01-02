<template>
  <section class="home-today" aria-labelledby="home-today-title">
    <div class="home-today-head">
      <h3 id="home-today-title" class="rail-title">{{ t('Today') }}</h3>
      <router-link to="/stats?range=today" class="home-today-link">{{ t('Usage') }}</router-link>
    </div>
    <span v-if="loading" class="sr-only" role="status">{{ t('Loading usage') }}</span>
    <dl class="rail-kvs home-today-list">
      <div v-for="row in rows" :key="row.key" class="rail-kv">
        <dt>{{ t(row.label) }}</dt>
        <dd>
          <template v-if="row.average">
            <span class="sr-only">{{ row.average }}</span>
            <span class="home-today-avg" aria-hidden="true" :title="row.average">{{ t('avg') }} {{ row.compactAvg }}</span>
          </template>
          <AppIcon v-if="row.direction" name="arrow" :size="15" class="comparison" :class="row.direction" />
          <span v-if="loading" class="sk-line home-today-count" aria-hidden="true"></span>
          <strong v-else :title="row.exact">{{ row.compact }}</strong>
        </dd>
      </div>
    </dl>
  </section>
</template>

<script setup lang="ts">
import { t } from '@/i18n'
import AppIcon from './AppIcon.vue'
import { computed, watch } from 'vue'
import { averageLabel, formatCompact, formatCount } from '../lib/usageToday'
import { useHomeTodayStatsStore } from '../stores/homeTodayStats'
import { useProjectStore } from '../stores/projects'

const projects = useProjectStore()
const stats = useHomeTodayStatsStore()
const entry = computed(() => stats.entries.get(projects.activeWorkspace))
const loading = computed(() => !entry.value?.today && entry.value?.pending)

watch(() => projects.activeWorkspace, (workspace, _, onCleanup) => {
  if (!workspace) return
  let timer: number
  function loadDay() {
    void stats.load(workspace)
    const now = new Date()
    const midnight = new Date(now).setHours(24, 0, 0, 0)
    timer = window.setTimeout(loadDay, midnight - now.getTime())
  }
  loadDay()
  onCleanup(() => window.clearTimeout(timer))
}, { immediate: true })

const ROWS = [
  ['chats_opened', 'Chats opened'],
  ['messages_sent', 'Messages sent'],
  ['chats_archived', 'Chats archived'],
  ['projects_worked_on', 'Projects worked on'],
  ['tokens', 'Tokens used'],
] as const

const rows = computed(() => {
  const today = entry.value?.today
  return ROWS.map(([key, label]) => {
    const value = today?.[key] ?? null
    const avg = today?.[`avg_${key}_30d`] ?? null
    const compact = formatCompact(value)
    const compactAvg = formatCompact(avg)
    // Compare at display precision so identical numbers never show a rise or fall.
    const direction = value === null || avg === null ? null
      : compact === compactAvg ? 'level'
      : value > avg ? 'above' : 'below'
    return {
      key, label, compact, compactAvg, direction,
      exact: value === null ? undefined : formatCount(value),
      average: avg === null ? null : averageLabel(avg),
    }
  })
})
</script>

<style scoped>
.home-today { padding-top: var(--space-2); }
.home-today-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
}
.home-today-head .rail-title { margin: 0; }
.home-today-link {
  display: inline-flex;
  align-items: center;
  justify-content: flex-end;
  min-width: var(--touch);
  min-height: var(--touch);
  color: var(--fg2);
  font-size: var(--text-base);
  font-weight: 500;
  text-decoration: underline;
  text-underline-offset: 3px;
}
.home-today-link:hover { color: var(--accent); }
.home-today-list {
  display: grid;
  /* Rows share these columns, so a long token count moves every average together. */
  grid-template-columns: minmax(0, 1fr) auto 15px auto;
  column-gap: 1px;
  margin: 0;
}
.home-today-list .rail-kv {
  display: grid;
  grid-template-columns: subgrid;
  grid-column: 1 / -1;
  column-gap: inherit;
  padding-block: var(--space-2);
}
.home-today-list .rail-kv:last-child { border-bottom: 0; }
.home-today-list dt { font-size: var(--text-sm); letter-spacing: -.02em; font-weight: 400; overflow-wrap: anywhere; }
.home-today-list dd {
  display: grid;
  grid-template-columns: subgrid;
  align-items: center;
  grid-column: 2 / -1;
  justify-items: end;
  font-variant-numeric: tabular-nums;
  margin: 0;
}
.home-today-list strong, .home-today-count { grid-column: 3; min-width: 34px; margin-inline-start: var(--space-2); font-size: var(--text-base); }
.home-today-count { width: 3ch; }
.above { transform: rotate(-45deg); }
.below { transform: rotate(45deg); }
.home-today-avg {
  color: var(--fg2);
  font-size: calc(8px * var(--font-scale));
  overflow-wrap: anywhere;
}
</style>
