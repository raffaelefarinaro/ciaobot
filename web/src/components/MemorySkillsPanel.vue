<template>
  <section ref="root" class="msk rq-page" aria-labelledby="msk-title" :aria-busy="showSkeleton || (scopePending && store.workspaceRegistryStatus === 'loading')">
    <h2 id="msk-title" class="sr-only" tabindex="-1">{{ t('Proposals') }}</h2>
    <p class="sr-only" role="status" aria-live="polite" aria-atomic="true" data-skills-live>{{ live }}</p>

    <div v-if="scopePending" class="rq-state" data-skills-scope>
      <p v-if="store.workspaceRegistryStatus === 'loading'" role="status">{{ t('Checking the workspace for this proposal…') }}</p>
      <template v-else>
        <p role="alert">{{ t('Could not verify the workspace for this proposal.') }}</p>
        <button type="button" class="btn-small msk-retry" @click="retryWorkspaceLookup">{{ t('Retry workspace lookup') }}</button>
      </template>
    </div>
    <template v-else-if="showSkeleton">
      <ul class="rq-skeleton" aria-hidden="true">
        <li v-for="n in 3" :key="n" class="rq-skeleton-row">
          <span class="rq-skeleton-bar rq-skeleton-bar--title"></span>
          <span class="rq-skeleton-bar rq-skeleton-bar--sub"></span>
        </li>
      </ul>
      <p class="sr-only" role="status">{{ t('Reading the suggestions…') }}</p>
    </template>
    <p v-else-if="wrongWorkspace" class="rq-care-note" role="status" data-skills-missing>
      {{ t('Switch to the workspace named in this link to review the proposal.') }}
    </p>

    <div v-else-if="skills.error && !list" class="rq-state rq-state--error" role="alert">
      <p class="rq-state-text">{{ t('Could not read the suggestions.') }} {{ skills.error }}</p>
      <button type="button" class="btn-small msk-retry" @click="skills.refresh({ force: true })">{{ t('Try again') }}</button>
    </div>

    <template v-else>
      <p v-if="skills.error && list" class="rq-care-note" role="status">{{ t('Could not refresh proposals; the displayed list may be out of date.') }}</p>
      <div v-if="notice && noticeAt === 'top'" class="rq-notice" data-skills-notice>
        <span class="rq-notice-text">{{ notice.text }}</span>
        <button v-if="notice.undo" type="button" class="rq-link rq-undo" :disabled="acting || careRunning" @click="undo">{{ t('Undo') }}</button>
      </div>
      <p v-if="careRunning" class="rq-care-note">
        {{ t('Workspace care is running and may change these files. Reject and Undo wait until it finishes.') }}
      </p>
      <p v-if="missing" class="rq-care-note" role="status" data-skills-missing>{{ missing }}</p>

      <div v-if="settled" class="rq-detail" role="region" :aria-labelledby="detailTitleId">
        <p class="rq-care-note">{{ t('This proposal was') }} {{ settled.status }}{{ t('. It is read-only.') }}</p>
        <ProposalDetail v-if="!settled.withheld" :proposal="skillProposal(settled)" :open-path="settled.open_path" :title-id="detailTitleId" :problems="settled.problems" />
        <h3 v-else :id="detailTitleId" tabindex="-1">{{ skillTitle(settled) }}</h3>
        <p v-if="settled.withheld">{{ t(WITHHELD) }}</p>
        <button v-if="!settled.withheld" type="button" class="rq-link msk-file" @click="fileViewer.open(settled.open_path)">{{ t('Open the file') }}</button>
        <button v-if="items.length" type="button" class="rq-btn" @click="recoverProposals">{{ t('Show waiting proposals') }}</button>
      </div>
      <p v-else-if="!items.length" ref="emptyEl" class="rq-state rq-state-text" tabindex="-1" data-skills-empty>
        <template v-if="incomplete">{{ t('Whether suggestions are waiting could not be confirmed because the proposals list was not fully read.') }}</template>
        <template v-else>{{ t('No proposals are waiting. New proposals appear here when Ciaobot writes them in Workspace/Proposals.') }}</template>
      </p>

      <!-- Phone: one card at a time, swiped or decided with the buttons under it. -->
      <div v-else-if="deck" class="rq-deck">
        <template v-if="selected">
          <div class="rq-deck-top">
            <p class="rq-count" data-skills-count>{{ t('{n} of {total}').replace('{n}', String(position)).replace('{total}', String(items.length)) }}</p>
            <button
              type="button"
              class="rq-link rq-skip-link"
              :disabled="items.length < 2"
              :aria-label="`${t('Skip')}: ${skillTitle(selected)}`"
              @click="skip"
            >{{ t('Skip') }}</button>
          </div>
          <ReviewDeck
            ref="deckRef"
            :item-key="selected.path"
            :title-id="detailTitleId"
            :behind="Math.min(2, items.length - 1)"
            :disabled="rejectLocked"
            dismiss-stamp="REJECT"
            @decide="op => decide(op, selected!)"
          >
            <ProposalDetail
              v-if="!selected.withheld"
              :proposal="skillProposal(selected)"
              :open-path="selected.open_path"
              :title-id="detailTitleId"
              :problems="selected.problems"
              compact
            />
            <div v-else class="msk-withheld">
              <h3 :id="detailTitleId" class="msk-withheld-title" tabindex="-1">{{ skillTitle(selected) }}</h3>
              <p class="msk-withheld-text">{{ t(WITHHELD) }}</p>
            </div>
          </ReviewDeck>
          <p class="rq-swipe-hint" aria-hidden="true">
            <span>{{ t('← swipe left to reject') }}</span><span v-if="!selected.withheld">{{ t('swipe right to approve →') }}</span>
          </p>
          <div class="rq-deck-actions">
            <button
              type="button"
              class="rq-btn"
              :disabled="rejectLocked"
              :aria-label="`${t('Reject')}: ${skillTitle(selected)}`"
              @click="fling('dismiss')"
            ><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg>{{ t('Reject') }}</button>
            <button
              type="button"
              class="rq-btn rq-btn--primary"
              :disabled="approveLocked"
              :aria-label="`${t('Approve in a chat')}: ${skillTitle(selected)}`"
              @click="fling('approve')"
            ><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>{{ t('Approve') }}</button>
          </div>
          <p v-if="!selected.withheld" class="msk-how">{{ how }}</p>
          <button v-if="!selected.withheld" type="button" class="rq-link msk-file" @click="fileViewer.open(selected.open_path)">{{ t('Open the file') }}</button>
          <div v-if="notice && noticeAt === 'deck'" class="rq-notice" data-skills-notice>
            <span class="rq-notice-text">{{ notice.text }}</span>
            <button v-if="notice.undo" type="button" class="rq-link rq-undo" :disabled="acting || careRunning" @click="undo">{{ t('Undo') }}</button>
          </div>
        </template>
        <div v-else class="rq-state">
          <button type="button" class="rq-btn" @click="recoverProposals">{{ t('Show proposals') }}</button>
        </div>
      </div>

      <!-- Desktop: the suggestions on the left, the open one in full on the right. -->
      <div v-else class="rq-queue">
        <div class="rq-list-pane">
          <div class="rq-list-head">
            <h3 id="msk-list-title" class="rq-list-title">{{ t('Suggestions') }}</h3>
            <span class="rq-count" data-skills-count>{{ selected ? t('{n} of {total}').replace('{n}', String(position)).replace('{total}', String(items.length)) : items.length }}</span>
          </div>
          <ul
            ref="listEl"
            class="rq-list"
            role="listbox"
            aria-labelledby="msk-list-title"
            @keydown="onListKeydown"
          >
            <li
              v-for="(item, n) in items"
              :id="`msk-o-${n}`"
              :key="item.path"
              class="rq-row"
              :class="{ 'rq-row--current': item === selected }"
              role="option"
              :aria-selected="item === selected"
              :tabindex="item === selected || (!selected && n === 0) ? 0 : -1"
              data-skills-row
              @click="select(item)"
            >
              <span class="rq-kind">{{ t(proposalKindWords(item.type)) }}</span>
              <span class="rq-row-title">{{ skillTitle(item) }}</span>
              <span v-if="skillRowSub(item)" class="rq-row-sub">{{ skillRowSub(item) }}</span>
            </li>
          </ul>
        </div>

        <div v-if="selected" class="rq-detail" :aria-labelledby="detailTitleId" role="region" tabindex="0">
          <div :key="selected.path" class="rq-detail-body">
            <ProposalDetail
              v-if="!selected.withheld"
              :proposal="skillProposal(selected)"
              :open-path="selected.open_path"
              :title-id="detailTitleId"
              :problems="selected.problems"
            />
            <div v-else class="msk-withheld">
              <h3 :id="detailTitleId" class="msk-withheld-title" tabindex="-1">{{ skillTitle(selected) }}</h3>
              <p class="msk-withheld-text">{{ t(WITHHELD) }}</p>
            </div>
          </div>
          <div class="rq-detail-foot">
            <div v-if="notice && noticeAt === 'detail'" class="rq-notice" data-skills-notice>
              <span class="rq-notice-text">{{ notice.text }}</span>
              <button v-if="notice.undo" type="button" class="rq-link rq-undo" :disabled="acting || careRunning" @click="undo">{{ t('Undo') }}</button>
            </div>
            <div class="rq-detail-actions">
              <button
                type="button"
                class="rq-btn rq-btn--primary"
                :disabled="approveLocked"
                :aria-label="`${t('Approve in a chat')}: ${skillTitle(selected)}`"
                aria-keyshortcuts="A"
                @click="approve(selected)"
              ><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>{{ t('Approve') }} <kbd aria-hidden="true">A</kbd></button>
              <button
                type="button"
                class="rq-btn"
                :disabled="rejectLocked"
                :aria-label="`${t('Reject')}: ${skillTitle(selected)}`"
                aria-keyshortcuts="D"
                :title="t('Mark the proposal rejected; nothing else changes')"
                @click="decide('dismiss', selected)"
              ><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg>{{ t('Reject') }} <kbd aria-hidden="true">D</kbd></button>
              <button
                type="button"
                class="rq-btn rq-btn--ghost"
                :disabled="items.length < 2"
                :aria-label="`${t('Skip')}: ${skillTitle(selected)}`"
                aria-keyshortcuts="S"
                :title="t('Leave it for later and show the next one')"
                @click="skip"
              >{{ t('Skip') }} <kbd aria-hidden="true">S</kbd></button>
              <span class="rq-hint" aria-hidden="true">{{ t('↑ ↓ move · acting moves to the next') }}</span>
            </div>
            <p v-if="!selected.withheld" class="msk-how">{{ how }}</p>
          </div>
          <button
            type="button"
            class="rq-link msk-file"
            :aria-label="`${t('Open the file')}: ${selected.path}`"
            @click="fileViewer.open(selected.open_path)"
          >{{ t('Open the file') }}</button>
        </div>
      </div>

      <p v-if="incomplete" class="msk-skipped">{{ skippedWords }}</p>
    </template>
  </section>
