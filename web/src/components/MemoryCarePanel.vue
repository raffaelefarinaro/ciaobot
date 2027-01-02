<template>
  <section class="mc" aria-labelledby="mc-title">
    <h2 id="mc-title" class="mc-title" tabindex="-1">{{ t('Workspace care') }}</h2>
    <p class="mc-lede">{{ t('What the daily run left for you, and how it went. Read from Workspace/Care-Report.md.') }}</p>

    <SkeletonLoader v-if="!report && !care.error" :label="t('Loading workspace care')" variant="custom">
      <div class="mc-card">
        <div class="mc-summary">
          <h3 class="mc-summary-title">
            <span class="sk-tile"></span>
            <span class="sk-line" style="width: 40%; height: 15px"></span>
          </h3>
          <p class="mc-summary-meta"><span class="sk-line sk-line--sub" style="width: 58%"></span></p>
          <div class="mc-progress">
            <i v-for="n in 5" :key="n" class="mc-seg"></i>
          </div>
        </div>
        <p class="mc-status"><span class="sk-line sk-line--sub" style="width: 52%"></span></p>

        <section class="mc-section">
          <h3 class="rail-title"><span class="sk-line sk-line--sub" style="width: 96px; height: 10px"></span></h3>
          <ol class="mc-needs">
            <li v-for="n in 2" :key="n" class="mc-need" data-sk-need-row>
              <span class="mc-need-n sk-dot"></span>
              <div class="mc-need-body">
                <p class="mc-need-title"><span class="sk-line" style="width: 46%"></span></p>
                <p class="mc-need-detail"><span class="sk-line sk-line--sub" style="width: 68%"></span></p>
              </div>
              <div class="mc-need-actions"><span class="mc-action sk-btn"></span></div>
            </li>
          </ol>
        </section>

        <details class="mc-disclosure">
          <summary class="mc-disclosure-summary">
            <span class="sk-line sk-line--sub" style="width: 82px"></span>
          </summary>
        </details>
      </div>
    </SkeletonLoader>
    <p v-else-if="!report" class="mc-note mc-note--error" role="alert">{{ t('Could not read the care report:') }} {{ care.error }}</p>

    <div v-else v-new-findings="needs.length" class="mc-card">
      <div class="mc-summary">
        <h3 class="mc-summary-title">
          <CareGlyph :kind="glyph" :size="18" />
          <span>{{ summaryTitle }}</span>
        </h3>
        <div class="mc-changes">
          <p class="mc-summary-meta">{{ summaryMeta }}</p>
          <button
            v-if="report.schedule?.last_run_chat_id"
            type="button"
            class="mc-link mc-run-chat"
            @click="store.openChatFromDeepLink(report.schedule.last_run_chat_id)"
          >{{ t('Open run chat') }}</button>
        </div>
        <!-- One segment per step, in the report's order. The words above say the
             same thing, so the bar is decoration for assistive tech. -->
        <div v-if="report.steps.length" class="mc-progress" aria-hidden="true">
          <i
            v-for="(step, i) in report.steps"
            :key="i"
            class="mc-seg"
            :class="stale ? 'mc-seg--wait' : `mc-seg--${stepGlyph(step, report.running)}`"
          />
        </div>
      </div>

      <!-- What the run changed, counted from the undo log and the skill suggestions of its day. -->
      <p v-if="runChanges !== null" class="mc-changes" data-care-changes>
        <span>{{ runChanges }}</span>
        <RouterLink class="mc-link mc-changes-link" :to="memorySectionPath('changes')">{{ t('See changes') }} <span aria-hidden="true">→</span></RouterLink>
      </p>

      <p class="mc-status" role="status">{{ status }}</p>
      <!-- The run replaces the report in its first step: until it has, the file is the previous run's and none of it is shown as current. -->
      <p v-if="stale && lastRun" class="mc-note mc-last-run">{{ lastRun }}</p>
      <p v-if="care.error" class="mc-note">{{ t('Could not refresh the report. Showing the last one read.') }}</p>

      <section v-if="needs.length" class="mc-section" aria-labelledby="mc-needs-title">
        <h3 id="mc-needs-title" class="rail-title">{{ t('What needs you') }}</h3>
        <ol class="mc-needs">
          <li v-for="(item, i) in needs" :key="`${i}:${item.path}`" class="mc-need">
            <span class="mc-need-n" aria-hidden="true">{{ i + 1 }}</span>
            <div class="mc-need-body">
              <p class="mc-need-title">{{ item.title }}</p>
              <p v-if="item.detail" class="mc-need-detail">{{ item.detail }}</p>
            </div>
            <div class="mc-need-actions">
              <RouterLink
                v-if="item.chat_id && fixing !== `need:${i}`"
                class="mc-link mc-action"
                :to="`/chat/${encodeURIComponent(item.chat_id)}`"
                :aria-label="`${t('Open chat')}: ${item.title}`"
              >{{ t('Open chat') }}</RouterLink>
              <button
                v-else-if="needChat(item) === 'none' && needActionLabel(needAction(item))"
                type="button"
                class="btn-small mc-action"
                :class="{ 'btn-primary': needAction(item) === 'proposal' }"
                :aria-label="`${actionLabel(item)}: ${item.title}`"
                :data-path="item.path"
                :disabled="needAction(item) === 'optimize' && !!fixing"
                @click="needAction(item) === 'optimize' ? discuss(item, `need:${i}`) : act(item)"
              >{{ fixing === `need:${i}` ? t('Opening…') : actionLabel(item) }}</button>
              <!-- Any other item is talked through: with its note pinned when it names one. -->
              <button
                v-else-if="needChat(item) !== 'none'"
                type="button"
                class="btn-small mc-action mc-chat"
                :class="{ 'btn-primary': needChat(item) === 'decide' }"
                :disabled="fixing !== ''"
                :aria-label="`${needChatLabel(needChat(item))}: ${item.title}`"
                @click="discuss(item, `need:${i}`)"
              >{{ fixing === `need:${i}` ? t('Opening…') : needChatLabel(needChat(item)) }}</button>
              <div v-if="needChat(item) === 'decide' || needHasDetails(item)" class="mc-need-links">
                <button
                  v-if="needChat(item) === 'decide'"
                  type="button"
                  class="mc-link mc-link--quiet mc-open"
                  :aria-label="`${t('Open note')}: ${item.title}`"
                  @click="act(item)"
                >{{ t('Open note') }}</button>
                <button
                  v-if="needHasDetails(item)"
                  type="button"
                  class="mc-link mc-link--quiet mc-details"
                  :aria-label="`${t('See details')}: ${item.title}`"
                  @click="seeDetails(item)"
                >{{ t('See details') }}</button>
              </div>
            </div>
          </li>
        </ol>
      </section>
      <p v-else-if="calmWords" class="mc-calm">{{ calmWords }}</p>

      <section v-if="suggestions.length" class="mc-section" aria-labelledby="mc-shared-title">
        <h3 id="mc-shared-title" class="rail-title">{{ t('Shared brain suggestions') }}</h3>
        <p class="mc-note">{{ t('Care only read these folders. Open a draft in Shared brains to review a suggestion with the agent before anything changes.') }}</p>
        <ul class="mc-notes">
          <li v-for="item in suggestions" :key="item.text">{{ t(item.text) }} ({{ item.count }})</li>
        </ul>
        <RouterLink class="mc-link" to="/settings/workspace#settings-shared-brains">{{ t('Open Shared brains') }}</RouterLink>
      </section>

      <details
        v-if="report.steps.length && !stale"
        class="mc-disclosure"
        :open="stepsOpen"
        @toggle="onToggle($event, 'steps')"
      >
        <summary class="mc-disclosure-summary">
          <AppIcon name="chevron" class="mc-chevron" :size="14" />
          <span class="mc-disclosure-label">{{ t('Steps') }}</span>
          <span class="mc-disclosure-count">{{ stepsCount }}</span>
        </summary>
        <ul class="mc-steps">
          <li v-for="(step, i) in report.steps" :key="i" class="mc-step">
            <CareGlyph class="mc-step-glyph" :kind="stepGlyph(step, report.running)" />
            <div class="mc-step-body">
              <p class="mc-step-name">{{ stepName(step.id) }}</p>
              <p class="mc-step-line">{{ stepLine(step) }}</p>
              <p v-if="step.verify" class="mc-step-evidence">{{ t('verify:') }} {{ step.verify }}</p>
            </div>
            <span class="mc-step-state">{{ stepWord(step, report.running) }}</span>
            <RouterLink
              v-if="step.chat_id && fixing !== step.id"
              class="mc-link mc-action"
              :to="`/chat/${encodeURIComponent(step.chat_id)}`"
              :aria-label="`${t('Open chat')}: ${stepName(step.id)}`"
            >{{ t('Open chat') }}</RouterLink>
            <button
              v-else-if="stepCanFix(step)"
              type="button"
              class="btn-small mc-action"
              :disabled="fixing !== ''"
              :aria-label="t('Fix {step} with a chat').split('{step}').join(stepName(step.id))"
              @click="discuss(step, step.id)"
            >{{ fixing === step.id ? t('Opening…') : t('Fix with a chat') }}</button>
          </li>
        </ul>
        <p v-if="report.interrupted_ids.length" class="mc-note">
          {{ t('The previous run stopped before finishing') }} {{ report.interrupted_ids.map(stepName).join(', ') }}.
        </p>
        <p v-if="report.weekly_retry.length" class="mc-note">
          {{ t('Retried on each run until it works, for up to 3 runs:') }} {{ retryWords }}.
        </p>
      </details>

      <details
        v-if="report.notes.length && !stale"
        class="mc-disclosure"
        :open="notesOpen"
        @toggle="onToggle($event, 'notes')"
      >
        <summary class="mc-disclosure-summary">
          <AppIcon name="chevron" class="mc-chevron" :size="14" />
          <span class="mc-disclosure-label">{{ t('Notes') }}</span>
          <span class="mc-disclosure-count">{{ report.notes.length }}</span>
        </summary>
        <ul class="mc-notes">
          <li v-for="(note, i) in report.notes" :key="i">{{ note }}</li>
        </ul>
      </details>
    </div>
  </section>
