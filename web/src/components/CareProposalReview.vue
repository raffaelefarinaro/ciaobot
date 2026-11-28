<template>
  <section class="cpr" aria-labelledby="cpr-title">
    <!-- The loaded branch's ProposalDetail owns #cpr-title. While the read is
         pending or failed there is no proposal to name the region, so this
         hidden heading supplies the same id instead of leaving the section's
         aria-labelledby pointing at nothing. -->
    <h3 v-if="loading || !proposal" id="cpr-title" class="sr-only">Review proposal</h3>
    <SkeletonLoader v-if="loading" label="Loading proposal" variant="custom">
      <article class="cpr-card" data-sk-proposal-card>
        <div class="pd" data-sk-proposal-detail>
          <p class="pd-meta">
            <span class="pd-kind sk-pill sk-pill--tag"></span>
            <span class="sk-line sk-line--sub" style="width: 82px"></span>
            <span class="sk-line sk-line--sub" style="width: 116px"></span>
            <span class="sk-line sk-line--sub" style="width: 44px"></span>
          </p>
          <h3 class="pd-title"><span class="sk-line sk-line--title" style="width: 56%; height: 16px"></span></h3>
          <p class="pd-summary"><span class="sk-line sk-line--sub" style="width: 84%"></span></p>

          <section class="pd-section">
            <p class="pd-label"><span class="sk-line sk-line--sub" style="width: 40px"></span></p>
            <p class="pd-text"><span class="sk-line" style="width: 78%"></span></p>
          </section>

          <section class="pd-section">
            <p class="pd-label"><span class="sk-line sk-line--sub" style="width: 104px"></span></p>
            <div class="pd-change">
              <p class="pd-change-head">
                <span class="pd-change-target"><span class="sk-line sk-line--sub" style="width: 124px"></span></span>
                <span class="pd-change-count"><span class="sk-line sk-line--sub" style="width: 48px"></span></span>
              </p>
              <div class="pd-diff">
                <p v-for="row in 4" :key="row" class="pd-diff-row">
                  <span class="sk-line" :style="{ width: row === 4 ? '58%' : '84%' }"></span>
                </p>
              </div>
            </div>
          </section>

          <section class="pd-section">
            <p class="pd-label"><span class="sk-line sk-line--sub" style="width: 68px"></span></p>
            <p class="pd-text"><span class="sk-line sk-line--sub" style="width: 72%"></span></p>
          </section>
        </div>

        <footer class="cpr-foot">
          <p class="cpr-how"><span class="sk-line sk-line--sub" style="width: 46%"></span></p>
          <div class="cpr-actions">
            <span class="sk-btn cpr-action"></span>
            <span class="sk-btn cpr-action"></span>
            <span class="cpr-file sk-cpr-file"><span class="sk-line sk-line--sub" style="width: 82px"></span></span>
          </div>
        </footer>
      </article>
    </SkeletonLoader>
    <p v-else-if="loadError" class="cpr-note cpr-note--error" role="alert">{{ loadError }}</p>

    <article v-else-if="proposal" class="cpr-card">
      <ProposalDetail :proposal="proposal" :open-path="openPath" title-id="cpr-title" />

      <footer class="cpr-foot">
        <template v-if="canDecide">
          <p class="cpr-how">{{ howWords }}</p>
          <div class="cpr-actions">
            <button type="button" class="btn-primary btn-small cpr-action" :disabled="busy !== ''" @click="approve">
              {{ busy === 'approve' ? 'Opening…' : 'Approve' }}
            </button>
            <button type="button" class="btn-small cpr-action" :disabled="busy !== ''" @click="reject">
              {{ busy === 'reject' ? 'Rejecting…' : 'Reject' }}
            </button>
            <button type="button" class="cpr-link cpr-file" @click="fileViewer.open(openPath)">Open the file</button>
          </div>
        </template>
        <p v-else-if="open" class="cpr-how">{{ readOnlyWords }}</p>
        <p v-else class="cpr-how">{{ doneWords }}</p>
        <p class="cpr-status" role="status">{{ status }}</p>
      </footer>
    </article>
  </section>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import ProposalDetail from './ProposalDetail.vue'
