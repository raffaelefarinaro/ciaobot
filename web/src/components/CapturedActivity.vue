<template>
  <section class="captured" aria-labelledby="captured-heading" :aria-busy="busy">
    <header class="captured-header">
      <div>
        <h2 id="captured-heading">{{ t('Captured activity') }}</h2>
        <p>{{ page?.care_paused
          ? t('Automatic checks are paused with Workspace care. Excerpts wait here until you resume it.')
          : t('Ciaobot checks these excerpts for you, up to 30 after each daily Workspace care run. You don’t need to read them. Anything worth remembering appears in Queue.') }}</p>
      </div>
      <button type="button" class="rq-btn" :disabled="busy" @click="home.invalidate(store.activeWorkspace)">{{ t('Refresh') }}</button>
    </header>

    <div v-if="page" class="captured-status">
      <span>{{ statusText }}</span>
      <RouterLink v-if="page.care_paused" class="rq-link captured-link" :to="memorySectionPath('care')">{{ t('Open Workspace care') }}</RouterLink>
      <RouterLink v-else class="rq-link captured-link" :to="memorySectionPath('queue')">{{ t('Open Queue') }}</RouterLink>
    </div>
    <p v-if="error" role="alert" class="captured-message captured-message--error">
      {{ error }}
      <button v-if="readFailed" type="button" class="rq-link" :disabled="busy" @click="refresh()">{{ t('Try again') }}</button>
    </p>
    <p v-if="notice" ref="noticeEl" role="status" tabindex="-1" class="captured-message">
      {{ notice }}
      <RouterLink v-if="staged" class="rq-link captured-link" :to="memorySectionPath('queue')">{{ t('Open Queue') }}</RouterLink>
    </p>

    <SkeletonLoader v-if="busy && !page" variant="custom" :label="t('Loading captured activity')">
      <div v-for="width in ['46%', '62%', '38%', '54%']" :key="width" class="captured-skeleton">
        <span class="sk-line sk-line--title" :style="{ width }"></span>
        <span class="sk-line sk-line--sub"></span>
      </div>
    </SkeletonLoader>

    <template v-if="page">
      <p v-if="!page.manual && !page.waiting" class="captured-empty">{{ t('Nothing is waiting. New excerpts appear here when you archive a chat, complete a task or close a project.') }}</p>
      <template v-for="group in groups" :key="group.key">
        <div class="captured-group">
          <h3>{{ group.title }} <span class="rq-count">{{ group.count }}</span></h3>
          <p v-if="group.key === 'manual'">{{ t('Look through these if you want something remembered from them. Otherwise, discard them.') }}</p>
        </div>
        <details v-for="capture in group.rows" :key="capture.id" class="captured-row" @toggle="onToggle(capture, $event)">
          <summary>
            <AppIcon name="chevron" :size="16" />
            <span>
              <span class="rq-row-title">{{ capture.title || t(kindLabel[capture.kind]) }}</span>
              <span class="rq-row-sub">{{ subline(capture) }}</span>
            </span>
            <span v-if="capture.check === 'retrying' && !page.care_paused" class="rq-kind">{{ t('Check failed, will retry') }}</span>
          </summary>
          <div class="captured-body">
            <p v-if="capture.kind === 'external_care'" class="captured-text">{{ capture.evidence }}</p>
            <template v-else>
              <div class="captured-lead">
                <span>{{ leadText(capture) }}</span>
                <RouterLink v-if="capture.chat_id" class="rq-btn captured-open" :to="`/chat/${encodeURIComponent(capture.chat_id)}`">{{ t('Open chat') }}</RouterLink>
              </div>
              <ol v-if="capture.messages" class="captured-messages">
                <li v-for="(message, index) in visibleMessages(capture)" :key="index">
                  <div v-if="message.reply" class="captured-reply">
                    <span class="captured-who">Ciaobot</span>
                    <div class="captured-text" :class="{ 'captured-clamp captured-clamp--reply': !full.has(capture.id) }">{{ message.reply }}</div>
                  </div>
                  <span class="captured-who">{{ t('You') }}</span>
                  <div class="captured-text" :class="{ 'captured-clamp': !full.has(capture.id) }">{{ message.text }}</div>
                </li>
              </ol>
              <div v-else class="captured-messages captured-block">
                <div class="captured-text" :class="{ 'captured-clamp captured-clamp--block': !full.has(capture.id) }">{{ capture.evidence }}</div>
              </div>
              <button
                v-if="full.has(capture.id) || cut.has(capture.id) || (capture.messages?.length ?? 0) > PREVIEW"
                type="button" class="rq-link" :aria-expanded="full.has(capture.id)" @click="toggleFull(capture.id)"
              >{{ full.has(capture.id) ? t('Show less') : fullLabel(capture) }}</button>
            </template>

            <div v-if="linkedExcerpt?.id === capture.id" class="captured-form">
              <p class="captured-hint">{{ t('Linked evidence · read only') }}</p>
              <p class="captured-text">{{ linkedExcerpt.excerpt }}</p>
              <div class="captured-actions">
                <button type="button" class="rq-btn" @click="linkedExcerpt = null">{{ t('Close excerpt') }}</button>
              </div>
            </div>
            <form v-if="draftId === capture.id" class="captured-form" @submit.prevent="!recording && stage(capture)">
              <label :for="`captured-draft-${capture.id}`">{{ t('Proposal statement') }}</label>
              <p :id="`captured-hint-${capture.id}`" class="captured-hint">{{ t('Write the fact, decision or preference to remember. Leave unanswered questions as evidence.') }}</p>
              <DictationField @recording="recording = $event">
                <textarea
                  :id="`captured-draft-${capture.id}`" v-model="draft" rows="3" :maxlength="MAX_STATEMENT" :disabled="busy"
                  :aria-describedby="`captured-hint-${capture.id}`"
                />
              </DictationField>
              <div class="captured-actions">
                <button type="submit" class="rq-btn rq-btn--primary" :disabled="busy || recording || !draft.trim()">{{ t('Save proposal') }}</button>
                <button type="button" class="rq-btn" :disabled="busy" @click="cancelDraft(capture)">{{ t('Cancel') }}</button>
              </div>
            </form>
            <div v-else class="captured-actions">
              <button
                :id="`captured-start-${capture.id}`" type="button" class="rq-btn" :class="{ 'rq-btn--primary': capture.check === 'manual' }"
                :disabled="busy" @click="startDraft(capture)"
              >{{ t('Draft proposal') }}</button>
              <button v-if="capture.kind === 'external_care'" type="button" class="rq-btn" :disabled="busy" @click="readLinked(capture, $event)">{{ t('Read linked evidence') }}</button>
              <button v-else type="button" class="rq-btn" :disabled="busy || !store.workspaceScopeReady" @click="draftInChat(capture)">{{ t('Draft in chat') }}</button>
              <button type="button" class="rq-btn rq-btn--ghost captured-discard" :disabled="busy" @click="discard(capture)">{{ t('Discard excerpt') }}</button>
            </div>
          </div>
        </details>
      </template>
      <div v-if="page.next_after" class="captured-more">
        <button type="button" class="rq-btn" :disabled="busy" @click="refresh(page.next_after)">{{ t('Load more') }}</button>
      </div>
      <details v-if="page.history" class="captured-row captured-history" @toggle="historyOpen = ($event.currentTarget as HTMLDetailsElement).open">
        <summary>
          <AppIcon name="chevron" :size="16" />
          <span>{{ t('Review history') }} <span class="rq-count">{{ page.history }}</span></span>
        </summary>
        <ManagedMemoryQueue v-if="historyOpen" />
      </details>
    </template>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { formatLocale, t } from '../i18n'
