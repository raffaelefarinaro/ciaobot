<template>
  <section :class="unified ? 'managed-unified' : 'managed-queue'" :aria-label="t('Captured activity')" :aria-busy="busy">
    <header v-if="!unified" class="managed-queue-header">
      <div>
        <h2 id="managed-queue-heading">{{ t('Captured activity') }}</h2>
        <p>{{ t('Open an item to draft a memory proposal yourself or with Ciaobot.') }}</p>
      </div>
      <button type="button" class="rq-btn" :disabled="busy" @click="home.invalidate(store.activeWorkspace)">{{ t('Refresh') }}</button>
    </header>

    <p v-if="error" role="alert" class="managed-queue-error">
      {{ error }}
      <button v-if="unified" type="button" class="rq-link" :disabled="busy" @click="refresh()">{{ t('Refresh') }}</button>
    </p>
    <p v-if="notice" role="status" :class="{ 'rq-notice': unified }">{{ notice }}</p>
    <SkeletonLoader v-if="busy && !page" variant="custom" :label="t('Reading the Queue…').replace(/…$/, '')">
      <ul v-if="unified" class="rq-skeleton">
        <li v-for="n in 3" :key="n" class="rq-skeleton-row">
          <span class="rq-skeleton-bar rq-skeleton-bar--title"></span>
          <span class="rq-skeleton-bar rq-skeleton-bar--sub"></span>
        </li>
      </ul>
      <div v-else class="managed-queue-group">
        <h3><span class="sk-line sk-line--title"></span></h3>
        <ul class="managed-queue-list">
          <li v-for="width in ['76%', '58%', '68%']" :key="width">
            <p class="managed-queue-text"><span class="sk-line" :style="{ width }"></span></p>
            <p class="managed-queue-source"><span class="sk-line sk-line--sub"></span></p>
            <div class="managed-queue-actions"><span class="sk-btn"></span><span class="sk-btn"></span></div>
          </li>
        </ul>
      </div>
    </SkeletonLoader>
    <p v-else-if="!unified && page && !page.captures.length && !page.proposals.length">{{ t('No managed proposals or captured activity to review.') }}</p>
    <template v-if="page">
      <div v-for="[groupId, proposals] in proposalGroups" :key="groupId" class="managed-queue-group">
        <h3 v-if="!unified">{{ t(sourceLabel[proposals[0].kind]) }} <span v-if="proposals.length > 1">· {{ proposals.length }} {{ t('proposals') }}</span></h3>
        <component :is="unified ? 'div' : 'ul'" class="managed-queue-list">
          <component :is="unified ? 'article' : 'li'" v-for="proposal in proposals" :key="proposal.id">
            <button
              v-if="unified" type="button" class="rq-row" :aria-expanded="expandedId === proposal.id"
              @click="toggle(proposal.id)"
            >
              <span class="rq-kind">{{ t('Proposal') }}</span>
              <span>
                <span class="rq-row-title">{{ proposal.statement }}</span>
                <span class="rq-row-sub">{{ t(sourceLabel[proposal.kind]) }}</span>
              </span>
              <AppIcon name="chevron" :size="16" />
            </button>
            <div v-if="!unified || expandedId === proposal.id" :class="{ 'mq-detail': unified }">
            <p class="managed-queue-text">{{ proposal.statement }}</p>
            <p class="managed-queue-source">
              <span v-if="proposal.basis === 'inferred'" class="rq-kind managed-queue-tag">{{ t('Inferred') }}</span>
              {{ proposal.outcome === 'applied' ? t('Note created')
                : proposal.kind === 'external_care' && proposal.status === 'approved_unapplied' ? t('Approved · review only')
                : t(statusLabel[proposal.status]) }}
              <span v-if="proposal.status === 'pending' && proposal.care_review === 'keep'"> {{ t('· Kept by Care') }}</span>
              <span v-for="id in proposal.evidence_ids" :key="id" :title="id"> · {{ t('Evidence') }} {{ id.slice(0, 8) }}</span>
            </p>
            <p v-if="proposal.note_path" class="managed-queue-source">{{ proposal.note_path }} · {{ t('Undo unavailable') }}</p>
            <form v-if="noteId === proposal.id && proposal.status === 'approved_unapplied' && !proposal.application_title" class="managed-queue-form" @submit.prevent="!recordingTitle && createNote(proposal, noteTitle)">
              <label :for="`managed-note-${proposal.id}`">{{ t('Note title') }}</label>
              <DictationField @recording="recordingTitle = $event">
                <input :id="`managed-note-${proposal.id}`" v-model="noteTitle" required :maxlength="MAX_TITLE" :disabled="busy" />
              </DictationField>
              <p class="managed-queue-source">{{ t('Use the approved statement above to create a new note in this workspace’s vault.') }}</p>
              <div class="managed-queue-actions">
                <button type="submit" class="btn-small" :disabled="busy || recordingTitle || !noteTitle.trim()">{{ t('Confirm and create note') }}</button>
                <button type="button" class="btn-small" :disabled="busy" @click="noteId = ''">{{ t('Cancel') }}</button>
              </div>
            </form>
            <div v-else-if="proposal.status === 'approved_unapplied' && proposal.application_title" class="managed-queue-actions">
              <p class="managed-queue-source">{{ t('Publication unconfirmed:') }} {{ proposal.application_title }}</p>
              <button v-if="page.note_creation_on_host" type="button" class="btn-small" :disabled="busy" @click="createNote(proposal, proposal.application_title)">{{ t('Check publication') }}</button>
              <p v-else class="managed-queue-source">{{ t('Check this note on the device running Ciaobot.') }}</p>
            </div>
            <div v-else-if="proposal.status !== 'reviewed' && proposal.status !== 'archived'" class="managed-queue-actions">
              <template v-if="proposal.status === 'approved_unapplied'">
                <p v-if="proposal.kind === 'external_care'" class="managed-queue-source">{{ t('Review only · the source stays in the linked brain.') }}</p>
                <button v-else-if="page.note_creation_on_host" type="button" class="btn-small" :disabled="busy" @click="startNote(proposal)">{{ t('Review note to create') }}</button>
                <p v-else class="managed-queue-source">{{ t('Create this note on the device running Ciaobot.') }}</p>
              </template>
              <button v-if="proposal.status === 'pending'" type="button" class="btn-small" :disabled="busy" @click="decide(proposal, 'approve')">
                {{ t('Approve') }}
              </button>
              <button v-else type="button" class="btn-small" :disabled="busy" @click="decide(proposal, 'reopen')">{{ t('Reopen') }}</button>
              <button type="button" class="btn-small" :disabled="busy" @click="decide(proposal, 'dismiss')">{{ t('Dismiss') }}</button>
            </div>
            </div>
          </component>
        </component>
      </div>
      <details v-for="capture in page.captures" :key="capture.id" class="managed-queue-capture" @toggle="closeLinkedOnCollapse(capture, $event)">
        <summary>
          <AppIcon name="chevron" :size="16" />
          <span class="managed-queue-label">
            <strong>{{ t(sourceLabel[capture.kind]) }}</strong>
            <span class="rq-count" :title="capture.id">{{ t('Evidence') }} {{ capture.id.slice(0, 8) }}</span>
          </span>
          <span class="managed-queue-preview" aria-hidden="true">{{ capture.evidence }}</span>
        </summary>
        <p class="managed-queue-text">{{ capture.evidence }}</p>
        <div v-if="linkedExcerpt?.id === capture.id" class="managed-queue-form">
          <p class="managed-queue-source">{{ t('Linked evidence · read only') }}</p>
          <p class="managed-queue-text">{{ linkedExcerpt.excerpt }}</p>
          <div class="managed-queue-actions">
            <button type="button" class="btn-small" @click="linkedExcerpt = null">{{ t('Close excerpt') }}</button>
          </div>
        </div>
        <form v-if="draftId === capture.id" class="managed-queue-form" @submit.prevent="!recordingDraft && stage(capture)">
          <label :for="`managed-draft-${capture.id}`">{{ t('Proposal statement') }}</label>
          <p :id="`managed-draft-hint-${capture.id}`" class="managed-queue-source">{{ t('Write the fact, decision or preference to remember. Leave unanswered questions as evidence.') }}</p>
          <DictationField @recording="recordingDraft = $event">
            <textarea
              :id="`managed-draft-${capture.id}`" v-model="draft" rows="3" :maxlength="MAX_STATEMENT" :disabled="busy"
              :aria-describedby="`managed-draft-hint-${capture.id}`"
            />
          </DictationField>
          <div class="managed-queue-actions">
            <button type="submit" class="btn-small" :disabled="busy || recordingDraft || !draft.trim()">{{ t('Save proposal') }}</button>
            <button type="button" class="btn-small" :disabled="busy" @click="draftId = ''">{{ t('Cancel') }}</button>
          </div>
        </form>
        <div v-else class="managed-queue-actions">
          <button type="button" class="rq-btn rq-btn--primary" :disabled="busy" @click="startDraft(capture)">{{ t('Draft proposal') }}</button>
          <button v-if="capture.kind === 'external_care'" type="button" class="rq-btn" :disabled="busy" @click="readLinked(capture, $event)">{{ t('Read linked evidence') }}</button>
          <button v-else type="button" class="rq-btn" :disabled="busy || !store.workspaceScopeReady" @click="draftInChat(capture)">{{ t('Draft in chat') }}</button>
          <button type="button" class="rq-btn rq-btn--ghost managed-queue-discard" :disabled="busy" @click="discard(capture)">{{ t('Discard evidence') }}</button>
        </div>
      </details>
      <button v-if="page.next_after" type="button" class="rq-btn" :disabled="busy" @click="refresh(page.next_after)">{{ t('Load more') }}</button>
    </template>
  </section>
