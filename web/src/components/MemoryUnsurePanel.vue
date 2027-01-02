<template>
  <div ref="root" class="mu" tabindex="-1" :aria-busy="showSkeleton">
    <!-- Every change is said here once: what was done and what is showing now. -->
    <p class="sr-only" role="status" aria-live="polite" aria-atomic="true" data-unsure-live>{{ live }}</p>

    <!-- First read: placeholder rows, so the queue arrives in place. -->
    <template v-if="showSkeleton">
      <ul class="rq-skeleton" aria-hidden="true">
        <li v-for="n in 3" :key="n" class="rq-skeleton-row">
          <span class="rq-skeleton-bar rq-skeleton-bar--title"></span>
          <span class="rq-skeleton-bar rq-skeleton-bar--sub"></span>
        </li>
      </ul>
      <p class="sr-only" role="status">{{ t('Reading the list…') }}</p>
    </template>

    <div v-else-if="unsure.error && !list" class="rq-state rq-state--error" role="alert">
      <p class="rq-state-text">{{ t('Could not read the list.') }} {{ unsure.error }}</p>
      <button type="button" class="btn-small mu-retry" @click="unsure.refresh()">{{ t('Try again') }}</button>
    </div>

    <template v-else>
      <p v-if="unsure.error && list && !followDiscussion" class="rq-care-note" role="status">{{ t('Could not refresh the list; the displayed items may be out of date.') }}</p>
      <p v-if="questionsError" class="rq-care-note" role="status">
        {{ t('Could not refresh Queue questions.') }} <button type="button" class="rq-link" @click="refreshQuestions()">{{ t('Try again') }}</button>
      </p>
      <p v-if="questionLinkError" class="rq-care-note" role="status">{{ questionLinkError }}</p>
      <p v-if="followDiscussion && !selected" class="rq-care-note" role="status">
        <template v-if="discussionWorkspaceMismatch">
          {{ discussionWorkspaceAvailable ? t('The original finding belongs to another workspace.') : t('The discussion’s workspace is unavailable.') }}
          <button v-if="discussionWorkspaceAvailable && discussionWorkspace" type="button" class="rq-link" @click="openDiscussionWorkspace">{{ t('Switch to') }} {{ workspaceLabel(discussionWorkspace) }}</button>
        </template>
        <template v-else-if="checkingDiscussion">{{ t('Checking the original finding…') }}</template>
        <template v-else-if="unsure.error">
          {{ t('Could not check the original finding.') }}
          <button type="button" class="rq-link" @click="unsure.refresh()">{{ t('Try again') }}</button>
        </template>
        <template v-else>{{ t('Original finding no longer linked.') }}</template>
        <button v-if="!checkingDiscussion && items.length" type="button" class="rq-link" @click="browseOtherFindings">{{ t('Browse other findings') }}</button>
      </p>
      <p v-if="bindingState === 'error'" class="rq-care-note" role="status">
        {{ t('Could not check whether this finding is waiting for an answer.') }}
        <button type="button" class="rq-link" @click="verifySelectedBinding()">{{ t('Try again') }}</button>
      </p>
      <!-- What the last action did, with its Undo, sits where the eye already is:
           over the open item's buttons, under the card, or here once nothing is left. -->
      <div v-if="notice && noticeAt === 'top'" class="rq-notice" data-unsure-notice>
        <span class="rq-notice-text">{{ notice.text }}</span>
        <button
          v-if="notice.undo"
          type="button"
          class="rq-link rq-undo"
          :disabled="undoing || careRunning"
          @click="undo"
        >{{ t('Undo') }}</button>
      </div>
      <p v-if="careRunning" class="rq-care-note">
        {{ t('Workspace care is running and may change this list. Approve, Dismiss and Undo wait until it finishes.') }}
      </p>

      <button v-if="nextQuestionsAfter" type="button" class="rq-btn mu-more-questions" :disabled="loadingQuestions" @click="refreshQuestions(nextQuestionsAfter)">
        {{ loadingQuestions ? t('Loading questions…') : t('Load more questions') }}
      </button>
      <article v-for="row in displayRows" :key="row.key">
        <button
          :id="row.optionId"
          type="button"
          class="rq-row"
          :class="{ 'rq-row--busy': !!row.item && unsure.busy.has(row.item.id) }"
          :aria-expanded="isExpanded(row)"
          :aria-controls="isExpanded(row) ? row.detailId : undefined"
          data-unsure-row
          @click="toggle(row)"
          @keydown="onRowKeydown($event, row)"
        >
          <span class="rq-kind" :class="{ 'mu-kind--chat': row.chat }">{{ row.kind }}</span>
          <span>
            <span class="rq-row-title">{{ row.title }}</span>
            <span class="rq-row-sub">{{ row.sub }}</span>
          </span>
          <AppIcon name="chevron" :size="16" />
        </button>
        <div
          v-if="isExpanded(row)"
          :id="row.detailId"
          class="mq-detail"
          role="region"
          :aria-labelledby="detailTitleId"
          tabindex="0"
        >
          <div :key="row.item ? row.item.id : row.question?.id" class="rq-detail-body">
            <MemoryQueueQuestion
              v-if="row.question"
              :key="questionDraftKey(row.question)"
              :title-id="detailTitleId"
              v-bind="questionCard(row.question)"
              @open-source="openQuestionSource"
            />
            <MemoryUnsureDetail
              v-else-if="row.item"
              :item="row.item"
              :list-path="listPath"
              :title-id="detailTitleId"
              @recording="recordingContext = $event"
              :context="commentDrafts[row.item.id] ?? ''"
              @update:context="commentDrafts[row.item.id] = $event"
            />
          </div>
          <div class="rq-detail-foot">
            <div v-if="notice && noticeAt === 'detail'" class="rq-notice" data-unsure-notice>
              <span class="rq-notice-text">{{ notice.text }}</span>
              <button
                v-if="notice.undo"
                type="button"
                class="rq-link rq-undo"
                :disabled="undoing || careRunning"
                @click="undo"
              >{{ t('Undo') }}</button>
            </div>
            <div v-if="row.question" class="rq-detail-actions">
              <button type="button" class="rq-btn rq-btn--ghost" @click="skip">{{ t('Skip') }}</button>
            </div>
            <div v-else-if="row.item" class="rq-detail-actions">
              <button
                type="button"
                class="rq-btn rq-btn--primary"
                :disabled="approveLocked(row.item)"
                :aria-label="approveLabel(row.item)"
                aria-keyshortcuts="A"
                @click="approve(row.item)"
              ><svg v-if="!isDiscussionOnly(row.item)" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>{{ primaryAction(row.item) }} <kbd aria-hidden="true">A</kbd></button>
              <button
                type="button"
                class="rq-btn"
                :disabled="locked(row.item)"
                :aria-label="`${t('Dismiss')}: ${row.item.title}`"
                aria-keyshortcuts="D"
                :title="t('Remove this line from the list')"
                @click="decide('dismiss', row.item)"
              ><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg>{{ t('Dismiss') }} <kbd aria-hidden="true">D</kbd></button>
              <button
                type="button"
                class="rq-btn rq-btn--ghost"
                :aria-label="`${t('Skip')}: ${row.item.title}`"
                aria-keyshortcuts="S"
                :title="t('Leave it for later and show the next one')"
                @click="skip"
              >{{ t('Skip') }} <kbd aria-hidden="true">S</kbd></button>
              <span class="rq-hint" aria-hidden="true">{{ t('↑ ↓ move · acting moves to the next') }}</span>
            </div>
          </div>
          <button
            v-if="row.item && !row.question && !isDiscussionOnly(row.item)"
            type="button"
            class="rq-link mu-discuss"
            :aria-label="`${t('Discuss')}: ${row.item.title}`"
            :title="t('Open a new chat about this item')"
            @click="discussItem(row.item)"
          >{{ t('Discuss it with Ciaobot') }}</button>
        </div>
      </article>
    </template>

    <slot />

    <section class="mu-history" :aria-label="t('Previously checked')">
      <template v-if="approvedRows.length">
        <button id="mu-approved-title" type="button" class="mu-group-title" :aria-expanded="historyOpen" @click="toggleHistory">
          <AppIcon name="chevron" :size="16" />
          {{ t('Previously checked') }} <span class="mu-group-count">{{ approvedRows.length }}</span>
        </button>
        <template v-if="historyOpen">
          <article v-for="row in approvedRows" :key="row.key" class="mu-row--approved">
            <button
              :id="row.optionId"
              type="button"
              class="rq-row mu-row--approved"
              :class="{ 'rq-row--busy': !!row.item && unsure.busy.has(row.item.id) }"
              :aria-expanded="isExpanded(row)"
              :aria-controls="isExpanded(row) ? row.detailId : undefined"
              data-unsure-row
              @click="toggle(row)"
              @keydown="onRowKeydown($event, row)"
            >
              <span class="rq-kind" :class="{ 'mu-kind--chat': row.chat }">{{ row.kind }}</span>
              <span>
                <span class="rq-row-title">{{ row.title }}</span>
                <span class="rq-row-sub">{{ row.sub }}</span>
              </span>
              <AppIcon name="chevron" :size="16" />
            </button>
            <div
              v-if="isExpanded(row)"
              :id="row.detailId"
              class="mq-detail"
              role="region"
              :aria-labelledby="detailTitleId"
              tabindex="0"
            >
              <div :key="row.item!.id" class="rq-detail-body">
                <MemoryUnsureDetail :item="row.item!" :list-path="listPath" :title-id="detailTitleId" compact />
              </div>
              <div class="rq-detail-foot">
                <div v-if="notice && noticeAt === 'detail'" class="rq-notice" data-unsure-notice>
                  <span class="rq-notice-text">{{ notice.text }}</span>
                  <button
                    v-if="notice.undo"
                    type="button"
                    class="rq-link rq-undo"
                    :disabled="undoing || careRunning"
                    @click="undo"
                  >{{ t('Undo') }}</button>
                </div>
                <div class="rq-detail-actions">
                  <p class="mu-approved-text">
                    {{ isDiscussionOnly(row.item!) ? t('Previously checked. Workspace Care skips this finding because it has no supported change to apply.') : t('Approved: saved by the next Workspace care run.') }}
                  </p>
                  <button
                    v-if="!effectOf(row.item!).chat && approved.every(appliesUnattended)"
                    type="button"
                    class="rq-btn"
                    :disabled="care.starting || careRunning"
                    :aria-label="t('Apply now: run care to save {title}').split('{title}').join(row.item!.title)"
                    @click="applyNow"
                  >{{ careRunning ? t('Care is running') : care.starting ? t('Starting…') : t('Apply now') }}</button>
                  <button
                    v-if="!row.item!.malformed"
                    type="button"
                    class="rq-btn"
                    :disabled="locked(row.item!)"
                    :aria-label="`${t('Undo approval')}: ${row.item!.title}`"
                    @click="unapprove(row.item!)"
                  >{{ t('Undo approval') }}</button>
                </div>
              </div>
            </div>
          </article>
        </template>
      </template>
      <div class="rq-actions">
        <button type="button" class="rq-link" :disabled="!list?.found" :title="list ? `${t('Open')} ${list.path}` : t('Open Unsure.md')" @click="openList">{{ t('Open Unsure.md') }}</button>
        <span aria-hidden="true">·</span>
        <button type="button" class="rq-link" :disabled="!items.length" :title="t('Start a chat about the whole list')" @click="discussAll">{{ t('Go through it with Ciaobot') }}</button>
      </div>
    </section>
  </div>