</template>

<script setup lang="ts">
import { t } from '../i18n'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import ProposalDetail from './ProposalDetail.vue'
import ReviewDeck from './ReviewDeck.vue'
import { isMemoryQueueRoute, isProposalPath, isWorkspaceBoundProposal, proposalScopeBlocked } from '../lib/careReport'
import { api } from '../lib/api'
import { approveProposal, decideQueueProposal, type QueueDecisionReceipt } from '../lib/proposalDecision'
import { keyBelongsElsewhere, queueKey } from '../lib/reviewQueue'
import { proposalKindWords } from '../lib/proposalReview'
import { skillProposal, skillRowSub, skillTitle, type SkillProposalItem } from '../lib/skillProposals'
import { useCareReportStore } from '../stores/careReport'
import { useFileViewerStore } from '../stores/fileViewer'
import { useProjectStore } from '../stores/projects'
import { useMemoryProposalsStore } from '../stores/skillProposals'

/**
 * Memory · Skills: the open skill-edit proposals (`Workspace/Proposals/`, type
 * `skill-edit`, status `draft` or `ready`) as a review queue, in the same
 * shape as Memory · Unsure (shared styles in `styles/review-queue.css`, the
 * phone card `ReviewDeck`, the keys in `lib/reviewQueue`).
 *
 * Desktop: the suggestions on the left, the open one in full on the right
 * (`ProposalDetail`, the same view the care page's proposal review uses).
 * Phone (a pane under 640px): one card at a time, swiped right to approve and
 * left to reject. A approves, D rejects, S skips and the arrows move, unless a
 * text field, menu or dialog has the key.
 *
 * Approve is the care page's Approve: a new chat in General with the proposal
 * pinned and the request sent after navigation; the skill changes
 * there, with them, and nothing is written from this page. Reject is the care
 * page's Reject: re-read the open proposal and send its exact snapshot to the
 * guarded decision endpoint. Undo restores the receipt's before-image. Reject
 * and Undo wait while Workspace care runs.
 */
