<template>
  <section ref="root" class="mu rq-page" :class="{ 'mu--deck': deck }" aria-labelledby="mu-title" :aria-busy="showSkeleton">
    <h2 id="mu-title" class="sr-only" tabindex="-1">{{ t('Unsure') }}</h2>
    <!-- Every change is said here once: what was done and what is showing now. -->
    <p class="sr-only" role="status" aria-live="polite" aria-atomic="true" data-unsure-live>{{ live }}</p>

    <!-- First read: placeholder rows, so the queue arrives in place. -->
    <ul v-if="showSkeleton" class="rq-skeleton" aria-hidden="true">
      <li v-for="n in 3" :key="n" class="rq-skeleton-row">
        <span class="rq-skeleton-bar rq-skeleton-bar--title"></span>
        <span class="rq-skeleton-bar rq-skeleton-bar--sub"></span>
      </li>
    </ul>
    <p v-if="showSkeleton" class="sr-only" role="status">{{ t('Reading the list…') }}</p>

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
      <section v-if="standaloneQuestions.length" class="mu-questions" :aria-label="t('Questions from Ciaobot')">
        <details v-for="question in standaloneQuestions" :key="question.id" :open="question.id === questionId">
          <summary>{{ questionStatus(question) }} · {{ question.question }}</summary>
          <MemoryQueueQuestion
            v-bind="questionCard(question)"
            @open-source="openQuestionSource"
          />
        </details>
      </section>
      <button v-if="nextQuestionsAfter" type="button" class="rq-btn" :disabled="loadingQuestions" @click="refreshQuestions(nextQuestionsAfter)">
        {{ loadingQuestions ? t('Loading questions…') : t('Load more questions') }}
      </button>
      <!-- What the last action did, with its Undo, sits where the eye already is:
           over the open item's buttons, under the card, or here once nothing is left. -->
      <div v-if="notice && noticeAt === 'top'" class="rq-notice " data-unsure-notice>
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

      <p v-if="!items.length" ref="emptyEl" class="rq-state rq-state-text" tabindex="-1">
        {{ standaloneQuestions.length ? t('No other findings are waiting.') : t('Nothing is waiting. Care adds a line here only when it is not sure enough to write something down.') }}
      </p>

      <!-- Phone: one card at a time, swiped or decided with the buttons under it. -->
      <div v-else-if="deck" class="rq-deck">
        <template v-if="selected && !selected.checked">
          <div class="rq-deck-top">
            <p class="rq-count" data-unsure-count>{{ t('{n} of {total}').replace('{n}', String(position)).replace('{total}', String(waiting.length)) }}</p>
            <button
              type="button"
              class="rq-link rq-skip-link"
              :disabled="waiting.length < 2"
              :aria-label="`${t('Skip')}: ${selected.title}`"
              @click="skip"
            >{{ t('Skip') }}</button>
          </div>
          <ReviewDeck
            ref="deckRef"
            :item-key="selected.id"
            :title-id="detailTitleId"
            :behind="Math.min(2, waiting.length - 1)"
            :disabled="locked(selected) || !!selectedQuestion"
            :approve-stamp="isDiscussionOnly(selected) ? primaryAction(selected).toUpperCase() : 'APPROVE'"
            @decide="op => decide(op, selected!)"
          >
            <MemoryQueueQuestion
              v-if="selectedQuestion"
              :key="selectedQuestion.id"
              :title-id="detailTitleId"
              v-bind="questionCard(selectedQuestion)"
              @open-source="openQuestionSource"
            />
            <MemoryUnsureDetail
              v-else :item="selected" :list-path="listPath" :title-id="detailTitleId" compact
              @recording="recordingContext = $event"
              :context="commentDrafts[selected.id] ?? ''"
              @update:context="commentDrafts[selected.id] = $event"
            />
          </ReviewDeck>
          <p v-if="!selectedQuestion" class="rq-swipe-hint" aria-hidden="true">
            <span>{{ t('← swipe left to dismiss') }}</span><span>{{ isDiscussionOnly(selected) ? t('swipe right to {action} →').replace('{action}', primaryAction(selected).toLowerCase()) : t('swipe right to approve →') }}</span>
          </p>
          <div v-if="!selectedQuestion" class="rq-deck-actions">
            <button
              type="button"
              class="rq-btn"
              :disabled="locked(selected)"
              :aria-label="`${t('Dismiss')}: ${selected.title}`"
              @click="fling('dismiss')"
            ><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg>{{ t('Dismiss') }}</button>
            <button
              type="button"
              class="rq-btn rq-btn--primary"
              :disabled="approveLocked(selected)"
              :aria-label="approveLabel(selected)"
              @click="effectOf(selected).chat ? discussItem(selected) : fling('approve')"
            ><svg v-if="!isDiscussionOnly(selected)" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>{{ primaryAction(selected) }}</button>
          </div>
          <div v-if="notice && noticeAt === 'deck'" class="rq-notice " data-unsure-notice>
        <span class="rq-notice-text">{{ notice.text }}</span>
        <button
          v-if="notice.undo"
          type="button"
          class="rq-link rq-undo"
          :disabled="undoing || careRunning"
          @click="undo"
        >{{ t('Undo') }}</button>
      </div>
        </template>
        <p v-else-if="!followDiscussion" class="rq-state rq-state-text" tabindex="-1" data-unsure-done>
          {{ t('Nothing else is waiting.') }}
        </p>
        <details v-if="approved.length" class="mu-history">
          <summary>
            {{ t('Previously checked') }} <span class="mu-group-count">{{ approved.length }}</span>
          </summary>
          <p class="mu-approved-text">{{ t('Workspace Care may still act on checked items.') }}</p>
          <ul class="mu-sublist">
            <li v-for="item in approved" :key="item.id">
              <MemoryUnsureDetail :item="item" :list-path="listPath" :title-id="`mu-history-${item.id}`" compact />
              <button v-if="!item.malformed" type="button" class="rq-link" :disabled="locked(item)" :aria-label="`${t('Undo approval')}: ${item.title}`" @click="unapprove(item)">{{ t('Undo approval') }}</button>
            </li>
          </ul>
          <button
            v-if="approved.every(appliesUnattended)"
            type="button"
            class="rq-link"
            :disabled="care.starting || careRunning"
            @click="applyNow"
          >{{ careRunning ? t('Care is running') : care.starting ? t('Starting…') : t('Apply now') }}</button>
        </details>
      </div>

      <!-- Desktop: the queue on the left, the open item in full on the right. -->
      <div v-else class="rq-queue" :class="{ 'mu-collapsed': !waiting.length && !selected && !historyOpen }">
        <div class="rq-list-pane">
          <div class="rq-list-head">
            <h3 id="mu-list-title" class="rq-list-title">{{ t('Waiting for you') }}</h3>
            <span class="rq-count" data-unsure-count>{{ selected && !selected.checked ? t('{n} of {total}').replace('{n}', String(position)).replace('{total}', String(waiting.length)) : waiting.length }}</span>
          </div>
          <div class="rq-list">
            <p v-if="!waiting.length" class="rq-list-empty">{{ t('Nothing else is waiting.') }}</p>
            <ul v-else class="mu-sublist" role="listbox" aria-labelledby="mu-list-title">
              <li
                v-for="entry in waitingRows"
                :id="entry.optionId"
                :key="entry.key"
                class="rq-row"
                :class="{ 'rq-row--current': entry.item === selected, 'rq-row--busy': unsure.busy.has(entry.item.id) }"
                role="option"
                :aria-selected="entry.item === selected"
                :tabindex="entry.item === (selected?.checked ? waiting[0] : selected) ? 0 : -1"
                data-unsure-row
                @keydown="onListKeydown($event, entry.item)"
                @click="select(entry.item)"
              >
                <span v-if="entry.question" class="rq-kind">{{ entry.question.answer ? t('Answered') : t('Question') }}</span>
                <span v-else class="rq-kind" :class="{ 'mu-kind--chat': effectOf(entry.item).chat }" aria-hidden="true">{{ isDiscussionOnly(entry.item) ? t('conflict') : entry.item.malformed ? t('line') : t(kindLabel(entry.item.kind)) }}</span>
                <span class="rq-row-title">{{ entry.question?.question ?? entry.title }}</span>
                <span v-if="!entry.question && entry.sub" class="rq-row-sub">{{ entry.sub }}</span>
              </li>
            </ul>
            <template v-if="approvedRows.length">
              <button id="mu-approved-title" type="button" class="mu-group-title" :aria-expanded="historyOpen" @click="historyOpen = !historyOpen">
                <AppIcon name="chevron" :size="16" />
                {{ t('Previously checked') }} <span class="mu-group-count">{{ approvedRows.length }}</span>
              </button>
              <ul v-if="historyOpen" class="mu-sublist" role="listbox" aria-labelledby="mu-approved-title">
                <li
                  v-for="entry in approvedRows"
                  :id="entry.optionId"
                  :key="entry.key"
                  class="rq-row mu-row--approved"
                  :class="{ 'rq-row--current': entry.item === selected }"
                  role="option"
                  :aria-selected="entry.item === selected"
                  :tabindex="entry.item === (selected?.checked ? selected : approved[0]) ? 0 : -1"
                  data-unsure-row
                  @keydown="onListKeydown($event, entry.item)"
                  @click="select(entry.item)"
                >
                  <span class="rq-kind" :class="{ 'mu-kind--chat': effectOf(entry.item).chat }" aria-hidden="true">{{ entry.item.malformed ? t('line') : t(kindLabel(entry.item.kind)) }}</span>
                  <span class="rq-row-title">{{ entry.title }}</span>
                </li>
              </ul>
            </template>
          </div>
        </div>

        <div v-if="selected" class="rq-detail" :aria-labelledby="detailTitleId" role="region" tabindex="0">
          <div :key="selected.id" class="rq-detail-body">
            <MemoryQueueQuestion
              v-if="selectedQuestion"
              :key="selectedQuestion.id"
              :title-id="detailTitleId"
              v-bind="questionCard(selectedQuestion)"
              @open-source="openQuestionSource"
            />
            <MemoryUnsureDetail
              v-else :item="selected" :list-path="listPath" :title-id="detailTitleId"
              @recording="recordingContext = $event"
              :context="commentDrafts[selected.id] ?? ''"
              @update:context="commentDrafts[selected.id] = $event"
            />
          </div>
          <div class="rq-detail-foot">
          <div v-if="notice && noticeAt === 'detail'" class="rq-notice " data-unsure-notice>
        <span class="rq-notice-text">{{ notice.text }}</span>
        <button
          v-if="notice.undo"
          type="button"
          class="rq-link rq-undo"
          :disabled="undoing || careRunning"
          @click="undo"
        >{{ t('Undo') }}</button>
      </div>
          <div v-if="!selectedQuestion" class="rq-detail-actions">
            <template v-if="selected.checked">
              <p class="mu-approved-text">
                {{ isDiscussionOnly(selected) ? t('Previously checked. Workspace Care skips this finding because it has no supported change to apply.') : t('Approved: saved by the next Workspace care run.') }}
              </p>
              <button
                v-if="!effectOf(selected).chat && approved.every(appliesUnattended)"
                type="button"
                class="rq-btn"
                :disabled="care.starting || careRunning"
                :aria-label="t('Apply now: run care to save {title}').split('{title}').join(selected.title)"
                @click="applyNow"
              >{{ careRunning ? t('Care is running') : care.starting ? t('Starting…') : t('Apply now') }}</button>
              <button
                v-if="!selected.malformed"
                type="button"
                class="rq-btn"
                :disabled="locked(selected)"
                :aria-label="`${t('Undo approval')}: ${selected.title}`"
                @click="unapprove(selected)"
              >{{ t('Undo approval') }}</button>
            </template>
            <template v-else>
              <button
                type="button"
                class="rq-btn rq-btn--primary"
                :disabled="approveLocked(selected)"
                :aria-label="approveLabel(selected)"
                aria-keyshortcuts="A"
                @click="approve(selected)"
              ><svg v-if="!isDiscussionOnly(selected)" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>{{ primaryAction(selected) }} <kbd aria-hidden="true">A</kbd></button>
              <button
                type="button"
                class="rq-btn"
                :disabled="locked(selected)"
                :aria-label="`${t('Dismiss')}: ${selected.title}`"
                aria-keyshortcuts="D"
                :title="t('Remove this line from the list')"
                @click="decide('dismiss', selected)"
              ><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg>{{ t('Dismiss') }} <kbd aria-hidden="true">D</kbd></button>
              <button
                type="button"
                class="rq-btn rq-btn--ghost"
                :disabled="waiting.length < 2"
                :aria-label="`${t('Skip')}: ${selected.title}`"
                aria-keyshortcuts="S"
                :title="t('Leave it for later and show the next one')"
                @click="skip"
              >{{ t('Skip') }} <kbd aria-hidden="true">S</kbd></button>
            </template>
            <span class="rq-hint" aria-hidden="true">{{ t('↑ ↓ move · acting moves to the next') }}</span>
          </div>
          <div v-else class="rq-detail-actions">
            <button type="button" class="rq-btn rq-btn--ghost" :disabled="waiting.length < 2" @click="skip">{{ t('Skip') }}</button>
          </div>
          </div>
          <button
            v-if="!selected.checked && !selectedQuestion && !isDiscussionOnly(selected)"
            type="button"
            class="rq-link mu-discuss"
            :aria-label="`${t('Discuss')}: ${selected.title}`"
            :title="t('Open a new chat about this item')"
            @click="discussItem(selected)"
          >{{ t('Discuss it with Ciaobot') }}</button>
        </div>
      </div>
    </template>

    <div class="rq-actions">
      <button type="button" class="rq-link" :disabled="!list?.found" :title="list ? `${t('Open')} ${list.path}` : t('Open Unsure.md')" @click="openList">{{ t('Open Unsure.md') }}</button>
      <span aria-hidden="true">·</span>
      <button type="button" class="rq-link" :disabled="!items.length" :title="t('Start a chat about the whole list')" @click="discussAll">{{ t('Go through it with Ciaobot') }}</button>
    </div>
  </section>