</template>

<script setup lang="ts">
import { reviewGap, unfold } from './workflowMotion'
import { t } from '../i18n'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useProjectStore } from '../stores/projects'
import { useFileViewerStore } from '../stores/fileViewer'
import { useUnsureStore } from '../stores/unsure'
import { useCareReportStore } from '../stores/careReport'
import { useMemoryQueueQuestions, type QueueQuestion } from '../composables/useMemoryQueueQuestions'
import { sendDiscussionRequest, startFileDiscussion } from '../lib/fileDiscussion'
import AppIcon from './AppIcon.vue'
import MemoryQueueQuestion, { type QuestionDraft } from './MemoryQueueQuestion.vue'
import MemoryUnsureDetail from './MemoryUnsureDetail.vue'
import {
  appliesUnattended, approveEffect, discussSeed, isDiscussionOnly, unsureHeading, unsureSources, vaultFile,
  type UnsureItem,
} from '../lib/unsureList'
import { keyBelongsElsewhere, queueKey } from '../lib/reviewQueue'
import { workspaceLabel } from '../lib/workspaceLabel'

/**
 * Memory · Queue · Unsure: the waiting findings of `Workspace/Unsure.md`
 * (and all Queue questions, standalone or bound to a finding) as inline
 * expandable rows inside the unified Memory Queue. The parent provides the
 * queue wrapper and row styles and owns which source may keep a row open;
 * this source emits `activate` when a row opens and `collapse` when it closes.
 * Approve ticks the line (the next care run saves it; a category, repository
 * or rule item opens a chat instead), Dismiss removes it, Skip shows the next
 * without writing. Acting moves to the next item. A approves, D dismisses, S
 * skips and the arrows move, unless another source is active, a text field,
 * menu or dialog has the key, or focus is in a slotted source. The last action
 * can be undone: an approval is unticked, a dismissal puts the exact line
 * back. Every write goes through `/api/memory/unsure`, which names the line
 * by a hash of its text, so a stale page changes nothing.
 */
