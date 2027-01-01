<template>
  <section class="home-review-summary" :aria-label="t('At a glance')">
    <h2 v-if="collapsible" class="rail-title">
      <button type="button" class="home-sidebar-toggle"
        :aria-expanded="!closed" aria-controls="home-review-body" @click="collapsed = !collapsed">
        <AppIcon name="chevron" :size="15" />{{ t('At a glance') }}
      </button>
    </h2>
    <div id="home-review-body" class="home-review-body" :hidden="closed">
    <HomeRuntimeErrors v-if="runtimeIssues?.count" :initial-summary="runtimeIssues" />

    <!-- Only what needs a look: an up-to-date queue is not news, so it drops
         out instead of holding a row that says "nothing here". -->
    <div v-if="visibleItems.length || careLine" class="home-review-list">
      <!-- Workspace care stays with At a glance when the rail stacks. -->
      <button
        v-if="careLine"
        type="button"
        class="docked-row home-review-item home-review-item--care"
        :class="{
          'home-review-item--care-running': careLine.running,
          'home-review-item--care-attention': careLine.tone === 'attention',
          'home-review-item--care-error': careLine.tone === 'error',
        }"
        :aria-label="careLine.label"
        @click="openCare"
      >
        <span class="docked-row-title home-review-title home-review-care-title"><CareGlyph :kind="careLine.glyph" />{{ careLine.title }}</span>
        <span class="docked-row-detail home-review-detail">{{ careLine.detail }}</span>
      </button>
      <button
        v-for="item in visibleItems"
        :key="item.key"
        type="button"
        class="docked-row home-review-item"
        :class="{
          'home-review-item--attention': item.state === 'error' || item.attention,
          'home-review-item--stale': item.state === 'stale',
          'home-review-item--loading': item.state === 'loading',
        }"
        @click="openItem(item.key)"
      >
        <span class="docked-row-title home-review-title">{{ item.title }}</span>
        <span class="docked-row-detail home-review-detail">{{ item.detail }}</span>
      </button>
    </div>
    <HomeMemoryGlance />
    <HomeTodayStats v-if="usage.prefs?.today" />
    <SkeletonLoader v-else-if="!usage.prefs && !usage.prefsError" class="home-today" variant="custom" :label="t('Loading usage')">
      <div v-for="n in 6" :key="n" class="rail-kv"><span class="sk-line" style="width: 46%"></span><span class="sk-line" style="width: 20%"></span></div>
    </SkeletonLoader>
    <OpenUsageOffer v-if="usage.prefs?.supported && !usage.prefs.connected && !usage.prefs.dismissed" placement="home" />
    <OpenUsageLimits v-if="!closed && (usage.prefsError || (usage.prefs?.connected && usage.prefs.home))" :usage="usage" compact />
    <div role="status" aria-atomic="true">
      <div v-if="archiveStatus || projects.recentArchiveCount" class="home-archiving">
        <template v-if="archiveStatus"><ActivityGlyph kind="working" />{{ archiveStatus }}</template>
        <template v-else>{{ projects.recentArchiveCount === 1 ? t('1 chat archived') : t('{n} chats archived').replace('{n}', String(projects.recentArchiveCount)) }}</template>
      </div>
    </div>
    </div>
  </section>
</template>