</template>

<script setup lang="ts">
import { t } from '../i18n'
import DictationField from './DictationField.vue'
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { api } from '../lib/api'
import { useProjectStore } from '../stores/projects'
import { useHomeQueueStore } from '../stores/homeQueue'
import AppIcon from './AppIcon.vue'
import SkeletonLoader from './SkeletonLoader.vue'

type SourceKind = 'chat_archive' | 'task_completion' | 'project_closure' | 'external_care'
type Capture = { id: string; kind: SourceKind; evidence: string }
type LinkedExcerpt = { id: string; excerpt: string }
type Status = 'pending' | 'approved_unapplied' | 'snoozed' | 'reviewed' | 'archived'
type Proposal = {
  id: string; group_id: string; kind: SourceKind; statement: string; status: Status
  revision: number; evidence_ids: string[]; care_review: 'keep' | 'low_value' | null
  basis?: 'user_said' | 'observed' | 'inferred' | null
  outcome?: 'dismissed' | 'applied' | null; application_title?: string | null; note_path?: string | null
}
type Page = { workspace: string; captures: Capture[]; proposals: Proposal[]; next_after: string | null; note_creation_on_host: boolean }
type Decision = 'approve' | 'dismiss' | 'reopen'
type Change = { action: 'stage'; capture_id: string; statement: string }
  | { action: 'discard'; capture_id: string }
  | { action: Decision; proposal_id: string; revision: number }
  | { action: 'create_note'; proposal_id: string; revision: number; title: string; body: string }