type Row = {
  key: string
  optionId: string
  detailId: string
  kind: string
  title: string
  sub: string
  item: UnsureItem | null
  question: QueueQuestion | null
  approved: boolean
  chat: boolean
}

const props = withDefaults(defineProps<{
  active?: boolean
  questionId?: string
  discussionChatId?: string
  discussionWorkspace?: string
}>(), { active: true })
const emit = defineEmits<{
  (e: 'activate'): void
  (e: 'collapse'): void
  (e: 'history'): void
  (e: 'summary', summary: { count: number; ready: boolean; partial: boolean }): void
  (e: 'advance'): void
}>()
const store = useProjectStore()
const fileViewer = useFileViewerStore()
const unsure = useUnsureStore()
const care = useCareReportStore()
const {
  questions, error: questionsError, linkError: questionLinkError, nextAfter: nextQuestionsAfter,
  loading: loadingQuestions, loaded: questionsLoaded, refresh: refreshQuestions,
  checkItem: checkQuestionItem, answer: answerQuestion,
} = useMemoryQueueQuestions(() => store.activeWorkspace, () => props.questionId)
const standaloneQuestions = computed(() => questions.value.filter(question => !question.item_id || question.binding_current === false))
const questionsByItem = computed(() => new Map(questions.value.flatMap(question =>
  question.item_id && question.binding_current !== false ? [[question.item_id, question] as const] : [],
)))

function questionStatus(question: QueueQuestion) {
  if (question.answer) return t('Answered')
  return question.binding_current === false ? t('Finding changed') : t('Needs an answer')
}

const drafts = new Map<string, QuestionDraft>()
function questionDraftKey(question: QueueQuestion) {
  return `${store.activeWorkspace}|${question.id}|${question.revision}`
}

function questionCard(question: QueueQuestion) {
  return {
    drafts, draftKey: questionDraftKey(question),
    question: question.question,
    choices: question.choices,
    sources: question.sources.filter(source => listPath.value && vaultFile(listPath.value, source.path)),
    sourceChanged: question.binding_current === false,
    answer: question.answer ? { choiceId: question.answer.choice, comment: question.answer.comment } : undefined,
    submit: async (response: { choiceId: string; comment: string }) => {
      const workspace = store.activeWorkspace
      // Pin the implicit first row before an answer moves it out of the
      // actionable list. A later explicit selection still takes precedence.
      if (!selectedRow.value?.item) selectedQuestionId.value = question.id
      await answerQuestion(question, response)
      if (workspace === store.activeWorkspace && props.active && !collapsed.value && selectedQuestionId.value === question.id) emit('history')
    },
    discuss: () => discussAnswer(question),
  }
}

