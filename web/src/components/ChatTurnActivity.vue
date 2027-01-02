<template>
  <div class="trace-block" :class="{ open }">
    <button
      type="button"
      class="trace-summary"
      :class="{ 'trace-fold': folding }"
      :aria-expanded="Boolean(open)"
      @click="emit('toggle')"
    >
      <svg class="trace-chevron" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6" /></svg>
      <span
        v-if="folding"
        class="working-fold"
        aria-hidden="true"
        @animationend.self="working = undefined"
        @animationcancel.self="working = undefined"
      >
        <ActivityGlyph kind="working" />
        {{ t('Working') }}
        <span class="live-preview-text">{{ working }}</span>
      </span>
      <span class="trace-label">{{ durationMs ? t('Worked for {time}').replace('{time}', formatDuration(durationMs)) : t('Activity') }}</span>
      <span class="trace-meta">
        <span
          v-for="part in traceSummaryMetaParts(steps)"
          :key="part.key"
          :class="['trace-meta-part', `part-${part.key}`, { 'part-important': part.isImportant }]"
        >
          <span class="part-text-long">{{ part.text }}</span>
          <span class="part-text-short">{{ part.shortText || part.text }}</span>
        </span>
      </span>
      <span class="sr-only">, {{ open ? t('expanded') : t('collapsed') }}</span>
    </button>
    <!-- The turn as a step timeline: one row per thought, note, tool batch or
         file, each with its kind's glyph on a shared left rule. -->
    <Transition v-bind="disclosure">
    <div v-if="open" class="trace-body" @click="emit('body-click', $event)">
      <div v-if="failed" role="alert">
        {{ t('Error') }}
        <button class="thinking-load" type="button" @click.stop="retryActivity">{{ t('Retry') }}</button>
      </div>
      <div v-else-if="loading" role="status" class="trace-loading">
        <span class="sr-only">{{ t('Loading…') }}</span>
      </div>
      <template v-for="(step, j) in bodySteps" :key="j">
        <div v-if="step.tool_name === '_activity'" class="trace-step trace-step--tool">
          <span class="trace-step-icon" aria-hidden="true"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m5 8 4 4-4 4M11 16h8" /></svg></span>
          <div class="trace-tools">
            <div
              v-for="(line, k) in activityLines(step.content)"
              :key="k"
              class="activity-line"
              :class="{ subagent: isSubagentLine(line) }"
              v-html="renderActivityLine(line)"
            ></div>
          </div>
        </div>
        <div v-else-if="step.tool_name === '_subagent' && step.subagent" class="trace-step trace-step--subagent">
          <span class="trace-step-icon" aria-hidden="true"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M5 11h14v8H5zM12 4v3M9 15h.01M15 15h.01" /></svg></span>
          <SubagentCard :card="step.subagent" @open-file="emit('open-file', $event)" />
        </div>
        <div v-else-if="step.tool_name === '_shell' && step.shell" class="trace-step trace-step--shell">
          <span class="trace-step-icon" aria-hidden="true"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m5 8 4 4-4 4M11 16h8" /></svg></span>
          <ShellCard :card="step.shell" />
        </div>
        <div v-else-if="step.tool_name === '_filecard'" class="trace-step trace-step--file">
          <span class="trace-step-icon" aria-hidden="true"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3h9l3 3v15H6z" /></svg></span>
          <button
            type="button"
            class="file-card"
            @click="emit('open-file', step.file_path || step.content)"
            :title="step.file_path || step.content"
          >
            <AppIcon class="file-card-icon" :name="fileCardIcon(step.file_path || step.content)" :size="16" />
            <span class="file-card-main">
              <span class="file-card-name">{{ fileCardVerb(step.action) }} {{ fileCardBasename(step.file_path || step.content) }}</span>
              <span class="file-card-meta">
                <span class="file-card-action">{{ t(step.action || 'touched') }}</span>
                <span v-if="fileCardDirname(step.file_path || step.content)" class="file-card-dir"> · {{ fileCardDirname(step.file_path || step.content) }}</span>
              </span>
            </span>
            <span class="file-card-chevron" aria-hidden="true">&#8599;</span>
          </button>
        </div>
        <div v-else-if="step.tool_name === '_thinking'" class="trace-step trace-step--thought">
          <span class="trace-step-icon" aria-hidden="true"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18h6M10 21h4M12 3a6 6 0 0 0-3.5 10.9V16h7v-2.1A6 6 0 0 0 12 3z" /></svg></span>
          <div class="thinking-block">
            <button
              type="button"
              class="thinking-toggle"
              :aria-expanded="thinkingExpanded"
              @click.stop="emit('toggle-thinking')"
            >
              <span>{{ thinkingExpanded ? t('Thought') : t('Thought (collapsed)') }}</span>
            </button>
            <div v-if="thinkingExpanded" class="trace-text trace-thinking">
              <button
                v-if="step.lazy && typeof step.i === 'number'"
                type="button"
                class="thinking-load"
                @click.stop="emit('expand-step', step)"
              >
                {{ t('Load full reasoning…') }}
              </button>
              <div v-else v-html="renderMarkdown(step.content)"></div>
            </div>
          </div>
        </div>
        <div v-else class="trace-step trace-step--note">
          <span class="trace-step-icon" aria-hidden="true"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 5h16v11H9l-5 4z" /></svg></span>
          <div class="trace-text" v-html="renderMarkdown(step.content)"></div>
        </div>
      </template>
      <div v-if="outputs?.length" class="answer-outputs answer-outputs--trace">
        <button
          type="button"
          class="outputs-summary"
          :aria-expanded="outputsOpen"
          :aria-controls="outputsId"
          @click.stop="emit('toggle-outputs')"
        >
          <span class="outputs-chevron" aria-hidden="true">{{ outputsOpen ? '▾' : '▸' }}</span>
          <span class="outputs-label">{{ t('Outputs') }}</span>
          <span class="outputs-count">&middot; {{ outputs.length === 1 ? t('1 file') : t('{n} files').replace('{n}', String(outputs.length)) }}</span>
          <span class="sr-only">, {{ outputsOpen ? t('expanded') : t('collapsed') }}</span>
        </button>
        <Transition v-bind="disclosure">
        <ul v-if="outputsOpen" :id="outputsId" class="outputs-list">
          <li v-for="file in outputs" :key="file.file_path" class="outputs-row">
            <ChatOutputRow :output="file" @open-file="emit('open-file', $event)" />
          </li>
        </ul>
        </Transition>
      </div>
    </div>
    </Transition>
    <!-- A schedule the turn saved stays visible with the trace closed: it is a
         live object with its own switch, not a step to read back. -->
    <div v-if="scheduleSteps.length" class="trace-schedules">
      <ScheduleCard v-for="(step, k) in scheduleSteps" :key="`${step.schedule!.id}-${k}`" :card="step.schedule!" />
    </div>
  </div>