</template>

<script setup lang="ts">
import type { ObjectDirective } from 'vue'
import { unfold } from './workflowMotion'
import { t } from '../i18n'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import AppIcon from './AppIcon.vue'
import CareGlyph from './CareGlyph.vue'
import SkeletonLoader from './SkeletonLoader.vue'
import {
  careGlyph, careReportIsStale, careState, needAction, openNeeds, stepName, type CareNeed, type CareStep,
} from '../lib/careReport'
import {
  careFixSeed, careLastRunWords, careNeedChatTitle, careNeedSeed, careSummaryMeta, careSummaryTitle,
  needActionLabel, needChat, needChatLabel, needHasDetails, stepCanFix, stepGlyph, stepLine,
  stepsCountWords, stepsOpenByDefault, stepWord,
} from '../lib/careReportDetail'
import { startFileDiscussion } from '../lib/fileDiscussion'
import { startMemoryOptimizeChat } from '../lib/memoryOptimize'
import { careRunWords } from '../lib/changesFeed'
import { useCareReportStore } from '../stores/careReport'
import { useChangesStore } from '../stores/changes'
import { useFileViewerStore } from '../stores/fileViewer'
import { memorySectionPath } from '../stores/memoryMap'
import { useProjectStore } from '../stores/projects'
import { useUnsureStore } from '../stores/unsure'

