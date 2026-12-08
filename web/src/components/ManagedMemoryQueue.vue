<template>
  <section class="managed-queue" aria-labelledby="managed-queue-heading" :aria-busy="busy">
    <header class="managed-queue-header">
      <div>
        <h2 id="managed-queue-heading">Memory proposals</h2>
        <p>Draft a proposal from recent activity yourself or with Ciaobot in a chat.</p>
      </div>
      <button type="button" class="btn-small" :disabled="busy" @click="refresh()">Refresh</button>
    </header>

    <p v-if="error" role="alert" class="managed-queue-error">{{ error }}</p>
    <p v-if="notice" role="status">{{ notice }}</p>
    <p v-if="busy && !page" role="status">Reading the Queue…</p>
    <p v-else-if="page && !page.captures.length && !page.proposals.length">No managed proposals or captured activity to review.</p>
    <template v-if="page">
      <div v-for="[groupId, proposals] in proposalGroups" :key="groupId" class="managed-queue-group">
        <h3>{{ sourceLabel[proposals[0].kind] }} <span v-if="proposals.length > 1">· {{ proposals.length }} proposals</span></h3>
        <ul class="managed-queue-list">
          <li v-for="proposal in proposals" :key="proposal.id">
            <p class="managed-queue-text">{{ proposal.statement }}</p>
            <p class="managed-queue-source">
              <span v-if="proposal.basis === 'inferred'" class="managed-queue-tag">Inferred</span>
              {{ proposal.outcome === 'applied' ? 'Note created'
                : proposal.kind === 'external_care' && proposal.status === 'approved_unapplied' ? 'Approved · review only'
                : statusLabel[proposal.status] }}
              <span v-if="proposal.status === 'pending' && proposal.care_review === 'keep'"> · Kept by Care</span>
              <span v-for="id in proposal.evidence_ids" :key="id" :title="id"> · Evidence {{ id.slice(0, 8) }}</span>
            </p>
            <p v-if="proposal.note_path" class="managed-queue-source">{{ proposal.note_path }} · Undo unavailable</p>
            <form v-if="noteId === proposal.id && proposal.status === 'approved_unapplied' && !proposal.application_title" class="managed-queue-form" @submit.prevent="createNote(proposal, noteTitle)">
              <label :for="`managed-note-${proposal.id}`">Note title</label>
              <input :id="`managed-note-${proposal.id}`" v-model="noteTitle" required :maxlength="MAX_TITLE" :disabled="busy" />
              <p class="managed-queue-source">Use the approved statement above to create a new note in this workspace’s vault.</p>
              <div class="managed-queue-actions">
                <button type="submit" class="btn-small" :disabled="busy || !noteTitle.trim()">Confirm and create note</button>
                <button type="button" class="btn-small" :disabled="busy" @click="noteId = ''">Cancel</button>
              </div>
            </form>
            <div v-else-if="proposal.status === 'approved_unapplied' && proposal.application_title" class="managed-queue-actions">
              <p class="managed-queue-source">Publication unconfirmed: {{ proposal.application_title }}</p>
              <button v-if="page.note_creation_on_host" type="button" class="btn-small" :disabled="busy" @click="createNote(proposal, proposal.application_title)">Check publication</button>
              <p v-else class="managed-queue-source">Check this note on the device running Ciaobot.</p>
            </div>
            <div v-else-if="proposal.status !== 'reviewed' && proposal.status !== 'archived'" class="managed-queue-actions">
              <template v-if="proposal.status === 'approved_unapplied'">
                <p v-if="proposal.kind === 'external_care'" class="managed-queue-source">Review only · the source stays in the linked brain.</p>
                <button v-else-if="page.note_creation_on_host" type="button" class="btn-small" :disabled="busy" @click="startNote(proposal)">Review note to create</button>
                <p v-else class="managed-queue-source">Create this note on the device running Ciaobot.</p>
              </template>
              <button v-if="proposal.status === 'pending'" type="button" class="btn-small" :disabled="busy" @click="decide(proposal, 'approve')">
                Approve
              </button>
              <button v-else type="button" class="btn-small" :disabled="busy" @click="decide(proposal, 'reopen')">Reopen</button>
              <button type="button" class="btn-small" :disabled="busy" @click="decide(proposal, 'dismiss')">Dismiss</button>
            </div>
          </li>
        </ul>
      </div>
      <details v-for="capture in page.captures" :key="capture.id" class="managed-queue-capture" @toggle="closeLinkedOnCollapse(capture, $event)">
        <summary>{{ sourceLabel[capture.kind] }} <span class="managed-queue-source">· Evidence {{ capture.id.slice(0, 8) }}</span></summary>
        <p class="managed-queue-text">{{ capture.evidence }}</p>
        <div v-if="linkedExcerpt?.id === capture.id" class="managed-queue-form">
          <p class="managed-queue-source">Linked evidence · read only</p>
          <p class="managed-queue-text">{{ linkedExcerpt.excerpt }}</p>
          <div class="managed-queue-actions">
            <button type="button" class="btn-small" @click="linkedExcerpt = null">Close excerpt</button>
          </div>
        </div>
        <form v-if="draftId === capture.id" class="managed-queue-form" @submit.prevent="stage(capture)">
          <label :for="`managed-draft-${capture.id}`">Proposal statement</label>
          <p :id="`managed-draft-hint-${capture.id}`" class="managed-queue-source">Write the fact, decision or preference to remember. Leave unanswered questions as evidence.</p>
          <textarea
            :id="`managed-draft-${capture.id}`" v-model="draft" rows="3" :maxlength="MAX_STATEMENT" :disabled="busy"
            :aria-describedby="`managed-draft-hint-${capture.id}`"
          />
          <div class="managed-queue-actions">
            <button type="submit" class="btn-small" :disabled="busy || !draft.trim()">Save proposal</button>
            <button type="button" class="btn-small" :disabled="busy" @click="draftId = ''">Cancel</button>
          </div>
        </form>
        <div v-else class="managed-queue-actions">
          <button type="button" class="btn-small" :disabled="busy" @click="startDraft(capture)">Draft proposal</button>
          <button v-if="capture.kind === 'external_care'" type="button" class="btn-small" :disabled="busy" @click="readLinked(capture, $event)">Read linked evidence</button>
          <button v-else type="button" class="btn-small" :disabled="busy || !store.workspaceScopeReady" @click="draftInChat(capture)">Draft in chat</button>
          <button type="button" class="btn-small" :disabled="busy" @click="discard(capture)">Discard evidence</button>
        </div>
      </details>
      <button v-if="page.next_after" type="button" class="btn-small" :disabled="busy" @click="refresh(page.next_after)">Load more</button>
    </template>
  </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { api } from '../lib/api'