const props = withDefaults(defineProps<{ active?: boolean }>(), { active: true })
const store = useProjectStore()
const fileViewer = useFileViewerStore()
const skills = useMemoryProposalsStore()
const care = useCareReportStore()
const route = useRoute()
const router = useRouter()

const HOW = 'Approve sends the request in a new chat. An upstream issue is filed only after you confirm. Reject only marks the proposal rejected.'
const WITHHELD = 'This proposal holds text shaped like a credential, so the app does not show it and approval is blocked. The workspace owner can open the file, remove the secret value or rewrite a false-positive example as a placeholder, then refresh the proposals list. You can also reject it.'

const mountedOnWorkspace = skills.workspace === store.activeWorkspace
let workspaceEpoch = 0
let scopeEpoch = 0
let visibilityEpoch = 0
let mounted = true
watch(() => store.activeWorkspace, () => { workspaceEpoch += 1 }, { flush: 'sync' })
watch(() => store.workspaceScopeReady, () => { scopeEpoch += 1 }, { flush: 'sync' })
watch(() => props.active, () => { visibilityEpoch += 1 }, { flush: 'sync' })
onBeforeUnmount(() => { visibilityEpoch += 1; mounted = false })
watch(() => store.activeWorkspace, ws => care.show(ws), { immediate: true })