const MAX_STATEMENT = 1500
const MAX_TITLE = 100
const PAGES_PER_LOAD = 3
const sourceLabel: Record<SourceKind, string> = {
  chat_archive: 'Archived chat', task_completion: 'Completed task', project_closure: 'Closed project',
  external_care: 'Linked note · Workspace Care',
}
const statusLabel: Record<Status, string> = {
  pending: 'Needs review', approved_unapplied: 'Approved · not applied', snoozed: 'Snoozed',
  reviewed: 'Dismissed', archived: 'Archived by Care',
}
const props = withDefaults(defineProps<{ unified?: boolean; active?: boolean }>(), { unified: false, active: false })
const expandedId = ref('')
const emit = defineEmits<{
  summary: [value: { count: number; ready: boolean; partial: boolean }]
  activate: []
  collapse: []
}>()
const store = useProjectStore()
const home = useHomeQueueStore()
const page = ref<Page | null>(null)
const proposalGroups = computed(() => {
  const groups = new Map<string, Proposal[]>()
  for (const proposal of page.value?.proposals ?? []) {
    const key = props.unified ? 'all' : proposal.group_id
    const group = groups.get(key)
    if (group) group.push(proposal)
    else groups.set(key, [proposal])
  }
  return groups
})
const busy = ref(false)
const error = ref('')
const notice = ref('')
const linkedExcerpt = ref<LinkedExcerpt | null>(null)
const draftId = ref('')
const recordingDraft = ref(false)
const recordingTitle = ref(false)
const draft = ref('')
const noteId = ref('')
const noteTitle = ref('')
let generation = 0
let loadedPages = 0
let refreshPending = false