async function discussAnswer(question: QueueQuestion) {
  const workspace = store.activeWorkspace
  const project = store.generalProject(workspace)
  if (!store.workspaceScopeReady || !project || !questions.value.some(row => row.id === question.id && row.answer)) {
    throw new Error(t('This answer is no longer available in the current workspace.'))
  }
  const stillCurrent = () => props.active && root.value?.isConnected === true && store.activeWorkspace === workspace
    && store.workspaceScopeReady && questions.value.some(row => row.id === question.id && row.answer)
  const chat = await store.createChat(project.project_id, 'Discuss a Memory Queue answer', undefined, undefined,
    { deferOpen: true, shouldOpen: stillCurrent })
  const seed = `Read Memory Queue question ${question.id} and my recorded answer with memory {action:'get_question', question_id:'${question.id}'}. Tell me what you recommend and, if memory should change, show the exact proposed change and where it would go. Do not save anything until I explicitly approve it in Ciaobot.`
  await sendDiscussionRequest(store, chat, workspace, seed, { stillCurrent })
}

function openQuestionSource(path: string) {
  const source = listPath.value && vaultFile(listPath.value, path)
  if (source) void fileViewer.open(source)
}

const mountedOnWorkspace = unsure.workspace === store.activeWorkspace
watch(() => store.activeWorkspace, ws => { unsure.show(ws); care.show(ws) }, { immediate: true })

const list = computed(() => (unsure.list && unsure.list.workspace === store.activeWorkspace ? unsure.list : null))
const listPath = computed(() => list.value?.path ?? '')
const items = computed(() => list.value?.items ?? [])
const waiting = computed(() => items.value.filter(i => !i.checked))
const approved = computed(() => items.value.filter(i => i.checked))
const historyOpen = ref(false)
const showSkeleton = computed(() => !list.value && !unsure.error)
const careRunning = computed(() => !!care.report?.running)

const root = ref<HTMLElement | null>(null)
const detailTitleId = 'mu-detail-title'

// ── Selection and expansion ────────────────────────────────────────────────
// The open row is the selected one while this source owns expansion. Kept by
// id (two identical lines have different ones), then by line text (a put-back
// line's id is not known until the list answers), then by place, so the
// selection survives a re-read and acting lands on the item that took its place.
const selectedId = ref('')
const selectedRaw = ref('')
const selectedQuestionId = ref('')
const selectedPlace = ref(0)
const collapsed = ref(false)
const followDiscussion = ref(false)
const discussionReadPending = ref(false)
const discussionWorkspaceMismatch = computed(() => props.discussionWorkspace !== store.activeWorkspace)
const discussionWorkspaceAvailable = computed(() => store.workspaceRegistryStatus === 'ready'
  && store.workspaceOptions.some(workspace => workspace.name === props.discussionWorkspace))
const checkingDiscussion = computed(() => !discussionWorkspaceMismatch.value && (discussionReadPending.value || unsure.loading))

async function openDiscussionWorkspace(): Promise<void> {
  const { discussionWorkspace, discussionChatId } = props
  if (!discussionWorkspace || !discussionWorkspaceAvailable.value) return
  await store.switchWorkspace(discussionWorkspace, {
    transition: false,
    isCurrent: () => props.active && followDiscussion.value && props.discussionWorkspace === discussionWorkspace
      && props.discussionChatId === discussionChatId,
  })
}

watch(() => [props.active, props.discussionChatId, props.discussionWorkspace, store.activeWorkspace] as const, async ([active, chatId], _, onCleanup) => {
  followDiscussion.value = Boolean(active && chatId)
  discussionReadPending.value = followDiscussion.value && !discussionWorkspaceMismatch.value
  if (!discussionReadPending.value) return
  let current = true
  onCleanup(() => { current = false })
  await unsure.refresh()
  if (current) discussionReadPending.value = false
}, { immediate: true })

function rowSub(item: UnsureItem): string {
  const chats = unsureSources(item).filter(s => s.kind === 'chat').length
  const source = chats === 1 ? t('from 1 chat') : chats ? t('from {n} chats').replace('{n}', String(chats)) : ''
  return [item.destination?.split('/').pop(), source].filter(Boolean).join(' · ')
}
function effectOf(item: UnsureItem) {
  return approveEffect(item)
}

function standaloneRow(question: QueueQuestion): Row {
  return {
    key: `question:${question.id}`,
    optionId: `mu-o-q-${question.id}`,
    detailId: `mu-detail-q-${question.id}`,
    kind: t('Question'),
    title: question.question,
    sub: questionStatus(question),
    item: null,
    question,
    approved: false,
    chat: false,
  }
}
const openStandaloneRows = computed<Row[]>(() => standaloneQuestions.value.filter(question => question.status === 'open').map(standaloneRow))
const answeredStandaloneRows = computed<Row[]>(() => standaloneQuestions.value.filter(question => question.status !== 'open').map(standaloneRow))
const standaloneRows = computed<Row[]>(() => [...openStandaloneRows.value, ...answeredStandaloneRows.value])
const waitingRows = computed<Row[]>(() => waiting.value.map((item, n) => {
  const question = questionsByItem.value.get(item.id) ?? null
  return {
    key: `${item.id}-w${n}`,
    optionId: `mu-o-${item.id}`,
    detailId: `mu-detail-${item.id}`,
    kind: question ? t('Question') : t('Unsure'),
    title: question ? question.question : unsureHeading(item.title, listPath.value).title,
    sub: question ? questionStatus(question) : rowSub(item),
    item,
    question,
    approved: false,
    chat: !question && effectOf(item).chat,
  }
}))
// Standalone receipts stay visible but never lead the queue or take the first slot.
const actionableRows = computed<Row[]>(() => [...openStandaloneRows.value, ...waitingRows.value])
const displayRows = computed<Row[]>(() => [...actionableRows.value, ...answeredStandaloneRows.value])
const approvedRows = computed<Row[]>(() => approved.value.map((item, n) => ({
  key: `${item.id}-a${n}`,
  optionId: `mu-o-${item.id}`,
  detailId: `mu-detail-${item.id}`,
  kind: t('Unsure'),
  title: unsureHeading(item.title, listPath.value).title,
  sub: rowSub(item),
  item,
  question: null,
  approved: true,
  chat: effectOf(item).chat,
})))
const orderedRows = computed<Row[]>(() => historyOpen.value ? [...actionableRows.value, ...approvedRows.value] : actionableRows.value)
const exactRows = computed<Row[]>(() => historyOpen.value ? [...displayRows.value, ...approvedRows.value] : displayRows.value)