/**
 * Memory → Workspace care: the last care run as the report file states it.
 * What needs the person leads; the steps and the run's notes fold away below.
 */
const store = useProjectStore()
const care = useCareReportStore()
const unsure = useUnsureStore()
const fileViewer = useFileViewerStore()
const router = useRouter()

const changes = useChangesStore()
watch(() => store.activeWorkspace, ws => { care.show(ws); unsure.show(ws); changes.show(ws) }, { immediate: true })
let release: () => void = () => {}
onMounted(() => {
  release = care.attach()
  void unsure.refresh()
  void changes.refresh()
})
onBeforeUnmount(() => release())

const report = computed(() => (care.reviewReport?.workspace === store.activeWorkspace ? care.reviewReport : null))
const glyph = computed(() => (report.value ? careGlyph(careState(report.value)) : 'open'))
const summaryTitle = computed(() => (report.value ? careSummaryTitle(report.value) : ''))
const summaryMeta = computed(() => (report.value ? careSummaryMeta(report.value) : ''))
const stale = computed(() => (report.value ? careReportIsStale(report.value) : false))
const lastRun = computed(() => (report.value ? careLastRunWords(report.value) : ''))
const needs = computed(() => (report.value && !stale.value ? openNeeds(report.value) : []))
const vNewFindings: ObjectDirective<HTMLElement, number> = {
  updated(el, { value, oldValue }) {
    if (value && !oldValue) unfold(el.querySelector('[aria-labelledby="mc-needs-title"]'))
  },
}
const suggestions = computed(() => (report.value && !stale.value ? report.value.shared_suggestions ?? [] : []))
/** Unsure lines waiting for the person now: the live count the sidebar badge shows, 0 until read. */
const unsureWaiting = computed(() => (unsure.list && unsure.list.workspace === store.activeWorkspace ? unsure.list.counts.waiting : 0))
/** An item's destination button: the report's sentence is a snapshot, so the Unsure button carries the live count. */
function actionLabel(item: CareNeed): string {
  return needActionLabel(needAction(item), unsureWaiting.value)
}
/**
 * A finished or stopped run with nothing left for the person says so in one
 * line. A run that stopped does not claim all is well: its blocked steps, with
 * their Fix buttons, are open below.
 */