import { useProjectStore } from '../stores/projects'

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
const sourceLabel: Record<SourceKind, string> = {
  chat_archive: 'Archived chat', task_completion: 'Completed task', project_closure: 'Closed project',
  external_care: 'Linked note · Workspace Care',
}
const statusLabel: Record<Status, string> = {
  pending: 'Needs review', approved_unapplied: 'Approved · not applied', snoozed: 'Snoozed',
  reviewed: 'Dismissed', archived: 'Archived by Care',
}
const store = useProjectStore()
const page = ref<Page | null>(null)
const proposalGroups = computed(() => {
  const groups = new Map<string, Proposal[]>()
  for (const proposal of page.value?.proposals ?? []) {
    const group = groups.get(proposal.group_id)
    if (group) group.push(proposal)
    else groups.set(proposal.group_id, [proposal])
  }
  return groups
})
const busy = ref(false)
const error = ref('')
const notice = ref('')
const linkedExcerpt = ref<LinkedExcerpt | null>(null)
const draftId = ref('')
const draft = ref('')
const noteId = ref('')
const noteTitle = ref('')
let generation = 0

function queuePath(workspace: string, after?: string | null) {
  const query = new URLSearchParams({ workspace })
  if (after) query.set('after', after)
  return `/api/memory/managed-queue?${query}`
}