import SkeletonLoader from './SkeletonLoader.vue'
import type { CareReport } from '../lib/careReport'
import { approveProposal, readProposalFile, rejectProposal } from '../lib/proposalDecision'
import { parseProposal, proposalIsOpen, type Proposal } from '../lib/proposalReview'
import { useCareReportStore } from '../stores/careReport'
import { useFileViewerStore } from '../stores/fileViewer'
import { useProjectStore } from '../stores/projects'

/**
 * One proposal file from the care report, read in place (`ProposalDetail`,
 * shared with Memory · Skills), then Approve or Reject (`lib/proposalDecision`).
 * Approve never edits anything here: it opens a new chat in General with the
 * file pinned and a draft the person sends, because a skill, guide or note
 * change is made only in an attended chat. Reject writes one thing,
 * `status: rejected` in the file's front matter, through the file viewer's own
 * save path (`POST /api/workspace-file`).
 */
const props = defineProps<{ report: CareReport; path: string }>()

const store = useProjectStore()
const care = useCareReportStore()
const fileViewer = useFileViewerStore()

const REPORT_TAIL = 'Workspace/Care-Report.md'

/** The vault folder as the file viewer names it, from the report's own path. */
const vaultPrefix = computed(() => (props.report.report_path.endsWith(REPORT_TAIL)
  ? props.report.report_path.slice(0, -REPORT_TAIL.length)
  : ''))
/** The item as the engine read it: its `proposal_status` comes from a no-symlink, bounded read. */
const item = computed(() => props.report.needs_you.find(entry => entry.path === props.path) ?? null)
const openPath = computed(() => item.value?.open_path || `${vaultPrefix.value}${props.path}`)
/**
 * Approve and Reject are offered only for a proposal the last care report lists
 * and the engine itself read as open. A file it could not read safely (a
 * symlink, say) or one the report does not list can be read here, not decided.
 */
const engineOpen = computed(() => item.value?.proposal_status === 'draft' || item.value?.proposal_status === 'ready')

const proposal = ref<Proposal | null>(null)
const loading = ref(true)
const loadError = ref('')
const status = ref('')
const busy = ref<'' | 'approve' | 'reject'>('')

const open = computed(() => !!proposal.value && proposalIsOpen(proposal.value.status))
const canDecide = computed(() => open.value && engineOpen.value)
const readOnlyWords = computed(() => (item.value
  ? 'The app could not read this proposal safely, so it is shown here to read only.'
  : 'This proposal is not in the last care report, so it is shown here to read only.'))
const howWords = computed(() => (proposal.value?.kind === 'upstream-issue'
  ? 'The issue is written in a chat, with you, and filed only when you say so.'
  : 'The change is made in a chat, with you.'))
const doneWords = computed(() => (proposal.value?.status === 'rejected'
  ? 'This proposal was rejected. Nothing else was changed.'
  : 'This proposal was approved and applied.'))

async function load(): Promise<void> {
  loading.value = true
  loadError.value = ''
  status.value = ''
  try {
    const parsed = parseProposal(await readProposalFile(openPath.value))
    if (!parsed) throw new Error('This file is not in the proposal format. Open it to read it.')
    proposal.value = parsed
  } catch (cause) {
    proposal.value = null
    loadError.value = cause instanceof Error ? cause.message : String(cause)
  } finally {
    loading.value = false
  }
}

watch(() => props.path, () => { void load() }, { immediate: true })

async function approve(): Promise<void> {
  if (!proposal.value || !canDecide.value || busy.value) return
  busy.value = 'approve'
  status.value = ''
  try {
    const chat = await approveProposal(store, {
      openPath: openPath.value,
      proposal: proposal.value,
      title: proposal.value.title || props.path,
      workspace: props.report.workspace,
    })
    if (chat) status.value = 'A new chat is open with the request. Read it, then press Send.'
  } finally {
    busy.value = ''
  }
}

