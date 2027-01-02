<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { t } from '../i18n'
import PaneHeader from './PaneHeader.vue'
import UsageBreakdown from './UsageBreakdown.vue'
import OpenUsageLimits from './OpenUsageLimits.vue'
import OpenUsageOffer from './OpenUsageOffer.vue'
import { useOpenUsage } from '../stores/openUsage'
import SkeletonLoader from './SkeletonLoader.vue'
import { errorMessage } from '../lib/errorMessage'
import { useProjectStore } from '../stores/projects'
import {
  fetchUsageStats,
  formatCompact,
  formatCount,
  formatDelta,
} from '../lib/usageStats'
import { STATS_RANGES, periodLabel, rangeLabel } from '../lib/usageRanges'
import { averageLabel } from '../lib/usageToday'
import type { StatsRange, UsageCounts, UsageStats } from '../lib/usageStats'

const emit = defineEmits<{ 'open-sidebar': [] }>()

const projects = useProjectStore()
const usage = useOpenUsage('usage')
const route = useRoute()
const router = useRouter()
const range = computed(() => STATS_RANGES.find(r => String(r) === route.query.range) ?? 30)
const stats = ref<UsageStats | null>(null)
const displayedRange = ref<StatsRange>(range.value)
const totals = computed(() => displayedRange.value === range.value ? stats.value : null)
const loading = ref(false)
const error = ref<string | null>(null)
const answered = ref(false)
// Only the latest request may write, so a slow earlier answer cannot overwrite a newer range.
let requestId = 0

async function load() {
  const id = ++requestId
  loading.value = true
  error.value = null
  try {
    const next = await fetchUsageStats(projects.activeWorkspace, range.value)
    if (id === requestId) {
      displayedRange.value = range.value
      stats.value = next
    }
  } catch (e) {
    if (id === requestId) {
      stats.value = null
      error.value = errorMessage(e, '')
    }
  } finally {
    if (id === requestId) { loading.value = false; answered.value = true }
  }
}

function selectRange(r: StatsRange) {
  if (r === range.value) return
  void router.replace({ query: { ...route.query, range: r === 30 ? undefined : String(r) } })
}

onMounted(() => { void load() })
watch([() => projects.activeWorkspace, range], ([workspace], [previous]) => {
  // Keep keyed bars with their original captions until the next range arrives.
  // Never carry a reading across workspace boundaries.
  if (workspace !== previous) stats.value = null
  void load()
})

// Until the first answer the page draws its shape instead of a grid of dashes.
// After that a new range or workspace keeps the grid and shows dashes until its
// numbers arrive, so the tiles do not flicker between shapes.
const firstLoad = computed(() => !answered.value)

const KPIS: Array<{ key: keyof UsageCounts; label: string; compact?: boolean }> = [
  { key: 'chats_opened', label: 'Chats opened' },
  { key: 'messages_sent', label: 'Messages sent' },
  { key: 'chats_archived', label: 'Chats archived' },
  { key: 'tasks_completed', label: 'Tasks completed' },
  { key: 'projects_worked_on', label: 'Projects worked on' },
  { key: 'automation_runs', label: 'Scheduled runs' },
  { key: 'tokens', label: 'Tokens processed', compact: true },
  { key: 'tasks_created', label: 'Tasks created' },
]

const kpis = computed(() => KPIS.map(k => {
  const current = totals.value?.totals[k.key] ?? null
  const previous = totals.value?.previous[k.key] ?? null
  const delta = formatDelta(current, previous)
  const average = range.value === 'today' && k.key !== 'automation_runs'
    ? totals.value?.today[`avg_${k.key}_30d`] : null
  return {
    key: k.key,
    label: t(k.label),
    value: k.compact && range.value !== 'today' ? formatCompact(current) : formatCount(current),
    average: average == null ? '' : averageLabel(average),
    delta: delta ? t('{delta} vs {period}').replace('{delta}', delta).replace('{period}', periodLabel(range.value)) : '',
  }
}))
</script>