const calmWords = computed(() => {
  if (report.value && careState(report.value) === 'failed') {
    return stale.value
      ? t('This attempt failed before it wrote a new report. The previous report is still available.')
      : t('This attempt failed. The steps below show the progress it recorded.')
  }
  if (stale.value) return t('Care is starting. Results appear here as steps finish.')
  switch (report.value ? careState(report.value) : 'never') {
    case 'complete': return t('Nothing needs you.')
    case 'blocked': return t('Nothing needs your decision. Some steps did not finish; they are below.')
    case 'interrupted': return t('Nothing needs your decision. The run stopped early; the steps below show where.')
    default: return ''
  }
})
/**
 * The run's changes in one line, only for the report this page shows (the feed
 * read the same file) and only once the run has rewritten it; null hides it.
 */
const runChanges = computed(() => {
  const r = report.value
  const feed = changes.feed && changes.feed.workspace === store.activeWorkspace ? changes.feed : null
  const run = feed?.care_run
  if (!r || stale.value || !run || run.at !== r.modified_at) return null
  return careRunWords(run) || t('No lines replaced or removed')
})
const stepsCount = computed(() => (report.value ? stepsCountWords(report.value) : ''))

const retryWords = computed(() => (report.value?.weekly_retry ?? [])
  .map(r => `${stepName(r.id)} (${t('run {n} of {total}').replace('{n}', String(r.runs)).replace('{total}', '3')})`).join(', '))