</template>

<script setup lang="ts">
import { t } from '../i18n'
import { disclosure } from '../lib/disclosureMotion'
/**
 * One completed turn's collapsed `Activity` row.
 *
 * Detail is cached only for this mounted disclosure. `ChatPanel` owns the
 * open/closed flag keyed by disclosure, because
 * the same map is reset when the chat changes and is read back by the
 * scroll-anchoring code. Markdown rendering stays in `ChatPanel` too: the
 * renderer is memoised against the chat's known file paths, and a per-row
 * cache would neither hit nor be invalidated correctly.
 *
 * The live (still streaming) trace is deliberately NOT rendered here. It has
 * a different data shape and its own streaming tail; the two only share
 * styling, which both pull from `chatTrace.css`.
 */
import AppIcon from './AppIcon.vue'
import ActivityGlyph from './ActivityGlyph.vue'
import ChatOutputRow from './ChatOutputRow.vue'
import { ScheduleCard, SubagentCard } from './asyncActivityCards'
import ShellCard from './ShellCard.vue'
import { computed, ref, shallowReactive, watch } from 'vue'
import type { RunActivity } from '../lib/runActivity'
import {
  activityLines,
  fileCardBasename,
  fileCardDirname,
  fileCardIcon,
  isSubagentLine,
  traceSummaryMetaParts,
  type TraceOutput,
} from '../lib/chatActivity'
import type { ChatMessage } from '../lib/types'
import { formatDuration } from '../lib/elapsedTime'

const props = defineProps<{
  chatId?: string
  workingPreview?: string
  /** The turn's intermediate assistant text and tool calls, in order. */
  steps: ChatMessage[]
  /** Files the turn wrote, listed in the collapsible Outputs disclosure. */
  outputs?: TraceOutput[]
  /** Whether that disclosure is expanded. Owned by ChatPanel, like `open`. */
  outputsOpen?: boolean
  /** id for the disclosure's aria-controls; unique per rendered turn. */
  outputsId: string
  /** Whether the body is expanded. Owned by ChatPanel. */
  open: boolean
  /** Shared "show thinking" preference. Owned by ChatPanel. */
  thinkingExpanded: boolean
  /** ChatPanel's memoised markdown renderer. */
  renderMarkdown: (text: string) => string
  /** ChatPanel's file-path linkifier for a single activity line. */
  renderActivityLine: (line: string) => string
  /** Wall-clock length of the turn, from its closing bubble's meta, when known. */
  durationMs?: number
}>()