const list = computed(() => (!scopeBlocked.value && skills.list?.workspace === store.activeWorkspace ? skills.list : null))
const listedItems = computed(() => list.value?.items ?? [])
const showSkeleton = computed(() => !scopeBlocked.value && !list.value && !skills.error)
const careRunning = computed(() => !!care.report?.running)
const incomplete = computed(() => !!list.value && (!!skills.error || (!list.value.found && list.value.folder_state !== 'missing') || !!list.value.skipped || list.value.truncated))
const skippedWords = computed(() => {
  const parts: string[] = []
  if (skills.error) parts.push(t('The latest proposal read failed.'))
  if (list.value && !list.value.found && list.value.folder_state !== 'missing') parts.push(t('The proposals folder was not read.'))
  if (list.value?.skipped) parts.push(list.value.skipped === 1
    ? t('1 proposal file was not read: a link, too large or unreadable.')
    : t('{n} proposal files were not read: a link, too large or unreadable.').replace('{n}', String(list.value.skipped)))
  if (list.value?.truncated) parts.push(t('The proposal listing was truncated.'))
  return parts.join(' ')
})

const root = ref<HTMLElement | null>(null)
const listEl = ref<HTMLElement | null>(null)
const emptyEl = ref<HTMLElement | null>(null)
const deckRef = ref<InstanceType<typeof ReviewDeck> | null>(null)
const detailTitleId = 'msk-detail-title'

// ── Layout: a card deck when the pane is phone-narrow ─────────────────────────
const DECK_MAX_WIDTH = 640
const deck = ref(false)
let resizeObserver: ResizeObserver | null = null
function measure(width: number): void {
  if (width > 0) deck.value = width < DECK_MAX_WIDTH
}

// ── Selection: by path, then by place, so acting lands on the next one ────────
const selectedPath = ref('')
const selectedPlace = ref(0)
const selected = computed<SkillProposalItem | null>(() => {
  if (scopeBlocked.value) return null
  const all = items.value
  if (!all.length) return null
  if (wantedPath.value && !all.some(i => i.path === wantedPath.value)) return null
  return all.find(i => i.path === selectedPath.value) ?? all[Math.min(selectedPlace.value, all.length - 1)]
})
const position = computed(() => (selected.value ? items.value.indexOf(selected.value) + 1 : 0))
/** The proposal a Changes Review names, or ''; only a proposal path is ever read. */
const wantedPath = computed(() => {
  const value = route.query.proposal
  return typeof value === 'string' && isProposalPath(value) ? value : ''
})
const boundLink = computed(() => isWorkspaceBoundProposal(wantedPath.value, route.query.workspace))
const scopePending = computed(() => boundLink.value && !store.workspaceScopeReady)
const wrongWorkspace = computed(() => boundLink.value && route.query.workspace !== store.activeWorkspace)
const scopeBlocked = computed(() =>
  proposalScopeBlocked(wantedPath.value, route.query.workspace, store.activeWorkspace, store.workspaceScopeReady))
watch(() => scopeBlocked.value ? '' : store.activeWorkspace, ws => skills.show(ws), { immediate: true })