function rowForApproved(item: UnsureItem): Row | undefined {
  return approvedRows.value.find(row => row.item?.id === item.id)
}
function rowForItemAny(item: UnsureItem): Row | undefined {
  return waitingRows.value.find(row => row.item?.id === item.id) ?? rowForApproved(item)
}

const followedItem = computed<UnsureItem | null>(() => {
  if (!followDiscussion.value) return null
  if (discussionWorkspaceMismatch.value || checkingDiscussion.value || unsure.error) return null
  return items.value.find(item => item.discussion_chat_id === props.discussionChatId) ?? null
})
// A discussion can point at an approved finding: reveal its history row so the exact item is visible.
watch(() => followedItem.value?.id, () => {
  const item = followedItem.value
  if (!item) return
  if (item.checked) historyOpen.value = true
  collapsed.value = false
}, { immediate: true })

const selectedRow = computed<Row | null>(() => {
  if (followDiscussion.value) {
    const item = followedItem.value
    return item ? rowForItemAny(item) ?? null : null
  }
  if (selectedQuestionId.value) {
    const question = exactRows.value.find(row => row.question && !row.item && row.question.id === selectedQuestionId.value)
    if (question) return question
  }
  const exact = orderedRows.value.find(row => row.item?.id === selectedId.value)
    ?? orderedRows.value.find(row => row.item?.raw === selectedRaw.value)
  if (exact) return exact
  if (actionableRows.value.length) return actionableRows.value[Math.min(selectedPlace.value, actionableRows.value.length - 1)]
  return null
})
const selected = computed<UnsureItem | null>(() => {
  if (followDiscussion.value) return followedItem.value
  return selectedRow.value?.item ?? null
})
const selectedQuestion = computed<QueueQuestion | null>(() => (
  selectedRow.value && !selectedRow.value.item?.checked ? selectedRow.value.question ?? null : null
))
const commentDrafts = ref<Record<string, string>>({})
const recordingContext = ref(false)
const bindingState = ref<'pending' | 'ready' | 'error'>('pending')
let bindingRead = 0

function isExpanded(row: Row): boolean {
  return props.active && !collapsed.value && selectedRow.value?.key === row.key
}
function selectRow(row: Row, activate = false): void {
  followDiscussion.value = false
  if (row.approved) historyOpen.value = true
  if (row.item) {
    selectedId.value = row.item.id
    selectedRaw.value = row.item.raw
    selectedQuestionId.value = ''
  } else {
    selectedId.value = ''
    selectedRaw.value = ''
    selectedQuestionId.value = row.question?.id ?? ''
  }
  const at = actionableRows.value.findIndex(entry => entry.key === row.key)
  if (at >= 0) selectedPlace.value = at
  collapsed.value = false
  if (!activate) return
  if (row.approved) emit('history')
  else emit('activate')
}
function open(row: Row): void {
  selectRow(row, true)
}
function toggle(row: Row): void {
  if (isExpanded(row)) {
    collapsed.value = true
    emit('collapse')
    return
  }
  open(row)
}
function toggleHistory(): void {
  historyOpen.value = !historyOpen.value
}
function first(): boolean {
  const row = actionableRows.value[0]
  if (!row) return false
  open(row)
  return true
}
defineExpose({ first })

const linkedItem = computed(() => {
  const id = props.questionId
  const question = id && questions.value.find(row => row.id === id)
  if (!question || question.binding_current === false) return undefined
  return items.value.find(item => item.id === question.item_id)
})
watch(() => linkedItem.value?.id, () => {
  const item = linkedItem.value
  if (!item) return
  const row = rowForItemAny(item)
  if (!row) return
  const changed = !(selectedId.value === row.item?.id || (!!selectedRaw.value && selectedRaw.value === row.item?.raw))
  selectRow(row, !props.active && changed)
})
const linkedStandalone = computed(() => standaloneRows.value.find(row => row.question?.id === props.questionId) ?? null)
watch(() => linkedStandalone.value?.key, () => {
  const row = linkedStandalone.value
  if (!row) return
  const changed = selectedQuestionId.value !== row.question?.id
  selectRow(row, !props.active && changed)
}, { immediate: true })