// A visibility or Care update during a read/write needs one fresh read
// after that operation settles. Never interrupt the operation in progress.
watch(() => home.managedRevision, () => {
  if (busy.value) refreshPending = true
  else void refresh()
}, { flush: 'sync' })
watch(busy, value => {
  if (!value && refreshPending) void refresh()
})

function toggle(id: string) {
  if (expandedId.value === id) {
    expandedId.value = ''
    emit('collapse')
  } else {
    expandedId.value = id
    emit('activate')
  }
}

function first() {
  const proposal = page.value?.proposals[0]
  if (!proposal) return false
  expandedId.value = proposal.id
  return true
}
defineExpose({ first })

watch(() => props.active, active => {
  if (!active) expandedId.value = ''
  else if (!expandedId.value) first()
})
watch(() => ({
  count: page.value?.proposals.length ?? 0,
  ready: Boolean(page.value || error.value) && !busy.value,
  partial: Boolean(page.value?.next_after || error.value),
}), summary => {
  if (props.unified) emit('summary', summary)
}, { immediate: true })

function queuePath(workspace: string, after?: string | null) {
  const query = new URLSearchParams({ workspace })
  if (after) query.set('after', after)
  return `/api/memory/managed-queue?${query}`
}

async function refresh(after?: string | null) {
  if (busy.value || !store.activeWorkspace) return
  refreshPending = false
  const current = generation
  const workspace = store.activeWorkspace
  busy.value = true
  linkedExcerpt.value = null
  error.value = ''
  try {
    // A page can scan old receipts without finding a proposal. Continue until
    // one turns up, and keep the same depth when refreshing after a decision.
    const limit = props.unified ? Math.max(after ? 0 : loadedPages, PAGES_PER_LOAD) : 1
    const seen = new Set<string>()
    for (let i = 0; i < limit || (props.unified && !page.value?.proposals.length); i++) {
      if (after) seen.add(after)
      const path = queuePath(workspace, after) + (props.unified ? '&actionable=1' : '')
      const next = await (after ? api.get<Page>(path) : home.firstPage<Page>(path))
      if (current !== generation) return
      if (next.workspace !== workspace || (next.next_after && seen.has(next.next_after))) {
        throw new Error(t('Could not read the Queue.'))
      }
      const prior: Page | null = after ? page.value : null
      if (!prior) {
        loadedPages = 0
      }
      if (props.unified) {
        const rows = new Map(prior?.proposals.map(row => [row.id, row]))
        for (const row of next.proposals) {
          if (row.status === 'pending' || (row.status === 'approved_unapplied' && row.kind !== 'external_care')) {
            rows.set(row.id, row)
          } else rows.delete(row.id)
        }
        page.value = { ...next, captures: [], proposals: [...rows.values()] }
      } else {
        page.value = prior ? {
          ...next, captures: [...prior.captures, ...next.captures], proposals: [...prior.proposals, ...next.proposals],
        } : next
      }
      loadedPages++
      after = next.next_after
      if (!after) break
    }
  } catch (failure) {
    if (current === generation) error.value = failure instanceof Error ? failure.message : t('Could not read the Queue.')
  } finally {
    if (current === generation) {
      busy.value = false
      if (props.unified && props.active && !expandedId.value) first()
      if (expandedId.value && !page.value?.proposals.some(row => row.id === expandedId.value)) {
        toggle(expandedId.value)
      }
    }
  }
}