async function refresh(after?: string | null) {
  if (busy.value || !store.activeWorkspace) return
  const current = generation
  const workspace = store.activeWorkspace
  busy.value = true
  linkedExcerpt.value = null
  error.value = ''
  try {
    const next = await api.get<Page>(queuePath(workspace, after))
    if (current !== generation || next.workspace !== workspace) return
    const prior = after ? page.value : null
    if (!prior) noteId.value = ''
    page.value = prior ? {
      ...next, captures: [...prior.captures, ...next.captures], proposals: [...prior.proposals, ...next.proposals],
    } : next
  } catch (failure) {
    if (current === generation) error.value = failure instanceof Error ? failure.message : 'Could not read the Queue.'
  } finally {
    if (current === generation) busy.value = false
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
    await api.post(queuePath(page.value.workspace), change)
    if (current !== generation) return
    page.value = null
    draftId.value = ''
    noteId.value = ''
    notice.value = success
  } catch (failure) {
    if (current !== generation) return
    error.value = failure instanceof Error ? failure.message : 'Could not save the Queue decision.'
    return
  } finally {
    if (current === generation) busy.value = false
  }
  await refresh()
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
    if (current === generation) error.value = failure instanceof Error ? failure.message : 'Could not read linked evidence.'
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
    error.value = 'No General project is available in this workspace.'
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
    if (shouldOpen()) error.value = failure instanceof Error ? failure.message : 'Could not open the chat draft.'
  } finally {
    if (current === generation) busy.value = false
  }
}

function stage(capture: Capture) {
  if (draftId.value === capture.id && draft.value.trim()) {
    void submit({ action: 'stage', capture_id: capture.id, statement: draft.value }, 'Proposal saved for review.')
  }
}

function discard(capture: Capture) {
  void submit({ action: 'discard', capture_id: capture.id }, 'Captured evidence discarded.')
}

function decide(proposal: Proposal, action: Decision) {
  const message = action === 'approve' ? 'Approved. No memory was changed.'
    : action === 'dismiss' ? 'Proposal dismissed.' : 'Proposal reopened.'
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
  }, 'Note publication confirmed.')
}

watch(() => store.activeWorkspace, () => {
  generation++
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
  display: grid;
  gap: 0.75rem;
  padding-block: 1rem;
}
.managed-queue-header,
.managed-queue-actions {
  display: flex;
  align-items: flex-start;
  flex-wrap: wrap;
  gap: 0.5rem;
}
.managed-queue-header { justify-content: space-between; }
.managed-queue-header h2 { margin: 0; font-size: 1rem; }
.managed-queue-group h3 { margin: 0; color: var(--fg2); font-size: var(--text-sm); }
.managed-queue-header p,
.managed-queue-source { color: var(--fg2); }
.managed-queue-error { color: var(--error-text); }
/* Squared tag (DESIGN: --radius-xs is for tags that must not read as counts). */
.managed-queue-tag {
  margin-inline-end: 0.25rem;
  padding: 1px 7px;
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-xs);
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  font-weight: 600;
  line-height: 1.5;
}
.managed-queue-list { padding: 0; margin: 0; list-style: none; }
.managed-queue-list li,
.managed-queue-capture { border-block-start: 1px solid var(--border); padding-block: 0.75rem; }
.managed-queue-capture summary { cursor: pointer; }
.managed-queue-text { white-space: pre-wrap; overflow-wrap: anywhere; }
.managed-queue-form { display: grid; gap: 0.5rem; }
.managed-queue-form textarea,
.managed-queue-form input {
  color: var(--fg);
  background: var(--bg2);
  border: 1px solid var(--border-strong);
  padding: 0.5rem;
  font: inherit;
}
@media (pointer: coarse) {
  .managed-queue button,
  .managed-queue-form input,
  .managed-queue-capture summary { min-height: var(--touch); }
}
</style>
