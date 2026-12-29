<template>
  <div ref="root" class="msk" tabindex="-1" :aria-busy="showSkeleton || (scopePending && store.workspaceRegistryStatus === 'loading')">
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
      <p v-if="careRunning && items.length" class="rq-care-note">
        {{ t('Workspace care is running and may change these files. Reject and Undo wait until it finishes.') }}
      </p>
      <p v-if="missing" class="rq-care-note" role="status" data-skills-missing>{{ missing }}</p>

      <div v-if="settled" class="mq-detail" role="region" :aria-labelledby="detailTitleId">
        <p class="rq-care-note">{{ t('This proposal was') }} {{ settled.status }}{{ t('. It is read-only.') }}</p>
        <ProposalDetail v-if="!settled.withheld" :proposal="skillProposal(settled)" :open-path="settled.open_path" :title-id="detailTitleId" :problems="settled.problems" />
        <h3 v-else :id="detailTitleId" tabindex="-1">{{ skillTitle(settled) }}</h3>
        <p v-if="settled.withheld">{{ t(WITHHELD) }}</p>
        <button v-if="!settled.withheld" type="button" class="rq-link msk-file" @click="fileViewer.open(settled.open_path)">{{ t('Open the file') }}</button>
        <button v-if="items.length" type="button" class="rq-btn" @click="recoverProposals">{{ t('Show waiting proposals') }}</button>
      </div>
      <template v-else>
        <article v-for="(item, n) in items" :key="item.path">
          <button
            :id="`msk-o-${n}`"
            type="button"
            class="rq-row"
            :aria-expanded="isExpanded(item)"
            :aria-controls="isExpanded(item) ? `msk-detail-${n}` : undefined"
            data-skills-row
            @click="toggle(item)"
            @keydown="onListKeydown($event, item)"
          >
            <span class="rq-kind">{{ t('Proposal') }}</span>
            <span>
              <span class="rq-row-title">{{ skillTitle(item) }}</span>
              <span v-if="skillRowSub(item)" class="rq-row-sub">{{ skillRowSub(item) }}</span>
            </span>
            <AppIcon name="chevron" :size="16" />
          </button>
          <div
            v-if="isExpanded(item)"
            :id="`msk-detail-${n}`"
            class="mq-detail"
            role="region"
            :aria-labelledby="detailTitleId"
            tabindex="0"
          >
            <div :key="item.path" class="rq-detail-body">
              <ProposalDetail
                v-if="!item.withheld"
                :proposal="skillProposal(item)"
                :open-path="item.open_path"
                :title-id="detailTitleId"
                :problems="item.problems"
              />
              <div v-else class="msk-withheld">
                <h3 :id="detailTitleId" class="msk-withheld-title" tabindex="-1">{{ skillTitle(item) }}</h3>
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
                  :aria-label="`${approveLabel}: ${skillTitle(item)}`"
                  aria-keyshortcuts="A"
                  @click="approve(item)"
                ><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>{{ approveLabel }} <kbd aria-hidden="true">A</kbd></button>
                <button
                  type="button"
                  class="rq-btn"
                  :disabled="rejectLocked"
                  :aria-label="`${t('Reject')}: ${skillTitle(item)}`"
                  aria-keyshortcuts="D"
                  :title="t('Mark the proposal rejected; nothing else changes')"
                  @click="decide('dismiss', item)"
                ><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg>{{ t('Reject') }} <kbd aria-hidden="true">D</kbd></button>
                <button
                  type="button"
                  class="rq-btn rq-btn--ghost"
                  :aria-label="`${t('Skip')}: ${skillTitle(item)}`"
                  aria-keyshortcuts="S"
                  :title="t('Leave it for later and show the next one')"
                  @click="skip"
                >{{ t('Skip') }} <kbd aria-hidden="true">S</kbd></button>
                <span class="rq-hint" aria-hidden="true">{{ t('↑ ↓ move · acting moves to the next') }}</span>
              </div>
              <p v-if="!item.withheld" class="msk-how">{{ how }}</p>
            </div>
            <button
              type="button"
              class="rq-link msk-file"
              :aria-label="`${t('Open the file')}: ${item.path}`"
              @click="fileViewer.open(item.open_path)"
            >{{ t('Open the file') }}</button>
          </div>
        </article>
      </template>

      <p v-if="incomplete" class="msk-skipped">{{ skippedWords }}</p>
    </template>
  </div>