async function verifySelectedBinding() {
  const version = ++bindingRead
  const item = selected.value
  if (!item || item.checked || selectedQuestion.value) {
    bindingState.value = 'ready'
    return
  }
  bindingState.value = 'pending'
  if (!questionsLoaded.value && !questionsError.value) return
  if (!questionsError.value && !nextQuestionsAfter.value) {
    bindingState.value = 'ready'
    return
  }
  try {
    await checkQuestionItem(item.id)
    if (version === bindingRead) bindingState.value = 'ready'
  } catch {
    if (version === bindingRead) bindingState.value = 'error'
  }
}

watch([() => store.activeWorkspace, () => selected.value?.id, selectedQuestion, questionsLoaded, questionsError, nextQuestionsAfter],
  () => { void verifySelectedBinding() }, { immediate: true, flush: 'sync' })

/** Show `raw`, or the line with this text once the list has it. */
function pick(raw: string): void {
  followDiscussion.value = false
  collapsed.value = false
  const item = items.value.find(row => raw && row.raw === raw)
  const row = item ? rowForItemAny(item) : undefined
  if (row) {
    selectRow(row)
    return
  }
  selectedId.value = ''
  selectedRaw.value = raw
  selectedQuestionId.value = ''
}

/** A write is in flight for this line, or care is running and may be editing the file. */
function locked(item: UnsureItem): boolean {
  if (recordingContext.value) return true
  const uncheckedBinding = !item.checked && item.id === selected.value?.id && bindingState.value !== 'ready'
  return uncheckedBinding || unsure.busy.has(item.id) || careRunning.value || acting.value
}
/** Approve opens a chat for what care cannot apply, so only a tick waits on care. */
function approveLocked(item: UnsureItem): boolean {
  return recordingContext.value || openingDiscussion.value || (appliesUnattended(item) && locked(item))
}
function primaryAction(item: UnsureItem): string {
  if (isDiscussionOnly(item)) return item.discussion_chat_id ? t('Open discussion') : t('Discuss')
  return appliesUnattended(item) ? t('Approve') : t('Approve in a chat')
}
function approveLabel(item: UnsureItem): string {
  return `${primaryAction(item)}: ${item.title}`
}

// ── Saying what happened ────────────────────────────────────────────────────
interface LastAction { op: 'approve' | 'dismiss'; raw: string; before: string; after: string; section: string; title: string }
const notice = ref<{ text: string; undo: boolean } | null>(null)
/** Where the notice shows: over the open row's buttons, or at the top once no row is open. */
const noticeAt = computed(() => (selectedRow.value && props.active && !collapsed.value ? 'detail' : 'top'))
const live = ref('')
const lastAction = ref<LastAction | null>(null)
const acting = ref(false)
const undoing = ref(false)

function say(text: string): void {
  // The same sentence twice must still be read out: clear, then set.
  live.value = ''
  void nextTick(() => { live.value = text })
}
function where(): string {
  const row = selectedRow.value
  if (!row) return t('Nothing else is waiting.')
  const title = row.item?.title ?? row.question?.question ?? row.title
  if (row.approved) return t('Showing an approved item: “{title}”.').replace('{title}', () => title)
  const at = actionableRows.value.findIndex(entry => entry.key === row.key)
  const values: Record<string, string> = { n: String(Math.max(1, at + 1)), total: String(actionableRows.value.length || 1), title }
  return t('Now {n} of {total}: “{title}”.').replace(/\{(n|total|title)\}/g, (_, key) => values[key])
}

function ticked(raw: string): string {
  return raw.replace(/^(\s*[-*]\s*\[) \]/, '$1x]')
}

// ── Focus after acting ──────────────────────────────────────────────────────
/**
 * The acted-on row goes away, so focus would fall to the page. It moves to
 * the open row, the history control, the next row, or this panel.
 */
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
  const target = el.querySelector<HTMLElement>('[data-unsure-row][aria-expanded="true"]')
    ?? el.querySelector<HTMLElement>('[data-unsure-row]')
    ?? el.querySelector<HTMLElement>('#mu-approved-title')
    ?? el
  target?.focus()
}

async function browseOtherFindings(): Promise<void> {
  followDiscussion.value = false
  collapsed.value = false
  await nextTick()
  focusCurrent()
}

// ── Acting ──────────────────────────────────────────────────────────────────
async function decide(op: 'approve' | 'dismiss', item: UnsureItem): Promise<void> {
  if (questionsByItem.value.has(item.id)) return
  if (op === 'approve' && !appliesUnattended(item)) {
    await discussItem(item)
    return
  }
  // A destination the engine refuses is never approved, by a swipe, a key or a click.
  if (op === 'approve' && approveEffect(item).blocked) {
    say(t('This line names a place Ciaobot will not write to, so it cannot be approved here. Dismiss it, or discuss it.'))
    return
  }
  if (locked(item)) {
    if (careRunning.value) say(t('Workspace care is running; try again when it finishes.'))
    return
  }
  const place = Math.max(0, actionableRows.value.findIndex(row => row.item === item))
  const at = items.value.indexOf(item)
  // Its neighbours and heading, so an Undo puts it back where it was.
  const before = items.value[at + 1]?.id ?? ''
  const after = items.value[at - 1]?.id ?? ''
  const closeGap = reviewGap(root.value, ':scope > article', place)
  acting.value = true
  const problem = await unsure.act(op === 'approve' ? 'tick' : 'remove', item)
  acting.value = false
  if (problem) {
    void refreshQuestions()
    notice.value = { text: problem, undo: false }
    say(problem)
    await settleFocus()
    return
  }
  lastAction.value = { op, raw: item.raw, before, after, section: item.section, title: item.title }
  followDiscussion.value = false
  selectedId.value = ''
  selectedRaw.value = ''
  selectedQuestionId.value = ''
  const next = actionableRows.value
  if (next.length) {
    const index = Math.min(place, next.length - 1)
    selectedPlace.value = index
    selectRow(next[index])
  } else {
    selectedPlace.value = 0
    collapsed.value = false
  }
  const done = op === 'approve'
    ? t('Approved “{title}”. The next Workspace care run saves it.').replace('{title}', () => item.title)
    : t('Dismissed “{title}”.').replace('{title}', () => item.title)
  notice.value = { text: done, undo: true }
  say(`${done} ${where()}`)
  await settleFocus()
  closeGap()
}