<script setup lang="ts">
import { t } from '@/i18n'
import AppIcon from './AppIcon.vue'
import { computed, defineAsyncComponent, h, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { useProjectStore } from '../stores/projects'
import { useTaskStore } from '../stores/tasks'
import { useTaskSignalsStore } from '../stores/taskSignals'
import type { Schedule } from '../lib/types'
import { scheduleInWorkspace, scheduleNeedsAttention } from '../lib/automationWorkspace'
import HomeTodayStats from './HomeTodayStats.vue'
import SkeletonLoader from './SkeletonLoader.vue'
import { useOpenUsage } from '../stores/openUsage'
import HomeMemoryGlance from './HomeMemoryGlance.vue'
import { api } from '../lib/api'
import CareGlyph from './CareGlyph.vue'
import ActivityGlyph from './ActivityGlyph.vue'
import { activeInsightSummary } from '../lib/memoryInsights'
import { careGlyph, careRailDetail, careRailLabel, careRailTitle, careRailTone, careState } from '../lib/careReport'
import { useCareReportStore } from '../stores/careReport'
import { memorySectionPath } from '../stores/memoryMap'

const props = defineProps<{ collapsible?: boolean }>()
const collapsed = ref(props.collapsible === true)
const closed = computed(() => props.collapsible === true && collapsed.value)
const usage = useOpenUsage('home', () => !closed.value)
watch(() => props.collapsible, isCollapsible => { if (isCollapsible) collapsed.value = true })

const HomeRuntimeErrors = defineAsyncComponent(() => import('./HomeRuntimeErrors.vue'))
const OpenUsageOffer = defineAsyncComponent(() => import('./OpenUsageOffer.vue'))
const OpenUsageLimits = defineAsyncComponent({
  loader: () => import('./OpenUsageLimits.vue'),
  delay: 0,
  loadingComponent: () => h(SkeletonLoader, { label: t('Checking OpenUsage…'), variant: 'custom' },
    () => Array.from({ length: 3 }, () => h('div', { class: 'rail-kv' }, [h('span', { class: 'sk-line' })]))),
})
const runtimeIssues = ref<{ workspace: string; count: number } | null>(null)
onMounted(async () => {
  if (!['localhost', '127.0.0.1', '[::1]', '0.0.0.0'].includes(window.location.hostname)) return
  try {
    runtimeIssues.value = await api.get('/api/runtime-issues')
  } catch { /* A failed read is not evidence of an engine error. */ }
})

type ReviewState = 'ready' | 'loading' | 'stale' | 'error'
type ReviewItem = {
  key: 'tasks' | 'automations'
  title: string
  detail: string
  count: number
  state: ReviewState
  attention: boolean
}

const router = useRouter()
const projects = useProjectStore()
const tasks = useTaskStore()
const taskSignals = useTaskSignalsStore()

function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : pluralForm}`
}

// Tasks the agent reported done, waiting for the user's Approve on the board.
const tasksInReview = computed(() => taskSignals.inReview(projects.activeWorkspace))

// Schedules that failed, did not run, or lost their chat: the sidebar's
// Automations warning, scoped to the active workspace.
const failingAutomations = computed(() => tasks.schedules.filter(s => (
  scheduleNeedsAttention(s)
  // An enabled missed one-time reminder is already the install-wide
  // `missed-schedules` notice (with Fire now); the backend only covers enabled
  // ones, so a disabled one that lost its chat still shows here.
  && !(s.frequency === 'once' && s.enabled && s.missed
    && s.last_status !== 'error' && s.last_status !== 'missing-chat')
  && scheduleInWorkspace(s, projects.activeWorkspace, projects.chats, projects.projects)
)))

// Mirrors the backend's `_schedule_display_name`.
function automationName(s: Schedule): string {
  const title = (s.title || '').trim()
  if (title) return title
  const line = (s.prompt || '').trim().split('\n')[0].trim()
  if (line) return line.length > 60 ? `${line.slice(0, 57)}…` : line
  return s.schedule_id
}

function automationProblem(s: Schedule): string {
  if (s.last_status === 'missing-chat') return t('its chat was deleted, so it is turned off.')
  if (s.last_status === 'error') return t('the last run failed.')
  return t('it did not run when expected.')
}

const items = computed<ReviewItem[]>(() => {
  const inReview = tasksInReview.value
  const failing = failingAutomations.value
  const n = failing.length
  let automationState: ReviewState = 'ready'
  let automationDetail = t('Up to date. No automation in this workspace needs a look.')
  if (n === 1) {
    automationDetail = `${automationName(failing[0])} · ${automationProblem(failing[0])}`
  } else if (n > 1) {
    automationDetail = t('Some automations failed or did not run. Open Automations to check them.')
  }
  if (!tasks.schedulesLoaded && !tasks.scheduleLoadError) {
    automationState = 'loading'
    automationDetail = t('Checking automations.')
  } else if (tasks.scheduleLoadError) {
    automationState = tasks.schedules.length ? 'stale' : 'error'
    automationDetail = tasks.schedules.length
      ? `${t('Showing the last successful load.')} ${tasks.scheduleLoadError}`
      : tasks.scheduleLoadError
  }

  return [
    {
      key: 'tasks',
      title: plural(inReview.length, t('task in review'), t('tasks in review')),
      detail: inReview.length === 1
        ? `${inReview[0].title} · ${t('the agent says it is done.')}`
        : t('The agent says these are done. Approve or send them back.'),
      count: inReview.length,
      state: 'ready',
      attention: false,
    },
    {
      key: 'automations',
      title: n && automationState !== 'loading'
        ? plural(n, t('automation needs a look'), t('automations need a look'))
        : t('Automations'),
      detail: automationDetail,
      count: n,
      state: automationState,
      attention: automationState === 'ready' && n > 0,
    },
  ]
})

const care = useCareReportStore()
watch(() => projects.activeWorkspace, ws => care.show(ws), { immediate: true })
let releaseCare: () => void = () => {}
onMounted(() => { releaseCare = care.attach() })
onBeforeUnmount(() => releaseCare())

const careLine = computed(() => {
  const workspace = projects.activeWorkspace
  if (!workspace || care.workspace !== workspace) return null
  const report = care.reviewReport
  if (!report || report.workspace !== workspace) {
    if (!care.error) return null
    return {
      glyph: 'blocked' as const,
      title: t('Workspace care'),
      detail: t('Could not read the care report.'),
      label: `${t('Workspace care')}. ${t('Could not read the care report.')} ${t('Open the care report.')}`,
      running: false,
      tone: 'error' as const,
    }
  }
  const state = careState(report)
  const tone = careRailTone(report)
  return {
    // A run that left something for the person wears the ring-and-exclamation
    // shape; the report page keeps the tick for "done with things for you".
    glyph: tone ? 'blocked' as const : careGlyph(state),
    title: careRailTitle(report),
    detail: careRailDetail(report),
    label: careRailLabel(report),
    running: state === 'running',
    tone,
  }
})

function openCare(): void {
  void router.push(memorySectionPath('care'))
}

const visibleItems = computed(() => items.value.filter(
  item => item.state !== 'ready' || item.count > 0,
))

// Home's insight rows already join an in-flight archive and its memory pass.
const archiveStatus = computed(() => activeInsightSummary(projects.memoryInsightRows.filter(row =>
  row.active && projects.projectFor(row.passChatId || row.sourceChatId)?.workspace === projects.activeWorkspace,
).length, t))

function openItem(key: ReviewItem['key']) {
  if (key === 'tasks') {
    // One task opens its card; several open the board on the In review column.
    const only = tasksInReview.value.length === 1 ? tasksInReview.value[0] : null
    void router.push(only ? { name: 'task-detail', params: { taskId: only.id } } : '/tasks')
    return
  }
  const failing = failingAutomations.value
  void router.push(failing.length === 1 ? `/schedules/${failing[0].schedule_id}` : '/schedules')
}
</script>

<style scoped>
/* The sidebar card and its docked rows belong to HomeSurface; only Home's own registers here. */
.rail-title { margin: 0; font-size: var(--text-sm); color: var(--fg2); }
.home-sidebar-toggle {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  min-height: var(--touch);
  padding: 0;
  border: 0;
  background: none;
  color: inherit;
  font: inherit;
  text-align: start;
  cursor: pointer;
}
.home-sidebar-toggle:hover { color: var(--accent); }
.home-sidebar-toggle[aria-expanded="true"] :deep(svg) { transform: rotate(90deg); }
.home-review-body:not([hidden]) { display: contents; }
.home-archiving {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  margin-top: var(--space-3);
  padding-top: var(--space-3);
  border-top: 1px solid var(--border);
  font-weight: 650;
}

.home-review-item--stale .home-review-detail {
  color: var(--fg);
}

.home-review-item--attention .home-review-title {
  color: var(--warning);
}

/* The care line is quiet in every state: the glyph's shape and the detail's
   words carry the status. When care needs the person the docked row is the
   only signal, so its title says so in words (*Care did not finish*) beside the
   ring glyph, in the warning colour (error colour for did not finish); hover
   and focus are the other rows'. The selector keeps the specificity that lets
   the flex title (glyph beside text) beat DockedWindow's clamped box. */
.home-review-item .home-review-care-title {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  color: var(--fg2);
}
.home-review-item--care-running .home-review-care-title { color: var(--fg); }
.home-review-item--care-attention .home-review-care-title { color: var(--warning); }
.home-review-item--care-error .home-review-care-title { color: var(--error-text); }
.home-review-item--care-error .home-review-care-title :deep(.care-glyph) { color: var(--error-text); }
.home-review-item--care-attention .home-review-detail,
.home-review-item--care-error .home-review-detail { color: var(--fg); }

.home-review-item--loading .home-review-title {
  color: var(--fg2);
}

</style>