<template>
  <div class="usage-view">
    <PaneHeader :page-tag="t('Usage')" @open-sidebar="emit('open-sidebar')" />
    <div class="page-grid page-grid--single usage-grid">
      <div class="page-main" :aria-busy="loading ? 'true' : undefined">
        <OpenUsageOffer v-if="usage.prefs && !usage.prefs.connected" placement="usage" />
        <OpenUsageLimits v-if="!usage.prefs || usage.prefs.connected || usage.prefsError" :usage="usage" />
        <p class="usage-lede">{{ t('Chats and messages include recorded schedules, loops and webhooks, as well as your own activity.') }}</p>
        <div class="usage-range" role="group" :aria-label="t('Range')">
          <button
            v-for="r in STATS_RANGES"
            :key="r"
            type="button"
            class="usage-range-btn"
            :aria-pressed="range === r ? 'true' : 'false'"
            @click="selectRange(r)"
          >{{ rangeLabel(r) }}</button>
        </div>
        <div v-if="error !== null" class="usage-error" role="alert">
          <p>{{ t('Could not load usage.') }} {{ error || t('The engine did not answer.') }}</p>
          <button type="button" class="usage-retry" @click="load">{{ t('Try again') }}</button>
        </div>
        <SkeletonLoader v-if="firstLoad" :label="t('Loading usage')" variant="custom">
          <section class="usage-totals">
            <div class="usage-kpis">
              <div v-for="kpi in KPIS" :key="kpi.key" class="usage-kpi">
                <span class="sk-line usage-sk-value"></span>
                <span class="sk-line sk-line--sub usage-sk-label"></span>
                <span class="sk-line sk-line--sub usage-sk-delta"></span>
                <span v-if="range === 'today' && kpi.key !== 'automation_runs'" class="sk-line sk-line--sub usage-sk-delta"></span>
              </div>
            </div>
          </section>
          <!-- The same four panels UsageBreakdown draws below the totals:
               Activity, Projects, then the When you work / Models used pair. -->
          <div class="usage-skeleton-panels">
            <section class="usage-card">
              <h3 class="usage-card-title"><span class="sk-line sk-line--sub" style="width: 58px"></span></h3>
              <div class="sk-block" style="height: 128px"></div>
            </section>
            <section class="usage-card">
              <h3 class="usage-card-title"><span class="sk-line sk-line--sub" style="width: 66px"></span></h3>
              <span v-for="n in 4" :key="n" class="sk-line usage-sk-bar" :style="{ width: `${86 - n * 12}%` }"></span>
            </section>
            <div class="usage-pair">
              <section class="usage-card">
                <h3 class="usage-card-title"><span class="sk-line sk-line--sub" style="width: 84px"></span></h3>
                <div class="sk-block" style="height: 112px"></div>
              </section>
              <section class="usage-card">
                <h3 class="usage-card-title"><span class="sk-line sk-line--sub" style="width: 74px"></span></h3>
                <span v-for="n in 3" :key="n" class="sk-line usage-sk-bar" :style="{ width: `${74 - n * 10}%` }"></span>
              </section>
            </div>
          </div>
        </SkeletonLoader>
        <template v-else>
        <p v-if="stats?.managed_note_count != null" class="usage-lede">
          {{ t('User-confirmed memory notes:') }} {{ formatCount(stats.managed_note_count) }}
        </p>
        <section class="usage-totals" aria-labelledby="usage-totals-title">
          <h3 id="usage-totals-title" class="sr-only">{{ t('Totals') }}</h3>
          <dl class="usage-kpis">
            <div v-for="kpi in kpis" :key="kpi.key" class="usage-kpi">
              <dt class="usage-kpi-label">{{ kpi.label }}</dt>
              <dd class="usage-kpi-value">{{ kpi.value }}</dd>
              <dd v-if="kpi.delta" class="usage-kpi-delta">{{ kpi.delta }}</dd>
              <dd v-if="kpi.average" class="usage-kpi-average">{{ kpi.average }}</dd>
            </div>
          </dl>
        </section>
        <UsageBreakdown :stats="stats" :range-days="stats ? displayedRange : range" />
        </template>
      </div>
    </div>
  </div>