</template>

<script setup lang="ts">
import { t } from '../i18n'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useProjectStore } from '../stores/projects'
import { useFileViewerStore } from '../stores/fileViewer'
import { useUnsureStore } from '../stores/unsure'
import { useCareReportStore } from '../stores/careReport'
import { useMemoryQueueQuestions, type QueueQuestion } from '../composables/useMemoryQueueQuestions'
import { sendDiscussionRequest, startFileDiscussion } from '../lib/fileDiscussion'
import AppIcon from './AppIcon.vue'
import MemoryQueueQuestion from './MemoryQueueQuestion.vue'
import MemoryUnsureDetail from './MemoryUnsureDetail.vue'
import ReviewDeck from './ReviewDeck.vue'
import {
  appliesUnattended, approveEffect, discussSeed, isDiscussionOnly, kindLabel, unsureHeading, unsureSources, vaultFile,
  type UnsureItem,
} from '../lib/unsureList'
import { keyBelongsElsewhere, queueKey } from '../lib/reviewQueue'
import { workspaceLabel } from '../lib/workspaceLabel'

/**
 * Memory · Unsure as a review queue over the lines of `Workspace/Unsure.md`.
 *
 * Desktop: the waiting items on the left (two-line titles over the reason),
 * the open one in full on the right with what approving does. Phone (a pane
 * under 640px): one card at a time, swiped right to approve and left to
 * dismiss, with the same buttons under it. Approve ticks the line (the next
 * care run saves it; a category, repository or rule item opens a chat
 * instead), Dismiss removes it, Skip shows the next without writing. Acting
 * moves to the next item. A approves, D dismisses, S skips and the arrows
 * move, unless a text field, menu or dialog has the key. The last action can
 * be undone: an approval is unticked, a dismissal puts the exact line back.
 * Every write goes through `/api/memory/unsure`, which names the line by a
 * hash of its text, so a stale page changes nothing.
 */