async function reject(): Promise<void> {
  if (!proposal.value || !canDecide.value || busy.value) return
  busy.value = 'reject'
  status.value = ''
  try {
    // Ask the engine again (its read refuses a symlink) and re-read the file:
    // either may have changed since the review opened, and a proposal already
    // applied or rejected is never overwritten.
    const outcome = await rejectProposal(openPath.value, async () => {
      await care.refresh()
      return engineOpen.value
    })
    if (outcome.kind === 'not-proposal') {
      proposal.value = null
      loadError.value = 'The proposal file changed and is no longer in the proposal format, so nothing was written.'
      return
    }
    if (outcome.kind === 'decided') {
      proposal.value = outcome.fresh
      status.value = 'This proposal was already decided or changed, so nothing was written.'
      return
    }
    proposal.value = { ...proposal.value, status: 'rejected' }
    status.value = 'Rejected.'
    void care.refresh()
  } catch (cause) {
    status.value = cause instanceof Error ? cause.message : String(cause)
  } finally {
    busy.value = ''
  }
}
</script>

<style scoped>
.cpr { display: flex; flex-direction: column; gap: var(--space-3); margin-top: var(--space-2); }
.cpr-link:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
  border-radius: var(--radius-xs);
}
.cpr-note { margin: 0; color: var(--fg3); font-size: var(--text-sm); line-height: 1.5; }
.cpr-note--error { color: var(--error-text); }

/* The same window as the report: one bordered card; the proposal, then a hairline and the decision. */
.cpr-card {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
  padding: var(--space-5) var(--space-5) var(--space-4);
  background: var(--bg2);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  container-type: inline-size;
}
.cpr-link {
  padding: 0;
  border: 0;
  background: none;
  color: var(--accent);
  cursor: pointer;
  font: inherit;
  text-align: left;
  text-decoration: none;
}

/* ProposalDetail's own boxes, restated over the placeholder. Scoped CSS never
   crosses the child boundary, so the skeleton would otherwise collapse to
   unspaced lines instead of the loaded proposal's shape. */
.pd { display: flex; flex-direction: column; gap: var(--space-4); min-width: 0; }
.pd-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; margin: 0; }
.pd-kind { flex: 0 0 auto; }
.pd-title {
  margin: 0;
  font-size: calc(var(--text-lg) * 1.25);
  font-weight: 700;
  line-height: 1.3;
}
.pd-summary { margin: -4px 0 0; max-width: 68ch; }
.pd-section { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.pd-label { margin: 0; }
.pd-text { margin: 0; max-width: 68ch; }
.pd-change {
  min-width: 0;
  overflow: hidden;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--bg-elev, var(--bg2));
}
.pd-change-head {
  display: flex;
  justify-content: space-between;
  gap: var(--space-3);
  margin: 0;
  padding: 8px 14px;
  border-bottom: 1px solid var(--border);
  background: var(--bg3);
}
.pd-change-target { min-width: 0; overflow-wrap: anywhere; }
.pd-change-count { flex: none; }
.pd-diff { padding: 4px 0; }
/* ProposalDetail indents its diff text past the 16px sign column. The
   placeholder has no sign glyph, so it starts at the same text column. */
.pd-diff-row { margin: 0; padding: 1px 14px 1px 30px; }
.cpr-link:hover { text-decoration: underline; text-underline-offset: 3px; }

.cpr-foot {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding-top: var(--space-3);
  border-top: 1px solid var(--border);
}
.cpr-how { margin: 0; color: var(--fg2); font-size: var(--text-sm); }
.cpr-actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2) var(--space-3); }
.cpr-action { min-height: var(--touch); min-width: 7.5rem; }
.cpr-file { min-height: var(--touch); font-size: var(--text-sm); }
.sk-cpr-file { display: inline-flex; align-items: center; }
.cpr-status { margin: 0; color: var(--fg2); font-size: var(--text-sm); }
.cpr-status:empty { display: none; }
@container (max-width: 520px) {
  .cpr-card { padding: var(--space-4) var(--space-4) var(--space-3); }
  .cpr-action { flex: 1 1 8rem; }
}
</style>