// The disclosures start from the run's state; once the person opens or closes
// one, that choice holds for the rest of the browser session.
const STORAGE = { steps: 'ciao.care.stepsOpen', notes: 'ciao.care.notesOpen' } as const
type Disclosure = keyof typeof STORAGE

function remembered(which: Disclosure): boolean | null {
  try {
    const value = sessionStorage.getItem(STORAGE[which])
    return value === 'open' ? true : value === 'closed' ? false : null
  } catch {
    return null
  }
}

const choice = ref<Record<Disclosure, boolean | null>>({ steps: remembered('steps'), notes: remembered('notes') })
const stepsOpen = computed(() => choice.value.steps ?? (report.value ? stepsOpenByDefault(report.value) : false))
const notesOpen = computed(() => choice.value.notes ?? false)

function onToggle(event: Event, which: Disclosure): void {
  const open = (event.target as HTMLDetailsElement).open
  const shown = which === 'steps' ? stepsOpen.value : notesOpen.value
  // The toggle event also fires when the page itself sets `open`: only a
  // change the bound state did not make is the person's choice.
  if (open === shown) return
  if (open) unfold((event.target as HTMLDetailsElement).querySelector('summary + *'))
  choice.value = { ...choice.value, [which]: open }
  try {
    sessionStorage.setItem(STORAGE[which], open ? 'open' : 'closed')
  } catch {
    // Storage refused (private mode): the choice still holds for this page.
  }
}

const status = ref('')
const fixing = ref('')

/** Open a vault file (at a heading, if named) only once the engine serves it; a gone file gets a calm line. */
async function openChecked(path: string, heading = ''): Promise<void> {
  try {
    const resp = await fetch(`/api/workspace-file?exact=1&path=${encodeURIComponent(path)}`, { credentials: 'same-origin' })
    if (resp.ok) {
      void (heading ? fileViewer.open(path, null, '', heading) : fileViewer.open(path))
      return
    }
    status.value = resp.status === 404
      ? t('That file is not there any more. The next care run updates this list.')
      : t('That file cannot be opened here.')
  } catch {
    status.value = t('That file cannot be opened right now.')
  }
}

async function act(item: CareNeed): Promise<void> {
  const current = report.value
  if (!current) return
  const action = needAction(item)
  if (action === 'proposal') {
    void router.push({
      path: memorySectionPath('queue'),
      query: { proposal: item.path, section: 'skills', workspace: current.workspace },
    })
    return
  }
  // The Unsure page, where each suggestion has its own Approve and Reject.
  if (action === 'unsure') {
    void router.push({ path: memorySectionPath('queue'), query: { section: 'unsure' } })
    return
  }
  if (item.open_path) await openChecked(item.open_path)
}

/** The report, opened at the heading that holds the item's details (its top when it names none). */
async function seeDetails(item: CareNeed): Promise<void> {
  const current = report.value
  if (current) await openChecked(current.report_path, item.section)
}

async function discuss(item: CareNeed | CareStep, busyId: string): Promise<void> {
  const current = report.value
  if (!current || fixing.value) return
  fixing.value = busyId
  const route = router.currentRoute.value
  const options = {
    workspace: current.workspace, careKey: item.care_key,
    stillCurrent: () => store.activeWorkspace === current.workspace && router.currentRoute.value === route,
  }
  try {
    const step = 'id' in item
    if (!step && needAction(item) === 'optimize') {
      await startMemoryOptimizeChat(store, options)
      return
    }
    await startFileDiscussion(store, {
      ...options,
      path: step ? current.report_path : item.open_path || current.report_path,
      seed: step ? careFixSeed(current, item) : careNeedSeed(current, item),
      title: step ? `Care: ${stepName(item.id)}` : careNeedChatTitle(item),
    })
  } finally {
    // A concurrent creator gets the first turn. Its link also arrives on a 409.
    if (care.workspace === current.workspace) await care.refresh()
    fixing.value = ''
  }
}
</script>