const props = withDefaults(defineProps<{
  active?: boolean
  questionId?: string
  discussionChatId?: string
  discussionWorkspace?: string
}>(), { active: true })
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

function questionCard(question: QueueQuestion) {
  return {
    question: question.question,
    choices: question.choices,
    sources: question.sources.filter(source => listPath.value && vaultFile(listPath.value, source.path)),
    sourceChanged: question.binding_current === false,
    answer: question.answer ? { choiceId: question.answer.choice, comment: question.answer.comment } : undefined,
    submit: (response: { choiceId: string; comment: string }) => answerQuestion(question, response),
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
const ordered = computed(() => historyOpen.value && !deck.value ? [...waiting.value, ...approved.value] : waiting.value)
const showSkeleton = computed(() => !list.value && !unsure.error)
const careRunning = computed(() => !!care.report?.running)

const root = ref<HTMLElement | null>(null)
const emptyEl = ref<HTMLElement | null>(null)
const deckRef = ref<InstanceType<typeof ReviewDeck> | null>(null)
const detailTitleId = 'mu-detail-title'

// ── Layout: a card deck when the pane is phone-narrow ─────────────────────────
const DECK_MAX_WIDTH = 640
const deck = ref(false)
let resizeObserver: ResizeObserver | null = null
function measure(width: number): void {
  if (width > 0) deck.value = width < DECK_MAX_WIDTH
}

// ── Selection ────────────────────────────────────────────────────────────────
// Kept by id (two identical lines have different ones), then by line text (a
// put-back line's id is not known until the list answers), then by place, so the
// selection survives a re-read and acting lands on the item that took its place.
const selectedId = ref('')
const selectedRaw = ref('')
const selectedPlace = ref(0)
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
const selected = computed<UnsureItem | null>(() => {
  if (followDiscussion.value) {
    // A fresh engine-proven binding is the only way to follow a discussion.
    // Never fall back to an identical line or a neighbouring card.
    if (discussionWorkspaceMismatch.value || checkingDiscussion.value || unsure.error) return null
    return items.value.find(item => item.discussion_chat_id === props.discussionChatId) ?? null
  }
  const all = ordered.value
  if (!all.length) return null
  const exact = all.find(i => i.id === selectedId.value) ?? all.find(i => i.raw === selectedRaw.value)
  if (exact) return exact
  if (waiting.value.length) return waiting.value[Math.min(selectedPlace.value, waiting.value.length - 1)]
  return all[0]
})
const selectedQuestion = computed(() => selected.value && !selected.value.checked && questionsByItem.value.get(selected.value.id))
const commentDrafts = ref<Record<string, string>>({})
const recordingContext = ref(false)
const bindingState = ref<'pending' | 'ready' | 'error'>('pending')
let bindingRead = 0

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
const linkedItem = computed(() => {
  const id = props.questionId
  const question = id && questions.value.find(row => row.id === id)
  return question ? items.value.find(item => item.id === question.item_id) : undefined
})
watch(() => linkedItem.value?.id, () => {
  if (linkedItem.value) select(linkedItem.value)
})
/** 1-based place of the open item among the waiting ones. */
const position = computed(() => (selected.value ? waiting.value.indexOf(selected.value) + 1 : 0))

/** Show `item`, or the line with this text once the list has it. */
function pick(raw: string): void {
  followDiscussion.value = false
  selectedId.value = ''
  selectedRaw.value = raw
}
function select(item: UnsureItem): void {
  followDiscussion.value = false
  if (item.checked) historyOpen.value = true
  selectedId.value = item.id
  selectedRaw.value = item.raw
  const at = waiting.value.indexOf(item)
  if (at >= 0) selectedPlace.value = at
}

function rowSub(item: UnsureItem): string {
  const reason = item.reason ? t('Unsure because {reason}').replace('{reason}', () => item.reason.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')) : ''
  const chats = unsureSources(item).filter(s => s.kind === 'chat').map(s => (s as { id: string }).id)
  return [reason, chats.join(', ')].filter(Boolean).join(' · ')
}
const waitingRows = computed(() => waiting.value.map((item, n) => ({
  item, key: `${item.id}-w${n}`, optionId: `mu-o-${item.id}`, sub: rowSub(item),
  title: unsureHeading(item.title, listPath.value).title, question: questionsByItem.value.get(item.id),
})))
const approvedRows = computed(() => approved.value.map((item, n) => ({
  item, key: `${item.id}-a${n}`, optionId: `mu-o-${item.id}`, title: unsureHeading(item.title, listPath.value).title,
})))

function effectOf(item: UnsureItem) {
  return approveEffect(item)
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
/** Where the notice shows: over the open item's buttons, under the card, or at the top once no item is open. */
const noticeAt = computed(() => (!selected.value ? 'top' : deck.value ? (selected.value.checked ? 'top' : 'deck') : 'detail'))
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
  const item = selected.value
  if (!item) return t('Nothing else is waiting.')
  if (item.checked) return t('Showing an approved item: “{title}”.').replace('{title}', () => item.title)
  const values: Record<string, string> = { n: String(position.value), total: String(waiting.value.length), title: item.title }
  return t('Now {n} of {total}: “{title}”.').replace(/\{(n|total|title)\}/g, (_, key) => values[key])
}

function ticked(raw: string): string {
  return raw.replace(/^(\s*[-*]\s*\[) \]/, '$1x]')
}

// ── Focus after acting ──────────────────────────────────────────────────────
/**
 * The acted-on row or card goes away, so focus would fall to the page. It
 * moves to the item that took its place: its row on the desktop, its title on
 * the phone, else the empty line. A button that is still there keeps focus.
 */
async function settleFocus(): Promise<void> {
  await nextTick()
  const el = root.value
  if (!el) return
  const active = document.activeElement as HTMLElement | null
  const lost = !active || active === document.body || !active.isConnected
  const disabledHere = !!active && el.contains(active) && (active as HTMLButtonElement).disabled
  if (!lost && !disabledHere) return
  focusCurrent()
}
function focusCurrent(): void {
  const el = root.value
  if (!el) return
  const current = deck.value ? `#${detailTitleId}` : '[data-unsure-row][aria-selected="true"]'
  const target = el.querySelector<HTMLElement>(current)
    ?? el.querySelector<HTMLElement>('.mu-history summary, #mu-approved-title')
    ?? emptyEl.value
    ?? el.querySelector<HTMLElement>('[data-unsure-done]')
    ?? el.querySelector<HTMLElement>('#mu-title')
  target?.focus()
}

async function browseOtherFindings(): Promise<void> {
  followDiscussion.value = false
  await nextTick()
  focusCurrent()
}

// ── Acting ──────────────────────────────────────────────────────────────────
async function decide(op: 'approve' | 'dismiss', item: UnsureItem): Promise<void> {
  if (questionsByItem.value.has(item.id)) {
    deckRef.value?.reset()
    return
  }
  if (op === 'approve' && !appliesUnattended(item)) {
    deckRef.value?.reset()
    await discussItem(item)
    return
  }
  // A destination the engine refuses is never approved, by a swipe, a key or a click.
  if (op === 'approve' && approveEffect(item).blocked) {
    deckRef.value?.reset()
    say(t('This line names a place Ciaobot will not write to, so it cannot be approved here. Dismiss it, or discuss it.'))
    return
  }
  if (locked(item)) {
    deckRef.value?.reset()
    if (careRunning.value) say(t('Workspace care is running; try again when it finishes.'))
    return
  }
  const place = Math.max(0, waiting.value.indexOf(item))
  const at = items.value.indexOf(item)
  // Its neighbours and heading, so an Undo puts it back where it was.
  const before = items.value[at + 1]?.id ?? ''
  const after = items.value[at - 1]?.id ?? ''
  acting.value = true
  const problem = await unsure.act(op === 'approve' ? 'tick' : 'remove', item)
  acting.value = false
  deckRef.value?.reset()
  if (problem) {
    void refreshQuestions()
    notice.value = { text: problem, undo: false }
    say(problem)
    await settleFocus()
    return
  }
  lastAction.value = { op, raw: item.raw, before, after, section: item.section, title: item.title }
  pick('')
  selectedPlace.value = place
  const done = op === 'approve'
    ? t('Approved “{title}”. The next Workspace care run saves it.').replace('{title}', () => item.title)
    : t('Dismissed “{title}”.').replace('{title}', () => item.title)
  notice.value = { text: done, undo: true }
  say(`${done} ${where()}`)
  await settleFocus()
}

function approve(item: UnsureItem): void {
  if (questionsByItem.value.has(item.id)) return
  if (appliesUnattended(item)) void decide('approve', item)
  else void discussItem(item)
}

/** The buttons and keys on the phone send the card off the way a swipe does. */
function fling(op: 'approve' | 'dismiss'): void {
  const item = selected.value
  if (!item) return
  if (locked(item)) {
    if (careRunning.value) say(t('Workspace care is running; try again when it finishes.'))
    return
  }
  if (deckRef.value) void deckRef.value.fling(op)
  else void decide(op, item)
}

function skip(): void {
  const all = waiting.value
  const item = selected.value
  if (all.length < 2 || !item) return
  const at = all.indexOf(item)
  const next = all[(at + 1) % all.length]
  select(next)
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
  focusCurrent()
}

// ── Keys ────────────────────────────────────────────────────────────────────
function move(step: 1 | -1, from = selected.value): boolean {
  const all = ordered.value
  if (!all.length) return false
  const at = from ? all.indexOf(from) : -1
  const next = all[Math.max(0, Math.min(all.length - 1, at + step))]
  if (!next || next === selected.value) return true
  select(next)
  return true
}

/** Tab can cross the other listbox without replacing the open decision. */
function onListKeydown(event: KeyboardEvent, row: UnsureItem): void {
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault()
    select(row)
    return
  }
  const key = queueKey(event)
  if (key !== 'next' && key !== 'previous') {
    // A review shortcut must never act on a different row behind focus.
    if (key && row !== selected.value) event.preventDefault()
    return
  }
  event.preventDefault()
  move(key === 'next' ? 1 : -1, row)
  void nextTick(focusCurrent)
}

function onWindowKeydown(event: KeyboardEvent): void {
  const key = queueKey(event)
  if (!props.active || !key || !root.value?.isConnected || !items.value.length) return
  if (keyBelongsElsewhere(event.target, root.value)) return
  // A menu, sheet, confirm or the file viewer over the page owns the keyboard.
  if (fileViewer.isOpen || document.querySelector('[data-dismissable-layer], [aria-modal="true"]')) return
  const item = selected.value
  if (!item) return
  // The arrows belong to the list (its own handler) so the page and the detail
  // still scroll with them; only the phone's card, which has no list, takes them.
  if (key === 'next' || key === 'previous') {
    if (!deck.value || !(event.target instanceof Node) || !root.value.contains(event.target)) return
    event.preventDefault()
    move(key === 'next' ? 1 : -1)
    say(where())
    return
  }
  event.preventDefault()
  if (key === 'skip') {
    skip()
    if (selected.value !== item) void nextTick(focusCurrent)
    return
  }
  if (questionsByItem.value.has(item.id)) return
  if (item.checked) { say(t('This one is already approved.')); return }
  if (key === 'approve') {
    if (!appliesUnattended(item)) { void discussItem(item); return }
    fling('approve')
    return
  }
  fling('dismiss')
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

// ── Lifecycle ───────────────────────────────────────────────────────────────
let releaseCare: () => void = () => {}
onMounted(() => {
  releaseCare = care.attach()
  // Opening the page always reads the list again: `show` keeps what it has
  // for the same workspace, and the file may have changed since.
  if (mountedOnWorkspace && !props.discussionChatId) void unsure.refresh()
  document.addEventListener('visibilitychange', refreshVisibleQuestions)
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
  releaseCare()
  document.removeEventListener('visibilitychange', refreshVisibleQuestions)
  window.removeEventListener('keydown', onWindowKeydown)
  resizeObserver?.disconnect()
})
function refreshVisibleQuestions() {
  if (props.active && document.visibilityState === 'visible') void refreshQuestions()
}
watch(() => props.active, active => {
  if (active) {
    void refreshQuestions()
    if (!props.discussionChatId) void unsure.refresh()
  }
})
// A new workspace is a new queue: start from its first item, with nothing to undo.
watch(() => store.activeWorkspace, () => {
  historyOpen.value = false
  commentDrafts.value = {}
  selectedId.value = ''
  selectedRaw.value = ''
  selectedPlace.value = 0
  notice.value = null
  lastAction.value = null
})
</script>

<style scoped>
.mu-questions {
  display: grid;
  gap: var(--space-2);
}
.mu-questions details {
  border-bottom: 1px solid var(--border);
  padding: var(--space-2) 0;
}
.mu-questions summary {
  align-content: center;
  min-height: 44px;
  cursor: pointer;
  font-weight: 600;
  overflow-wrap: anywhere;
}
.mu-questions details[open] summary { margin-bottom: var(--space-2); }
#mu-title:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: var(--radius-xs); }
.mu-sublist { margin: 0; padding: 0; list-style: none; }
.mu-kind--chat { border-style: dashed; }
.mu-row--approved .rq-row-title { color: var(--fg3); font-weight: 500; }
.mu .rq-queue.mu-collapsed {
  flex: none;
  min-height: 0;
  grid-template-columns: 1fr;
  grid-template-rows: auto;
}
.mu-collapsed .rq-list-pane { border: 0; }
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
.mu-discuss { align-self: flex-start; }
.mu-approved-text { flex: 1 1 100%; margin: 0; color: var(--fg2); font-size: var(--text-sm); line-height: 1.45; }
.mu-history { border-block-start: 1px solid var(--border); }
.mu-history summary {
  min-height: 44px;
  align-content: center;
  cursor: pointer;
  font-weight: 600;
}
.mu-history summary::marker { color: var(--fg3); }
.mu-history .mu-group-count { margin-inline-start: var(--space-2); color: var(--fg2); }
.mu-history li {
  display: grid;
  justify-items: start;
  padding-block-start: var(--space-3);
  border-block-end: 1px solid var(--border);
  overflow-wrap: anywhere;
  line-height: 1.5;
}
.mu-history li:last-child { border-block-end: 0; }
.mu-history .rq-link { min-height: 44px; }
</style>