async function submit(change: Change, success: string) {
  if (busy.value || !page.value || page.value.workspace !== store.activeWorkspace) return
  const current = generation
  busy.value = true
  linkedExcerpt.value = null
  error.value = ''
  notice.value = ''
  try {
    const workspace = page.value.workspace
    await api.post(queuePath(workspace), change)
    home.invalidate(workspace)
    if (current !== generation) return
    if (props.unified && 'proposal_id' in change) {
      page.value.proposals = page.value.proposals.filter(row => row.id !== change.proposal_id)
    } else page.value = null
    draftId.value = ''
    noteId.value = ''
    notice.value = success
  } catch (failure) {
    if (current !== generation) return
    error.value = failure instanceof Error ? failure.message : t('Could not save the Queue decision.')
    return
  } finally {
    if (current === generation) busy.value = false
  }
}

function startDraft(capture: Capture) {
  draftId.value = capture.id
  draft.value = ''
}

function closeLinkedOnCollapse(capture: Capture, event: Event) {
  if (!(event.currentTarget as HTMLDetailsElement).open && linkedExcerpt.value?.id === capture.id) {
    linkedExcerpt.value = null
  }
}

async function readLinked(capture: Capture, event: MouseEvent) {
  const workspace = store.activeWorkspace
  if (busy.value || page.value?.workspace !== workspace) return
  const current = generation
  const details = (event.currentTarget as HTMLButtonElement).closest('details')
  busy.value = true
  error.value = ''
  linkedExcerpt.value = null
  try {
    const result = await api.post<LinkedExcerpt>(queuePath(workspace), { action: 'read_linked', capture_id: capture.id })
    if (current === generation && details?.open && result.id === capture.id) linkedExcerpt.value = result
  } catch (failure) {
    if (current === generation) error.value = failure instanceof Error ? failure.message : t('Could not read linked evidence.')
  } finally {
    if (current === generation) busy.value = false
  }
}