import { api } from '../lib/api'
import { whenWords } from '../lib/careReport'
import { memorySectionPath } from '../stores/memoryMap'
import { useHomeQueueStore } from '../stores/homeQueue'
import { useProjectStore } from '../stores/projects'
import AppIcon from './AppIcon.vue'
import DictationField from './DictationField.vue'
import ManagedMemoryQueue from './ManagedMemoryQueue.vue'
import SkeletonLoader from './SkeletonLoader.vue'

type Kind = 'chat_archive' | 'task_completion' | 'project_closure' | 'external_care'
type Capture = {
  id: string; kind: Kind; evidence: string; title: string | null; project: string | null; chat_id: string | null
  captured_at: string | null; messages: { reply: string; text: string }[] | null
  check: 'automatic' | 'retrying' | 'manual'; check_reason: 'linked' | 'disabled' | 'unsupported' | null; provider: string | null
}
type Page = {
  workspace: string; next_after: string | null; manual: number; waiting: number; history: number; care_paused: boolean
  last_check: { at: string; checked: number; with_suggestions: number } | null; captures: Capture[]
}
type Change = { action: 'stage'; capture_id: string; statement: string } | { action: 'discard'; capture_id: string }

const MAX_STATEMENT = 1500
const PREVIEW = 3
const kindLabel: Record<Kind, string> = {
  chat_archive: 'Archived chat', task_completion: 'Completed task', project_closure: 'Closed project',
  external_care: 'Linked note · Workspace Care',
}
const providerLabel: Record<string, string> = {
  claude: 'Claude Code', opencode: 'OpenCode', codex: 'Codex', antigravity: 'Antigravity',
}