</template>

<style scoped>
.usage-view { flex: 1; display: flex; flex-direction: column; overflow-y: auto; min-width: 0; }
.usage-grid { padding-top: var(--space-5); padding-bottom: var(--space-6); }
.usage-lede { margin: 0 0 var(--space-3); color: var(--fg2); font-size: var(--text-base); }
.usage-range { display: flex; flex-wrap: wrap; gap: 6px; margin: 0 0 var(--space-5); }
.usage-range-btn { min-height: 30px; padding: 0 12px; border: 1px solid var(--border); border-radius: var(--radius-pill); background: var(--bg2); color: var(--fg2); font: inherit; font-size: var(--text-sm); cursor: pointer; transition: border-color 120ms var(--ease), background 120ms var(--ease), color 120ms var(--ease); }
.usage-range-btn:hover { color: var(--fg); border-color: var(--border-strong); }
.usage-range-btn[aria-pressed='true'] { border-color: var(--accent); background: color-mix(in srgb, var(--accent) 16%, var(--bg2)); color: var(--fg); }
.usage-range-btn:focus-visible, .usage-retry:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.usage-error { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-3); margin: 0 0 var(--space-4); color: var(--fg); font-size: var(--text-sm); }
.usage-error p { margin: 0; }
.usage-retry { min-height: 30px; padding: 0 12px; border: 1px solid var(--border); border-radius: var(--radius-sm); background: transparent; color: var(--fg); font: inherit; font-size: var(--text-sm); cursor: pointer; }
.usage-kpis { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); margin: 0; border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--bg2); overflow: hidden; }
.usage-kpi { display: flex; flex-direction: column; gap: 2px; min-width: 0; margin: 0 -1px -1px 0; padding: 14px 16px; border-right: 1px solid var(--border); border-bottom: 1px solid var(--border); }
.usage-kpi-value { order: -1; margin: 0; color: var(--fg); font-size: calc(24px * var(--font-scale)); font-weight: 650; line-height: 1.15; font-variant-numeric: tabular-nums; }
.usage-kpi-label { color: var(--fg2); font-size: var(--text-sm); }
.usage-kpi-value, .usage-kpi-average { overflow-wrap: anywhere; }
.usage-kpi-average { margin: 0; color: var(--fg2); font-size: var(--text-sm); font-variant-numeric: tabular-nums; }
.usage-kpi-delta { margin: 0; color: var(--fg3); font-size: var(--text-xs); font-variant-numeric: tabular-nums; }
/* The first-load shape copies UsageBreakdown's own card box (14px 16px, 14px
   radius, --bg2) and its 820px pair breakpoint, because that component owns
   those rules; only the placeholder's inner lines live here. */
.usage-skeleton-panels { display: flex; flex-direction: column; gap: 18px; margin-top: var(--space-5); }
.usage-skeleton-panels .usage-card { min-width: 0; padding: 14px 16px; border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--bg2); }
.usage-skeleton-panels .usage-card-title { margin: 0 0 10px; }
.usage-skeleton-panels .usage-pair { display: grid; grid-template-columns: minmax(0, 1fr); gap: 18px; }
@container chat-pane (min-width: 820px) { .usage-skeleton-panels .usage-pair { grid-template-columns: minmax(0, 1.4fr) minmax(0, 1fr); } }
.usage-sk-value { width: 52%; height: 26px; order: -1; }
.usage-sk-label { width: 62%; }
.usage-sk-delta { width: 72%; height: 8px; }
.usage-sk-bar { margin-bottom: 10px; }
@container chat-pane (min-width: 720px) { .usage-kpis { grid-template-columns: repeat(4, minmax(0, 1fr)); } }
@media (pointer: coarse) { .usage-range-btn, .usage-retry { min-width: var(--touch); min-height: var(--touch); } }
@media (prefers-reduced-motion: reduce) { .usage-range-btn { transition: none; } }
</style>