function retryWorkspaceLookup(): void {
  void store.fetchWorkspaces().catch(() => {}) // The registry status drives the retry row.
}
/** Said when the named proposal is no longer waiting; cleared by a new read, a switch or an action. */
const missing = ref('')
const exact = ref<SkillProposalItem | null>(null)
const settled = computed(() => exact.value && !isOpenProposal(exact.value) ? exact.value : null)
const items = computed(() => !scopeBlocked.value && exact.value && isOpenProposal(exact.value)
  ? [exact.value, ...listedItems.value] : listedItems.value)

function isOpenProposal(item: SkillProposalItem): boolean {
  return item.status === 'draft' || item.status === 'ready'
}

async function readExact(path: string, workspace: string): Promise<SkillProposalItem | undefined> {
  if (scopeBlocked.value || workspace !== store.activeWorkspace) return undefined
  const result = await api.get<{ workspace: string; item: SkillProposalItem | null }>(
    `/api/memory/proposals?workspace=${encodeURIComponent(workspace)}&path=${encodeURIComponent(path)}`,
  )
  return result.workspace === workspace && result.item?.path === path ? result.item : undefined
}

let exactRead = 0
watch([wantedPath, listedItems, () => store.activeWorkspace, list, scopeBlocked], async ([path, all, workspace, loaded, blocked]) => {
  const read = ++exactRead
  exact.value = null
  if (!loaded || blocked || !path || all.some(item => item.path === path)) return
  try {
    const item = await readExact(path, workspace)
    if (read === exactRead && !scopeBlocked.value && path === wantedPath.value && workspace === store.activeWorkspace && item) {
      exact.value = item
      missing.value = ''
    }
  } catch {
    // Retain the list's missing or incomplete message.
  }
}, { immediate: true })
function select(item: SkillProposalItem): Promise<unknown> {
  if (scopeBlocked.value) return Promise.resolve()
  selectedPath.value = item.path
  selectedPlace.value = Math.max(0, items.value.indexOf(item))
  missing.value = ''
  return forgetProposalPath()
}
async function recoverProposals(): Promise<void> {
  await select(items.value[0]!)
  await nextTick()
  focusCurrent()
}
/** Drop the deep link once the person acts here, so the URL stops naming a stale proposal. */
function forgetProposalPath(): Promise<unknown> {
  if (wantedPath.value) {
    const query = { ...route.query }
    delete query.proposal
    delete query.workspace
    if (isMemoryQueueRoute(route)) query.section = 'skills'
    return router.replace({ query, hash: route.hash })
  }
  return Promise.resolve()
}
/**
 * A Changes Review opens this page at one exact proposal. Wait for the list,
 * then select it by path. The link stays while the list is loading and after a
 * proposal turns out to be gone, so the next read can still find it; the next
 * action clears it.
 */
watch([items, wantedPath, incomplete], ([all, path]) => {
  if (!path) {
    missing.value = ''
    return
  }
  const found = all.find(i => i.path === path)
  if (found) {
    missing.value = ''
    selectedPath.value = found.path
    selectedPlace.value = Math.max(0, all.indexOf(found))
    void nextTick(settleFocus)
    return
  }
  if (!list.value) return
  missing.value = incomplete.value
    ? t('Whether that suggestion is still waiting could not be confirmed because the proposals list was not fully read.')
    : t('That suggestion is not waiting any more: it may have been applied, rejected or deleted.')
}, { immediate: true })

const acting = ref(false)
const rejectLocked = computed(() => acting.value || careRunning.value)
const approveLocked = computed(() => acting.value || !!selected.value?.withheld)
const how = computed(() => selected.value?.type === 'automation'
  ? t('Approve opens a chat for review. New automations stay inactive drafts. Pausing or retiring an automation requires separate confirmation. Reject only marks the proposal rejected.')
  : t(HOW))

// ── Saying what happened ────────────────────────────────────────────────────
const notice = ref<{ text: string; undo: boolean } | null>(null)
const noticeAt = computed(() => (!selected.value ? 'top' : deck.value ? 'deck' : 'detail'))
const live = ref('')
const lastReject = ref<{ path: string; kind: SkillProposalItem['type']; workspace: string; receipt: QueueDecisionReceipt; title: string } | null>(null)

function say(text: string): void {
  live.value = ''
  void nextTick(() => { live.value = text })
}
function where(): string {
  const item = selected.value
  if (!item) return t('Nothing else is waiting.')
  const values: Record<string, string> = { n: String(position.value), total: String(items.value.length), title: skillTitle(item) }
  return t('Now {n} of {total}: “{title}”.').replace(/\{(n|total|title)\}/g, (_, key) => values[key])
}