// Snapshot only on mount. Opening the real disclosure interrupts the handoff.
const working = ref(props.workingPreview)
const folding = computed(() => working.value !== undefined && !props.open)
watch(() => props.open, () => { working.value = undefined })

// Schedule cards render below the trace, open or not; the timeline holds the rest.
const scheduleSteps = computed(() => props.steps.filter(step => step.tool_name === '_schedule' && step.schedule))
// A trace can span several runs (including hidden continuations). Never write
// detail into the store: a late read must not replace a reconnect or live tail.
type Detail = { rows: RunActivity; resolve: typeof import('../lib/runActivity').activityStep } | 'loading' | 'error' | 'stale'
const cache = shallowReactive(new Map<string, Detail>())
const requests = computed(() => {
  const runs = new Map<string, number>()
  for (const step of props.steps) {
    if (step.activity && step.i != null) runs.set(step.activity.revision, step.i)
  }
  return runs
})
const failed = computed(() => [...requests.value.keys()].some(key =>
  cache.get(key) === 'error' || cache.get(key) === 'stale'))
const loading = computed(() => [...requests.value.keys()].some(key => cache.get(key) === 'loading'))

async function fetchActivity(revision: string, slot: number) {
  cache.set(revision, 'loading')
  try {
    if (!props.chatId) throw new Error('Missing chat')
    const { readRunActivity, activityStep } = await import('../lib/runActivity')
    const detail = await readRunActivity(props.chatId, slot, revision)
    if (!requests.value.has(revision)) return
    for (const step of props.steps) {
      if (step.activity?.revision === revision && !detail.has(`${step.tool_name}:${step.activity.step}`)) {
        throw new Error('Activity incomplete')
      }
    }
    cache.set(revision, { rows: detail, resolve: activityStep })
  } catch (error) {
    const status = (error as { status?: number })?.status
    if (requests.value.has(revision)) cache.set(revision, status === 404 || status === 409 ? 'stale' : 'error')
  }
}

function retryActivity() {
  const stale = [...requests.value].filter(([key]) => cache.get(key) === 'stale')
  if (stale.length) emit('reload-history', Math.min(...stale.map(([, slot]) => slot)))
  loadActivity()
}

function loadActivity() {
  for (const [key, slot] of requests.value) {
    if (!cache.has(key) || cache.get(key) === 'error') void fetchActivity(key, slot)
  }
}
watch([() => props.open, () => [...requests.value.keys()].join(':')], () => {
  for (const key of cache.keys()) if (!requests.value.has(key)) cache.delete(key)
  if (props.open) loadActivity()
}, { immediate: true })
const bodySteps = computed(() => props.steps.flatMap(step => {
  if (step.tool_name === '_schedule') return []
  if (!step.activity) return [step]
  const detail = cache.get(step.activity.revision)
  return typeof detail === 'object' ? [detail.resolve(step, detail.rows)] : []
}))

// The file row's verb, from the tool's recorded action.
function fileCardVerb(action?: string): string {
  const value = (action || '').toLowerCase()
  if (value.startsWith('creat') || value === 'new' || value.startsWith('writ')) return t('Wrote')
  if (value.startsWith('edit') || value.startsWith('modif') || value.startsWith('updat')) return t('Edited')
  return t('Touched')
}

const emit = defineEmits<{
  'reload-history': [fromSlot: number]
  toggle: []
  'toggle-thinking': []
  'body-click': [event: MouseEvent]
  'toggle-outputs': []
  'open-file': [filePath: string]
  'expand-step': [step: ChatMessage]
}>()
</script>

<style scoped src="./chatTrace.css"></style>
<style scoped>
/* The chevron and button keep their final geometry throughout the fold. */
.working-fold { display: none; }
@media (prefers-reduced-motion: no-preference) {
  .trace-fold {
    position: relative;
    --fold-duration: 260ms;
  }
  .working-fold {
    position: absolute;
    inset: 0 0 0 20px;
    display: flex;
    align-items: center;
    gap: 6px;
    white-space: nowrap;
    overflow: hidden;
    pointer-events: none;
    transform-origin: left center;
    animation: fold-working var(--fold-duration) var(--ease) both;
  }
  .trace-fold :is(.trace-label, .trace-meta) {
    animation: reveal-activity var(--fold-duration) var(--ease) both;
  }
}
@keyframes fold-working {
  0% { opacity: 1; transform: scale(1); clip-path: inset(0); }
  68%, 100% { opacity: 0; transform: scale(.88, .55); clip-path: inset(0 100% 0 0); }
}
@keyframes reveal-activity {
  0%, 18% { opacity: 0; transform: translateX(-6px); }
  100% { opacity: 1; transform: none; }
}

.trace-loading {
  width: 72%;
  height: 1.75rem;
  border-block: .5rem solid var(--border);
}
</style>