const store = useProjectStore()
const home = useHomeQueueStore()
const page = ref<Page | null>(null)
const busy = ref(false)
const error = ref('')
const readFailed = ref(false)
const notice = ref('')
const staged = ref(false)
const noticeEl = ref<HTMLElement>()
const linkedExcerpt = ref<{ id: string; excerpt: string } | null>(null)
const draftId = ref('')
const draft = ref('')
const recording = ref(false)
const historyOpen = ref(false)
const full = ref(new Set<string>())
const cut = ref(new Set<string>())
const openRows = new Map<string, HTMLElement>()
let generation = 0
let loadedPages = 1
let refreshPending = false

const groups = computed(() => {
  const rows = page.value?.captures ?? []
  return [
    { key: 'manual', title: t('Not checked automatically'), count: page.value?.manual ?? 0, rows: rows.filter(row => row.check === 'manual') },
    { key: 'waiting', title: t('Waiting for Ciaobot'), count: page.value?.waiting ?? 0, rows: rows.filter(row => row.check !== 'manual') },
  ].filter(group => group.count)
})

const statusText = computed(() => {
  const current = page.value
  if (!current) return ''
  const waiting = t('{n} waiting for Ciaobot.').replace('{n}', String(current.waiting))
  const last = current.last_check
  if (!last) return waiting
  return `${waiting} ${t('Last check {when}: {checked} excerpts read, {found} led to suggestions.')
    .replace('{when}', () => whenWords(last.at)).replace('{checked}', String(last.checked)).replace('{found}', String(last.with_suggestions))}`
})

function subline(capture: Capture) {
  const provider = providerLabel[capture.provider ?? ''] ?? capture.provider ?? ''
  const count = capture.messages?.length
  const reason = { linked: 'Linked notes are always yours to review', disabled: '{provider} is turned off', unsupported: '{provider} isn’t supported for automatic checks' }
  return [
    capture.kind !== 'chat_archive' && capture.title && t(kindLabel[capture.kind]),
    capture.project,
    capture.captured_at && new Date(capture.captured_at).toLocaleDateString(formatLocale.value, { month: 'short', day: 'numeric' }),
    count && (count === 1 ? t('1 message') : t('{n} messages').replace('{n}', String(count))),
    capture.check_reason && t(reason[capture.check_reason]).replace('{provider}', () => provider),
  ].filter(Boolean).join(' · ')
}