async function draftInChat(capture: Capture) {
  if (capture.kind === 'external_care' || busy.value || !store.workspaceScopeReady || page.value?.workspace !== store.activeWorkspace) return
  const workspace = store.activeWorkspace
  const current = generation
  const project = store.generalProject(workspace)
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

function stage(capture: Capture) {
  if (draftId.value === capture.id && draft.value.trim()) {
    void submit({ action: 'stage', capture_id: capture.id, statement: draft.value }, t('Proposal saved for review.'))
  }
}

function discard(capture: Capture) {
  void submit({ action: 'discard', capture_id: capture.id }, t('Captured evidence discarded.'))
}

function decide(proposal: Proposal, action: Decision) {
  const message = action === 'approve' ? t('Approved. No memory was changed.')
    : action === 'dismiss' ? t('Proposal dismissed.') : t('Proposal reopened.')
  void submit({ action, proposal_id: proposal.id, revision: proposal.revision }, message)
}

function startNote(proposal: Proposal) {
  noteTitle.value = ''
  noteId.value = proposal.id
}

function createNote(proposal: Proposal, title: string) {
  if (!title.trim()) return
  void submit({
    action: 'create_note', proposal_id: proposal.id, revision: proposal.revision,
    title: title.trim(), body: proposal.statement,
  }, t('Note publication confirmed.'))
}

watch([() => store.activeWorkspace, () => props.unified], () => {
  generation++
  refreshPending = false
  loadedPages = 0
  expandedId.value = ''
  page.value = null
  busy.value = false
  error.value = ''
  notice.value = ''
  linkedExcerpt.value = null
  draftId.value = ''
  draft.value = ''
  noteId.value = ''
  noteTitle.value = ''
  void refresh()
}, { immediate: true, flush: 'sync' })
onBeforeUnmount(() => { generation++ })
</script>

<style scoped>
.managed-queue {
  min-width: 0;
  background: var(--bg2);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.managed-queue > :not(details) { margin: var(--space-4); }
.managed-queue-header,
.managed-queue-actions {
  display: flex;
  align-items: flex-start;
  flex-wrap: wrap;
  gap: var(--space-2);
}
.managed-queue-header { align-items: center; }
.managed-queue-header > div { flex: 1 1 16em; }
.managed-queue-header h2 { margin: 0; font-size: var(--text-base); }
.managed-queue-group h3 { margin: 0; color: var(--fg2); font-size: var(--text-sm); }
.managed-queue-header p,
.managed-queue-source { color: var(--fg2); font-size: var(--text-sm); }
.managed-queue-error { color: var(--error-text); }
/* The shared squared tag (.rq-kind), set apart from the status text. */
.managed-queue-tag { margin-inline-end: 0.25rem; }
.managed-queue-list { padding: 0; margin: 0; list-style: none; }
.managed-queue-list li { border-block-start: 1px solid var(--border); padding-block: var(--space-3); }
.managed-queue-capture { border-block-start: 1px solid var(--border); }
.managed-queue-capture summary {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  align-items: center;
  gap: var(--space-1) var(--space-2);
  min-height: var(--touch);
  padding: var(--space-3) var(--space-4);
  cursor: pointer;
}
.managed-queue-capture summary::-webkit-details-marker { display: none; }
.managed-queue-capture summary:hover { background: var(--bg3); }
.managed-queue-capture summary:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
.managed-queue-label { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: var(--space-1); }
.managed-queue-preview { grid-column: 2; color: var(--fg2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.managed-queue-capture[open] .managed-queue-preview { display: none; }
.managed-queue-capture[open] svg { transform: rotate(90deg); }
.managed-queue-capture > :not(summary) { margin: 0 var(--space-4) var(--space-4); }
@container chat-pane (min-width: 640px) {
  .managed-queue-capture > :not(summary) { margin-inline-start: calc(var(--space-4) + var(--space-5)); }
}
.managed-queue-text { white-space: pre-wrap; max-width: 72ch; }
.managed-queue-actions, .managed-queue-form { margin-top: var(--space-3); }
.managed-queue-discard { color: var(--error-text); margin-inline-start: auto; }
.managed-queue-form { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-2); }
.managed-queue-form textarea,
.managed-queue-form input {
  color: var(--fg);
  background: var(--bg);
  border-radius: var(--radius);
  border: 1px solid var(--border-strong);
  padding: var(--space-2);
  font: inherit;
  font-size: max(16px, var(--text-base));
}
.managed-queue button, .managed-unified button, .managed-queue-form input { min-height: var(--touch); }
.managed-unified { min-width: 0; overflow-wrap: anywhere; }
.managed-unified:empty { display: none; }
.managed-unified > :is(.managed-queue-error, .rq-btn) { margin: var(--space-3) var(--space-4); }
.managed-unified .mq-detail > * { margin: 0; }
</style>