function approve(item: UnsureItem): void {
  if (questionsByItem.value.has(item.id)) return
  if (appliesUnattended(item)) void decide('approve', item)
  else void discussItem(item)
}

function act(op: 'approve' | 'dismiss'): void {
  const item = selected.value
  if (!item) return
  if (locked(item)) {
    if (careRunning.value) say(t('Workspace care is running; try again when it finishes.'))
    return
  }
  if (op === 'approve') approve(item)
  else void decide('dismiss', item)
}

function skip(): void {
  const all = actionableRows.value
  const row = selectedRow.value
  if (!row) return
  const at = all.findIndex(entry => entry.key === row.key)
  if (at < 0) return
  if (at >= all.length - 1) {
    emit('advance')
    return
  }
  selectRow(all[at + 1])
  say(`${t('Skipped.')} ${where()}`)
}

async function unapprove(item: UnsureItem): Promise<void> {
  const problem = await unsure.act('untick', item)
  if (problem) { notice.value = { text: problem, undo: false }; say(problem); return }
  const undone = t('Approval undone for “{title}”.').replace('{title}', () => item.title)
  pick(item.raw.replace(/^(\s*[-*]\s*\[)[xX]\]/, '$1 ]'))
  notice.value = { text: undone, undo: false }
  lastAction.value = null
  say(`${undone} ${where()}`)
  await settleFocus()
}

/** Take back the last Approve (untick it) or Dismiss (put the exact line back), and show that item again. */
async function undo(): Promise<void> {
  const action = lastAction.value
  if (!action || undoing.value) return
  undoing.value = true
  let problem = ''
  if (action.op === 'approve') {
    const now = items.value.find(i => i.raw === ticked(action.raw))
    problem = now ? await unsure.act('untick', now) : t('That line is no longer on the list, so there is nothing to undo.')
  } else {
    problem = await unsure.restore(action.raw, action.before, action.after, action.section)
  }
  undoing.value = false
  if (problem) { notice.value = { text: problem, undo: false }; say(problem); return }
  lastAction.value = null
  pick(action.raw)
  const text = (action.op === 'approve' ? t('Approval undone for “{title}”.') : t('“{title}” is back on the list.')).replace('{title}', () => action.title)
  notice.value = { text, undo: false }
  say(`${text} ${where()}`)
  await nextTick()
  unfold(root.value?.querySelector('[data-unsure-row][aria-expanded="true"]')?.closest('article'))
  focusCurrent()
}

// ── Keys ────────────────────────────────────────────────────────────────────
function move(step: 1 | -1, from = selectedRow.value): void {
  const all = orderedRows.value
  if (!all.length) return
  const at = from ? all.findIndex(row => row.key === from.key) : -1
  const next = all[Math.max(0, Math.min(all.length - 1, at + step))]
  if (!next || next.key === selectedRow.value?.key) return
  selectRow(next)
}

function onRowKeydown(event: KeyboardEvent, row: Row): void {
  if (!props.active) return
  const key = queueKey(event)
  if (key !== 'next' && key !== 'previous') {
    // A review shortcut must never act on a different row behind focus.
    if (key && !isExpanded(row)) event.preventDefault()
    return
  }
  event.preventDefault()
  move(key === 'next' ? 1 : -1, row)
  void nextTick(focusCurrent)
}

function onWindowKeydown(event: KeyboardEvent): void {
  const key = queueKey(event)
  if (!props.active || !key || !root.value?.isConnected || !displayRows.value.length) return
  if (keyBelongsElsewhere(event.target, root.value)) return
  // Another panel mounted in this host owns its own keys.
  if (event.target instanceof Element && event.target.closest('.msk, .managed-queue, .managed-unified')) return
  // A menu, sheet, confirm or the file viewer over the page owns the keyboard.
  if (fileViewer.isOpen || document.querySelector('[data-dismissable-layer], [aria-modal="true"]')) return
  const row = selectedRow.value
  if (!row) return
  // The arrows belong to the list (its own handler) so the page and the detail
  // still scroll with them.
  if (key === 'next' || key === 'previous') return
  event.preventDefault()
  if (key === 'skip') {
    const before = row.key
    skip()
    if (selectedRow.value?.key !== before) void nextTick(focusCurrent)
    return
  }
  if (row.question) return
  const item = row.item
  if (!item) return
  if (item.checked) { say(t('This one is already approved.')); return }
  if (key === 'approve') {
    if (!appliesUnattended(item)) { void discussItem(item); return }
    act('approve')
    return
  }
  act('dismiss')
}