function leadText(capture: Capture) {
  if (capture.kind !== 'chat_archive') return t('The closing note you wrote.')
  return capture.messages
    ? t('Ciaobot only remembers things you said. Its replies are here for context.')
    : t('The full chat is no longer available, so only your messages are shown.')
}

function fullLabel(capture: Capture) {
  const count = capture.messages?.length ?? 0
  return count > 1 ? t('Show all {n} messages').replace('{n}', String(count)) : t('Show full excerpt')
}

function visibleMessages(capture: Capture) {
  return full.value.has(capture.id) ? capture.messages : capture.messages?.slice(0, PREVIEW)
}

function toggleFull(id: string) {
  if (!full.value.delete(id)) full.value.add(id)
}

/** Only offer the full text when the line limits hide some of it at this width. */
function measure(id: string, row: HTMLElement) {
  if (full.value.has(id)) return
  const hidden = [...row.querySelectorAll('.captured-clamp')].some(el => el.scrollHeight > el.clientHeight + 1)
  if (hidden) cut.value.add(id)
  else cut.value.delete(id)
}
function measureOpen() {
  for (const [id, row] of openRows) measure(id, row)
}

function onToggle(capture: Capture, event: Event) {
  const row = event.currentTarget as HTMLDetailsElement
  if (row.open) {
    openRows.set(capture.id, row)
    measure(capture.id, row)
    return
  }
  openRows.delete(capture.id)
  if (linkedExcerpt.value?.id === capture.id) linkedExcerpt.value = null
}

const queuePath = (workspace: string, extra = '') =>
  `/api/memory/managed-queue?${new URLSearchParams({ workspace })}${extra}`

async function refresh(after?: string | null) {
  const workspace = store.activeWorkspace
  if (busy.value || !workspace) return
  refreshPending = false
  const current = generation
  busy.value = true
  error.value = ''
  readFailed.value = false
  try {
    // A refresh re-reads as many pages as are on screen, then swaps them in at once.
    let next: Page | undefined
    let rows = after ? page.value?.captures ?? [] : []
    let cursor = after ?? null
    for (let read = after ? loadedPages : 0; read === 0 || (cursor && read < loadedPages + (after ? 1 : 0)); read++) {
      next = await api.get<Page>(queuePath(workspace, `&activity=1${cursor ? `&after=${encodeURIComponent(cursor)}` : ''}`))
      if (current !== generation) return
      if (next.workspace !== workspace || (cursor && next.next_after === cursor)) throw new Error(t('Could not read the Queue.'))
      const seen = new Set(rows.map(row => row.id))
      rows = [...rows, ...next.captures.filter(row => !seen.has(row.id))]
      cursor = next.next_after
    }
    if (next) page.value = { ...next, captures: rows }
    if (after) loadedPages++
    void nextTick(measureOpen)
  } catch (failure) {
    if (current !== generation) return
    readFailed.value = true
    error.value = failure instanceof Error ? failure.message : t('Could not read the Queue.')
  } finally {
    if (current === generation) busy.value = false
  }
}

// A Care update or a decision during a request needs one fresh read after it settles.
watch(() => home.managedRevision, () => {
  if (busy.value) refreshPending = true
  else void refresh()
}, { flush: 'sync' })
watch(busy, value => {
  if (!value && refreshPending) void refresh()
})

async function submit(capture: Capture, change: Change, success: string) {
  const workspace = store.activeWorkspace
  if (busy.value || page.value?.workspace !== workspace) return
  const current = generation
  busy.value = true
  error.value = ''
  readFailed.value = false
  notice.value = ''
  try {
    await api.post(queuePath(workspace), change)
    home.invalidate(workspace)
    if (current !== generation || !page.value) return
    page.value = {
      ...page.value, captures: page.value.captures.filter(row => row.id !== capture.id),
      [capture.check === 'manual' ? 'manual' : 'waiting']: page.value[capture.check === 'manual' ? 'manual' : 'waiting'] - 1,
    }
    openRows.delete(capture.id)
    draftId.value = ''
    draft.value = ''
    staged.value = change.action === 'stage'
    notice.value = success
    await nextTick()
    noticeEl.value?.focus()
  } catch (failure) {
    if (current === generation) error.value = failure instanceof Error ? failure.message : t('Could not save the Queue decision.')
  } finally {
    if (current === generation) busy.value = false
  }
}