<style scoped>
.mc {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding: var(--space-4) 0 var(--space-6);
  max-width: 760px;
  container-type: inline-size;
}
.mc-back {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  align-self: flex-start;
  min-height: var(--touch);
  color: var(--fg2);
  font-size: var(--text-sm);
  text-decoration: none;
}
.mc-back:hover { color: var(--fg); }
button.mc-back { padding: 0; border: 0; background: none; cursor: pointer; font: inherit; font-size: var(--text-sm); }
.mc-back:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: var(--radius-xs); }
.mc-title { margin: 0; font-size: var(--text-lg); }
.mc-title:focus { outline: none; }
.mc-title:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: var(--radius-xs); }
.mc-lede, .mc-note { margin: 0; color: var(--fg3); font-size: var(--text-sm); line-height: 1.5; }
.mc-note--error { color: var(--error-text); }

/* The report reads as one window, like the Needs you list on Home. */
.mc-card {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  margin-top: var(--space-2);
  padding: var(--space-2) var(--space-5) var(--space-4);
  background: var(--bg2);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
}
@container (max-width: 520px) { .mc-card { padding: var(--space-1) var(--space-4) var(--space-3); } }
.mc-summary {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-4) 0;
  border-bottom: 1px solid var(--border);
}
.mc-summary-title {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  margin: 0;
  font-size: var(--text-lg);
  font-weight: 650;
}
.mc-summary-meta { margin: 0; color: var(--fg2); font-size: var(--text-sm); line-height: 1.5; }
.mc-progress { display: flex; gap: 4px; margin-top: var(--space-1); }
.mc-seg { flex: 1 1 0; height: 4px; border-radius: var(--radius-pill); background: var(--border); }
.mc-seg--done { background: var(--success); }
.mc-seg--blocked { background: var(--warning); }
.mc-seg--running { background: var(--accent); }
/* A run that has not rewritten the report yet: dashed, so no step reads as done or blocked. */
.mc-seg--wait { background: repeating-linear-gradient(90deg, var(--fg3) 0 4px, transparent 4px 8px); opacity: 0.6; }

.mc-status { margin: 0; color: var(--fg2); font-size: var(--text-sm); }
.mc-changes {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2) var(--space-4);
  margin: 0;
  color: var(--fg);
  font-size: var(--text-base);
}
.mc-changes-link { display: inline-flex; align-items: center; gap: var(--space-1); color: var(--accent); font-weight: 600; text-decoration: none; }
.mc-status:empty { display: none; }

.mc-section { display: flex; flex-direction: column; gap: var(--space-2); padding-top: var(--space-3); }
.mc-section .rail-title { margin: 0; }
.mc-calm { margin: 0; padding-top: var(--space-3); color: var(--fg2); font-size: var(--text-base); }

/* Steps and Notes fold under what needs the person: hairline sections with a
   44px summary, the chevron turning when open, as Always loaded does. */
.mc-disclosure { border-top: 1px solid var(--border); }
.mc-disclosure:first-of-type { margin-top: var(--space-2); }
.mc-disclosure-summary {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-height: var(--touch);
  cursor: pointer;
  list-style: none;
  color: var(--fg2);
  font-size: var(--text-sm);
  font-weight: 600;
}
.mc-disclosure-summary::-webkit-details-marker { display: none; }
.mc-disclosure-summary:hover { color: var(--fg); }
.mc-disclosure-summary:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: var(--radius-xs); }
.mc-chevron { color: var(--fg3); transition: transform 0.15s ease-out; }
.mc-disclosure[open] .mc-chevron { transform: rotate(90deg); }
@media (prefers-reduced-motion: reduce) { .mc-chevron { transition: none; } }
.mc-disclosure-count { color: var(--fg3); font-size: var(--text-xs); font-variant-numeric: tabular-nums; font-weight: 400; }
.mc-disclosure > .mc-note { margin-top: var(--space-2); }
.mc-notes {
  margin: 0 0 var(--space-3);
  padding-left: var(--space-5);
  color: var(--fg2);
  font-size: var(--text-sm);
  line-height: 1.5;
}
.mc-notes li + li { margin-top: var(--space-1); }