async function settleFocus(): Promise<void> {
  await nextTick()
  if (!props.active) return
  const el = root.value
  if (!el) return
  const active = document.activeElement as HTMLElement | null
  const lost = !active || active === document.body || !active.isConnected
  const disabledHere = !!active && el.contains(active) && (active as HTMLButtonElement).disabled
  if (!lost && !disabledHere) return
  focusCurrent()
}
function focusCurrent(): void {
  if (!props.active) return
  const el = root.value
  if (!el) return
  const target = deck.value
    ? el.querySelector<HTMLElement>(`#${detailTitleId}`)
    : el.querySelector<HTMLElement>('[data-skills-row][aria-selected="true"]')
  ;(target ?? emptyEl.value ?? el.querySelector<HTMLElement>('#msk-title'))?.focus()
}

// ── Acting ──────────────────────────────────────────────────────────────────
function captureReviewAuthority() {
  const location = boundLink.value ? router.currentRoute.value : null
  const authority = scopeEpoch
  return (checkLocation = true) => !scopeBlocked.value && (!location ||
    (authority === scopeEpoch && (!checkLocation || location === router.currentRoute.value)))
}

async function freshOpenProposal(item: SkillProposalItem, workspace: string, linked: boolean) {
  if (skills.list?.workspace !== workspace || skills.error) return undefined
  const fresh = skills.list.items.find(entry => entry.path === item.path)
    ?? (linked ? await readExact(item.path, workspace) : undefined)
  if (!fresh || !isOpenProposal(fresh) || fresh.type !== item.type || !item.revision
      || fresh.revision !== item.revision || fresh.identity !== item.identity) return undefined
  return fresh
}

async function approve(item: SkillProposalItem): Promise<void> {
  deckRef.value?.reset()
  if (scopeBlocked.value || item.withheld || acting.value) return
  missing.value = ''
  const linked = wantedPath.value === item.path
  const keepLinkUntilDone = !!wantedPath.value
  acting.value = true
  const workspace = store.activeWorkspace
  const epoch = workspaceEpoch
  const scope = scopeEpoch
  const view = visibilityEpoch
  const authorized = captureReviewAuthority()
  const stillCurrent = () => props.active && view === visibilityEpoch
    && epoch === workspaceEpoch && authorized()
  try {
    await skills.refresh({ force: true })
    if (!stillCurrent() || skills.workspace !== workspace || skills.error) return
    const fresh = await freshOpenProposal(item, workspace, linked)
    if (!stillCurrent()) return
    if (!fresh || fresh.withheld || JSON.stringify(skillProposal(fresh)) !== JSON.stringify(skillProposal(item))) {
      say(t('The proposal changed or could not be verified; nothing was opened.'))
      return
    }
    async function navigate(id: string): Promise<boolean> {
      if (!stillCurrent()) return false
      if (keepLinkUntilDone) {
        const query = { ...route.query }
        delete query.proposal
        delete query.workspace
        if (isMemoryQueueRoute(route)) query.section = 'skills'
        const destination = router.resolve({ query, hash: route.hash }).fullPath
        await forgetProposalPath()
        if (!props.active || view !== visibilityEpoch || epoch !== workspaceEpoch
          || !authorized(false) || router.currentRoute.value.fullPath !== destination) return false
      }
      // Activate via the committed route, not switchChat's fire-and-forget
      // push: a refused navigation must leave the previous chat connected.
      const source = router.currentRoute.value
      const destination = router.resolve(`/chat/${encodeURIComponent(id)}`)
      const removeGuard = router.beforeResolve((to, from) => {
        if (to.fullPath !== destination.fullPath) return
        if (!props.active || view !== visibilityEpoch || epoch !== workspaceEpoch
          || scope !== scopeEpoch || !store.workspaceScopeReady || !authorized(false)
          || from.fullPath !== source.fullPath || router.currentRoute.value !== source) return false
      })
      try {
        if (await router.push(destination)) return false
      } finally {
        removeGuard()
      }
      const onChat = () => router.currentRoute.value.fullPath === destination.fullPath
        && store.activeWorkspace === workspace && store.workspaceScopeReady
      if (!onChat()) return false
      if (store.activeChatId !== id) await store.switchChat(id, { skipHistory: true, shouldOpen: onChat })
      return onChat()
    }
    await approveProposal(store, {
      openPath: fresh.open_path, proposal: skillProposal(fresh), title: skillTitle(fresh),
      workspace, stillCurrent, navigate,
    })
  } catch {
    if (stillCurrent()) {
      say(t('The proposal changed or could not be verified; nothing was opened.'))
    }
  } finally {
    acting.value = false
  }
}