</template>

<script setup lang="ts">
import { t } from '../i18n'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import AppIcon from './AppIcon.vue'
import ProposalDetail from './ProposalDetail.vue'
import { isMemoryQueueRoute, isProposalPath, isWorkspaceBoundProposal, proposalScopeBlocked } from '../lib/careReport'
import { api } from '../lib/api'
import { approveProposal, decideQueueProposal, type QueueDecisionReceipt } from '../lib/proposalDecision'
import { keyBelongsElsewhere, queueKey } from '../lib/reviewQueue'
import { skillProposal, skillRowSub, skillTitle, type SkillProposalItem } from '../lib/skillProposals'
import { useCareReportStore } from '../stores/careReport'
import { useFileViewerStore } from '../stores/fileViewer'
import { useProjectStore } from '../stores/projects'
import { useMemoryProposalsStore } from '../stores/skillProposals'

/**
 * Memory · Queue · Proposals: the open proposals
 * (`Workspace/Proposals/`, status `draft` or `ready`) as
 * inline expandable rows inside the unified Memory Queue. The parent provides
 * the queue wrapper and row styles and owns which source may keep a row open;
 * this source emits `activate` when a row opens and `collapse` when it closes.
 *
 * Approve is the care page's Approve: a new chat in General with the proposal
 * pinned and the request sent after navigation; the skill changes
 * there, with them, and nothing is written from this page. Reject is the care
 * page's Reject: re-read the open proposal and send its exact snapshot to the
 * guarded decision endpoint. Undo restores the receipt's before-image. Reject
 * and Undo wait while Workspace care runs.
 */
const props = withDefaults(defineProps<{ active?: boolean }>(), { active: true })
const emit = defineEmits<{
  (e: 'activate'): void
  (e: 'collapse'): void
  (e: 'summary', summary: { count: number; ready: boolean; partial: boolean }): void
  (e: 'advance'): void
}>()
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
const collapsed = ref(false)
watch(() => store.activeWorkspace, () => { workspaceEpoch += 1 }, { flush: 'sync' })
watch(() => store.workspaceScopeReady, () => { scopeEpoch += 1 }, { flush: 'sync' })
watch(() => props.active, active => {
  visibilityEpoch += 1
  if (active) collapsed.value = false
}, { flush: 'sync' })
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
const detailTitleId = 'msk-detail-title'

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

const summaryReady = computed(() => !scopePending.value && !showSkeleton.value)
const summaryPartial = computed(() => incomplete.value || !!skills.error || wrongWorkspace.value)
const summary = computed(() => ({ count: items.value.length, ready: summaryReady.value, partial: summaryPartial.value }))
let lastSummary = ''
watch(summary, value => {
  const key = `${value.count}|${value.ready}|${value.partial}`
  if (key === lastSummary) return
  lastSummary = key
  emit('summary', value)
}, { immediate: true })

function isOpenProposal(item: SkillProposalItem): boolean {
  return item.status === 'draft' || item.status === 'ready'
}