.mc-needs, .mc-steps { margin: 0; padding: 0; list-style: none; }
.mc-need, .mc-step {
  display: grid;
  column-gap: var(--space-3);
  padding: var(--space-3) 0;
  border-bottom: 1px solid var(--border);
}
/* Settings' row: the text leads and its action trails, centred beside it. An
   item's quieter links stay under its text. Narrow, the actions stack below. */
.mc-need { grid-template-columns: 1.5rem minmax(0, 1fr) auto; }
.mc-needs .mc-need:last-child { border-bottom: 0; }
.mc-need-n { color: var(--fg2); font-family: var(--font-mono); font-size: var(--text-sm); line-height: 1.6; }
.mc-need-body, .mc-step-body { min-width: 0; display: flex; flex-direction: column; gap: var(--space-1); align-items: flex-start; }
.mc-need-title, .mc-step-name { margin: 0; font-size: var(--text-base); font-weight: 650; line-height: 1.4; }
.mc-need-detail, .mc-step-line { margin: 0; color: var(--fg2); font-size: var(--text-sm); line-height: 1.5; overflow-wrap: anywhere; }
/* The loading lines are sized in percent, so their paragraphs need the full width. */
[data-sk-need-row] .mc-need-body > p { align-self: stretch; }
.mc-need-actions { display: contents; }
.mc-action { grid-row: 1; grid-column: -2 / -1; align-self: center; min-height: var(--touch); margin-left: var(--space-1); }
.mc-need-links { grid-row: 2; grid-column: 2; display: flex; flex-wrap: wrap; gap: 0 var(--space-4); }
@container (max-width: 520px) {
  .mc-need { grid-template-columns: 1.5rem minmax(0, 1fr); }
  .mc-need-actions { grid-column: 2; display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-1) var(--space-4); margin-top: var(--space-1); }
  .mc-action { margin-left: 0; }
}
/* Straight after the summary there is already a rule: no second one. */
.mc-status:empty + .mc-disclosure { border-top: 0; margin-top: 0; }
.mc-steps { border-top: 1px solid var(--border); }
.mc-steps .mc-step:last-child { border-bottom: 0; }

.mc-step { grid-template-columns: auto minmax(0, 1fr) auto; align-items: start; }
.mc-step:has(> .mc-action) { grid-template-columns: auto minmax(0, 1fr) auto auto; }
@container (max-width: 520px) {
  .mc-step:has(> .mc-action) { grid-template-columns: auto minmax(0, 1fr) auto; }
  .mc-step > .mc-action { grid-row: 2; grid-column: 2; justify-self: start; margin-top: var(--space-1); }
}
.mc-step-glyph { margin-top: 2px; }
.mc-step-evidence {
  margin: 0;
  color: var(--fg3);
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.mc-step-state { color: var(--fg3); font-family: var(--font-mono); font-size: var(--text-xs); line-height: 1.9; }

.mc-link {
  display: inline-flex;
  align-items: center;
  min-height: var(--touch);
  padding: 0;
  border: 0;
  background: none;
  color: var(--accent);
  cursor: pointer;
  font: inherit;
  font-size: var(--text-sm);
}
@media (pointer: coarse) { .mc-link { min-width: var(--touch); } }
.mc-link:hover:not(:disabled) { text-decoration: underline; text-underline-offset: 3px; }
.mc-link:disabled { color: var(--fg3); cursor: default; }
/* A secondary way beside an item's button: quiet until hovered. */
.mc-link--quiet { color: var(--fg2); font-weight: 600; }
.mc-link--quiet:hover:not(:disabled) { color: var(--fg); }
.mc-link:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: var(--radius-xs); }
</style>