async function reject(item: SkillProposalItem): Promise<void> {
  if (scopeBlocked.value || acting.value) return
  if (careRunning.value) {
    deckRef.value?.reset()
    say(t('Workspace care is running; try again when it finishes.'))
    return
  }
  const place = Math.max(0, items.value.indexOf(item))
  const workspace = store.activeWorkspace
  const epoch = workspaceEpoch
  const authorized = captureReviewAuthority()
  let clearingAfterWrite = false
  const stillCurrent = () => mounted && epoch === workspaceEpoch && authorized(!clearingAfterWrite)
  missing.value = ''
  const linked = wantedPath.value === item.path
  const outsideList = linked && !listedItems.value.some(entry => entry.path === item.path)
  const keepLinkUntilDone = boundLink.value || outsideList
  if (!keepLinkUntilDone) void forgetProposalPath()
  acting.value = true
  let text = ''
  let undoable = false
  try {
    await Promise.all([skills.refresh({ force: true }), care.refresh()])
    if (!stillCurrent()) return
    const fresh = await freshOpenProposal(item, workspace, linked)
    if (!stillCurrent() || skills.error || skills.workspace !== workspace ||
        care.error || care.report?.workspace !== workspace || care.report.running || !item.revision || !item.identity ||
        !fresh) {
      throw new Error(t('The proposal changed or could not be verified; nothing was written.'))
    }
    const receipt = await decideQueueProposal({ workspace, path: item.path, kind: item.type, revision: item.revision, identity: item.identity, op: 'reject' })
    if (!stillCurrent()) return
    if (keepLinkUntilDone && wantedPath.value === item.path) {
      clearingAfterWrite = true
      await forgetProposalPath()
    }
    lastReject.value = { path: item.path, kind: item.type, workspace, receipt, title: skillTitle(item) }
    text = t('Rejected “{title}”.').replace('{title}', () => skillTitle(item))
    undoable = true
  } catch (cause) {
    if (!stillCurrent()) return
    text = cause instanceof Error ? cause.message : String(cause)
  } finally {
    if (!stillCurrent()) acting.value = false
  }
  await skills.refresh({ force: true })
  acting.value = false
  if (!stillCurrent()) return
  deckRef.value?.reset()
  selectedPath.value = ''
  selectedPlace.value = place
  notice.value = { text, undo: undoable }
  say(`${text} ${where()}`)
  await settleFocus()
}

function decide(op: 'approve' | 'dismiss', item: SkillProposalItem): void {
  if (op === 'approve') void approve(item)
  else void reject(item)
}

/** The buttons and keys on the phone send the card off the way a swipe does. */
function fling(op: 'approve' | 'dismiss'): void {
  const item = selected.value
  if (!item) return
  if (op === 'dismiss' && rejectLocked.value) {
    if (careRunning.value) say(t('Workspace care is running; try again when it finishes.'))
    return
  }
  if (op === 'approve' && approveLocked.value) return
  if (deckRef.value) void deckRef.value.fling(op)
  else decide(op, item)
}

function skip(): void {
  const all = items.value
  const item = selected.value
  if (all.length < 2 || !item) return
  select(all[(all.indexOf(item) + 1) % all.length])
  say(`${t('Skipped.')} ${where()}`)
}

async function undo(): Promise<void> {
  const action = lastReject.value
  if (!action || action.workspace !== store.activeWorkspace || scopeBlocked.value || acting.value || careRunning.value) return
  acting.value = true
  const epoch = workspaceEpoch
  let problem = ''
  try {
    await decideQueueProposal({ workspace: action.workspace, path: action.path, kind: action.kind,
      revision: action.receipt.revision, identity: action.receipt.identity,
      receipt: action.receipt.receipt, previous_status: action.receipt.previous_status, op: 'undo' })
  } catch (cause) {
    problem = cause instanceof Error ? cause.message : String(cause)
  }
  if (epoch !== workspaceEpoch) { acting.value = false; return }
  await skills.refresh({ force: true })
  acting.value = false
  if (epoch !== workspaceEpoch) return
  if (problem) { notice.value = { text: problem, undo: false }; say(problem); return }
  lastReject.value = null
  selectedPath.value = action.path
  const text = t('“{title}” is back on the list.').replace('{title}', () => action.title)
  notice.value = { text, undo: false }
  say(`${text} ${where()}`)
  await nextTick()
  focusCurrent()
}