function startDraft(capture: Capture) {
  draftId.value = capture.id
  draft.value = ''
  void nextTick(() => document.getElementById(`captured-draft-${capture.id}`)?.focus())
}

function cancelDraft(capture: Capture) {
  draftId.value = ''
  draft.value = ''
  void nextTick(() => document.getElementById(`captured-start-${capture.id}`)?.focus())
}

function stage(capture: Capture) {
  if (draftId.value === capture.id && draft.value.trim()) {
    void submit(capture, { action: 'stage', capture_id: capture.id, statement: draft.value }, t('Proposal saved for review.'))
  }
}

function discard(capture: Capture) {
  void submit(capture, { action: 'discard', capture_id: capture.id }, t('Excerpt discarded.'))
}

async function readLinked(capture: Capture, event: MouseEvent) {
  const workspace = store.activeWorkspace
  if (busy.value || page.value?.workspace !== workspace) return
  const current = generation
  const details = (event.currentTarget as HTMLButtonElement).closest('details')
  busy.value = true
  error.value = ''
  readFailed.value = false
  linkedExcerpt.value = null
  try {
    const result = await api.post<{ id: string; excerpt: string }>(queuePath(workspace), { action: 'read_linked', capture_id: capture.id })
    if (current === generation && details?.open && result.id === capture.id) linkedExcerpt.value = result
  } catch (failure) {
    if (current === generation) error.value = failure instanceof Error ? failure.message : t('Could not read linked evidence.')
  } finally {
    if (current === generation) busy.value = false
  }
}

async function draftInChat(capture: Capture) {
  const workspace = store.activeWorkspace
  if (capture.kind === 'external_care' || busy.value || !store.workspaceScopeReady || page.value?.workspace !== workspace) return
  const current = generation
  const project = store.generalProject(workspace)
  readFailed.value = false
  if (!project) {
    error.value = t('No General project is available in this workspace.')
    return
  }
  const shouldOpen = () => current === generation && store.workspaceScopeReady && store.activeWorkspace === workspace
  busy.value = true
  error.value = ''
  try {
    await store.createChat(project.project_id, 'Draft a memory proposal', undefined, undefined, {
      requireNew: true, shouldOpen, memoryCaptureId: capture.id,
    })
  } catch (failure) {
    if (shouldOpen()) error.value = failure instanceof Error ? failure.message : t('Could not open the chat draft.')
  } finally {
    if (current === generation) busy.value = false
  }
}

watch(() => store.activeWorkspace, () => {
  generation++
  refreshPending = false
  loadedPages = 1
  page.value = null
  busy.value = false
  error.value = ''
  readFailed.value = false
  notice.value = ''
  staged.value = false
  linkedExcerpt.value = null
  draftId.value = ''
  draft.value = ''
  historyOpen.value = false
  full.value.clear()
  cut.value.clear()
  openRows.clear()
  void refresh()
}, { immediate: true, flush: 'sync' })
onMounted(() => window.addEventListener('resize', measureOpen))
onBeforeUnmount(() => {
  generation++
  window.removeEventListener('resize', measureOpen)
})
</script>