function isExpanded(item: SkillProposalItem): boolean {
  return props.active && !collapsed.value && item === selected.value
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
  collapsed.value = false
  missing.value = ''
  // The link is the only way to retain a selection beyond the listing cap.
  if (exact.value?.path === item.path) return Promise.resolve()
  return forgetProposalPath()
}
function open(item: SkillProposalItem): Promise<unknown> {
  if (scopeBlocked.value) return Promise.resolve()
  const done = select(item)
  emit('activate')
  return done
}
function toggle(item: SkillProposalItem): void {
  if (scopeBlocked.value) return
  if (isExpanded(item)) {
    collapsed.value = true
    emit('collapse')
    return
  }
  void open(item)
}
function first(): boolean {
  if (scopeBlocked.value) return false
  const item = items.value[0]
  if (!item) return false
  void open(item)
  return true
}
defineExpose({ first })
async function recoverProposals(): Promise<void> {
  await open(items.value[0]!)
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
    const changed = selectedPath.value !== found.path
    selectedPath.value = found.path
    selectedPlace.value = Math.max(0, all.indexOf(found))
    collapsed.value = false
    if (changed && !props.active) emit('activate')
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
const preference = computed(() => selected.value?.type === 'interaction-preference')
const approveLabel = computed(() => preference.value ? t('Review in a chat') : t('Approve in a chat'))
const how = computed(() => {
  if (preference.value) return t('Review the wording and when it applies in a chat. Nothing is saved to memory until you confirm there.')
  if (selected.value?.type === 'automation') return t('Approve opens a chat for review. New automations stay inactive drafts. Pausing or retiring an automation requires separate confirmation. Reject only marks the proposal rejected.')
  return t(HOW)
})

// ── Saying what happened ────────────────────────────────────────────────────
const notice = ref<{ text: string; undo: boolean } | null>(null)
const noticeAt = computed(() => (selected.value && props.active && !collapsed.value ? 'detail' : 'top'))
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
  const target = el.querySelector<HTMLElement>('[data-skills-row][aria-expanded="true"]')
    ?? el.querySelector<HTMLElement>('[data-skills-row]')
  ;(target ?? el).focus()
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

function act(op: 'approve' | 'dismiss'): void {
  const item = selected.value
  if (!item) return
  if (op === 'dismiss' && rejectLocked.value) {
    if (careRunning.value) say(t('Workspace care is running; try again when it finishes.'))
    return
  }
  if (op === 'approve' && approveLocked.value) return
  decide(op, item)
}

function skip(): void {
  const all = items.value
  const item = selected.value
  if (!item) return
  const at = all.indexOf(item)
  if (at < 0) return
  if (at >= all.length - 1) {
    emit('advance')
    return
  }
  select(all[at + 1])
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
  collapsed.value = false
  const text = t('“{title}” is back on the list.').replace('{title}', () => action.title)
  notice.value = { text, undo: false }
  say(`${text} ${where()}`)
  await nextTick()
  focusCurrent()
}

// ── Keys ────────────────────────────────────────────────────────────────────
function move(step: 1 | -1, from = selected.value): void {
  const all = items.value
  if (!all.length) return
  const at = from ? all.indexOf(from) : -1
  const next = all[Math.max(0, Math.min(all.length - 1, at + step))]
  if (next && next !== selected.value) select(next)
}

function onListKeydown(event: KeyboardEvent, item: SkillProposalItem): void {
  if (!props.active) return
  const key = queueKey(event)
  if (key !== 'next' && key !== 'previous') {
    // A review shortcut must never act on a different row behind focus.
    if (key && !isExpanded(item)) event.preventDefault()
    return
  }
  event.preventDefault()
  move(key === 'next' ? 1 : -1, item)
  void nextTick(focusCurrent)
}

function onWindowKeydown(event: KeyboardEvent): void {
  const key = queueKey(event)
  if (scopeBlocked.value || !props.active || !key || !root.value?.isConnected || !items.value.length) return
  if (keyBelongsElsewhere(event.target, root.value)) return
  // Another panel mounted in this host owns its own keys.
  if (event.target instanceof Element && !root.value.contains(event.target)
      && event.target.closest('.mu, .msk, .managed-queue, .managed-unified')) return
  if (fileViewer.isOpen || document.querySelector('[data-dismissable-layer], [aria-modal="true"]')) return
  const item = selected.value
  if (!item) return
  if (key === 'next' || key === 'previous') return
  event.preventDefault()
  if (key === 'skip') {
    const before = item.path
    skip()
    if (selected.value?.path !== before) void nextTick(focusCurrent)
    return
  }
  if (key === 'approve') {
    if (item.withheld) { say(t(WITHHELD)); return }
    act('approve')
    return
  }
  act('dismiss')
}

// ── Lifecycle ───────────────────────────────────────────────────────────────
let releaseCare: () => void = () => {}
onMounted(() => {
  releaseCare = care.attach()
  if (mountedOnWorkspace && !scopeBlocked.value) void skills.refresh()
  window.addEventListener('keydown', onWindowKeydown)
})
onBeforeUnmount(() => {
  workspaceEpoch += 1
  releaseCare()
  window.removeEventListener('keydown', onWindowKeydown)
})
watch(() => store.activeWorkspace, () => {
  selectedPath.value = ''
  selectedPlace.value = 0
  collapsed.value = false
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
.msk:focus { outline: none; }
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