// ── Keys ────────────────────────────────────────────────────────────────────
function move(step: 1 | -1): void {
  const all = items.value
  if (!all.length) return
  const at = selected.value ? all.indexOf(selected.value) : -1
  const next = all[Math.max(0, Math.min(all.length - 1, at + step))]
  if (next && next !== selected.value) select(next)
}

function onListKeydown(event: KeyboardEvent): void {
  const key = queueKey(event)
  if (key !== 'next' && key !== 'previous') return
  event.preventDefault()
  move(key === 'next' ? 1 : -1)
  void nextTick(focusCurrent)
}

function onWindowKeydown(event: KeyboardEvent): void {
  const key = queueKey(event)
  if (scopeBlocked.value || !props.active || !key || !root.value?.isConnected || !items.value.length) return
  if (keyBelongsElsewhere(event.target, root.value)) return
  if (fileViewer.isOpen || document.querySelector('[data-dismissable-layer], [aria-modal="true"]')) return
  const item = selected.value
  if (!item) return
  if (key === 'next' || key === 'previous') {
    if (!deck.value || !(event.target instanceof Node) || !root.value.contains(event.target)) return
    event.preventDefault()
    move(key === 'next' ? 1 : -1)
    say(where())
    return
  }
  event.preventDefault()
  if (key === 'skip') { skip(); return }
  if (key === 'approve') {
    if (item.withheld) { say(t(WITHHELD)); return }
    fling('approve')
    return
  }
  fling('dismiss')
}

// ── Lifecycle ───────────────────────────────────────────────────────────────
let releaseCare: () => void = () => {}
onMounted(() => {
  releaseCare = care.attach()
  if (mountedOnWorkspace && !scopeBlocked.value) void skills.refresh()
  window.addEventListener('keydown', onWindowKeydown)
  if (root.value) {
    measure(root.value.clientWidth)
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(entries => measure(entries[0]?.contentRect.width ?? 0))
      resizeObserver.observe(root.value)
    }
  }
})
onBeforeUnmount(() => {
  workspaceEpoch += 1
  releaseCare()
  window.removeEventListener('keydown', onWindowKeydown)
  resizeObserver?.disconnect()
})
watch(() => store.activeWorkspace, () => {
  selectedPath.value = ''
  selectedPlace.value = 0
  missing.value = ''
  notice.value = null
  lastReject.value = null
})
// A deliberate switch owns only the link that was open when it happened.
let pendingSwitch: { workspace: string; location: typeof router.currentRoute.value } | undefined
watch(() => store.lastWorkspaceSwitch, change => {
  pendingSwitch = change && wantedPath.value && route.query.workspace !== change.workspace
    ? { workspace: change.workspace, location: router.currentRoute.value } : undefined
  settleWorkspaceSwitch()
}, { flush: 'sync' })
watch([() => store.workspaceScopeReady, () => store.activeWorkspace, router.currentRoute], settleWorkspaceSwitch)

function settleWorkspaceSwitch(): void {
  if (!pendingSwitch) return
  if (pendingSwitch.location !== router.currentRoute.value || pendingSwitch.workspace !== store.activeWorkspace) {
    pendingSwitch = undefined
  } else if (store.workspaceScopeReady) {
    pendingSwitch = undefined
    void forgetProposalPath()
  }
}
</script>

<style scoped>
#msk-title:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: var(--radius-xs); }
.msk-how { margin: 0; color: var(--fg3); font-size: var(--text-sm); line-height: 1.45; max-width: 68ch; }
.msk-file { align-self: flex-start; }
.msk-skipped { margin: 0; color: var(--fg3); font-size: var(--text-sm); }
.msk-withheld { display: flex; flex-direction: column; gap: var(--space-3); }
.msk-withheld-title {
  margin: 0;
  color: var(--fg);
  font-family: var(--font-mono);
  font-size: var(--text-lg);
  font-weight: 700;
  overflow-wrap: anywhere;
}
.msk-withheld-title:focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; border-radius: var(--radius-xs); }
.msk-withheld-text { margin: 0; color: var(--fg2); line-height: 1.5; max-width: 62ch; }
</style>