<style scoped>
.captured {
  min-width: 0;
  overflow: hidden;
  background: var(--bg2);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.captured :is(p, h2, h3, ol) { margin: 0; }
.captured-header {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  gap: var(--space-2) var(--space-4);
  padding: var(--space-4);
}
.captured-header > div { flex: 1 1 16em; min-width: 0; }
.captured-header h2 { font-size: var(--text-base); }
.captured-header p { max-width: 68ch; margin-top: var(--space-1); color: var(--fg2); font-size: var(--text-sm); }
.captured-status, .captured-message {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0 var(--space-4);
  min-height: var(--touch);
  padding: var(--space-1) var(--space-4);
  border-top: 1px solid var(--border);
  color: var(--fg2);
  font-size: var(--text-sm);
}
.captured-status { justify-content: space-between; }
.captured-message { color: var(--fg); outline: none; }
.captured-message--error { color: var(--error-text); }
.captured-link { display: inline-flex; align-items: center; text-decoration: none; }
.captured-group { padding: var(--space-5) var(--space-4) var(--space-3); border-top: 1px solid var(--border); }
.captured-group h3 { font-size: var(--text-sm); }
.captured-group p, .captured-empty { max-width: 68ch; color: var(--fg2); font-size: var(--text-sm); }
.captured .captured-empty { max-width: none; padding: var(--space-5) var(--space-4); border-top: 1px solid var(--border); }
.captured-skeleton { display: grid; gap: var(--space-2); padding: var(--space-4); border-top: 1px solid var(--border); }
.captured-row { border-top: 1px solid var(--border); }
.captured-row > summary {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  align-items: center;
  gap: var(--space-1) var(--space-2);
  min-height: var(--touch);
  padding: var(--space-3) var(--space-4);
  cursor: pointer;
}
.captured-row > summary::-webkit-details-marker { display: none; }
.captured-row > summary:hover { background: var(--bg3); }
.captured-row > summary:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
.captured-row > summary > svg { color: var(--fg2); }
.captured-row[open] > summary > svg { transform: rotate(90deg); }
.captured-history > summary { font-size: var(--text-sm); font-weight: 650; }
.captured-body { padding: 0 var(--space-4) var(--space-4); }
.captured-lead {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2) var(--space-4);
  max-width: 72ch;
  padding-bottom: var(--space-3);
  color: var(--fg2);
  font-size: var(--text-sm);
}
.captured-lead > span { flex: 1 1 18em; }
.captured-open { text-decoration: none; }
.captured-messages { max-width: 72ch; padding: 0; list-style: none; }
.captured-messages li, .captured-block { padding-block: var(--space-3); border-top: 1px solid var(--border); }
.captured-who { display: block; color: var(--fg2); font-size: var(--text-xs); font-weight: 600; }
.captured-reply { margin-bottom: var(--space-3); color: var(--fg2); font-size: var(--text-sm); }
.captured-text { max-width: 72ch; white-space: pre-wrap; }
.captured-clamp { display: -webkit-box; overflow: hidden; -webkit-box-orient: vertical; -webkit-line-clamp: 4; }
.captured-clamp--reply { -webkit-line-clamp: 2; }
.captured-clamp--block { -webkit-line-clamp: 8; }
.captured-actions { display: flex; flex-wrap: wrap; gap: var(--space-2); margin-top: var(--space-3); }
.captured-discard { margin-inline-start: auto; color: var(--error-text); }
.captured-form { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-2); margin-top: var(--space-3); }
.captured-form label { font-size: var(--text-sm); font-weight: 600; }
.captured-hint { color: var(--fg2); font-size: var(--text-sm); }
.captured-form textarea {
  padding: var(--space-2);
  color: var(--fg);
  background: var(--bg);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius);
  font: inherit;
  font-size: max(16px, var(--text-base));
}
.captured-more { padding: var(--space-4); border-top: 1px solid var(--border); }
@container chat-pane (min-width: 640px) {
  .captured-body { padding-inline-start: calc(var(--space-4) + var(--space-5)); }
}
@container chat-pane (max-width: 520px) {
  .captured-row > summary { grid-template-columns: auto minmax(0, 1fr); }
  .captured-row > summary .rq-kind { grid-column: 2; }
  .captured-actions > .rq-btn { flex: 1 1 auto; }
}
</style>