// ── Chats and the file ──────────────────────────────────────────────────────
const openingDiscussion = ref(false)
async function discussItem(item: UnsureItem): Promise<void> {
  const path = list.value?.path
  if (!path || openingDiscussion.value || recordingContext.value) return
  const token = list.value?.discussion_token
  const title = unsureHeading(item.title, path).title
  const short = title.length > 60 ? `${title.slice(0, 57)}…` : title
  const comment = commentDrafts.value[item.id]?.trim()
  const seed = discussSeed(item, path) + (comment ? `\n\nMy context:\n${comment}` : '')
  openingDiscussion.value = true
  try {
    const workspace = store.activeWorkspace
    const stillCurrent = () => props.active && root.value?.isConnected === true && store.activeWorkspace === workspace
      && list.value?.discussion_token === token && selected.value?.id === item.id && selected.value?.section === item.section
    if (item.discussion_chat_id) {
      const expected = item.discussion_chat_id
      const stillLinked = () => !!token && stillCurrent() && list.value?.workspace === workspace
        && selected.value?.discussion_chat_id === expected
      if (!await unsure.refresh() || !stillLinked()) return
      await store.recoverDiscussionDraft(expected, `Settle: ${short}`, seed, workspace)
      if (stillLinked()) await store.switchChat(expected, { shouldOpen: stillLinked })
      return
    }
    const linked = !item.checked && isDiscussionOnly(item)
    const chat = await startFileDiscussion(store, { path, seed, title: `Settle: ${short}`, sendNow: true, workspace, stillCurrent,
      ...(linked ? { unsureItemId: item.id, unsureSection: item.section, unsureToken: token } : {}),
    })
    if (chat && linked && list.value?.workspace === workspace && list.value.path === path && list.value.discussion_token === token) {
      const current = list.value.items.find(row => row.id === item.id && row.section === item.section)
      if (current) current.discussion_chat_id = chat.chat_id
    }
  } catch (error) {
    store.pushErrorToast(t('Could not open discussion'), error instanceof Error ? error.message : String(error))
  } finally {
    openingDiscussion.value = false
  }
}

async function applyNow(): Promise<void> {
  const { message } = await care.runAgain()
  if (message) { notice.value = { text: message, undo: false }; say(message) }
}

function openList(): void {
  if (list.value) void fileViewer.open(list.value.path)
}
async function discussAll(): Promise<void> {
  if (!list.value) return
  await startFileDiscussion(store, {
    path: list.value.path,
    seed: 'Let\'s go through the Unsure list. Tick what is right, delete what is wrong, and write down what I confirm.',
    title: 'Go through the Unsure list',
  })
}

// ── Summary for the combined Queue count ────────────────────────────────────
const summary = computed(() => ({
  count: waiting.value.length + openStandaloneRows.value.length,
  ready: Boolean(list.value || unsure.error) && (questionsLoaded.value || !!questionsError.value),
  partial: Boolean(unsure.error || questionsError.value || questionLinkError.value || nextQuestionsAfter.value),
}))
let lastSummary = ''
watch(summary, value => {
  const key = `${value.count}|${value.ready}|${value.partial}`
  if (key === lastSummary) return
  lastSummary = key
  emit('summary', value)
}, { immediate: true })

// ── Lifecycle ───────────────────────────────────────────────────────────────
let releaseCare: () => void = () => {}
onMounted(() => {
  releaseCare = care.attach()
  // Opening the page always reads the list again: `show` keeps what it has
  // for the same workspace, and the file may have changed since.
  if (mountedOnWorkspace && !props.discussionChatId) void unsure.refresh()
  document.addEventListener('visibilitychange', refreshVisibleQuestions)
  window.addEventListener('keydown', onWindowKeydown)
})
onBeforeUnmount(() => {
  releaseCare()
  document.removeEventListener('visibilitychange', refreshVisibleQuestions)
  window.removeEventListener('keydown', onWindowKeydown)
})
function refreshVisibleQuestions() {
  if (document.visibilityState === 'visible') void refreshQuestions()
}
watch(() => props.active, active => {
  if (active) collapsed.value = false
})
// A new workspace is a new queue: start from its first item, with nothing to undo.
watch(() => store.activeWorkspace, () => {
  historyOpen.value = false
  collapsed.value = false
  commentDrafts.value = {}
  drafts.clear()
  selectedId.value = ''
  selectedRaw.value = ''
  selectedQuestionId.value = ''
  selectedPlace.value = 0
  notice.value = null
  lastAction.value = null
})
</script>

<style scoped>
.mu:focus { outline: none; }
.mu-kind--chat { border-style: dashed; }
.mu-row--approved .rq-row-title { color: var(--fg3); font-weight: 500; }
.mu-group-title {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  width: 100%;
  min-height: var(--touch);
  padding: var(--space-2) var(--space-4);
  background: transparent;
  border: 0;
  cursor: pointer;
  color: var(--fg2);
  font-family: var(--font);
  font-size: var(--text-sm);
  font-weight: 600;
}
.mu-group-title:hover { background: var(--bg3); }
.mu-group-title:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
.mu-group-title[aria-expanded="true"] {
  border-bottom: 1px solid var(--border);
}
.mu-group-title[aria-expanded="true"] svg { transform: rotate(90deg); }
.mu-group-count { font-family: var(--font-mono); font-size: var(--text-xs); font-variant-numeric: tabular-nums; }
.mu-more-questions { margin: var(--space-3) var(--space-4); }
.mu-discuss { align-self: flex-start; }
.mu-approved-text { flex: 1 1 100%; margin: 0; color: var(--fg2); font-size: var(--text-sm); line-height: 1.45; }
.mu-history { border-block-start: 1px solid var(--border); }
.mu-history:has(> .rq-actions:only-child) { border-block-start: 0; }
</style>
