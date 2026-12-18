import { defineStore } from 'pinia'
import { ref, shallowRef, computed, nextTick, onScopeDispose, watch, toRaw, reactive } from 'vue'
import { api } from '../lib/api'
import { UPDATE_TOAST_SEEN_KEY } from '../lib/releaseKeys'
import {
  composeAttachmentBlock,
  parseImageUploadResults,
  postFormWithProgress,
  type AttachedFile,
  type ImageUploadResult,
  type UploadNotice,
  type UploadProgressHandler,
} from '../lib/chatAttachments'
import { buildFixPrompt } from '../lib/fixError'
import { isQuickEntryPage } from '../lib/quickPanelBridge'
import { hasAutomaticRetry } from '../lib/homeLanes'
import { isCareChat } from '../lib/automationWorkspace'
import { isPlausibleFilePath } from '../lib/filePaths'
import { activityLines, permissionActivityLine } from '../lib/chatActivity'
import {
  SUBAGENT_STEP_LIMIT,
  addSubagentStep,
  isSubagentCallName,
  newSubagentCard,
  rememberSubagentCall,
  settleSubagentCard,
  subagentTitle,
  type SubagentCard,
} from '../lib/subagentCard'
import {
  newShellCard,
  rememberShellCall,
  settleShellCard,
  shellTitle,
  type ShellCard,
} from '../lib/shellCard'
import { scheduleCardFromResult, type ScheduleCardRef } from '../lib/scheduleCard'
import { useTaskSignalsStore } from './taskSignals'
import { isRateLimitTelemetry } from '../lib/rateLimit'
import { isCompactedStatus, stampAfter, type LiveContextReport } from '../lib/contextUsage'
import {
  isRestartDrainMessage,
  reloadWhenServerReady,
  restartMessageForDisplay,
} from '../lib/serverRestart'
import { apiErrorMessage, errorMessage, errorPayload } from '../lib/errorMessage'
import { nativeHaptic } from '../lib/pwaPlatform'
import { foregroundPushDecision } from '../lib/foregroundPush'
import { notificationOnScreen, type ForegroundNotice } from '../lib/notificationSurface'
import { applyKeyboardSettings } from '../composables/useKeyboardSettings'
import { applyAppearanceSettings } from '../composables/useAppearanceSettings'
import { clearChatDraft, readChatDraft, readOrphanCandidates, writeChatDraft, type OrphanDraft } from '../lib/chatDrafts'
import { isMemoryProject, isMemoryPassChat, memoryPassNeedsAttention as memoryPassNeedsAttentionFor } from '../lib/memoryPass'
import { memoryInsights, type MemoryInsight } from '../lib/memoryInsights'
import type {
  ArchiveChatResponse,
  ArchivedWorkspace,
  ArchivedWorkspacesResponse,
  ProjectDeleteReport,
  ProjectInfo,
  ChatAction,
  ChatInfo,
  ChatPinState,
  ChatPostprocess,
  ChatMessage,
  WsEvent,
  EventsWsMessage,
  InAppToast,
  PackageStatus,
  PendingPermission,
  RuntimeProvider,
  ClaudeTrimOption,
  WorkspaceInfo,
  WorkspacePatch,
  WorkspaceName,
  WorkspaceProviderOption,
  WorkspacesResponse,
} from '../lib/types'
import { isChatAction, normalizeChatActions } from '../lib/chatActions'
import { checkingHealth, failedHealth, readyHealth, type SourceHealth } from '../lib/sourceHealth'

/** Model/provider a new chat should start on instead of the workspace default. */
export interface NewChatRuntime {
  model: string
  provider: RuntimeProvider
}
import {
  chatWsReconnectDelayMs,
  isTerminalWsClose,
  shouldReconnectActiveChatOnStreamingStarted,
} from '../lib/chatWs'
import {
  dropSupersededLiveTail,
  hasRenderedFinalAnswer,
  historySignature,
  isSettledHistoryRow,
  mergeMessageFields,
  mergeMetadata,
  normalizeMessages,
  pruneOrphanOptimisticUsers,
  queuedTextAlreadyRendered,
  toChatMessage,
  toolIcon,
  type ServerRow,
} from '../lib/chatHistory'
import {
  mirroredPendingQuestion,
  parseCapabilityQuestion,
  parseQuestions,
  questionsSignature,
  type ActiveQuestion,
  type CapabilityQuestion,
} from '../lib/chatQuestions'
import { ChatPinConflict, createChatAnnotations, type PreparedMessage } from './chatAnnotations'
import { spellingHints, type LiveDictation } from '../lib/liveDictation'

// Moved to focused modules; re-exported so importers of this store keep
// resolving them. `lib/chatWs.ts` owns the reconnect policy and
// `lib/safeList.ts` the checked list write.
export {
  chatWsReconnectDelayMs,
  isTerminalWsClose,
  shouldReconnectActiveChatOnStreamingStarted,
}
export { setListIndex } from '../lib/safeList'

// Must match `_DEFAULT_CHAT_TITLE` on the server: `_is_empty_chat` uses it to
// tell an abandoned draft from a chat the user deliberately named.
const DEFAULT_CHAT_TITLE = 'New Chat'

/**
 * The boot's draft candidates whose chat is gone for good.
 *
 * The boot reads the active-only chat list, which leaves out archived chats, but
 * their drafts are kept for 14 days. So a candidate is only an orphan when the
 * full list does not name its chat either. No candidates means no request; a
 * failed read offers nothing rather than guessing.
 */
async function unrecoverableOrphans(candidates: OrphanDraft[]): Promise<OrphanDraft[]> {
  if (candidates.length === 0) return candidates
  const all = await api.get<ChatInfo[]>('/api/chats').catch(() => null)
  if (!all) return []
  const known = new Set(all.map(chat => chat.chat_id))
  return candidates.filter(orphan => !known.has(orphan.chatId))
}

export const useProjectStore = defineStore('projects', () => {
  // Every one-shot timer the store schedules for itself (retries, debounces,
  // expiries). A bare setTimeout outlives the store: dispose cannot reach it,
  // so a retry loop would resume and keep calling the API after teardown.
  // Routing them through here lets dispose cancel them all.
  let disposed = false
  const storeTimers = new Set<ReturnType<typeof setTimeout>>()
  function scheduleTimer(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
    const id = setTimeout(() => {
      storeTimers.delete(id)
      if (!disposed) fn()
    }, ms)
    if (!disposed) storeTimers.add(id)
    return id
  }
  function cancelTimer(id: ReturnType<typeof setTimeout> | undefined): void {
    if (id === undefined) return
    clearTimeout(id)
    storeTimers.delete(id)
  }
  // Resolves after `ms`. A disposed store's sleep never resolves, so a retry
  // loop awaiting one stops there instead of making its next request.
  function sleep(ms: number): Promise<void> {
    return new Promise(resolve => { scheduleTimer(resolve, ms) })
  }

  const projects = ref<ProjectInfo[]>([])
  const chats = ref<ChatInfo[]>([])
  const workspaces = ref<WorkspaceInfo[]>([])
  const workspaceRegistryStatus = ref<'loading' | 'ready' | 'error'>('loading')
  const workspaceRegistryError = ref('')
  let workspaceRegistryEpoch = 0
  let workspaceMutationsPending = 0
  let deferredWorkspaceRead: {
    promise: Promise<WorkspacesResponse>
    resolve: (value: WorkspacesResponse | PromiseLike<WorkspacesResponse>) => void
    reject: (reason: unknown) => void
  } | undefined

  function invalidateWorkspaceRegistry(): number {
    const epoch = ++workspaceRegistryEpoch
    workspaceRegistryStatus.value = 'loading'
    if (epoch === workspaceRegistryEpoch) workspaceRegistryError.value = ''
    return epoch
  }

  function validWorkspaceRegistry(value: unknown): value is WorkspaceInfo[] {
    if (!Array.isArray(value)) return false
    const names = new Set<string>()
    return value.every(item => {
      if (!item || typeof item !== 'object' || typeof item.name !== 'string' || !item.name.trim() || names.has(item.name)) return false
      names.add(item.name)
      return true
    })
  }

  function legacyWorkspaceList(value: unknown): WorkspaceInfo[] {
    return Array.isArray(value) && value.every(item => item && typeof item === 'object') ? value : []
  }

  function workspaceRegistryFailure(epoch: number): void {
    if (epoch !== workspaceRegistryEpoch || workspaceMutationsPending) return
    workspaceRegistryError.value = 'Could not load workspaces.'
    if (epoch === workspaceRegistryEpoch && !workspaceMutationsPending) workspaceRegistryStatus.value = 'error'
  }

  function beginWorkspaceMutation(): number {
    workspaceMutationsPending++
    return invalidateWorkspaceRegistry()
  }

  function endWorkspaceMutation(): void {
    workspaceMutationsPending--
    if (!workspaceMutationsPending) {
      const deferred = deferredWorkspaceRead
      deferredWorkspaceRead = undefined
      const read = readWorkspaceRegistry(false, !deferred)
      if (deferred) read.then(deferred.resolve, deferred.reject)
      else void read.catch(() => {})
    }
  }

  async function readWorkspaceRegistry(bootstrap = false, preserveOnMalformed = false): Promise<WorkspacesResponse> {
    if (workspaceMutationsPending) {
      if (!deferredWorkspaceRead) {
        let resolve!: (value: WorkspacesResponse | PromiseLike<WorkspacesResponse>) => void
        let reject!: (reason: unknown) => void
        const promise = new Promise<WorkspacesResponse>((ok, fail) => { resolve = ok; reject = fail })
        deferredWorkspaceRead = { promise, resolve, reject }
      }
      return deferredWorkspaceRead.promise
    }
    const epoch = invalidateWorkspaceRegistry()
    try {
      const res = await api.get<WorkspacesResponse>('/api/workspaces')
      if (epoch !== workspaceRegistryEpoch) return res
      const valid = validWorkspaceRegistry(res?.workspaces)
      if (!res || (!valid && preserveOnMalformed)) {
        workspaceRegistryFailure(epoch)
        return res
      }
      workspaces.value = legacyWorkspaceList(res.workspaces)
      if (epoch !== workspaceRegistryEpoch) return res
      workspaceProviderOptions.value = res.provider_options?.length
        ? res.provider_options
        : [{ value: 'claude', label: 'Claude', short_label: 'Claude Code' }]
      claudeTrimOptions.value = res.claude_trim_options ?? claudeTrimOptions.value
      if (epoch !== workspaceRegistryEpoch) return res
      const names = (bootstrap ? workspaceOptions.value : workspaces.value).map(w => w.name)
      if ((!bootstrap || workspaces.value.length > 0) && activeWorkspace.value && !names.includes(activeWorkspace.value)) {
        activeWorkspace.value = res.active || names[0] || 'personal'
      }
      if (!valid) workspaceRegistryFailure(epoch)
      else if (epoch === workspaceRegistryEpoch && !workspaceMutationsPending) workspaceRegistryStatus.value = 'ready'
      return res
    } catch (error) {
      workspaceRegistryFailure(epoch)
      throw error
    }
  }
  const workspaceProviderOptions = ref<WorkspaceProviderOption[]>([
    { value: 'claude', label: 'Claude', short_label: 'Claude Code' },
  ])
  // The engine's Claude context-trim catalog (Settings > Workspace card). Kept from the last response that carried it.
  const claudeTrimOptions = ref<ClaudeTrimOption[]>([])
  const activeWorkspace = ref<WorkspaceName>('personal')
  const workspaceScopeReady = computed(() => workspaceRegistryStatus.value === 'ready'
    && workspaces.value.some(workspace => workspace.name === activeWorkspace.value))
  // Registry reconciliation and restoring saved state are not user navigation.
  const lastWorkspaceSwitch = ref<{ workspace: WorkspaceName } | null>(null)
  let workspaceSelectionEpoch = 0
  watch(activeWorkspace, () => { workspaceSelectionEpoch++ }, { flush: 'sync' })
  const activeChatId = ref<string | null>(null)
  // App-wide read of the active workspace's delegated tasks: the sidebar's
  // review count and Home's "needs you" tier. Re-read on boot, on a workspace
  // switch, on every events snapshot (connect and reconnect) and whenever the
  // engine says the active workspace's board moved (`tasks_changed`).
  const taskSignals = useTaskSignalsStore()
  function reloadTaskSignals(): void {
    void taskSignals.reload(activeWorkspace.value)
  }
  // False until the first fetchAll() resolves. Gates the home empty state so
  // a restored active chat does not flash a blank placeholder.
  const bootstrapped = ref(false)
  // Whether the active-chat list could be read, as opposed to what it said.
  const chatsHealth = ref<SourceHealth>(checkingHealth())
  // Every switch re-reads, whichever path made it (the scope menu, a deep link
  // into another workspace's chat, a new chat there). Boot reads from
  // `fetchAll` once the workspace is known, so a value restored from local
  // storage before then does not fetch a board nobody is looking at.
  watch(activeWorkspace, () => {
    if (bootstrapped.value) reloadTaskSignals()
  })
  const messages = ref<Record<string, ChatMessage[]>>({})
  const unknownRecoveryOutcomes = ref<Record<string, boolean>>({})
  const recoveryInFlight = ref(new Set<string>())
  const recoveryOutcomeStorageUnavailable = ref(false)
  const recoveryKeyPrefix = 'ciao-unknown-recovery:'
  function recoveryKeys(chatId?: string) {
    const prefix = chatId === undefined ? recoveryKeyPrefix : `${recoveryKeyPrefix}${encodeURIComponent(chatId)}:`
    return Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i))
      .filter((key): key is string => key !== null && key.startsWith(prefix))
  }
  function refreshRecoveryOutcomes() {
    const ids = recoveryKeys().map(key => decodeURIComponent(key.slice(recoveryKeyPrefix.length).split(':')[0]))
    unknownRecoveryOutcomes.value = Object.fromEntries(ids.map(id => [id, true]))
  }
  try {
    refreshRecoveryOutcomes()
  } catch { recoveryOutcomeStorageUnavailable.value = true }
  const onRecoveryStorage = (event: StorageEvent) => {
    if (event.key === null || event.key.startsWith(recoveryKeyPrefix)) {
      try { refreshRecoveryOutcomes() } catch { recoveryOutcomeStorageUnavailable.value = true }
    }
  }
  window.addEventListener('storage', onRecoveryStorage)
  onScopeDispose(() => window.removeEventListener('storage', onRecoveryStorage))
  // History is loaded independently after a chat becomes active. Keep this
  // separate from `messages` so cached text can render immediately while the
  // authoritative session history is still on the way.
  const loadingMessages = ref<Record<string, boolean>>({})
  // Only this open's successful history read can confirm an empty composer.
  // A failed request also dismisses the skeleton, revealing the local cache.
  const confirmedEmptyHistory = ref(new Set<string>())
  function hasConfirmedEmptyHistory(chatId: string): boolean {
    return confirmedEmptyHistory.value.has(chatId)
  }
  const messageLoadGenerations = new Map<string, symbol>()
  // The chat activity stamp (`last_activity_at`, else `created_at`) each
  // cached transcript reflects: the value the chat list held when the newest
  // applied /messages request was issued. cachedHistoryIsCurrent compares it
  // with the list's current value to tell an unchanged cache from one that a
  // turn finished while the chat was closed has outdated.
  const historySyncedActivity = new Map<string, string>()
  // Per chat, how many turn starts this page has heard of (chat_streaming_started
  // on the events socket, a fresh user_echo on the chat socket). A history
  // response issued before the latest start cannot speak for that turn.
  const streamStartEpochs = new Map<string, number>()
  function noteStreamStart(chatId: string): void {
    delete pendingFinal.value[chatId]
    delete pendingTrace.value[chatId]
    streamStartEpochs.set(chatId, (streamStartEpochs.get(chatId) || 0) + 1)
  }
  // Chats whose cached transcript an open judged possibly stale. messagesFor()
  // hides it, so the panel shows its loading state rather than an old tail
  // (the user's last message with no reply) until the next history response
  // lands. Store internals keep reading `messages` itself.
  const staleHistoryHidden = ref<Record<string, true>>({})
  // Per-chat request order for /messages. Responses can return out of order
  // (a poll issued before the answer persisted, resolving after the reconcile
  // fetch); an older one must not overwrite rows a newer one already applied.
  const messageRequestsIssued = new Map<string, number>()
  const messageRequestsApplied = new Map<string, number>()
  // Pagination state for envelope-mode history loads (see loadMessagesFromServer).
  const historyMeta = ref<Record<string, { total: number; hasMore: boolean; nextOffset: number | null; limit: number } | undefined>>({})
  const loadingOlder = ref<Record<string, boolean>>({})
  const partRequests = new Map<string, Promise<void>>()
  const sockets = ref<Record<string, WebSocket>>({})
  const streaming = ref<Record<string, boolean>>({})
  const streamingText = ref<Record<string, string>>({})
  // A socket answer can precede both the broker's done event and the
  // transcript write. Track the exact row so a later turn never inherits it.
  const pendingFinal = ref<Record<string, ChatMessage | undefined>>({})
  const pendingTrace = ref<Record<string, StreamEntry[] | undefined>>({})
  const streamingTextPhase = ref<Record<string, ChatMessage['phase']>>({})
  // Per chat, the subagent call whose own event (text, thinking, tool call or
  // result with `parent_tool_use_id`) arrived after the main agent's last one.
  // Set means the main agent is quiet while that subagent works: the live
  // Working line says so instead of naming a step the main agent finished.
  const liveSubagentActivity = ref<Record<string, string>>({})
  // Per-chat in-flight thinking buffer. Mirrors `streamingText` but for
  // `thinking_delta` events: we accumulate the model's reasoning text and
  // commit it as a `kind: 'thinking'` timeline entry the moment a visible
  // text delta or tool_use starts (i.e. thinking has ended). Without this
  // buffer, intermediate thinking blocks emitted by some models would
  // disappear entirely (they used to be silently dropped at end-of-stream).
  const streamingThinking = ref<Record<string, string>>({})
  // Per-chat live token totals for the in-flight turn, fed by `token_usage`
  // WS events. Cleared on turn start and result. Drives the running token
  // count in the "Working..." trace meta.
  const liveUsage = ref<Record<string, { input: number; output: number }>>({})
  // Per-chat epoch millis when the current turn started streaming. Powers the
  // live elapsed timer in the "Working..." trace meta. Cleared on result.
  const streamStartedAt = ref<Record<string, number>>({})
  // Everything staged against the next message (pending images, pending file
  // and chat comments), plus durable per-file comments, pinned files and
  // auto-pin dismissals, lives in `stores/chatAnnotations.ts` together with the
  // localStorage keys that back them. The refs below ARE that module's refs —
  // it is a plain factory, not a second Pinia store — so the names this store
  // returns behave exactly as when they were declared here.
  //
  // Chat pins are server-owned: the factory resolves chat-vs-project ownership
  // from the actual chat rows and routes chat pin writes through a PATCH.
  const annotations = createChatAnnotations({
    activeChatId,
    ownerOf: (id) => (chats.value.some(c => c.chat_id === id) ? 'chat' : 'project'),
    mutateChatPin: (chatId, path, expectedRevision) => patchChatPin(chatId, path, expectedRevision),
    notifyPinError: (_chatId, message) => {
      pushErrorToast('Could not update pinned file', message)
    },
  })
  const {
    pendingImages,
    pendingComments,
    pendingChatComments,
    pendingImagesFor,
    pendingFilesFor,
    addPendingFiles,
    removePendingFile,
    pendingCommentsFor,
    pendingChatCommentsFor,
    fileComments,
    addPendingImageRefs,
    removePendingImage,
    clearPendingImages,
    addPendingComment,
    removePendingComment,
    clearPendingComments,
    fileCommentsFor,
    removeFileComment,
    updateFileComment,
    pinFile,
    unpinFile,
    pinnedFileFor,
    applyChatPinState,
    applyChatPinsSnapshot,
    dropChatPinState,
    pruneChatPins,
    isChatPinPending,
    addPendingChatComment,
    removePendingChatComment,
    clearPendingChatComments,
    updatePendingChatComment,
    addPendingChatCommentImage,
    removePendingChatCommentImage,
    addFileCommentImage,
    removeFileCommentImage,
    prepareMessage,
    consumePreparedAttachments,
  } = annotations
  // 'filecard' carries a file-write tool call (Write/Edit/MultiEdit/NotebookEdit).
  // It breaks contiguous 'tool' groups so the PWA can render a standalone
  // clickable card with a preview link instead of folding it into _activity.
  type StreamEntry =
    // `tool_use_ids` / `failed` carry one slot per activity line, kept aligned
    // with `content`'s lines by `_pushToolLine`; a `tool_result` frame for an
    // id sets its slot's `failed` (#1416).
    | { kind: 'tool'; content: string; tool_use_ids?: Array<string | undefined>; failed?: boolean[]; workflow_tool_use_id?: string }
    | { kind: 'thinking'; content: string }
    | { kind: 'text'; content: string; phase?: ChatMessage['phase'] }
    | { kind: 'filecard'; content: string; file_path: string; action: string; tool: string; tool_use_id?: string }
    | { kind: 'status'; content: string }
    // One subagent call; its children are in `card.steps`, not in the trace lines.
    // `started_at` is when the live card was created (epoch ms): the running-work elapsed time.
    | { kind: 'subagent'; card: SubagentCard; started_at?: number; workflow_tool_use_id?: string }
    // One shell call; its output tail and state are on the card, not in the trace lines.
    | { kind: 'shell'; card: ShellCard; started_at?: number }
    // A schedule the call saved; the card reads its live state from the schedules list.
    | { kind: 'schedule'; card: ScheduleCardRef }
  const streamingTimeline = ref<Record<string, StreamEntry[]>>({})  // per-chat interleaved tool/text entries
  // per-chat ids of refused calls this turn; the live label reads them (#1618)
  const deniedToolUseIds = ref<Record<string, string[]>>({})
  const unread = ref<Record<string, number>>({})  // per-chat unread assistant message count
  // Per-chat truncated text of the last assistant response, from the same
  // `chat_result_ready` snippet already used for the toast body. Session-only
  // (not persisted, not backfilled from `/api/chats`): a chat that finished
  // before this tab loaded shows no preview until its next turn completes.
  // Each entry is stamped with the chat's activity time as of the event, so
  // chatLastSnippet can tell a live snippet from one that has since been
  // superseded by a fresher server record (a missed event while the WS was
  // down must not keep an old preview pinned over the newer persisted one).
  const lastResultSnippet = ref<Record<string, string>>({})
  const lastResultSnippetAt = ref<Record<string, string>>({})
  // Chats whose snippet was stamped with client receipt time (the event
  // arrived before the chat existed in the local list, so its server
  // activity time was unknown). Receipt time has millisecond precision and
  // the backend truncates activity to whole seconds, so a delayed delivery
  // would otherwise keep the stale cached snippet authoritative forever —
  // the first reconcile of the chat rebases the stamp to its real
  // last_activity_at.
  const lastResultSnippetNeedsRebase = new Set<string>()
  // Per-chat "broker is running for this chat" flag, driven by /ws/events.
  // Distinct from `streaming` (which only fires for the chat whose per-chat
  // WS is open). projectStreaming is what powers sidebar dots on inactive
  // chats and projects.
  const projectStreaming = ref<Record<string, boolean>>({})
  // Chats whose running stream is a between-turns wake (background work
  // finished, no user row drove it). The turn before it already settled, so
  // it keeps rendering instead of yielding to the live trace.
  const wakeStreaming = ref<Record<string, boolean>>({})
  // Full-screen restart overlay while the server drains active chats and
  // relaunches. Driven by /ws/events `server_restarting` (and the same
  // signal on the per-chat socket when a send is rejected mid-drain).
  const serverRestarting = ref(false)
  const serverRestartMessage = ref('')
  type QueuedMessage = { id: string; text: string; images?: string[]; waiting?: boolean; settling?: boolean }
  function makeQueuedId(): string {
    if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) {
      return crypto.randomUUID()
    }
    return `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`
  }
  // Locally-tracked queued user messages (sent while a response was already
  // streaming). Cleared when the server echoes them back as a user_echo at
  // flush time, or on result when the queue ends up empty.
  const queuedMessages = ref<Record<string, QueuedMessage[]>>({})
  const QUEUE_HOLD_MS = 30_000

  function queueChip(entry: Omit<QueuedMessage, 'id'> & { id?: string }): QueuedMessage {
    const chip: QueuedMessage = {
      id: entry.id || makeQueuedId(),
      text: (entry.text || '').trim(),
      images: entry.images?.length ? [...entry.images] : undefined,
      waiting: Boolean(entry.waiting),
    }
    if (!chip.waiting || !entry.settling) return chip
    // A lost release frame must not strand manual retry. Expire only this
    // snapshot, never a newer hold for the same id, and never auto-send.
    const held = reactive({ ...chip, settling: true })
    scheduleTimer(() => { held.settling = false }, QUEUE_HOLD_MS)
    return held
  }
  type SendFrame = {
    type: 'message'
    text: string
    send_id: string
    images?: string[]
    origin?: 'retry'
    mode?: 'queue'
    entry_id?: string
  }
  // Queue snapshots can arrive between our write and its acknowledgement.
  // Keep the actual frames independently of both chips and composer drafts.
  type RetainedSend = SendFrame & { rejection?: string }
  const outstanding = ref<Record<string, RetainedSend[]>>({})
  const sendingIds = ref(new Set<string>())
  const optimisticStreamOwner: Record<string, string> = {}

  // Tab-scoped: reloading must preserve an unconfirmed send, while another
  // open tab must not claim it. Restore only composer message fields.
  try {
    const saved = JSON.parse(sessionStorage.getItem('ciao-unconfirmed-messages') || '{}')
    for (const [chatId, frames] of Object.entries(saved)) {
      if (!Array.isArray(frames)) continue
      for (const f of frames) {
        if (typeof f?.send_id !== 'string' || !f.send_id || typeof f.text !== 'string') continue
        const frame: RetainedSend = { type: 'message', send_id: f.send_id, text: f.text }
        if (typeof f.rejection === 'string') frame.rejection = f.rejection
        if (Array.isArray(f.images) && f.images.every((v: unknown) => typeof v === 'string')) frame.images = f.images
        if (f.origin === 'retry') frame.origin = 'retry'
        if (typeof f.entry_id === 'string' && f.entry_id) {
          frame.entry_id = f.entry_id
          frame.mode = 'queue'
        }
        const list = outstanding.value[chatId] ||= []
        list.push(frame)
      }
    }
  } catch { /* storage unavailable or invalid */ }

  function persistFrames() {
    try { sessionStorage.setItem('ciao-unconfirmed-messages', JSON.stringify(outstanding.value)) } catch { /* in-memory copy remains */ }
  }

  function retainFrame(chatId: string, frame: SendFrame) {
    const list = outstanding.value[chatId] ||= []
    if (!list.some(f => f.send_id === frame.send_id)) {
      list.push(frame)
      persistFrames()
    }
  }

  function unsentFor(chatId: string) {
    return (outstanding.value[chatId] || []).filter(frame => !sendingIds.value.has(frame.send_id))
  }

  function settleFrame(chatId: string, sendId?: string, entryId?: string) {
    const frames = outstanding.value[chatId]
    if (!frames || (!sendId && !entryId)) return
    const index = frames.findIndex(f => sendId ? f.send_id === sendId : f.entry_id === entryId)
    if (index < 0) return
    const [frame] = frames.splice(index, 1)
    sendingIds.value.delete(frame.send_id)
    if (!frames.length) delete outstanding.value[chatId]
    persistFrames()
    return frame
  }

  function releaseFrames(chatId: string) {
    const latest = unackedSends[chatId]
    if (latest) {
      retainFrame(chatId, frameForUnacked(latest))
      acknowledgeSend(chatId, latest.id)
      dropOptimisticTurn(chatId, latest.id)
    }
    for (const frame of outstanding.value[chatId] || []) {
      sendingIds.value.delete(frame.send_id)
      if (frame.entry_id) removeQueuedById(chatId, frame.entry_id)
    }
  }

  function retryUnsent(chatId: string, sendId: string) {
    const frame = unsentFor(chatId).find(f => f.send_id === sendId)
    // A missing receipt isn't proof of rejection: the server can age its
    // dedupe record out, and running an old prompt again could repeat work.
    if (!frame?.rejection) return
    if (activeQuestions.value[chatId]?.some(q => q.requestId) && !nativeQuestionIsDead(chatId)) {
      toastQuestionBlocksSend(chatId)
      return
    }
    connectWs(chatId)
    const ws = sockets.value[chatId]
    if (ws?.readyState !== WebSocket.OPEN) {
      pushErrorToast('Message not sent', 'The chat is reconnecting. Retry once connected.')
      return
    }
    const { rejection, ...payload } = frame
    delete frame.rejection
    persistFrames()
    try {
      ws.send(JSON.stringify(payload))
    } catch {
      frame.rejection = rejection
      persistFrames()
      return
    }
    sendingIds.value.add(sendId)
  }

  function dismissUnsent(chatId: string, sendId: string) {
    if (!sendingIds.value.has(sendId)) settleFrame(chatId, sendId)
  }

  function rejectSend(chatId: string, id: string, reason: string) {
    const tracked = unackedSends[chatId]
    let frame = outstanding.value[chatId]?.find(f => f.send_id === id)
    if (!frame && tracked?.id === id) {
      frame = frameForUnacked(tracked)
      retainFrame(chatId, frame)
    }
    if (!frame) return
    frame.rejection = reason || 'The engine did not accept this message.'
    persistFrames()
    sendingIds.value.delete(id)
    if (frame.entry_id) removeQueuedById(chatId, frame.entry_id)
    acknowledgeSend(chatId, id)
    dropOptimisticTurn(chatId, id)
  }

  function dropOptimisticTurn(chatId: string, id: string) {
    const msgs = messages.value[chatId] || []
    messages.value[chatId] = msgs.filter(m => !(m.role === 'user' && m.send_id === id && m.turn_index == null && m.i == null))
    if (optimisticStreamOwner[chatId] === id && !projectStreaming.value[chatId]) clearStreamingState(chatId)
  }
  const pendingQueueTakes = ref<Record<string, Array<{ entry_id: string; text: string; images?: string[] }>>>({})
  const queueTakeFailures = ref<Record<string, number>>({})
  const queuedTakeAcks: Record<string, Set<string>> = {}
  const acknowledgedQueueTakes: Record<string, Set<string>> = {}
  // Pending Auto-mode permission prompts keyed by chat_id. The chat bubble
  // renders Approve/Deny buttons for each entry; clicking sends a
  // `permission_response` on the per-chat WS and waits for the provider ack.
  const pendingPermissions = ref<Record<string, PendingPermission[]>>({})
  type PermissionResponse = {
    requestId: string
    sessionId: string
    approved: boolean
    reason: string
  }
  type PermissionSubmission = PermissionResponse & {
    pending: boolean
    queued: boolean
    error: string
    retryable: boolean
  }
  const permissionSubmissions = ref<Record<string, PermissionSubmission>>({})
  // Responses can be acknowledged after their socket disappears. Keep their
  // complete frames in memory only, keyed by chat + request, and flush them
  // when that chat reconnects. Never persist answers, reasons, or verdicts.
  const queuedPermissionResponses = new Map<string, PermissionResponse>()
  // Per-project "new chat is being created" flag so UI can disable buttons
  // and prevent double-clicks while the POST is in flight.
  const creatingChatProjectIds = ref<Record<string, boolean>>({})
  // Optimistic archiving: chats whose archive POST is in flight. They are
  // removed from active lists immediately and shown in the home "archiving…"
  // queue so the chat panel can close without waiting for the server's disk
  // work (the transcript write). The map is keyed by chat_id
  // and cleared on success (including Memory Queue capture) or on
  // failure (archived is rolled back, row reappears).
  const archivingChats = ref<Record<string, boolean>>({})
  // The POST often finishes before Home mounts. Keep a short receipt per
  // workspace, separate from real work and the double-submit guard.
  const ARCHIVE_RECEIPT_MS = 4000
  const archiveReceipts = reactive(new Map<string, number>())
  const archiveTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const recentArchiveCount = computed(() => archiveReceipts.get(activeWorkspace.value) ?? 0)
  function acknowledgeArchive(workspace: string) {
    archiveReceipts.set(workspace, (archiveReceipts.get(workspace) ?? 0) + 1)
    clearTimeout(archiveTimers.get(workspace))
    archiveTimers.set(workspace, setTimeout(() => {
      archiveReceipts.delete(workspace)
      archiveTimers.delete(workspace)
    }, ARCHIVE_RECEIPT_MS))
  }
  onScopeDispose(() => archiveTimers.forEach(timer => clearTimeout(timer)))
  // Chats this client has flipped to `archived: true` locally — optimistically
  // in `archiveChat`, or from a `chat_archived` event — that no `/api/chats`
  // payload has confirmed yet. Every list refresh replaces `chats.value`
  // wholesale, so a GET issued before the archive landed on the server (the 15s
  // poll, or the refresh the `chat_result_ready`
  // handler fires) resolves with `archived: false` and puts the row back in the
  // sidebar until the next refresh — the archive flicker. `applyPendingArchived`
  // re-applies the local truth to every payload; entries clear as soon as the
  // server agrees (or the chat is gone), and on rollback when the POST fails.
  // A Set, not a Record: the keys are chat ids straight off the websocket, and
  // `obj[id] = true` with `id === "__proto__"` walks up Object.prototype.
  const pendingArchived = ref<Set<string>>(new Set())
  // Not reactive UI state, just an in-flight guard: `creatingChatProjectIds`
  // is a display flag consumers can ignore (a second click landing before
  // Vue re-renders, a duplicated keyboard handler), so a second createChat()
  // call for the same project could still fire before the first POST
  // resolves. The server's create_chat sweeps other empty "New Chat" shells
  // on every call, so two overlapping calls raced each other's chat out of
  // existence right as the panel switched to it. Keying the pending promise
  // by project makes a second call join the first instead of double-posting.
  const pendingChatCreations: Record<string, Promise<ChatInfo>> = {}
  const pendingFindingKeys = new Map<string, string>()
  const isolatedChatCreations = new Set<string>()
  // A chat created for an attended draft whose local write failed. Only this
  // browser-created shell is eligible for retry; never overwrite another draft.
  const unsavedAttendedChats = new Map<string, ChatInfo & { draft_prompt?: string }>()
  const mountedChats = new Map<string, number>()
  function registerMountedChat(chatId: string): () => void {
    mountedChats.set(chatId, (mountedChats.get(chatId) ?? 0) + 1)
    return () => {
      const remaining = (mountedChats.get(chatId) ?? 1) - 1
      if (remaining) mountedChats.set(chatId, remaining)
      else mountedChats.delete(chatId)
    }
  }
  // A mounted Home composer can stop an automatic open from navigating away.
  const homeDraftGuards = new Set<() => boolean>()
  function registerHomeDraftGuard(guard: () => boolean): () => void {
    homeDraftGuards.add(guard)
    return () => { homeDraftGuards.delete(guard) }
  }
  function hasHomeDraft(): boolean {
    return [...homeDraftGuards].some(guard => guard())
  }
  const chatMutationQueues = new Map<string, Promise<unknown>>()
  const pendingChatModeWrites = ref<Record<string, number>>({})

  function enqueueChatMutation<T>(chatId: string, operation: () => Promise<T>): Promise<T> {
    const previous = chatMutationQueues.get(chatId) || Promise.resolve()
    const current = previous.catch(() => {}).then(operation)
    chatMutationQueues.set(chatId, current)
    void current.finally(() => {
      if (chatMutationQueues.get(chatId) === current) chatMutationQueues.delete(chatId)
    }).catch(() => {})
    return current
  }
  // AskUserQuestion arrives from headless providers with empty answers, so the
  // PWA renders its own picker above the composer. Native V2 forms remain
  // active until an acknowledged reply/cancel; legacy cards without a request
  // id are cleared by the next ordinary message.
  const activeQuestions = ref<Record<string, ActiveQuestion[]>>({})
  const questionBlockToastIds: Record<string, number> = {}
  type QuestionResponse = {
    requestId: string
    sessionId: string
    action: 'reply' | 'cancel'
    answers: Record<string, string[]>
  }
  type QuestionSubmission = QuestionResponse & {
    pending: boolean
    queued: boolean
    error: string
    retryable: boolean
  }
  const questionSubmissions = ref<Record<string, QuestionSubmission>>({})
  // A native form blocks the turn until the server acknowledges its response.
  // Keep the complete frame outside reactive card state so a reconnect can
  // flush it without persisting potentially sensitive answers to localStorage.
  const queuedQuestionResponses = new Map<string, QuestionResponse>()
  const questionSubmissionTimers: Record<string, ReturnType<typeof setTimeout>> = {}
  const permissionSubmissionTimers: Record<string, ReturnType<typeof setTimeout>> = {}
  const RESPONSE_ACK_TIMEOUT_MS = 15_000

  function responseKey(
    chatId: string,
    requestId: string,
    sessionId = '',
  ) {
    return `${chatId}\u0000${sessionId}\u0000${requestId}`
  }

  function clearResponseTimer(
    timers: Record<string, ReturnType<typeof setTimeout>>,
    chatId: string,
    requestId: string,
    sessionId = '',
  ) {
    const key = responseKey(chatId, requestId, sessionId)
    const timer = timers[key]
    if (timer !== undefined) {
      cancelTimer(timer)
      delete timers[key]
    }
  }

  function armResponseTimer(
    timers: Record<string, ReturnType<typeof setTimeout>>,
    chatId: string,
    requestId: string,
    sessionId: string,
    onTimeout: () => void,
  ) {
    clearResponseTimer(timers, chatId, requestId, sessionId)
    const key = responseKey(chatId, requestId, sessionId)
    timers[key] = scheduleTimer(() => {
      delete timers[key]
      onTimeout()
    }, RESPONSE_ACK_TIMEOUT_MS)
  }

  function clearQuestionSubmissionTimer(
    chatId: string,
    requestId: string,
    sessionId = '',
  ) {
    clearResponseTimer(
      questionSubmissionTimers,
      chatId,
      requestId,
      sessionId,
    )
  }

  function armQuestionSubmissionTimer(
    chatId: string,
    requestId: string,
    sessionId: string,
  ) {
    armResponseTimer(
      questionSubmissionTimers,
      chatId,
      requestId,
      sessionId,
      () => {
        const current = questionSubmissions.value[chatId]
        if (
          !current
          || current.requestId !== requestId
          || (sessionId && current.sessionId !== sessionId)
          || !current.pending
        ) return
        queuedQuestionResponses.set(
          responseKey(chatId, requestId, current.sessionId),
          {
            requestId: current.requestId,
            sessionId: current.sessionId,
            action: current.action,
            answers: current.answers,
          },
        )
        questionSubmissions.value[chatId] = {
          ...current,
          pending: false,
          // Keep the in-memory frame queued. A reconnect after this timeout must
          // still deliver it; timeout only makes the card explicitly retryable.
          queued: true,
          error: 'No acknowledgement arrived; try again.',
        }
      },
    )
  }

  // Signatures of AskUserQuestion pickers the user has already answered or
  // dismissed this session, keyed by chat. Native cards remain visible until
  // the server acknowledges reply/cancel; the signature prevents a reconnect
  // snapshot from resurrecting a card after that acknowledgement. Legacy
  // provider cards without a request id are still cleared optimistically on
  // the next ordinary message.
  const resolvedQuestions = ref<Record<string, Set<string>>>({})

  // Record the currently-active picker for `chatId` as resolved. Reads the live
  // `activeQuestions` entry, so it must run before that entry is deleted.
  function markResolvedQuestion(
    chatId: string,
    requestId = '',
    sessionId = '',
  ) {
    const questions = activeQuestions.value[chatId]
    const scoped = requestId && questions
      ? questions.filter(question => (
        question.requestId === requestId
        && (!sessionId || !question.sessionId || question.sessionId === sessionId)
      ))
      : questions
    const sig = questionsSignature(scoped)
    if (!sig) return
    ;(resolvedQuestions.value[chatId] ||= new Set<string>()).add(sig)
  }

  function clearPermission(
    chatId: string,
    requestId: string,
    sessionId = '',
  ) {
    const submission = permissionSubmissions.value[chatId]
    const list = pendingPermissions.value[chatId]
    const matching = list?.find(permission => (
      permission.request_id === requestId
      && (!sessionId || !permission.session_id || permission.session_id === sessionId)
    ))
    const conflicting = list?.some(permission => (
      permission.request_id === requestId
      && Boolean(sessionId)
      && Boolean(permission.session_id)
      && permission.session_id !== sessionId
    ))
    if (
      conflicting
      || (submission && (
        submission.requestId !== requestId
        || (sessionId && submission.sessionId && submission.sessionId !== sessionId)
      ))
    ) return

    if (list) {
      const next = list.filter(permission => !(
        permission.request_id === requestId
        && (!sessionId || !permission.session_id || permission.session_id === sessionId)
      ))
      if (next.length) pendingPermissions.value[chatId] = next
      else delete pendingPermissions.value[chatId]
    }
    if (!submission || submission.requestId === requestId) {
      delete permissionSubmissions.value[chatId]
    }
    const effectiveSession = sessionId
      || matching?.session_id
      || submission?.sessionId
      || ''
    clearResponseTimer(
      permissionSubmissionTimers,
      chatId,
      requestId,
      effectiveSession,
    )
    queuedPermissionResponses.delete(
      responseKey(chatId, requestId, effectiveSession),
    )
    const chat = chats.value.find(c => c.chat_id === chatId)
    if (chat?.pending_permission) {
      try {
        const stored = JSON.parse(chat.pending_permission) as {
          request_id?: string
          session_id?: string
        }
        if (
          (!stored.request_id || stored.request_id === requestId)
          && (
            !effectiveSession
            || !stored.session_id
            || stored.session_id === effectiveSession
          )
        ) chat.pending_permission = ''
      } catch {
        // A malformed persisted card has no request identity to match. Keep
        // it for a fresh server snapshot instead of claiming it was resolved.
      }
    }
  }

  function clearQuestion(
    chatId: string,
    requestId = '',
    sessionId = '',
  ) {
    const questions = activeQuestions.value[chatId]
    const submission = questionSubmissions.value[chatId]
    const matching = questions?.find(question => (
      question.requestId === requestId
      && (!sessionId || !question.sessionId || question.sessionId === sessionId)
    ))
    const conflicting = questions?.some(question => (
      question.requestId === requestId
      && Boolean(sessionId)
      && Boolean(question.sessionId)
      && question.sessionId !== sessionId
    ))
    if (
      conflicting
      || (requestId && submission && (
        submission.requestId !== requestId
        || (sessionId && submission.sessionId && submission.sessionId !== sessionId)
      ))
    ) return

    markResolvedQuestion(chatId, requestId, sessionId)
    delete activeQuestions.value[chatId]
    if (!requestId || !submission || submission.requestId === requestId) {
      delete questionSubmissions.value[chatId]
    }
    const effectiveSession = sessionId
      || matching?.sessionId
      || submission?.sessionId
      || ''
    if (requestId) {
      clearQuestionSubmissionTimer(chatId, requestId, effectiveSession)
      queuedQuestionResponses.delete(
        responseKey(chatId, requestId, effectiveSession),
      )
    } else {
      for (const question of questions || []) {
        clearQuestionSubmissionTimer(
          chatId,
          question.requestId,
          question.sessionId || '',
        )
        queuedQuestionResponses.delete(
          responseKey(chatId, question.requestId, question.sessionId || ''),
        )
      }
    }
    const chat = chats.value.find(c => c.chat_id === chatId)
    if (chat?.pending_question) {
      try {
        const stored = JSON.parse(chat.pending_question) as {
          request_id?: string
          session_id?: string
        }
        if (
          (!requestId || !stored.request_id || stored.request_id === requestId)
          && (
            !effectiveSession
            || !stored.session_id
            || stored.session_id === effectiveSession
          )
        ) {
          chat.pending_question = ''
        }
      } catch {
        if (!requestId) chat.pending_question = ''
      }
    }
  }

  // ── Image-capability questions ────────────────────────────────────────
  // Shape and parsing live in `lib/chatQuestions.ts`; the live card is here.
  const activeCapabilityQuestions = ref<Record<string, CapabilityQuestion[]>>({})

  // Restore the AskUserQuestion picker after a reload. The picker lives in
  // ephemeral `activeQuestions` (set only by the live stream), but the server
  // persists the unanswered question on the chat, so we rebuild from there on
  // chat open. Never clobbers a picker already populated by the live stream.
  function rebuildPendingQuestion(chatId: string) {
    const chat = chats.value.find(c => c.chat_id === chatId)
    const qs = parseQuestions(
      chat?.pending_question,
      '',
      chat?.session_id || '',
    )
    if (!qs.length) {
      // The persisted chat is authoritative. A disconnected tab can miss the
      // ephemeral resolution frame; do not leave a settled blocking card up.
      // A partial client-side test/boot object may not carry the field yet;
      // wait for a real chat snapshot before treating that as settlement.
      if (
        chat
        && Object.prototype.hasOwnProperty.call(chat, 'pending_question')
        && activeQuestions.value[chatId]?.length
      ) clearQuestion(chatId)
      return
    }
    // Don't resurrect a picker the user already answered/dismissed from a
    // server snapshot that hasn't caught up yet.
    if (resolvedQuestions.value[chatId]?.has(questionsSignature(qs))) return
    const current = activeQuestions.value[chatId]
    if (current && questionsSignature(current) === questionsSignature(qs)) {
      const stale = qs.some(q => q.stale)
      if (stale && !current.some(q => q.stale)) for (const q of current) q.stale = true
      return
    }
    activeQuestions.value[chatId] = qs
  }

  // Same idea as `rebuildPendingQuestion`, for the Approve/Deny card: it
  // lives in ephemeral `pendingPermissions` (set only by the live stream),
  // but the server persists the unanswered request on the chat so a chat
  // opened after the prompt already fired (reload, other device, chat
  // switch) still shows the card instead of nothing.
  function rebuildPendingPermission(chatId: string) {
    const chat = chats.value.find(c => c.chat_id === chatId)
    const raw = chat?.pending_permission
    if (!raw) {
      if (
        chat
        && Object.prototype.hasOwnProperty.call(chat, 'pending_permission')
        && pendingPermissions.value[chatId]?.length
      ) {
        delete pendingPermissions.value[chatId]
      }
      return
    }
    let parsed: { request_id?: string; session_id?: string; tool_name?: string; message?: string; tool_input?: string; shell_command?: boolean }
    try {
      parsed = JSON.parse(raw)
    } catch {
      return
    }
    if (!parsed.request_id) return
    const list = pendingPermissions.value[chatId] || []
    if (list.some(p => p.request_id === parsed.request_id)) return
    if (parsed.shell_command === true) return
    pendingPermissions.value[chatId] = [
      ...list.filter(p => p.request_id !== parsed.request_id),
      {
        request_id: parsed.request_id,
        session_id: parsed.session_id || undefined,
        tool_name: parsed.tool_name || '',
        tool_input: parsed.tool_input || '',
        message: parsed.message || '',
        received_at: Date.now(),
      },
    ]
  }
  const eventsSocket = ref<WebSocket | null>(null)
  const toasts = ref<InAppToast[]>([])
  let toastCounter = 0
  const packageStatus = ref<PackageStatus | null>(null)

  // Reactive mirror of document.visibilityState so `chatUnread` (and any other
  // computed that cares about foreground/background) re-evaluates correctly
  // on tab/app switches. Kept in sync by the visibilitychange listener below.
  const documentVisible = ref(
    typeof document !== 'undefined' ? document.visibilityState === 'visible' : true
  )
  let latestSyncInFlight = false

  // ── WebSocket liveness ──────────────────────────────────────────────
  // The server sends a `keepalive` frame on both /ws/chat and /ws/events
  // every STREAM_KEEPALIVE_SECONDS (5s, see ciao/web/chat_broker.py). We use
  // those frames purely as a liveness signal: a socket that reports
  // readyState OPEN but has received nothing for well over the keepalive
  // cadence is half-open (common after iOS/WKWebView suspend or a flaky
  // network) and will never fire `onclose`, so results/subagent events
  // published server-side never arrive and the UI looks hung until the user
  // sends a message. The watchdog below force-reconnects such sockets.
  const WS_STALE_MS = 12000 // ~2 missed keepalives + margin
  const WS_LIVENESS_CHECK_MS = 2000
  // Cheap GET; frequent enough that a background-app-store style badge
  // reflects reality without checking on every render or route change.
  const UPDATE_CHECK_INTERVAL_MS = 30 * 60 * 1000
  let lastEventsFrameAt = 0
  const lastChatFrameAt: Record<string, number> = {}
  const nowMs = () => (typeof performance !== 'undefined' ? performance.now() : Date.now())

  // The engine's own proof of life, read off the awareness socket. A frame it
  // sent is stronger evidence than any HTTP probe: it cannot be faked by a
  // slow path, because the server pushes it. The engine monitor consults it
  // so that a remote origin whose requests time out (a phone on a cellular
  // tailnet, a laptop on a relay) is never reported as a dead computer.
  let lastEngineAliveAt = 0
  // Three keepalive periods: enough that a single dropped frame is noise,
  // short enough that a genuinely stopped engine stops counting as alive.
  const ENGINE_ALIVE_WINDOW_MS = 15000

  /** Did the engine send us a frame in the last `windowMs`? */
  function engineSeenAliveWithin(windowMs: number = ENGINE_ALIVE_WINDOW_MS): boolean {
    if (!lastEngineAliveAt) return false
    return nowMs() - lastEngineAliveAt <= windowMs
  }

  // ── Unacknowledged sends ────────────────────────────────────────────
  // The newest ordinary frame owns an optimistic turn while its socket is
  // live. After a disconnect it becomes an uncertain draft, just like a
  // queue frame; neither transcript text nor a missing receipt proves delivery.
  interface UnackedSend { id: string; text: string; images?: string[]; origin?: 'retry' }
  function frameForUnacked(send: UnackedSend): SendFrame {
    return { type: 'message', text: send.text, images: send.images, send_id: send.id, origin: send.origin }
  }
  const unackedSends: Record<string, UnackedSend> = {}
  // One id per logical send. The engine records it per user turn, so it can
  // tell a recovery resend apart from a deliberate repeat of the same text.
  function newSendId(): string {
    const cryptoObj = typeof crypto !== 'undefined' ? crypto : undefined
    if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
      return cryptoObj.randomUUID()
    }
    // jsdom (and any browser without the WebCrypto helper) has no
    // randomUUID: fall back to a random id that is still unique per send.
    return `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  }

  function persistUnackedSends() {
    try {
      localStorage.setItem('ciao-unacked-sends', JSON.stringify(unackedSends))
    } catch { /* ignore */ }
  }

  function acknowledgeSend(chatId: string, sendId?: string) {
    if (sendId && unackedSends[chatId]?.id === sendId) {
      delete unackedSends[chatId]
      persistUnackedSends()
    }
  }

  // Per-chat WS auto-reconnect bookkeeping. A dropped per-chat socket used to
  // recover only via the 15s syncLatest poll (up to 15s of stale messages /
  // missed turn result). We now reconnect the *active* chat immediately on an
  // unexpected close, with backoff. `intentionalCloses` marks a close made by
  // disconnectWs so it is NOT auto-reconnected; `chatReconnectTimers` lets a
  // pending reconnect be cancelled; attempts drive the backoff and reset once
  // the socket proves live (first frame received).
  const intentionalCloses = new Set<WebSocket>()
  const chatReconnectTimers: Record<string, ReturnType<typeof setTimeout>> = {}
  const chatReconnectAttempts: Record<string, number> = {}
  // After an unexpected drop or half-open recovery, keep the frozen Activity
  // timeline on screen and rebuild it from the broker replay on the first
  // non-keepalive frame so the UI does not blank mid-turn.
  const pendingStreamResync = new Set<string>()

  // ── Computed ─────────────────────────────────────────────────────────

  const workspaceProjects = computed(() =>
    projects.value
      .filter(p => p.workspace === activeWorkspace.value)
      // The Memory project is app-owned (memory passes run in it) and hidden
      // here, the one point every list agrees: sidebar, move-to menu, reorder,
      // transitionToFirstChat and the Home "new chat" fallback all read this.
      .filter(p => !isMemoryProject(p))
      .sort((a, b) => a.order - b.order || a.name.localeCompare(b.name))
  )

  // The projects a drag can move: General and the auto-managed projects stay
  // where the server pins them.
  const reorderableProjects = computed(() => workspaceProjects.value.filter(p => !p.is_auto))

  // Bumps when the project order or membership changes from outside a
  // reorder this store has in flight, so the sidebar can cancel a drag.
  const projectOrderEpoch = ref(0)
  let reorderInFlight = false
  function bumpProjectOrderEpoch() {
    if (!reorderInFlight) projectOrderEpoch.value += 1
  }

  const workspaceOptions = computed<WorkspaceInfo[]>(() => {
    if (workspaces.value.length) return workspaces.value
    const names = Array.from(new Set(projects.value.map(p => p.workspace).filter(Boolean)))
    if (names.length) {
      return names.map(name => ({
        name,
        vault_root: '',
        default_provider: 'claude',
      }))
    }
    return [
      { name: 'personal', vault_root: 'personal', default_provider: 'claude' },
      { name: 'work', vault_root: 'work', default_provider: 'claude' },
    ]
  })

  const activeChat = computed(() =>
    chats.value.find(c => c.chat_id === activeChatId.value) || null
  )

  function chatById(chatId: string): ChatInfo | null { return chats.value.find(c => c.chat_id === chatId) || null }
  function messagesFor(chatId: string): ChatMessage[] {
    return staleHistoryHidden.value[chatId] ? [] : messages.value[chatId] || []
  }
  function isMessageHistoryLoading(chatId: string): boolean { return Boolean(loadingMessages.value[chatId]) }
  function isChatWakeStreaming(chatId: string): boolean { return Boolean(wakeStreaming.value[chatId]) }
  function streamingTextFor(chatId: string): string {
    // The panel hides the trailing historical turn while the broker is live.
    // Keep its answer visible without feeding it into the next delta buffer.
    const pending = pendingFinal.value[chatId]
    if (pending && projectStreaming.value[chatId] && !streaming.value[chatId] && !wakeStreaming.value[chatId]) {
      return pending.content
    }
    return streamingText.value[chatId] || ''
  }
  function narrationFor(chatId: string): string {
    // ACP normally leaves phase unset. Explicit commentary uses the slower progress cues.
    return streamingTextPhase.value[chatId] === 'commentary' ? '' : streamingTextFor(chatId)
  }
  function liveSubagentActivityFor(chatId: string): string { return liveSubagentActivity.value[chatId] || '' }
  function streamingThinkingFor(chatId: string): string { return streamingThinking.value[chatId] || '' }
  function queuedFor(chatId: string): QueuedMessage[] { return queuedMessages.value[chatId] || [] }
  function timelineFor(chatId: string): StreamEntry[] {
    // A retained trace is display-only: never flush it into another result.
    return pendingTrace.value[chatId] ?? streamingTimeline.value[chatId] ?? []
  }
  function deniedToolUseIdsFor(chatId: string): string[] { return deniedToolUseIds.value[chatId] || [] }
  function streamStartedAtFor(chatId: string): number { return streamStartedAt.value[chatId] || 0 }

  /** The chat open beside the active one in ChatLayout's split, or null. Live viewing state only:
   *  ChatLayout owns when it is shown and where the choice is remembered (lib/chatSplit.ts). */
  const besideChatId = ref<string | null>(null)
  /** On screen: the active chat, or the one beside it. */
  function isViewedChat(chatId: string): boolean {
    return !!chatId && (chatId === activeChatId.value || chatId === besideChatId.value)
  }
  function viewedChatIds(): string[] {
    const ids = [activeChatId.value, besideChatId.value].filter((id): id is string => !!id)
    return [...new Set(ids)]
  }

  const activeProject = computed(() => {
    const chat = activeChat.value
    if (!chat) return null
    return projects.value.find(p => p.project_id === chat.project_id) || null
  })

  const activeMessages = computed(() => messagesFor(activeChatId.value || ''))

  const messageHistoryLoading = computed(() => isMessageHistoryLoading(activeChatId.value || ''))

  // True while the active chat has a live turn. Includes `projectStreaming`
  // (events-WS server truth) so a mid-turn `/messages` poll that hydrates
  // progress text cannot tear down the Working... Activity and promote a
  // half-written note into the reply bubble.
  const isStreaming = computed(() => isChatStreaming(activeChatId.value || ''))

  const isWakeStreaming = computed(() => isChatWakeStreaming(activeChatId.value || ''))

  const currentStreamingText = computed(() => streamingTextFor(activeChatId.value || ''))

  const currentStreamingThinking = computed(() => streamingThinkingFor(activeChatId.value || ''))

  const currentQueued = computed(() => queuedFor(activeChatId.value || ''))

  // Both polls below are owned by a watcher, which means nothing clears them
  // when the store itself goes away — the watcher stops, but an interval it
  // already created keeps firing. In the app the store outlives everything so
  // it never mattered; under test it does, because each test replaces the
  // pinia instance without disposing the old one and the orphaned intervals
  // then fire on the real clock for the rest of the run. That is what made the
  // bounded-drain test flaky: it counts poll requests either side of a fake
  // timer advance, and leaked intervals from earlier tests added real-clock
  // requests in between whenever the machine was loaded enough for the advance
  // to take real milliseconds.
  // Anything that outlives the watcher or handler that created it registers its
  // undo here. The app has exactly one immortal store so none of this ever
  // mattered in production, but under test each case leaks into every later
  // test in the file: pinia replaces the active instance without disposing the
  // old one, so a store built by test 3 keeps its real-clock timers and its
  // window listeners for the rest of the run.
  const teardowns: Array<() => void> = []

  /** Register an interval and its clear in one call. */
  function everyMs(fn: () => void, ms: number): void {
    const id = window.setInterval(fn, ms)
    teardowns.push(() => window.clearInterval(id))
  }

  /** Register a listener and its removal in one call. */
  function listen(
    target: EventTarget,
    type: string,
    handler: EventListenerOrEventListenerObject,
  ): void {
    target.addEventListener(type, handler)
    teardowns.push(() => target.removeEventListener(type, handler))
  }

  onScopeDispose(() => {
    disposed = true
    for (const id of storeTimers) clearTimeout(id)
    storeTimers.clear()
    for (const undo of teardowns.splice(0)) {
      try { undo() } catch { /* a disposed store must not throw */ }
    }
  })

  function projectChats(projectId: string): ChatInfo[] {
    // Hide remote chats (session lives on another device, not openable here).
    // A declared memory pass is hidden too: it is the app's own chat in a
    // project the sidebar never lists, and the one place a person is meant to
    // reach one from is the memory-insight rail (`memoryInsights`) or the
    // archived conversation that spawned it. A pass whose helper failed closed
    // is NOT hidden here: it has no memory-insight row, so its ordinary chat
    // row is the only way back to its pending question. Notification predicates
    // still exclude it by project kind.
    return chats.value
      .filter(c => c.project_id === projectId && !c.archived && c.local !== false && !isMemoryPassChat(c))
      // Newest activity on top, same timestamp as chatActivity() and the
      // project page. Project drag order stays on workspaceProjects.
      .sort((a, b) => (b.last_activity_at || b.created_at).localeCompare(a.last_activity_at || a.created_at))
  }

  function chatActivity(chat: ChatInfo): string {
    return chat.last_activity_at || chat.created_at
  }

  // Most recent (max 5) non-archived chats in the active workspace.
  const recentChats = computed<ChatInfo[]>(() => {
    const wsProjectIds = new Set(workspaceProjects.value.map(p => p.project_id))
    return chats.value
      .filter(c => !c.archived && c.local !== false && wsProjectIds.has(c.project_id))
      .filter(c => Boolean(chatActivity(c)))
      .sort((a, b) => chatActivity(b).localeCompare(chatActivity(a)))
      .slice(0, 5)
  })

  // Full "jump back in" list for the home screen: every non-archived local
  // chat with activity, across ALL workspaces, newest first (uncapped). The
  // home surface is a global hub, so unlike recentChats it isn't scoped to
  // the active workspace — each chat carries its own workspace/project tag.
  //
  // Memory passes with a declared helper are the one exclusion. A pass is a
  // real chat, so it used to land in these tiers as "Memory pass · <title>"
  // under Working or Unread and then appear a second time, as the archived
  // conversation it works on, in the memory-insight rail below. It now appears
  // once, there — where the entry opens the pass itself. A project-fallback
  // pass has no rail row, so it stays here as the non-notification way back to
  // its pending input; the notification predicates exclude it by project kind.
  const activeChatsAll = computed<ChatInfo[]>(() => {
    return chats.value
      .filter(c => !c.archived && c.local !== false && !isMemoryPassChat(c))
      .filter(c => Boolean(chatActivity(c)))
      .sort((a, b) => chatActivity(b).localeCompare(chatActivity(a)))
  })

  function isChatStreaming(chatId: string): boolean {
    return Boolean(projectStreaming.value[chatId] || streaming.value[chatId])
  }

  // Background shells each chat's live agent session runs now, from the engine only: the
  // `/ws/events` snapshot (sparse and complete, so a chat it omits runs none) and `chat_shells`.
  // This is the one per-chat source: the composer's shell chip and every chat row read it.
  const runningShells = ref<Record<string, number>>({})
  const runningAgents = ref<Record<string, number>>({})

  function chatRunningAgents(chatId: string): number {
    return runningAgents.value[chatId] ?? 0
  }

  function applyRunningAgents(chatId: string, count: number) {
    if (Number.isFinite(count) && count > 0) runningAgents.value[chatId] = Math.floor(count)
    else delete runningAgents.value[chatId]
  }

  function chatRunningShells(chatId: string): number {
    return runningShells.value[chatId] ?? 0
  }

  function applyRunningShells(chatId: string, count: number) {
    if (Number.isFinite(count) && count > 0) runningShells.value[chatId] = Math.floor(count)
    else delete runningShells.value[chatId]
  }

  /**
   * Is this chat alive: a turn streaming, or tracked background work after it?
   * Home's Working tier uses this; attention (`chatFailed`, needs-you) still reads chatIsWorking.
   */
  function chatIsRunning(chatId: string): boolean {
    return chatIsWorking(chatId) || chatRunningShells(chatId) > 0 || chatRunningAgents(chatId) > 0
  }

  /**
   * Is this chat doing anything right now?
   *
   * One definition for every "working" surface: a turn is streaming.
   */
  function chatIsWorking(chatId: string): boolean {
    return isChatStreaming(chatId)
  }

  // ── Memory pass record ───────────────────────────────────────────────
  // An archived chat records the memory pass spawned for it on its own
  // postprocess record, so a reload can still link the two.

  function chatPostprocess(chatId: string): ChatPostprocess | null {
    return chats.value.find(c => c.chat_id === chatId)?.postprocess || null
  }

  // ── Memory pass ───────────────────────────────────────────────────────
  // A memory pass is an ordinary chat in the workspace's app-owned Memory
  // project, which `workspaceProjects` hides. It queues behind the other passes
  // in that workspace, auto-archives when it ends cleanly, and lands in
  // `attention` when it does not — the one state that needs the owner.
  //
  // It is not listed as a chat anywhere: `activeChatsAll` and `projectChats`
  // both filter it out, and it reaches the surface as one row in
  // `memoryInsights` below, which is keyed on the archived conversation it
  // works on rather than on the pass's own internal title.

  /** True when this chat is a memory pass that ended unclean. */
  function memoryPassNeedsAttention(chatId: string): boolean {
    return memoryPassNeedsAttentionFor(chats.value.find(c => c.chat_id === chatId))
  }

  // ── Archiving (optimistic) ────────────────────────────────────────────
  // Chats whose archive POST is in flight. They are already marked
  // `archived:true` optimistically (so they vanish from active lists / the
  // sidebar) but are listed on Home as one memory-insight row until the server
  // confirms. A failed POST rolls `archived` back and clears the entry.
  function isArchiving(chatId: string): boolean {
    return Boolean(archivingChats.value[chatId])
  }

  function projectIsStreaming(projectId: string): boolean {
    // Same visibility rules as projectChats: a chat hidden from the sidebar
    // (archived or remote) must never light the project header dot.
    return chats.value.some(
      c => c.project_id === projectId && !c.archived && c.local !== false && isChatStreaming(c.chat_id),
    )
  }

  function workspaceIsStreaming(ws: WorkspaceName): boolean {
    // Compose the project-level check so both dots follow the same
    // visibility rules — a hidden chat must not light either level.
    return projects.value.some(p => p.workspace === ws && projectIsStreaming(p.project_id))
  }

  function projectFor(chatId: string): ProjectInfo | null {
    const chat = chats.value.find(c => c.chat_id === chatId)
    if (!chat) return null
    return projects.value.find(p => p.project_id === chat.project_id) || null
  }

  // The one notification-side pass question. Mirror of `is_memory_pass_chat`:
  // the helper kind is the fast path and the Memory project kind is the
  // fallback, so a hand-edited or older helper can never start notifying again.
  function chatIsMemoryPass(chatId: string): boolean {
    return isMemoryPassChat(
      chats.value.find(c => c.chat_id === chatId),
      projectFor(chatId),
    )
  }

  // ── Toasts ──────────────────────────────────────────────────────────

  function pushToast(toast: Omit<InAppToast, 'id'>): InAppToast {
    const t: InAppToast = { id: ++toastCounter, ...toast }
    toasts.value.push(t)
    // Notifications auto-dismiss; error toasts persist until dismissed or acted on.
    if (t.variant !== 'error') {
      scheduleTimer(() => dismissToast(t.id), 5000)
    }
    return t
  }

  /** Stage this occurrence for display. The caller must verify the actual
   *  rendered toast before acknowledging it to the worker or native client. */
  function presentForegroundPush(push: ForegroundNotice): boolean {
    if (typeof document === 'undefined') return false
    const eventId = push.event_id
    if (typeof eventId !== 'string' || !eventId) return false
    const kind = push.kind
    if (kind !== 'result' && kind !== 'approval' && kind !== 'question') return false
    const chatId = typeof push.chat_id === 'string' ? push.chat_id : ''
    const viewed = isViewedChat(chatId)
    // The toast stack only renders chats in this workspace. An unknown chat
    // or another workspace's chat still needs its system notification.
    if (!chatId || projectFor(chatId)?.workspace !== activeWorkspace.value) return false
    const title = typeof push.title === 'string' && push.title ? push.title : 'ciaobot'
    const body = typeof push.body === 'string' && push.body ? push.body : 'New message'
    const decision = foregroundPushDecision({
      visible: document.visibilityState === 'visible',
      focused: document.hasFocus(),
      viewed: viewed && kind !== 'result',
      matchingToast: toasts.value.some(t => t.notificationEventId === eventId && t.notificationKind === kind && t.chat_id === chatId),
    })
    if (decision === 'toast') {
      pushToast({ notificationEventId: eventId, notificationKind: kind, chat_id: chatId, title, body })
    }
    return decision !== 'decline'
  }

  // Surface a failure as a persistent, actionable error toast. `errorText` is
  // the raw log seeded into a fix chat when the user clicks "Fix". For errors
  // whose remediation lives in Settings, pass opts.fixRoute so the Fix action
  // navigates there instead of opening a fix chat.
  function pushErrorToast(
    title: string,
    errorText: string,
    opts?: { fixRoute?: string; fixLabel?: string; noFix?: boolean },
  ): InAppToast {
    return pushToast({
      chat_id: '',
      title,
      body: errorText,
      variant: 'error',
      errorText,
      ...opts,
    })
  }

  function dismissToast(id: number) {
    const idx = toasts.value.findIndex(t => t.id === id)
    if (idx >= 0) toasts.value.splice(idx, 1)
  }

  // Keyed by version so the toast fires once per newly-available release, not
  // once per session for an update the user already knows about and hasn't
  // installed yet. The Settings nav badge (ProjectSidebar.vue) is intentionally
  // not gated the same way: it just mirrors packageStatus.update_available for
  // as long as that stays true, the way the bell badge mirrors unread count.
  async function checkPackageStatus() {
    try {
      const status = await api.get<PackageStatus>('/api/package/status')
      packageStatus.value = status
      if (status.update_available && status.latest_version) {
        const seen = typeof localStorage !== 'undefined'
          ? localStorage.getItem(UPDATE_TOAST_SEEN_KEY)
          : null
        if (seen !== status.latest_version) {
          pushToast({
            chat_id: '',
            title: 'Update available',
            body: `Ciaobot ${status.latest_version} is ready to install — see Settings.`,
            linkUrl: status.source || undefined,
            linkLabel: 'What\u2019s new',
          })
          if (typeof localStorage !== 'undefined') {
            localStorage.setItem(UPDATE_TOAST_SEEN_KEY, status.latest_version)
          }
        }
      }
    } catch {
      // Best-effort: the update badge just stays off if the check fails.
    }
  }

  // Open a fresh chat in the active workspace's auto-managed General project,
  // pre-filled with a prompt asking the agent to diagnose and fix `errorText`
  // (falling back to a GitHub issue if the bug is in Ciaobot itself).
  // The active workspace's auto-managed General project, or null if absent.
  // Shared by fixError and the Cmd+T "new chat in General" shortcut.
  function generalProject(workspace: WorkspaceName = activeWorkspace.value) {
    return (
      projects.value.find(
        p => p.workspace === workspace && p.is_auto && p.name === 'General',
      ) ?? null
    )
  }

  // ── Memory insights ───────────────────────────────────────────────────
  // One row per archived conversation whose memory work is still in flight,
  // unfinished, or asking for an answer. The derivation (and every phase and
  // its wording) lives in lib/memoryInsights.ts; only the signals come from
  // here, so Home and its status sentences cannot disagree about what a row
  // means.
  const memoryInsightRows = computed<MemoryInsight[]>(() => memoryInsights({
    chats: chats.value,
    needsInput: chatNeedsInput,
    pendingQuestion: chatPendingQuestion,
    isArchiving,
  }))

  /**
   * Whether this chat is something the owner should be pulled towards. One
   * rule for every counter, because a pass that counts as unread mail and a
   * badge that does not is the disagreement this is here to prevent.
   *
   * A memory pass is never counted: its own activity moves while it works, so
   * counting it as unread made a busy archive light the bell and the document
   * title. A declared pass's blocked state is reported by its memory-insight
   * row on Home; a malformed-helper fallback has no row and is still silent.
   */
  function chatIsAttentionItem(chat: ChatInfo): boolean {
    // A pass is never an attention item, blocked or not. A declared pass shows
    // its lifecycle on the memory-insight row; a malformed-helper fallback has
    // no row and stays only in the reachable chat list. Counts and badges are
    // reserved for conversations the owner started.
    if (isMemoryPassChat(chat, projectFor(chat.chat_id))) return false
    return chatNeedsYou(chat.chat_id) || chatUnread(chat.chat_id) > 0
  }

  // Open a fresh chat in the active workspace's auto-managed General project,
  // pre-filled with a prompt asking the agent to diagnose and fix `errorText`
  // (falling back to a GitHub issue if the bug is in Ciaobot itself).
  async function fixError(opts: {
    errorText: string
    context?: string
    title?: string
  }): Promise<ChatInfo | undefined> {
    const general = generalProject()
    if (!general) {
      pushErrorToast(
        'Cannot open fix chat',
        'No General project found in this workspace to open a fix chat in.',
      )
      return
    }
    const chat = await createChat(general.project_id, opts.title || 'Fix error')
    const prompt = buildFixPrompt({ errorText: opts.errorText, context: opts.context })
    await sendMessage(chat.chat_id, prompt)
    return chat
  }

  // Cmd+T: open a fresh, empty chat in the default General project.
  async function newChatInGeneral(): Promise<ChatInfo | undefined> {
    const general = generalProject()
    if (!general) {
      pushErrorToast('Cannot open a new chat', 'No General project found in this workspace.')
      return
    }
    return createChat(general.project_id)
  }

  // Cmd+T picker: open a fresh, empty chat in the chosen project, switching to
  // its workspace first if needed. Returns the created chat, or undefined when
  // the project could not be found.
  async function newChatInProject(
    projectId: string,
    title = DEFAULT_CHAT_TITLE,
    runtime?: NewChatRuntime,
  ): Promise<ChatInfo | undefined> {
    const project = projects.value.find(p => p.project_id === projectId)
    if (!project) {
      pushErrorToast('Cannot open a new chat', 'No project found to create the chat in.')
      return
    }
    const previousWorkspace = activeWorkspace.value
    const previousChatId = activeChatId.value
    const crossing = project.workspace !== previousWorkspace
    // A surface holding an unsaveable draft refuses the switch; creating the
    // chat anyway would open it in the workspace the overlay is still drawing.
    if (crossing && !(await workspaceSwitchAllowed(previousWorkspace))) return
    if (crossing && previousChatId) {
      disconnectWs(previousChatId)
    }
    activeWorkspace.value = project.workspace
    persistState()
    try {
      return await createChat(project.project_id, title, undefined, runtime)
    } catch (err) {
      // The switch is committed before the POST, so a rejected creation used
      // to leave the app scoped to the new workspace while still showing (and
      // having just disconnected) a chat from the old one. Put it back.
      if (crossing) {
        activeWorkspace.value = previousWorkspace
        persistState()
        if (previousChatId && activeChatId.value === previousChatId) {
          connectWs(previousChatId)
        }
      }
      throw err
    }
  }

  // Recover a draft orphaned by a server-side empty-chat sweep (#277): open a
  // fresh chat pre-filled with the recovered text, in its original project
  // when that still exists, otherwise General. Only ever called from an
  // explicit user "Restore" click — never speculatively — so a chat is only
  // created when the user actually asked for one.
  async function restoreDraft(payload: {
    originalChatId: string
    projectId: string
    text: string
    workspace?: string
  }) {
    const project =
      projects.value.find(p => p.project_id === payload.projectId) ??
      generalProject((payload.workspace as WorkspaceName) || activeWorkspace.value)
    if (!project) throw new Error('No project available to restore into')
    if (project.workspace !== activeWorkspace.value) {
      if (!(await switchWorkspace(project.workspace))) return
    }
    await createChat(project.project_id, DEFAULT_CHAT_TITLE, payload.text)
    clearChatDraft(payload.originalChatId)
  }

  function reconcileQueuedWithMessages(chatId: string) {
    const list = queuedMessages.value[chatId]
    if (!list?.length) return
    const chatMessages = messages.value[chatId] || []
    const remaining = list.filter(q => !queuedTextAlreadyRendered(chatMessages, q.text))
    replaceQueue(chatId, remaining)
  }

  // ── Persistence ─────────────────────────────────────────────────────

  function restoreMessages() {
    // One-time cleanup: drop any legacy cached messages so stale/inconsistent
    // data from before the server-authoritative rewrite can't resurface.
    try {
      localStorage.removeItem('ciao-project-messages')
    } catch { /* ignore */ }
  }

  function persistMessages() {
    // No-op: server (SDK session file) is the source of truth. Keeping the
    // function so existing call sites stay valid during the transition.
  }

  function restoreState() {
    try {
      const ws = localStorage.getItem('ciao-active-workspace')
      if (ws) activeWorkspace.value = ws
      const cid = localStorage.getItem('ciao-active-chat')
      if (cid) activeChatId.value = cid
      // Comments, pins and staged images: same reads, same order, still
      // inside this try — a malformed value aborts the rest of the restore
      // exactly as it did when the reads were inline.
      annotations.restoreFromStorage()
      const ssa = localStorage.getItem('ciao-stream-started-at')
      if (ssa) streamStartedAt.value = JSON.parse(ssa)
      const ua = localStorage.getItem('ciao-unacked-sends')
      if (ua) {
        // A restored send no longer has its original socket. Keep it visible
        // as uncertain until history or a replay acknowledges its exact ID.
        try {
          const parsed: unknown = JSON.parse(ua)
          if (parsed && typeof parsed === 'object') {
            for (const [cid, entry] of Object.entries(parsed as Record<string, unknown>)) {
              const row = entry as Partial<UnackedSend> | null
              if (row && typeof row.text === 'string' && !unackedSends[cid]) {
                const restored: UnackedSend = {
                  // Old records without IDs still need a local dismissal key.
                  id: typeof row.id === 'string' && row.id ? row.id : newSendId(),
                  text: row.text,
                  images: Array.isArray(row.images) ? row.images.map(String) : undefined,
                  // Only the exact 'retry' tag is restored. Any other value
                  // is dropped, never defaulted: an engine origin must not
                  // ride the wire just because a cache named one.
                  origin: row.origin === 'retry' ? 'retry' : undefined,
                }
                retainFrame(cid, frameForUnacked(restored))
              }
            }
            persistUnackedSends()
          }
        } catch { /* malformed cache; drop it */ }
      }
    } catch { /* ignore */ }
  }

  function persistStreamStartedAt() {
    try {
      localStorage.setItem('ciao-stream-started-at', JSON.stringify(streamStartedAt.value))
    } catch { /* ignore */ }
  }

  function persistState() {
    try {
      localStorage.setItem('ciao-active-workspace', activeWorkspace.value)
      if (activeChatId.value) localStorage.setItem('ciao-active-chat', activeChatId.value)
      else localStorage.removeItem('ciao-active-chat')
    } catch { /* ignore */ }
  }

  function restoreUnread() {
    try {
      const saved = localStorage.getItem('ciao-unread')
      if (saved) unread.value = JSON.parse(saved)
    } catch { /* ignore */ }
  }

  function persistUnread() {
    try {
      localStorage.setItem('ciao-unread', JSON.stringify(unread.value))
    } catch { /* ignore */ }
  }

  function clearUnread(chatId: string) {
    if (unread.value[chatId]) {
      delete unread.value[chatId]
      persistUnread()
    }
  }

  function postServiceWorkerMessage(message: Record<string, unknown>) {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return
    const controller = navigator.serviceWorker.controller
    if (controller) {
      try { controller.postMessage(message) } catch { /* ignore */ }
      return
    }
    // On a cold iOS standalone launch the worker can be active before it has
    // taken control of the page. Deliver the clear once it is ready instead
    // of leaving the OS notification behind until the next navigation.
    void navigator.serviceWorker.ready
      .then(registration => registration.active?.postMessage(message))
      .catch(() => { /* ignore */ })
  }

  // Server-authoritative unread: a chat is unread if last_activity_at is
  // strictly newer than last_read_at. ISO-8601 timestamps compare correctly
  // as strings. The local `unread` ref is an optimistic overlay used for
  // offline push increments and between WS event and the server round-trip;
  // if set it wins. The getter returns 0 or 1 — the bell dropdown surfaces
  // the list, so an exact per-chat count isn't needed.
  function chatUnread(chatId: string): number {
    // A memory pass is app housekeeping, not mail: its own activity moves while
    // it works. A declared pass's blocked state is on its memory-insight row; a
    // malformed-helper fallback stays reachable but is never unread mail.
    if (chatIsMemoryPass(chatId)) return 0
    const chat = chats.value.find(c => c.chat_id === chatId)
    // The Workspace care run's chat is not a Home chat (it has the care page and
    // the care signal), so its finished reply is not unread mail on any badge.
    // A run that needs the person still counts, through chatNeedsYou.
    if (chat && isCareChat(chat)) return 0
    // Invariant: the chat the user is actively looking at is, by definition,
    // read. Suppress the badge regardless of the server's last_read_at. This
    // also closes a race in `chat_result_ready` where api.get('/api/chats')
    // can resolve before POST /read is processed and briefly roll back the
    // optimistic last_read_at update.
    if (isViewedChat(chatId) && documentVisible.value) return 0
    if (unread.value[chatId]) return 1
    if (!chat) return 0
    const activity = chat.last_activity_at || ''
    const read = chat.last_read_at || ''
    return activity && activity > read ? 1 : 0
  }

  // A chat blocked on AskUserQuestion or an Approve/Deny prompt — persisted
  // on the chat and mirrored in ephemeral activeQuestions/pendingPermissions
  // while the picker/card is live. Unlike unread, this stays visible even
  // when the chat is the active tab.
  //
  function chatNeedsInput(chatId: string): boolean {
    if (activeQuestions.value[chatId]?.length) return true
    if (pendingPermissions.value[chatId]?.length) return true
    const chat = chats.value.find(c => c.chat_id === chatId)
    if (parseQuestions(chat?.pending_question).length > 0) return true
    return Boolean(chat?.pending_permission)
  }

  // A chat whose last turn ended in an error and that is not running again.
  // The error stays until a new turn starts or a newer run of the same routine
  // supersedes it. The server clears `last_error` in both cases, but sends no
  // event for the earlier run's chat, so a newer run is also checked here.
  function chatFailed(chatId: string): boolean {
    const chat = chats.value.find(c => c.chat_id === chatId)
    if (!chat || chat.archived || !chat.last_error) return false
    if (isMemoryPassChat(chat, projectFor(chat.chat_id))) return false
    if (chat.schedule_id && chats.value.some(c =>
      c.schedule_id === chat.schedule_id && !c.archived && c.created_at > chat.created_at,
    )) return false
    return !chatIsWorking(chatId)
  }

  function chatNeedsManualRetry(chat: ChatInfo): boolean {
    if (chat.archived || hasAutomaticRetry(chat) || chatIsRunning(chat.chat_id)) return false
    return Boolean(chat.retry?.status === 'pending' && chat.retry.manual_only) || chatFailed(chat.chat_id)
  }

  // Whether the user is the one this chat is waiting on: a live question or
  // permission card (`chatNeedsInput`), an idle chat that needs a manual
  // retry, or a delegated board task whose agent stopped for them — it
  // reported needs input or blocked, or ended without a report. The reply goes
  // in the chat either way, so Home files these under "Needs you" and all count
  // as attention. Deliberately separate from `chatNeedsInput`, which drives the
  // question/permission UI and notifications and must not light up for a task
  // with no card to answer.
  function chatNeedsYou(chatId: string): boolean {
    // A memory pass never enters Home's needs-you tier or a notification path,
    // blocked or not. A declared pass says so on its memory-insight row; a
    // malformed-helper fallback stays reachable as a chat row but has no row to
    // announce and is intentionally not counted here.
    if (chatIsMemoryPass(chatId)) return false
    if (chatNeedsInput(chatId)) return true
    if (chatActions.value[chatId]?.length) return true
    const chat = chats.value.find(c => c.chat_id === chatId)
    if (!chat || chat.archived) return false
    if (chatNeedsManualRetry(chat)) return true
    // Only the loaded workspace's tasks are held, and slugs collide across
    // workspaces: another workspace's chat must not resolve against them.
    const workspace = projects.value.find(p => p.project_id === chat.project_id)?.workspace
    return workspace === taskSignals.loadedWorkspace && taskSignals.chatTaskWaitingOnUser(chat)
  }

  // The first outstanding question is useful on the home card, where it can
  // tell the user what needs an answer before they open the chat.
  function chatPendingQuestion(chatId: string): string | null {
    const chat = chats.value.find(c => c.chat_id === chatId)
    const questions = activeQuestions.value[chatId]?.length
      ? activeQuestions.value[chatId]
      : parseQuestions(chat?.pending_question)
    const question = questions[0]?.question.trim()
    return question || null
  }

  // Preview text for an unread chat's home tile. Prefers the session-only WS
  // value (see `lastResultSnippet` above) so a snippet that lands while this
  // tab is open always wins; falls back to the persisted `last_snippet` from
  // `/api/chats` so a chat that finished before this tab loaded still shows
  // a preview. The persisted record wins when it is NEWER than the cached
  // event snippet: this tab can miss a `chat_result_ready` (WS gap) and then
  // reconcile a chat record whose `last_snippet` is the newer response — the
  // stale session-only preview must not keep overriding it.
  function chatLastSnippet(chatId: string): string | null {
    const chat = chats.value.find(c => c.chat_id === chatId)
    const cached = lastResultSnippet.value[chatId]
    if (!chat?.last_snippet) return cached || null
    if (!cached) return chat.last_snippet
    const cachedAt = lastResultSnippetAt.value[chatId] || ''
    const persistedAt = chat.last_activity_at || ''
    // Persisted wins on ties too: the backend truncates activity timestamps
    // to whole seconds, so two responses finishing in the same second leave
    // persistedAt === cachedAt — and a tie with the refreshed record means
    // the cached snippet is the OLDER response this tab caught live while
    // missing the newer event. The same-turn persisted snippet is equivalent
    // to the live one, so equality can only cost the stale case.
    return persistedAt && cachedAt && persistedAt >= cachedAt
      ? chat.last_snippet
      : cached
  }

  // Same question Home asks: a delegated chat whose agent stopped for the
  // user counts beside the chats with a live question or permission card.
  // A project-fallback pass stays in `projectChats` for access, but its blocked
  // card is not a badge or notification: it is surfaced only by the pass chat.
  function projectNeedsInput(projectId: string): number {
    return projectChats(projectId)
      .filter(c => !chatIsMemoryPass(c.chat_id) && chatNeedsYou(c.chat_id))
      .length
  }

  function projectUnread(projectId: string): number {
    return projectChats(projectId).reduce((sum, c) => sum + chatUnread(c.chat_id), 0)
  }

  function workspaceUnread(ws: WorkspaceName): number {
    return projects.value
      .filter(p => p.workspace === ws)
      .reduce((sum, p) => sum + projectUnread(p.project_id), 0)
  }

  function workspaceNeedsInput(ws: WorkspaceName): number {
    return projects.value
      .filter(p => p.workspace === ws)
      .reduce((sum, p) => sum + projectNeedsInput(p.project_id), 0)
  }

  // Document title and OS badge. A memory pass's activity moves while it
  // works, so `chatUnread` excludes it: including it made a routine archive
  // pass show up as unread mail on the tab and the home screen. A declared
  // pass's blocked state is on its memory-insight row; a malformed-helper
  // fallback stays reachable without ever reaching this count.
  const totalUnread = computed(() =>
    chats.value.reduce((sum, c) => sum + (c.archived ? 0 : chatUnread(c.chat_id)), 0),
  )

  // One chat can contribute at most one attention item. Keep this aggregate
  // global because the rail is not workspace-scoped; workspace toggles expose
  // the same underlying signals within their selected workspace.
  const attentionChatCount = computed(() =>
    chats.value.reduce(
      (sum, c) => sum + (!c.archived && chatIsAttentionItem(c) ? 1 : 0),
      0,
    ),
  )

  // Cross-device read: optimistic local clear + POST to server. The server
  // publishes `chat_read` over /ws/events so other devices/tabs update too.
  async function markRead(chatId: string) {
    const chat = chats.value.find(c => c.chat_id === chatId)
    if (!chat) return
    // Optimistic: clear overlay immediately so UI responds without waiting.
    if (unread.value[chatId]) {
      delete unread.value[chatId]
      persistUnread()
    }
    // Also bump the local copy of last_read_at so chatUnread returns 0 right
    // away even before the WS hydration echoes back.
    const nowIso = new Date().toISOString()
    const act = chat.last_activity_at || ''
    if (!chat.last_read_at || chat.last_read_at < act || chat.last_read_at < nowIso) {
      chat.last_read_at = nowIso
    }
    // Ask SW to drop its cache entry for this chat and refresh the native
    // badge. Existing message type kept for compatibility with the SW.
    postServiceWorkerMessage({ type: 'chat-focused', chat_id: chatId })
    try {
      await api.post(`/api/chats/${chatId}/read`, {})
    } catch { /* fire-and-forget; next fetchAll will reconcile */ }
  }

  async function markAllRead() {
    // Optimistic: clear all overlays, bump read timestamps locally.
    unread.value = {}
    persistUnread()
    const nowIso = new Date().toISOString()
    for (const chat of chats.value) {
      if (chat.archived) continue
      const act = chat.last_activity_at || ''
      if (act && act > (chat.last_read_at || '')) {
        chat.last_read_at = nowIso
      }
    }
    postServiceWorkerMessage({ type: 'clear-badge' })
    try {
      await api.post('/api/chats/read-all', {})
    } catch { /* ignore; will reconcile on next fetchAll */ }
  }

  // Deliberate "come back to this": clears the server-side read stamp so the
  // chat re-enters the unread state on every device, and locally so the dot
  // appears without waiting for the WS echo. Opening the chat marks it read
  // again through the normal path.
  async function markUnread(chatId: string) {
    const chat = chats.value.find(c => c.chat_id === chatId)
    if (!chat) return
    chat.last_read_at = ''
    try {
      await api.post(`/api/chats/${chatId}/unread`, {})
    } catch { /* fire-and-forget; next fetchAll will reconcile */ }
  }

  // ── Data fetching ───────────────────────────────────────────────────

  /** Fall back from a saved workspace the boot read no longer lists. Shared by
   *  `fetchAll` and `bootstrapQuickEntry`. */
  function settleBootWorkspace(workspaceResponse: WorkspacesResponse, registryReadEpoch: number): void {
    if (registryReadEpoch === workspaceRegistryEpoch && workspaceRegistryStatus.value !== 'loading') {
      const names = workspaceOptions.value.map(w => w.name)
      if (!names.includes(activeWorkspace.value)) {
        if (workspaceRegistryStatus.value === 'error') {
          activeWorkspace.value = workspaceResponse.active || names[0] || 'personal'
        } else {
          const epoch = invalidateWorkspaceRegistry()
          if (epoch === workspaceRegistryEpoch) {
            activeWorkspace.value = workspaceResponse.active || names[0] || 'personal'
            if (epoch === workspaceRegistryEpoch) workspaceRegistryStatus.value = 'ready'
          }
        }
      }
    }
  }

  /** The composer-only boot used by /quick: saved active workspace,
   *  /api/workspaces, /api/projects. The quick page shares localStorage with a
   *  live main window, so this never reads chats, never persists anything,
   *  never opens a socket and never sets `bootstrapped`. */
  async function bootstrapQuickEntry(): Promise<void> {
    try {
      const ws = localStorage.getItem('ciao-active-workspace')
      if (ws) activeWorkspace.value = ws
    } catch { /* ignore */ }
    // readWorkspaceRegistry bumps the epoch synchronously: read it after, as fetchAll does.
    const workspaceRead = readWorkspaceRegistry(true)
    const registryReadEpoch = workspaceRegistryEpoch
    const [workspaceResponse, p] = await Promise.all([workspaceRead, api.get<ProjectInfo[]>('/api/projects')])
    projects.value = p
    bumpProjectOrderEpoch()
    settleBootWorkspace(workspaceResponse, registryReadEpoch)
  }

  async function fetchAll() {
    const { router } = await import('../router')
    const routeChatId = () => (router.currentRoute.value.params.chatId as string | undefined)
      || (typeof window !== 'undefined'
        ? window.location.pathname.match(/^\/chat\/([^/]+)/)?.[1]
        : undefined)
    const initialChatId = !bootstrapped.value ? routeChatId() : undefined
    // History and the named chat's metadata start together with the small
    // active catalog. Neither waits for the archive or review scans.
    const initialHistory = initialChatId
      ? loadMessages(initialChatId, { waitForSettledReply: true })
      : undefined
    // The chat-state watermark is captured before the request, not when it
    // lands: a payload that raced a newer chat-state change must not roll it back.
    const initialDetailReadStart = initialChatId ? chatReadStart() : 0
    const initialDetail = initialChatId
      ? api.get<ChatInfo>(`/api/chats/${encodeURIComponent(initialChatId)}`)
        .then(chat => {
          if (routeChatId() === initialChatId) {
            replaceChat(chat, initialDetailReadStart)
            activeChatId.value = initialChatId
          }
          return chat
        }).catch(() => null)
      : undefined
    try {
      if (!bootstrapped.value) {
        restoreMessages()
        restoreState()
        restoreUnread()
      }
      const listReadStart = chatReadStart()
      const workspaceRead = readWorkspaceRegistry(true)
      const registryReadEpoch = workspaceRegistryEpoch
      const [workspaceResponse, p, c] = await Promise.all([
        workspaceRead,
        api.get<ProjectInfo[]>('/api/projects'),
        api.get<ChatInfo[]>('/api/chats?active_only=1'),
      ]).catch((e) => {
        chatsHealth.value = failedHealth(chatsHealth.value, e)
        throw e
      })
      projects.value = p
      bumpProjectOrderEpoch()
      settleBootWorkspace(workspaceResponse, registryReadEpoch)
      // Keep an archived deep link's prefetched history through reconciliation.
      if (initialDetail) await initialDetail
      reconcileActiveChats(c, listReadStart)
      // Offer back any draft whose chat no longer exists — most likely swept
      // as an abandoned empty chat before its unsent text could be sent (#277).
      // Load-time only (not on every in-session refresh; `bootstrapped` is
      // still false until this call finishes, which is the flag that tells the
      // boot from a refresh). The original key is left in place until the user
      // restores or dismisses it, so a reload before either happens just
      // re-offers it rather than losing it.
      if (!bootstrapped.value) void offerOrphanDrafts(new Set(chats.value.map(ch => ch.chat_id)))
      reloadTaskSignals()
      if (initialDetail) {
        const detail = await initialDetail
        // The catalog may have been captured before this particular chat.
        if (detail && routeChatId() === initialChatId) replaceChat(detail, initialDetailReadStart)
      }
      // Resolve the current route after bootstrap: navigation during the
      // requests must not be undone by the route that started them.
      const urlChatId = routeChatId()
      if (urlChatId && !canOpenChat(urlChatId)) await ensureChatInfo(urlChatId)
      if (urlChatId && canOpenChat(urlChatId) && await ensureWorkspaceForChat(urlChatId)) {
        activeChatId.value = urlChatId
      } else if (!bootstrapped.value) {
        activeChatId.value = null
      }
      persistState()
      if (activeChatId.value) {
        const bootChatId = activeChatId.value
        if (typeof document === 'undefined' || document.visibilityState === 'visible') {
          void markRead(bootChatId)
        }
        // The socket opens before history resolves: an engine-started turn's
        // buffered user_echo is the only source of its user row until then.
        if (!isArchivedChat(bootChatId)) connectWs(bootChatId)
        if (!(bootChatId === initialChatId && initialHistory)) {
          void loadMessages(bootChatId, { waitForSettledReply: !isArchivedChat(bootChatId) })
        }
      }
      connectEventsWs()
      checkPendingTarget()
      if (!bootstrapped.value) {
        void checkPackageStatus()
        everyMs(() => { void checkPackageStatus() }, UPDATE_CHECK_INTERVAL_MS)
      }
    } finally {
      bootstrapped.value = true
    }
  }

  /**
   * Re-apply local archive intent to a server chat-list payload. A payload that
   * still reports a pending-archive chat as active is stale (its GET raced the
   * archive POST), so the row is kept archived rather than flickering back into
   * the sidebar. Confirmed (or vanished) ids drop out of the pending map.
   */
  function applyPendingArchived(nextChats: ChatInfo[]): ChatInfo[] {
    if (!pendingArchived.value.size) return nextChats
    const present = new Set(nextChats.map(c => c.chat_id))
    for (const id of [...pendingArchived.value]) {
      if (!present.has(id)) pendingArchived.value.delete(id)
    }
    return nextChats.map(c => {
      if (!pendingArchived.value.has(c.chat_id)) return c
      if (c.archived) {
        pendingArchived.value.delete(c.chat_id)
        return c
      }
      return { ...c, archived: true }
    })
  }

  /**
   * Waiting entries include manual holds and automatic settling holds.
   * On an idle chat a non-empty
   * `pending_queue` replaces that chat's chips and an empty one drops them (a
   * remove on another client). While the chat is streaming `queue_state` is
   * authoritative and lists the waiting entries first, so the parked ones are
   * only added when missing and an empty list changes nothing.
   */
  function hydrateParkedQueues(nextChats: ChatInfo[]) {
    for (const chat of nextChats) {
      if (Array.isArray(chat.pending_takes) && chat.pending_takes.length) {
        const existing = pendingQueueTakes.value[chat.chat_id] || []
        pendingQueueTakes.value[chat.chat_id] = [...existing, ...chat.pending_takes.filter(t => !acknowledgedQueueTakes[chat.chat_id]?.has(t.entry_id) && !existing.some(e => e.entry_id === t.entry_id))]
      }
      const parked = chat.pending_queue
      if (!Array.isArray(parked)) continue
      if (parked.length) {
        for (const entry of parked) settleFrame(chat.chat_id, undefined, entry.id)
        const waiting = parked.map(entry => queueChip({ ...entry, waiting: true }))
        if (isChatStreaming(chat.chat_id)) {
          const live = queuedMessages.value[chat.chat_id] || []
          const known = new Set(live.map(q => q.id))
          const parkedIds = new Set(waiting.map(q => q.id))
          for (const q of live) if (parkedIds.has(q.id)) q.waiting = true
          queuedMessages.value[chat.chat_id] = [...waiting.filter(q => !known.has(q.id)), ...live]
        } else {
          replaceQueue(chat.chat_id, waiting)
        }
        continue
      }
      if (isChatStreaming(chat.chat_id)) continue
      clearQueued(chat.chat_id)
    }
  }

  /**
   * Offer back drafts whose chat is gone. Called only at boot from `fetchAll`,
   * with the ids the boot just reconciled (see the comment there).
   */
  async function offerOrphanDrafts(validIds: Set<string>) {
    for (const orphan of await unrecoverableOrphans(readOrphanCandidates(validIds))) {
      const project = projects.value.find(p => p.project_id === orphan.projectId)
      const origin = project ? `${project.workspace}/${project.name}` : 'a deleted project'
      const preview = orphan.text.length > 80 ? `${orphan.text.slice(0, 80)}…` : orphan.text
      pushToast({
        chat_id: '',
        title: 'Recovered an unsent draft',
        body: `From ${origin}: ${preview}`,
        variant: 'error',
        restoreDraft: {
          originalChatId: orphan.chatId,
          projectId: orphan.projectId,
          text: orphan.text,
          workspace: project?.workspace ?? orphan.workspace,
        },
      })
    }
  }

  // Needs-you actions: engine-owned, memory only, the same read-start watermark
  // rules as the chat reads, on the same clock.
  const chatActions = ref<Record<string, ChatAction[]>>({})
  let chatActionsSnapshotClock = 0
  const chatActionsChatClock: Record<string, number> = {}

  // ── Chat read clock ──────────────────────────────────────────────────
  //
  // A monotonic counter that orders transient chat state (a live question
  // mirror, actions) against the HTTP reads that can overwrite it. Every read
  // start and every accepted change takes the next value, so "did this read
  // start before that change?" is a comparison of two integers. A wall clock
  // would not do: two events in the same millisecond would compare equal, and
  // the read that raced them would be taken as fresh.
  let chatReadClock = 0
  // The clock value at which the live stream last mirrored an AskUserQuestion
  // onto a chat's `pending_question`. A chat-list read that started before it
  // carries the pre-question snapshot and must not erase the mirror.
  const liveQuestionClock: Record<string, number> = {}

  function keepLivePendingQuestion(next: ChatInfo, readStartedAt: number): ChatInfo {
    if (next.pending_question || readStartedAt >= (liveQuestionClock[next.chat_id] ?? 0)) return next
    const local = chats.value.find(c => c.chat_id === next.chat_id)?.pending_question
    return local ? { ...next, pending_question: local } : next
  }

  function nextChatReadClock(): number {
    chatReadClock += 1
    return chatReadClock
  }

  /**
   * Capture the point in the chat-state timeline a read starts at. Call this
   * BEFORE the request: an answer is only as fresh as the question that
   * asked for it, so a watermark taken when the response lands would take
   * every stale reply for a fresh one.
   */
  function chatReadStart(): number {
    return nextChatReadClock()
  }

  /**
   * Hydrate one chat's needs-you actions from any chat read, under the
   * read-start watermark. An archived row never hydrates: its actions died
   * with the chat, and a preserved archived row must not bring them back.
   */
  function applyChatActionsFromChatInfo(chat: ChatInfo, readStartedAt: number): void {
    if (chat.archived) return
    applyChatActionsRead(chat.chat_id, normalizeChatActions(chat.actions), readStartedAt)
  }

  /**
   * The needs-you actions of the chats a set of projects took with them. A
   * chat that is gone holds no action, and its id is stamped so a read still
   * in flight cannot bring them back.
   */
  function clearChatActionsForProjects(projectIds: Set<string>): void {
    for (const chat of chats.value) {
      if (projectIds.has(chat.project_id)) {
        setChatActions(chat.chat_id, [])
      }
    }
  }

  function chatActionsWatermark(chatId: string): number {
    return Math.max(chatActionsSnapshotClock, chatActionsChatClock[chatId] ?? 0)
  }

  function writeChatActions(chatId: string, actions: ChatAction[]): void {
    if (actions.length) chatActions.value[chatId] = actions
    else delete chatActions.value[chatId]
  }

  function applyChatActionsRead(chatId: string, actions: ChatAction[], readStartedAt: number): boolean {
    if (readStartedAt < chatActionsWatermark(chatId)) return false
    writeChatActions(chatId, actions)
    return true
  }

  function applyChatActionsSnapshot(map: unknown): void {
    const next: Record<string, ChatAction[]> = {}
    if (map && typeof map === 'object') {
      for (const [chatId, list] of Object.entries(map as Record<string, unknown>)) {
        const actions = normalizeChatActions(list)
        if (actions.length) next[chatId] = actions
      }
    }
    chatActions.value = next
    chatActionsSnapshotClock = nextChatReadClock()
  }

  function setChatActions(chatId: string, actions: ChatAction[]): void {
    chatActionsChatClock[chatId] = nextChatReadClock()
    writeChatActions(chatId, actions)
  }

  function upsertChatAction(chatId: string, action: ChatAction, readStartedAt: number): void {
    if (readStartedAt < chatActionsWatermark(chatId)) return
    const list = (chatActions.value[chatId] ?? []).slice()
    const index = list.findIndex(a => a.id === action.id)
    if (index >= 0) list[index] = action
    else list.push(action)
    setChatActions(chatId, list)
  }

  /**
   * Adopt the engine's state from a refusal. A 409 (unknown or stale id)
   * carries the whole list; a 400 (a ChatActionError) carries the current
   * action or null. True only for a 409, which the caller treats as handled;
   * a 400 is adopted and then rethrown so the body can show the reason.
   */
  function adoptChatActionConflict(chatId: string, e: unknown, readStartedAt: number): boolean {
    const err = e as { status?: number; payload?: { actions?: unknown; action?: unknown } } | null
    const payload = err?.payload
    const refused = payload?.action
    if (err?.status === 400 && isChatAction(refused)) {
      upsertChatAction(chatId, refused, readStartedAt)
      return false
    }
    if (err?.status !== 409) return false
    if (Array.isArray(payload?.actions)) {
      if (applyChatActionsRead(chatId, normalizeChatActions(payload.actions), readStartedAt)) {
        chatActionsChatClock[chatId] = nextChatReadClock()
      }
    }
    return true
  }

  function chatActionPath(chatId: string, actionId: string, verb: 'start' | 'dismiss' | 'continue' | 'turn-off' | 'answer'): string {
    return `/api/chats/${encodeURIComponent(chatId)}/actions/${encodeURIComponent(actionId)}/${verb}`
  }

  async function answerChatAction(chatId: string, actionId: string, revision: string, answers: Record<string, string | string[]>): Promise<void> {
    const readStartedAt = chatReadStart()
    try {
      const res = await api.post<{ status: string; action_id: string; revision: string }>(
        chatActionPath(chatId, actionId, 'answer'), { revision, answers },
      )
      if (res.status !== 'submitted' || res.action_id !== actionId || res.revision !== revision) throw new Error('Invalid receipt')
      if (readStartedAt >= chatActionsWatermark(chatId)) {
        setChatActions(chatId, (chatActions.value[chatId] ?? []).filter(a => a.id !== actionId || a.revision !== revision))
      }
    } catch (e) {
      adoptChatActionConflict(chatId, e, readStartedAt)
      throw e
    }
  }

  async function startChatAction(
    chatId: string, actionId: string, body: Record<string, unknown> = {},
  ): Promise<ChatAction | null> {
    const readStartedAt = chatReadStart()
    try {
      const res = await api.post<{ action?: unknown }>(chatActionPath(chatId, actionId, 'start'), body)
      const started = res?.action
      if (!isChatAction(started)) return null
      upsertChatAction(chatId, started, readStartedAt)
      if (started.kind === 'permission_mode' && started.state === 'done') {
        // There is no chat_mode_changed event. This card is the only PWA
        // surface that shows a chat's mode, so the cached chat is updated here.
        const cached = chats.value.find(c => c.chat_id === chatId)
        if (cached) cached.mode = started.params.mode
      }
      return started
    } catch (e) {
      if (!adoptChatActionConflict(chatId, e, readStartedAt)) throw e
      return null
    }
  }

  async function dismissChatAction(chatId: string, actionId: string): Promise<'dismissed' | 'conflict'> {
    const readStartedAt = chatReadStart()
    try {
      const res = await api.post<{ actions?: unknown }>(chatActionPath(chatId, actionId, 'dismiss'), {})
      if (applyChatActionsRead(chatId, normalizeChatActions(res?.actions), readStartedAt)) {
        chatActionsChatClock[chatId] = nextChatReadClock()
      }
      return 'dismissed'
    } catch (e) {
      if (!adoptChatActionConflict(chatId, e, readStartedAt)) throw e
      return 'conflict'
    }
  }

  async function continueChatAction(chatId: string, actionId: string): Promise<'continued' | 'conflict'> {
    const readStartedAt = chatReadStart()
    try {
      const res = await api.post<{ actions?: unknown }>(chatActionPath(chatId, actionId, 'continue'), {})
      if (applyChatActionsRead(chatId, normalizeChatActions(res?.actions), readStartedAt)) {
        chatActionsChatClock[chatId] = nextChatReadClock()
      }
      return 'continued'
    } catch (e) {
      if (!adoptChatActionConflict(chatId, e, readStartedAt)) throw e
      return 'conflict'
    }
  }

  function reconcileChatList(nextChats: ChatInfo[], readStartedAt: number = chatReadClock) {
    const applied = applyPendingArchived(nextChats)
    chats.value = applied
    hydrateParkedQueues(applied)

    // Hydrate server-owned pin state from every chat payload, and prune any
    // chat id a pre-#1119 build left in the browser-local pin/dismissal keys.
    for (const chat of nextChats) applyChatPinFromChatInfo(chat)
    pruneChatPins(nextChats.map(ch => ch.chat_id))

    // Hydrate the transient needs-you actions from the same payload, under the
    // same watermark: a list that raced a newer change must not roll it back,
    // and a list read after it may clear an action the engine no longer holds.
    for (const chat of applied) applyChatActionsFromChatInfo(chat, readStartedAt)

    // Rebase any receipt-time snippet stamps now that the server's real
    // activity times are available (see lastResultSnippetNeedsRebase).
    if (lastResultSnippetNeedsRebase.size) {
      for (const chat of nextChats) {
        if (lastResultSnippetNeedsRebase.has(chat.chat_id) && chat.last_activity_at) {
          lastResultSnippetAt.value[chat.chat_id] = chat.last_activity_at
          lastResultSnippetNeedsRebase.delete(chat.chat_id)
        }
      }
    }

    // Prune messages for deleted chats.
    const validIds = new Set(nextChats.map(ch => ch.chat_id))

    for (const key of Object.keys(messages.value)) {
      if (!validIds.has(key)) delete messages.value[key]
    }
    for (const key of Object.keys(resolvedQuestions.value)) {
      if (!validIds.has(key)) delete resolvedQuestions.value[key]
    }
    persistMessages()

    // Reconcile overlay: drop entries for deleted chats, and for chats that
    // the server already considers read (stale local flag from e.g. an
    // offline push that was later read on another device).
    const byId = new Map(nextChats.map(ch => [ch.chat_id, ch]))
    for (const key of Object.keys(unread.value)) {
      const chat = byId.get(key)
      if (!chat) {
        delete unread.value[key]
        continue
      }
      const act = chat.last_activity_at || ''
      const read = chat.last_read_at || ''
      if (!act || act <= read) {
        delete unread.value[key]
      }
    }
    persistUnread()
  }

  /**
   * Reconcile against a lightweight `?active_only=1` poll. The server omits
   * archived chats (the archive can be thousands of rows), so archived rows are
   * preserved from what we already hold locally instead of being dropped by a
   * wholesale array replace. Active rows replace their peers in place.
   */
  function reconcileActiveChats(activeChats: ChatInfo[], readStartedAt: number = chatReadClock) {
    chatsHealth.value = readyHealth()
    const merged: ChatInfo[] = []
    const activeById = new Map(activeChats.map(c => [c.chat_id, c]))
    for (const existing of chats.value) {
      if (existing.archived) {
        // Archived rows are kept as-is; an active-only poll must never
        // resurrect them. Consume any matching payload id so it isn't
        // re-appended below.
        merged.push(existing)
        activeById.delete(existing.chat_id)
      } else if (activeById.has(existing.chat_id)) {
        merged.push(keepLivePendingQuestion(activeById.get(existing.chat_id)!, readStartedAt))
        activeById.delete(existing.chat_id)
      }
      // else: an active row that vanished server-side is dropped.
    }
    for (const c of activeById.values()) merged.push(c)
    chats.value = merged
    // Reuse reconcileChatList's side effects (message pruning, unread, overlay).
    reconcileChatList(merged, readStartedAt)
  }

  /**
   * May an open paint this chat's cached transcript before its history
   * request answers? Only when nothing can have happened since the cache was
   * last synced:
   *  - the chat list's activity stamp is still the one the cache was fetched
   *    under (the server moves it on every send, finished turn and
   *    engine-started turn), and
   *  - the cache does not end mid-turn: its last row is a settled reply or
   *    notice. A remembered streaming flag can outlive the turn if the
   *    events socket missed its end and the list hasn't refreshed yet.
   * Anything else (a turn that finished while the chat was closed, a cache
   * this page never synced) waits for the fresh first page. With nothing
   * cached there is nothing stale to paint. `trustLiveState: false` is for a
   * resume whose sockets may have slept through the turn's end: neither the
   * streaming flag nor the list's stamp proves anything then.
   */
  function cachedHistoryIsCurrent(chatId: string, trustLiveState = true): boolean {
    const cached = messages.value[chatId]
    if (!cached?.length) return true
    if (!trustLiveState) return false
    const chat = chatById(chatId)
    if (!chat || historySyncedActivity.get(chatId) !== chatActivity(chat)) return false
    return isSettledHistoryRow(cached[cached.length - 1])
  }

  /** The server says this chat's stream ended: what chat_streaming_done does to the stream flags. */
  function markServerStreamEnded(chatId: string): void {
    delete projectStreaming.value[chatId]
    delete wakeStreaming.value[chatId]
  }

  /**
   * Does this history response prove the stream the events socket reported
   * has already ended? It does when the socket missed the turn's end (a hidden
   * window, a sleeping Mac): the newest user turn the server holds is the
   * newest one this page knows of, and it ends in a settled, non-error reply.
   * The caller then ends the stream as chat_streaming_done would, and the
   * existing settled-history check below clears the local Working state, so
   * the reply renders instead of being left to the live trace.
   *
   * It must never end a turn that is really running, so it declines when:
   *  - a turn start (chat_streaming_started, a fresh user_echo) arrived after
   *    the request left: the response cannot describe that turn;
   *  - the stream is a wake (it has no user row; the settled turn before it
   *    is expected in history);
   *  - this page holds a newer user turn than the server's newest, or a sent
   *    bubble the server has not numbered yet, or queued or unacknowledged
   *    sends: the live turn is not in this history yet.
   * Should a running turn slip through anyway, its next frame on the chat
   * socket puts the Working state back.
   */
  function historyEndsBelievedStream(chatId: string, rows: ChatMessage[], epochAtRequest: number): boolean {
    if (!projectStreaming.value[chatId] || wakeStreaming.value[chatId]) return false
    if ((streamStartEpochs.get(chatId) || 0) !== epochAtRequest) return false
    if (queuedMessages.value[chatId]?.length || outstanding.value[chatId]?.length || unackedSends[chatId]) return false
    const last = rows[rows.length - 1]
    if (!last || last.role === 'user' || last.is_error || !last.timestamp || !isSettledHistoryRow(last)) return false
    let serverTurn = -1
    for (const row of rows) {
      if (row.role === 'user' && typeof row.turn_index === 'number') serverTurn = Math.max(serverTurn, row.turn_index)
    }
    if (serverTurn < 0) return false
    for (const row of messages.value[chatId] || []) {
      if (row.role !== 'user') continue
      if (typeof row.turn_index !== 'number') {
        if (typeof row.i !== 'number') return false
        continue
      }
      if (row.turn_index > serverTurn) return false
    }
    return true
  }

  /** Hide a cached transcript an open may not paint yet; true when hidden. */
  function hideStaleHistory(chatId: string, trustLiveState = true): boolean {
    if (cachedHistoryIsCurrent(chatId, trustLiveState)) return false
    staleHistoryHidden.value[chatId] = true
    return true
  }

  /**
   * Nothing can have changed in this idle chat's history since it was last
   * fetched: its activity stamp is unchanged, the history ends settled, and
   * no turn, queued message or unacknowledged send is in flight. The 15 s
   * poll skips the /messages request then; a chat left open on an idle
   * conversation otherwise re-downloaded its newest page every tick, all day.
   */
  function historyUpToDate(chatId: string): boolean {
    const chat = chatById(chatId)
    if (!chat || !historySyncedActivity.has(chatId)) return false
    if (historySyncedActivity.get(chatId) !== chatActivity(chat)) return false
    if (isChatStreaming(chatId) || queuedMessages.value[chatId]?.length) return false
    if (outstanding.value[chatId]?.length || unackedSends[chatId]) return false
    return hasSettledHistory(chatId)
  }

  function hasSettledHistory(chatId: string): boolean {
    // Server still streaming this chat — session files already contain
    // mid-turn assistant progress text, which must not look "settled".
    if (projectStreaming.value[chatId]) return false
    const localMessages = messages.value[chatId] || []
    const last = localMessages[localMessages.length - 1]
    if (!last) {
      // Empty history is settled too: some turns end without producing any
      // row (the image-capability pre-flight aborts before dispatch, so no
      // provider session or transcript is ever written). Requiring a trailing
      // assistant/system row here left the spinner running forever on those
      // turns — every caller already gates on !projectStreaming, so an empty
      // transcript with the server idle can only mean the turn is over.
      return true
    }
    // A trailing trace row (commentary, thinking, activity, file card) is the
    // turn still being written, not its answer.
    return isSettledHistoryRow(last)
  }

  function clearStreamingState(chatId: string) {
    delete optimisticStreamOwner[chatId]
    delete pendingTrace.value[chatId]
    streaming.value[chatId] = false
    streamingText.value[chatId] = ''
    streamingThinking.value[chatId] = ''
    streamingTimeline.value[chatId] = []
    delete deniedToolUseIds.value[chatId]
    delete streamingTextPhase.value[chatId]
    delete liveSubagentActivity.value[chatId]
    delete liveUsage.value[chatId]
    delete streamStartedAt.value[chatId]
    persistStreamStartedAt()
    // Leave `projectStreaming` alone — it is owned by the events websocket
    // (snapshot / chat_streaming_started / done). Clearing it here made
    // mid-turn history polls hide the live Activity.
  }

  async function syncLatest() {
    if (latestSyncInFlight) return
    // Do not gate on visibility — answers must appear in the active chat
    // even while the tab is hidden, otherwise the reply stays invisible
    // until the user opens the Activity view (visibilitychange).
    latestSyncInFlight = true
    try {
      // Active-only: the server skips the (possibly thousands of) archived
      // chats, which this poll never needs — archived rows are held locally.
      // This keeps the every-15s refresh light instead of re-shipping the
      // whole registry to the client on each tick.
      const listReadStart = chatReadStart()
      let latestChats: ChatInfo[]
      try {
        latestChats = await api.get<ChatInfo[]>('/api/chats?active_only=1')
      } catch (e) {
        chatsHealth.value = failedHealth(chatsHealth.value, e)
        throw e
      }
      reconcileActiveChats(latestChats, listReadStart)

      const chatId = activeChatId.value
      const chatStillOpen = chatId
        ? latestChats.some(c => c.chat_id === chatId && !c.archived && c.local !== false)
        : false
      if (!chatId || !chatStillOpen) return
      if (historyUpToDate(chatId)) return

      await loadMessages(chatId, { background: true })
      // Only clear a stale local spinner when the server agrees the turn is
      // done. Mid-turn Claude sessions already expose progress assistant
      // text via /messages; treating that as settled promoted those notes
      // into a reply bubble and collapsed Working... into Activity.
      if (
        streaming.value[chatId]
        && !projectStreaming.value[chatId]
        && !queuedMessages.value[chatId]?.length
        && hasSettledHistory(chatId)
      ) {
        clearStreamingState(chatId)
      }

      if (typeof WebSocket !== 'undefined') {
        const ws = sockets.value[chatId]
        if (!ws || ws.readyState > WebSocket.OPEN) {
          disconnectWs(chatId)
          connectWs(chatId)
        }
      }
      connectEventsWs()
    } catch {
      // Best-effort refresh. The existing websockets/resume handlers remain
      // the primary live path, and the next interval will try again.
    } finally {
      latestSyncInFlight = false
    }
  }

  // Reconcile the OS app-icon badge with the page's view of truth. The SW
  // increments its own counter on every push but only decrements on
  // notificationclick / chat-focused / clear-badge — so swipe-dismissed
  // notifications, cross-device reads, and PWA-closed reads all leave the
  // SW counter stale.
  //
  // We compute the authoritative per-chat unread map (overlay OR
  // last_activity > last_read) and post it whole to the SW; it replaces
  // its cache and recomputes the OS badge.
  function authoritativeUnreadMap(): Record<string, number> {
    const map: Record<string, number> = {}
    for (const c of chats.value) {
      if (c.archived) continue
      if (chatUnread(c.chat_id) > 0) map[c.chat_id] = 1
    }
    return map
  }
  function postUnreadSync() {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return
    // The quick entry page never reads the chat list, so its map is partial
    // and would clear the main window's badge.
    if (isQuickEntryPage()) return
    const ctrl = navigator.serviceWorker.controller
    if (!ctrl) return
    try {
      ctrl.postMessage({ type: 'sync-unread', state: authoritativeUnreadMap() })
    } catch { /* ignore */ }
  }
  if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
    // Watch dedupes by JSON content so unrelated chats.value churn doesn't
    // re-fire. Covers in-session changes (mark-read, WS chat_read, push echo,
    // visibility flips that affect the active-chat suppression).
    watch(
      () => JSON.stringify(authoritativeUnreadMap()),
      () => postUnreadSync(),
    )
    // Belt-and-suspenders: when a *new* SW takes control after a deploy,
    // the watch's prior post landed on null/old controller and was lost,
    // and the watch source string didn't change so no re-fire happens.
    // Force a sync on takeover to clear stale OS-level badge counts.
    listen(navigator.serviceWorker, 'controllerchange', () => {
      postUnreadSync()
    })
    // Also sync once the SW is "ready" (registration + active worker
    // resolved). Handles the cold-boot race where fetchAll completes before
    // controller is ever set.
    void navigator.serviceWorker.ready.then(() => postUnreadSync())
  }

  async function transitionToFirstChat() {
    let nextChatId: string | null = null
    const wsProjects = workspaceProjects.value
    for (const p of wsProjects) {
      const pChats = projectChats(p.project_id)
      if (pChats.length > 0) {
        nextChatId = pChats[0].chat_id
        break
      }
    }

    if (nextChatId) {
      activeChatId.value = null
      await switchChat(nextChatId)
    } else {
      activeChatId.value = null
      persistState()
      const { router } = await import('../router')
      router.push('/')
    }
  }

  // ── Workspace actions ────────────────────────────────────────────────
  async function fetchWorkspaces() {
    return readWorkspaceRegistry()
  }

  async function createWorkspace(payload: Partial<WorkspaceInfo> & { name: string }) {
    const epoch = beginWorkspaceMutation()
    try {
      const res = await api.post<WorkspacesResponse>('/api/workspaces', payload)
      if (epoch === workspaceRegistryEpoch) {
        workspaces.value = legacyWorkspaceList(res.workspaces)
        if (epoch !== workspaceRegistryEpoch) return res
        workspaceProviderOptions.value = res.provider_options?.length
          ? res.provider_options
          : [{ value: 'claude', label: 'Claude', short_label: 'Claude Code' }]
        claudeTrimOptions.value = res.claude_trim_options ?? claudeTrimOptions.value
      }
      return res
    } finally { endWorkspaceMutation() }
  }

  // Persist a new workspace order. The list moves at once and snaps back when
  // the save fails. The active workspace stays active; only positions change.
  // Returns the server payload (its `primary` can change with the order), or
  // null when `names` is not the current set of workspaces and nothing was sent.
  async function reorderWorkspaces(names: string[]): Promise<WorkspacesResponse | null> {
    const previous = workspaces.value
    const reordered = names
      .map(name => previous.find(w => w.name === name))
      .filter((w): w is WorkspaceInfo => w !== undefined)
    if (reordered.length !== previous.length || new Set(names).size !== previous.length) return null
    const epoch = beginWorkspaceMutation()
    if (epoch === workspaceRegistryEpoch) workspaces.value = reordered
    try {
      const res = await api.post<WorkspacesResponse>('/api/workspaces/reorder', { order: names })
      if (epoch === workspaceRegistryEpoch) workspaces.value = legacyWorkspaceList(res.workspaces)
      return res
    } catch (err) {
      if (epoch === workspaceRegistryEpoch) workspaces.value = previous
      throw err
    } finally { endWorkspaceMutation() }
  }

  async function updateWorkspace(name: WorkspaceName, payload: WorkspacePatch) {
    const selectionEpoch = workspaceSelectionEpoch
    const epoch = beginWorkspaceMutation()
    try {
      const res = await api.patch<WorkspacesResponse & { renamed?: { from: string; to: string } }>(
        `/api/workspaces/${encodeURIComponent(name)}`,
        payload,
      )
      if (res.renamed && res.renamed.from === name && activeWorkspace.value === name && selectionEpoch === workspaceSelectionEpoch) {
        followRenamedWorkspace(res.renamed.from, res.renamed.to)
      }
      if (epoch === workspaceRegistryEpoch) {
        workspaces.value = legacyWorkspaceList(res.workspaces)
        if (epoch !== workspaceRegistryEpoch) return res
        workspaceProviderOptions.value = res.provider_options?.length
          ? res.provider_options
          : [{ value: 'claude', label: 'Claude', short_label: 'Claude Code' }]
        claudeTrimOptions.value = res.claude_trim_options ?? claudeTrimOptions.value
        if (epoch !== workspaceRegistryEpoch) return res
        if (epoch === workspaceRegistryEpoch && activeWorkspace.value && !workspaces.value.some(w => w.name === activeWorkspace.value)) {
          activeWorkspace.value = res.active || workspaces.value[0]?.name || 'personal'
        }
      }
      return res
    } finally { endWorkspaceMutation() }
  }

  // A rename keeps the workspace selected under its new name. Persisted so a
  // reload restores it rather than falling back to the first workspace.
  function followRenamedWorkspace(from: WorkspaceName, to: WorkspaceName) {
    if (activeWorkspace.value !== from) return
    activeWorkspace.value = to
    persistState()
  }

  // Archive, never delete: the server unregisters the workspace, archives its
  // chats and moves its folder intact into `.archived-workspaces/`. Its
  // projects leave through `project_deleted` events; they and their chats are
  // also dropped here so a missed frame cannot leave them in the sidebar.
  async function archiveWorkspace(name: WorkspaceName) {
    const epoch = beginWorkspaceMutation()
    let mutationSettled = false
    try {
      // Captured before the request: the `project_deleted` frames can land
      // while it is in flight and remove the projects and chats this needs.
      const projectIds = new Set(
        projects.value.filter(p => p.workspace === name).map(p => p.project_id),
      )
      const selectedChatId = activeChatId.value
      const selected = activeChat.value
      const selectedInWorkspace = !!selected && projectIds.has(selected.project_id)
      const res = await api.post<WorkspacesResponse & { archived?: { path: string } }>(
        `/api/workspaces/${encodeURIComponent(name)}/archive`,
      )
      if (epoch === workspaceRegistryEpoch) {
        workspaces.value = legacyWorkspaceList(res.workspaces)
        if (epoch === workspaceRegistryEpoch) {
          workspaceProviderOptions.value = res.provider_options?.length
            ? res.provider_options
            : [{ value: 'claude', label: 'Claude', short_label: 'Claude Code' }]
          claudeTrimOptions.value = res.claude_trim_options ?? claudeTrimOptions.value
          if (epoch === workspaceRegistryEpoch && activeWorkspace.value === name) {
            activeWorkspace.value = res.active || workspaces.value[0]?.name || 'personal'
          }
        }
      }
      projects.value.forEach(p => { if (p.workspace === name) projectIds.add(p.project_id) })
      projects.value = projects.value.filter(p => !projectIds.has(p.project_id))
      projectIds.forEach(clearDraftsForProject)
      // The archived workspace's chats go with it, and so do their commands.
      clearChatActionsForProjects(projectIds)
      chats.value = chats.value.filter(c => !projectIds.has(c.project_id))
      if (selectedInWorkspace && selectedChatId) {
        disconnectWs(selectedChatId)
        if (activeChatId.value === selectedChatId) activeChatId.value = null
        persistState()
        // Leave Settings where it is; only a view of the archived chat itself
        // has to move somewhere valid.
        mutationSettled = true
        endWorkspaceMutation()
        const { router } = await import('../router')
        if (router.currentRoute.value.params.chatId === selectedChatId) {
          await transitionToFirstChat()
        }
      }
      return res
    } finally {
      if (!mutationSettled) endWorkspaceMutation()
    }
  }

  async function fetchArchivedWorkspaces(): Promise<ArchivedWorkspace[]> {
    const res = await api.get<ArchivedWorkspacesResponse>('/api/workspaces/archived')
    return res.archived || []
  }

  async function restoreArchivedWorkspace(id: string) {
    const epoch = beginWorkspaceMutation()
    try {
      const res = await api.post<WorkspacesResponse & {
        restored?: { schedules_paused?: number; schedules_dropped?: number }
      }>('/api/workspaces/archived/restore', { id })
      if (epoch === workspaceRegistryEpoch) {
        workspaces.value = legacyWorkspaceList(res.workspaces)
        if (epoch !== workspaceRegistryEpoch) return res
        workspaceProviderOptions.value = res.provider_options?.length
          ? res.provider_options
          : [{ value: 'claude', label: 'Claude', short_label: 'Claude Code' }]
        claudeTrimOptions.value = res.claude_trim_options ?? claudeTrimOptions.value
      }
      return res
    } finally { endWorkspaceMutation() }
  }

  // ── Project actions ─────────────────────────────────────────────────

  async function createProject(name: string, context = '') {
    const p = await api.post<ProjectInfo>('/api/projects', {
      name,
      workspace: activeWorkspace.value,
      context,
    })
    // The server broadcasts `project_created` over the WS before returning
    // the HTTP response. If that event lands first, the WS handler has
    // already pushed this project into the list, so skip the duplicate.
    const exists = projects.value.some(x => x.project_id === p.project_id)
    if (!exists) projects.value.push(p)
    bumpProjectOrderEpoch()
    return p
  }

  async function updateProject(projectId: string, updates: { name?: string; context?: string; repo_path?: string; require_canonical_repo?: boolean }) {
    const p = await api.patch<ProjectInfo>(`/api/projects/${projectId}`, updates)
    const idx = projects.value.findIndex(x => x.project_id === projectId)
    if (idx >= 0) projects.value[idx] = p
    return p
  }

  // Persist a drag-reordered project sequence for the active workspace.
  // `orderedIds` is the new sequence of the reorderable projects and
  // `expectedIds` the sequence the caller saw before the drag: the server
  // rejects the write when either side has moved. The new order is applied at
  // once, using the slots the same ids occupied (as the server does); on any
  // failure the previous values come back and the list is refetched.
  async function reorderProjects(
    orderedIds: string[],
    expectedIds: string[],
  ): Promise<{ ok: true } | { ok: false; conflict: boolean; message: string }> {
    const workspace = activeWorkspace.value
    const previous = projects.value.map(p => [p.project_id, p.order] as const)
    const byId = new Map(projects.value.map(p => [p.project_id, p]))
    const slots = orderedIds
      .map(pid => byId.get(pid)?.order)
      .filter((order): order is number => order !== undefined)
      .sort((a, b) => a - b)
    // The first slot must not tie with a pinned row that sorts at or before it.
    const pinnedOrders = projects.value
      .filter(p => p.workspace === workspace && p.is_auto && !orderedIds.includes(p.project_id))
      .map(p => p.order)
    if (slots.length) slots[0] = Math.max(slots[0], ...pinnedOrders.filter(o => o <= slots[0]).map(o => o + 1))
    // Strictly increasing, so projects that tie on `order` still keep the drag.
    for (let i = 1; i < slots.length; i++) slots[i] = Math.max(slots[i], slots[i - 1] + 1)
    orderedIds.forEach((pid, index) => {
      const p = byId.get(pid)
      if (p && slots[index] !== undefined) p.order = slots[index]
    })
    reorderInFlight = true
    try {
      await api.post('/api/projects/reorder', {
        workspace,
        order: orderedIds,
        expected_order: expectedIds,
      })
      return { ok: true }
    } catch (e) {
      const restore = new Map(previous)
      projects.value.forEach(p => {
        const order = restore.get(p.project_id)
        if (order !== undefined) p.order = order
      })
      const conflict = errorPayload(e)?.code === 'project_order_conflict'
      try {
        projects.value = await api.get<ProjectInfo[]>('/api/projects')
      } catch {
        // The restored snapshot stands until the next refresh.
      }
      return {
        ok: false,
        conflict,
        message: conflict
          ? 'The project order changed elsewhere. It has been refreshed; try the move again.'
          : apiErrorMessage(e, 'Could not save the project order.'),
      }
    } finally {
      reorderInFlight = false
    }
  }

  // Deliberate delete: drop any draft riding along with these chats now, so
  // a later reload never mistakes it for a sweep-orphaned one.
  function clearDraftsForProject(projectId: string) {
    chats.value.filter(c => c.project_id === projectId).forEach(c => clearChatDraft(c.chat_id))
  }

  // `?delete_vault=1`: a vault-backed project is deleted with its vault
  // entry, so the folder under projects/active/ and the inbound links into
  // it go too. The flag is always sent: the user confirmed the removal in a
  // dialog, and the guarded default exists for the agent surface.
  async function deleteProject(projectId: string): Promise<ProjectDeleteReport> {
    const activeChatProject = activeChat.value?.project_id
    const report = await api.del<ProjectDeleteReport>(`/api/projects/${projectId}?delete_vault=1`)
    projects.value = projects.value.filter(p => p.project_id !== projectId)
    bumpProjectOrderEpoch()
    clearDraftsForProject(projectId)
    // The project's chats go with it, and so do their needs-you actions.
    clearChatActionsForProjects(new Set([projectId]))
    chats.value = chats.value.filter(c => c.project_id !== projectId)
    if (activeChatProject === projectId) {
      if (activeChatId.value) disconnectWs(activeChatId.value)
      await transitionToFirstChat()
    }
    return report
  }

  async function completeProject(
    projectId: string,
    closure: { outcome: 'completed' | 'stopped'; note: string } = { outcome: 'completed', note: '' },
  ) {
    const activeChatProject = activeChat.value?.project_id
    await api.post(`/api/projects/${projectId}/complete`, {
      outcome: closure.outcome,
      note: closure.note,
    })
    projects.value = projects.value.filter(p => p.project_id !== projectId)
    bumpProjectOrderEpoch()
    clearDraftsForProject(projectId)
    // The completed project's chats go with it, and so do their commands.
    clearChatActionsForProjects(new Set([projectId]))
    chats.value = chats.value.filter(c => c.project_id !== projectId)
    if (activeChatProject === projectId) {
      if (activeChatId.value) disconnectWs(activeChatId.value)
      await transitionToFirstChat()
    }
  }

  // Completed (archived) projects live only as vault folders under
  // projects/completed/; they are not in `projects.value`. Fetched on demand
  // by the sidebar archive modal.
  type CompletedProject = { stem: string; name: string; context: string; workspace: WorkspaceName; vault_doc_path?: string }

  async function fetchCompletedProjects(workspace?: WorkspaceName): Promise<CompletedProject[]> {
    const ws = workspace ?? activeWorkspace.value
    return api.get<CompletedProject[]>(`/api/projects/completed?workspace=${ws}`)
  }

  async function restoreProject(workspace: WorkspaceName, stem: string): Promise<ProjectInfo | null> {
    const res = await api.post<{ ok: boolean; project: ProjectInfo | null }>(
      '/api/projects/completed/restore',
      { workspace, stem },
    )
    // Discovery on the server recreates the project and broadcasts
    // project_created over /ws/events, but adopt the returned project here too
    // so the sidebar updates immediately even if the event races or is missed.
    if (res.project && !projects.value.some(p => p.project_id === res.project!.project_id)) {
      projects.value.push(res.project)
    }
    return res.project
  }

  // ── Chat actions ────────────────────────────────────────────────────

  async function recoverDiscussionDraft(chatId: string, title: string, seed: string, workspace: string): Promise<void> {
    const untouched = (chat: ChatInfo) => chat.chat_id === chatId && chat.title === title && !!chat.created_at
      && chat.archived === false && chat.session_id === '' && chat.user_turn_count === 0 && chat.last_activity_at === ''
      && !chat.pending_queue?.length && !chat.pending_question && !chat.pending_permission && !chat.last_error
      && projects.value.some(project => project.project_id === chat.project_id && project.workspace === workspace)
    const available = () => {
      const local = chats.value.find(chat => chat.chat_id === chatId)
      return (!local || untouched(local)) && activeChatId.value !== chatId && besideChatId.value !== chatId
        && !mountedChats.has(chatId) && !readChatDraft(chatId) && !messages.value[chatId]?.length
        && !annotations.hasStagedAttachments(chatId) && !streaming.value[chatId] && !projectStreaming.value[chatId]
    }
    if (!seed || !available()) return
    // A missing device-local seed is recoverable, but an unavailable history is
    // not proof of an empty chat. Reopening may still proceed without reseeding.
    const url = `/api/chats/${encodeURIComponent(chatId)}`
    try {
      const history = await api.get<{ items: unknown[]; total: number }>(`${url}/messages?limit=1`)
      if (!history || history.total !== 0 || !Array.isArray(history.items) || history.items.length) return
      const chat = await api.get<ChatInfo>(url)
      if (chat && untouched(chat) && available()) {
        writeChatDraft(chatId, seed, undefined, { projectId: chat.project_id, workspace })
      }
    } catch { /* An unverified conversation must keep its existing composer. */ }
  }

  async function createChat(
    projectId: string,
    title = DEFAULT_CHAT_TITLE,
    seedDraft?: string,
    runtime?: NewChatRuntime,
    options?: { requireNew?: boolean; shouldOpen?: () => boolean; memoryCaptureId?: string; unsureItemId?: string; unsureSection?: string; unsureToken?: string; deferOpen?: boolean; manualApproval?: boolean; careKey?: string },
  ) {
    // Join an already-in-flight creation for this project instead of firing
    // a second POST: see the comment on pendingChatCreations above.
    const findingKey = options?.unsureItemId ? JSON.stringify([options.unsureToken, options.unsureItemId, options.unsureSection ?? '']) : ''
    const pending = pendingChatCreations[projectId]
    if (pending) {
      if (findingKey || pendingFindingKeys.has(projectId)) {
        if (findingKey === pendingFindingKeys.get(projectId)) return pending
        await pending.catch(() => undefined)
        if (options?.shouldOpen && !options.shouldOpen()) throw new Error('The discussion is no longer selected.')
        return createChat(projectId, title, seedDraft, runtime, options)
      }
      if (options?.requireNew || options?.shouldOpen) throw new Error('A chat is already opening in this project. Try again.')
      if (options?.deferOpen || isolatedChatCreations.has(projectId)) {
        await pending.catch(() => undefined)
        return createChat(projectId, title, seedDraft, runtime, options)
      }
      return pending
    }

    if (findingKey) pendingFindingKeys.set(projectId, findingKey)
    if (findingKey || options?.requireNew || options?.shouldOpen || options?.deferOpen) isolatedChatCreations.add(projectId)
    const promise = (async () => {
      creatingChatProjectIds.value[projectId] = true
      try {
        // A runtime override (home's model picker) rides the create call; the
        // server otherwise starts the chat on the workspace default.
        const readStart = chatReadStart()
        const attendedDraftKey = options?.memoryCaptureId
          ? JSON.stringify([projectId, options.memoryCaptureId]) : projectId
        const partial = options?.requireNew ? unsavedAttendedChats.get(attendedDraftKey) : undefined
        if (partial) {
          // Check both server and current local state. Never seed a mounted
          // composer: it has already read its draft and may contain unsaved text.
          const id = partial.chat_id
          const matches = (chat: ChatInfo | undefined) => !!chat && !!partial.created_at && partial.title === title
            && chat.chat_id === id && chat.project_id === projectId
            && (!options?.manualApproval || chat.mode === 'normal')
            && chat.created_at === partial.created_at && chat.title === partial.title
            && chat.archived === false && chat.session_id === '' && partial.session_id === ''
            && (chat.user_turn_count ?? 0) === 0
            && (chat.last_activity_at ?? '') === (partial.last_activity_at ?? '')
          const unchangedLocally = () => matches(chats.value.find(chat => chat.chat_id === id))
            && activeChatId.value !== id && besideChatId.value !== id && !mountedChats.has(id)
            && !readChatDraft(id) && !(messages.value[id]?.length)
            && !annotations.hasStagedAttachments(id)
            && !streaming.value[id] && !projectStreaming.value[id]
          const changed = () => new Error('The unfinished chat has changed; its draft was not replaced.')
          // Yield so finally cannot run before the in-flight entry is installed.
          await Promise.resolve()
          if (!unchangedLocally()) throw changed()
          const encoded = encodeURIComponent(id)
          const remote = await api.get<ChatInfo>(`/api/chats/${encoded}`)
          const history = await api.get<unknown>(`/api/chats/${encoded}/messages?limit=1`)
          const empty = Array.isArray(history) ? history.length === 0
            : !!history && typeof history === 'object'
              && Array.isArray((history as { items?: unknown }).items)
              && (history as { items: unknown[] }).items.length === 0
              && (history as { total?: unknown }).total === 0
          if (!matches(remote) || !empty || !unchangedLocally()) throw changed()
        }
        const c = partial ?? await api.post<ChatInfo & { draft_prompt?: string; discussion_reused?: boolean }>(
          `/api/projects/${projectId}/chats`,
          !runtime && options?.memoryCaptureId ? { title, memory_capture_id: options.memoryCaptureId } : {
            title,
            ...(options?.careKey ? { care_key: options.careKey } : {}),
            ...(options?.unsureItemId ? { unsure_item_id: options.unsureItemId, unsure_section: options.unsureSection ?? '', unsure_token: options.unsureToken } : {}),
            ...(runtime ? { model: runtime.model, provider: runtime.provider } : {}),
            ...(options?.manualApproval ? { mode: 'normal' } : {}),
          },
        )
        if ('discussion_reused' in c && c.discussion_reused) {
          // Another tab or device opened it first. Preserve its draft and loaded history.
          replaceChat(c, readStart)
          const workspace = projects.value.find(project => project.project_id === projectId)?.workspace
          if (workspace && seedDraft) await recoverDiscussionDraft(c.chat_id, title, seedDraft, workspace)
          return c
        }
        const initialDraft = options?.memoryCaptureId ? c.draft_prompt : seedDraft
        if (options?.memoryCaptureId && !initialDraft) throw new Error('The engine did not return the Queue draft.')
        // The server also broadcasts chat_created for this same chat. The
        // broadcast can arrive before the POST response, so reconcile through
        // the ID-aware helper instead of pushing a possible duplicate.
        if (!partial) {
          replaceChat(c, readStart)
          messages.value[c.chat_id] = []
        }
        // Write before switching: ChatPanel reads the draft once at mount, so
        // this must already be in storage before the new panel mounts below.
        if (initialDraft) {
          const seedWorkspace = projects.value.find(p => p.project_id === projectId)?.workspace
            ?? activeWorkspace.value
          writeChatDraft(c.chat_id, initialDraft, undefined, { projectId, workspace: seedWorkspace })
          if (options?.requireNew && readChatDraft(c.chat_id) !== initialDraft) {
            unsavedAttendedChats.set(attendedDraftKey, { ...c })
            throw new Error('Could not save the draft on this device. Try again.')
          }
          if (partial) unsavedAttendedChats.delete(attendedDraftKey)
        }
        // A retried shell may have changed elsewhere; reload its history.
        if (options?.deferOpen) return c
        if (options?.shouldOpen) {
          await switchChat(c.chat_id, { skipHistory: !partial, shouldOpen: options.shouldOpen })
        } else {
          void switchChat(c.chat_id, { skipHistory: true })
        }
        return c
      } finally {
        delete creatingChatProjectIds.value[projectId]
        delete pendingChatCreations[projectId]
        pendingFindingKeys.delete(projectId)
        isolatedChatCreations.delete(projectId)
      }
    })()
    pendingChatCreations[projectId] = promise
    return promise
  }

  async function renameChat(chatId: string, title: string) {
    const readStart = chatReadStart()
    const c = await api.patch<ChatInfo>(`/api/chats/${chatId}`, { title })
    const idx = chats.value.findIndex(x => x.chat_id === chatId)
    if (idx >= 0) chats.value[idx] = c
    applyChatPinFromChatInfo(c)
    applyChatActionsFromChatInfo(c, readStart)
  }

  async function updateChat(
    chatId: string,
    updates: {
      model?: string
      mode?: string
      provider?: RuntimeProvider
      thinking_level?: string
    },
  ) {
    const tracksMode = updates.mode !== undefined
    if (tracksMode) pendingChatModeWrites.value[chatId] = (pendingChatModeWrites.value[chatId] || 0) + 1
    try {
      return await enqueueChatMutation(chatId, async () => {
        const readStart = chatReadStart()
        const c = await api.patch<ChatInfo>(`/api/chats/${chatId}`, updates)
        const idx = chats.value.findIndex(x => x.chat_id === chatId)
        if (idx >= 0) chats.value[idx] = c
        applyChatPinFromChatInfo(c)
        applyChatActionsFromChatInfo(c, readStart)
      })
    } finally {
      if (tracksMode) {
        const remaining = (pendingChatModeWrites.value[chatId] || 1) - 1
        if (remaining) pendingChatModeWrites.value[chatId] = remaining
        else delete pendingChatModeWrites.value[chatId]
      }
    }
  }

  async function handoverChat(
    chatId: string,
    updates: { model: string; provider: RuntimeProvider },
  ) {
    return enqueueChatMutation(chatId, async () => {
      // The engine carries the chat's history from its own transcript.
      const readStart = chatReadStart()
      const c = await api.post<ChatInfo>(`/api/chats/${chatId}/handover`, updates)
      replaceChat(c, readStart)
      await loadMessages(chatId)
      if (isViewedChat(chatId)) {
        disconnectWs(chatId)
        connectWs(chatId)
      }
      return c
    })
  }

  async function forkChat(
    chatId: string,
    copiedMessages: ChatMessage[],
    turnIndex: number,
  ) {
    const snapshot = normalizeMessages(copiedMessages)
    const readStart = chatReadStart()
    const fork = await api.post<ChatInfo>(`/api/chats/${chatId}/fork`, {
      messages: snapshot,
      turn_index: turnIndex,
    })
    replaceChat(fork, readStart)
    messages.value[fork.chat_id] = snapshot
    persistMessages()
    await switchChat(fork.chat_id)
    return fork
  }

  async function moveChat(chatId: string, targetProjectId: string) {
    // Server validates same-workspace + non-archived + project exists.
    // The chat_moved broadcast on /ws/events also reconciles other tabs.
    const readStart = chatReadStart()
    const c = await api.patch<ChatInfo>(`/api/chats/${chatId}`, { project_id: targetProjectId })
    const idx = chats.value.findIndex(x => x.chat_id === chatId)
    if (idx >= 0) chats.value[idx] = c
    applyChatPinFromChatInfo(c)
    applyChatActionsFromChatInfo(c, readStart)
    return c
  }

  async function deleteChat(
    chatId: string,
    options?: { selectNext?: boolean; onlyIfEmpty?: boolean },
  ): Promise<boolean> {
    // `only_if_empty` makes the server apply its own `_is_empty_chat` rule and
    // decline otherwise, so closing a draft can never delete a real chat.
    const query = options?.onlyIfEmpty ? '?only_if_empty=1' : ''
    const result = await api.del<{ deleted?: boolean }>(`/api/chats/${chatId}${query}`)
    if (options?.onlyIfEmpty && result?.deleted === false) return false
    // Only after the server agreed: a refusal (409 while the chat is still
    // stopping) leaves the socket and the beside pane as they were.
    disconnectWs(chatId)
    dropBesideChat(chatId)
    // The chat is gone for good, and so are its needs-you actions.
    setChatActions(chatId, [])
    // Deliberate delete: the chat is really gone, so any draft riding along
    // with it is by construction never a sweep casualty — clear it now.
    clearChatDraft(chatId)
    chats.value = chats.value.filter(c => c.chat_id !== chatId)
    delete messages.value[chatId]
    persistMessages()
    if (options?.selectNext !== false && activeChatId.value === chatId) {
      await transitionToFirstChat()
    }
    return true
  }

  // Mirrors the server's `_is_empty_chat` (project_chats.py). It must not be
  // more eager than the server: this deletes the chat outright, and the two
  // rules disagreeing means deleting something the server would have kept.
  //
  // The draft rule also weighs server-only state, so the client substitutes the loaded
  // messages — which is only sound when they are actually loaded. `messages`
  // is undefined for a chat that was never opened, and reading that as "no
  // user turns" made a real conversation look like a discarded draft.
  function isEmptyDraft(chatId: string): boolean {
    const chat = chats.value.find(c => c.chat_id === chatId)
    if (!chat || chat.archived || chat.session_id) return false
    // A renamed chat is a deliberate act, not an abandoned draft.
    if (chat.title !== DEFAULT_CHAT_TITLE) return false
    // So is a typed-but-unsent prompt. The composer persists one per chat
    // (lib/chatDrafts) and Esc closes the chat *while the composer is
    // focused*, so without this, typing a long prompt into a New Chat and
    // hitting Esc deleted it with no way back. Checked locally as well as
    if (readChatDraft(chatId).trim()) return false
    // Staged attachments are unsent content just as much as typed text, and
    // the server cannot see them either: it would agree the chat is empty and
    // delete the pasted screenshot with it.
    if (annotations.hasStagedAttachments(chatId)) return false
    const loaded = messages.value[chatId]
    if (!loaded) return false
    return !loaded.some(message => message.role === 'user')
  }

  async function closeChat(chatId = activeChatId.value): Promise<void> {
    if (!chatId) return
    const emptyDraft = isEmptyDraft(chatId)
    const wasActive = activeChatId.value === chatId
    if (emptyDraft) {
      // A never-used New Chat is only a draft. Delete it on close and leave
      // the home screen empty instead of jumping to another conversation.
      // Clear the view before awaiting the DELETE so the close gesture feels
      // immediate even if the local server is briefly slow.
      if (wasActive) {
        activeChatId.value = null
        persistState()
      }
      // onlyIfEmpty: the server re-checks with the full rule and declines if
      // this is not actually a discardable draft. Closing a chat must never
      // be able to destroy one.
      let deleted = false
      try {
        deleted = await deleteChat(chatId, { selectNext: false, onlyIfEmpty: true })
      } finally {
        // The view is already cleared. A failed DELETE must not also strand
        // the router on /chat/<id> with no active chat behind it. But the
        // user may have moved on while the DELETE was in flight:
        //   - a different chat is now active: leave it alone entirely.
        //   - this chat was reopened and the delete succeeded: it is gone
        //     server-side, so the dangling activeChatId must be cleared -
        //     regardless of where the user has since navigated.
        //   - this chat was reopened and the delete was declined (no longer
        //     empty): it is a real chat again, leave it alone entirely.
        const shouldClear = wasActive && (activeChatId.value === null
          || (deleted && activeChatId.value === chatId))
        if (shouldClear) {
          activeChatId.value = null
          persistState()
          // Only force the `/` navigation from a route this close owns: the
          // closed chat's own route, or a bare chat route where the push is a
          // no-op. Settings/Schedules/Memory/Proposals/a project retain
          // activeChatId across navigation by design, and pages like /device
          // sit outside ChatLayout entirely - forcing a `/` push onto any of
          // them would eject the user from wherever they've gone, even though
          // the stale id above still needed clearing. `/chat/<other>` is the
          // same hazard: selecting a chat navigates first and only sets
          // activeChatId once the async open finishes, so a late cleanup can
          // see a null id with the router already on the new chat.
          const { router } = await import('../router')
          const path = router.currentRoute.value.path
          if (path === '/' || path === '/chat' || path === `/chat/${chatId}`) {
            await router.push('/')
          }
        }
      }
      return
    }
    disconnectWs(chatId)
    await leaveChatView(wasActive)
  }

  async function leaveChatView(wasActive: boolean): Promise<void> {
    if (!wasActive) return
    clearActiveChatView()
    const { router } = await import('../router')
    await router.push('/')
  }

  // A view change, not a request to delete or archive anything. Home clears the
  // *view* through this: the chat, its draft, its staged attachments, its pin
  // and any running turn are all untouched, the conversation is still in the
  // list, and nothing is pushed onto the router. Only the per-chat socket goes
  // away, because there is no longer a pane for it to stream into; the global
  // awareness socket stays connected so the other chats keep reporting.
  //
  // closeChat() owns the destructive policy and stays the only path that
  // deletes an empty draft: an explicit Close (or Escape on a chat route) is a
  // request to discard that draft, while landing on Home is not. Reusing
  // closeChat() here is what used to make a plain navigation delete a chat the
  // user never closed.
  function clearActiveChatView(): void {
    const chatId = activeChatId.value
    if (!chatId) return
    disconnectWs(chatId)
    activeChatId.value = null
    persistState()
  }

  // `next`: open this chat in the archived one's place (the title rail's neighbour)
  // instead of going Home. If the archive then fails, the toast says so and the
  // archived chat reappears in the lists; the open chat stays where it is.
  // The committed archive, distinct from the optimistic flag set before the POST.
  const lastArchivedChatId = ref('')
  async function archiveChat(chatId: string, options: { next?: string } = {}) {
    // Guard against double-clicks: the button is already disabled while the
    // optimistic state is live, but event handlers can still double-fire.
    if (archivingChats.value[chatId]) return
    // Remember whether we actually closed the socket. If the POST fails the
    // chat is still live, and a closed socket is marked as an intentional
    // close so nothing auto-reconnects it — the chat would go silent, with no
    // tokens, permission cards or AskUserQuestion prompts, and no sign
    // anything broke.
    const hadSocket = Boolean(sockets.value[chatId])
    // Snapshot for rollback if the POST fails. A failure must not leave the
    // chat hidden from the sidebar with archived:true and no transcript.
    const chatBefore = chats.value.find(ch => ch.chat_id === chatId)
    const archiveWorkspace = projectFor(chatId)?.workspace
    const prevArchived = chatBefore ? chatBefore.archived : false
    const wasActive = activeChatId.value === chatId
    const wasBeside = besideChatId.value === chatId
    // Optimistic UI: hide from active lists immediately and show in the
    // home "archiving…" queue so the panel can close without waiting for
    // the server's disk work (the transcript write).
    archivingChats.value[chatId] = true
    pendingArchived.value.add(chatId)
    nativeHaptic('success')
    if (chatBefore) chatBefore.archived = true
    if (wasActive && options.next && options.next !== chatId) {
      void switchChat(options.next)
    } else if (wasActive) {
      activeChatId.value = null
      persistState()
      // Keep the URL in sync with the optimistically closed pane. Fire-and-
      // forget so the POST is not blocked on a router import.
      import('../router').then(({ router }) => {
        if (router.currentRoute.value.params.chatId === chatId) router.push('/')
      }).catch(() => {})
    }
    disconnectWs(chatId)
    dropBesideChat(chatId)

    let res: ArchiveChatResponse
    try {
      res = await api.post<ArchiveChatResponse>(`/api/chats/${chatId}/archive`)
    } catch (e) {
      // Roll back optimistic mutation: chat reappears in the sidebar / home
      // active lanes and its socket is put back so streaming resumes.
      const c = chats.value.find(ch => ch.chat_id === chatId)
      if (c) c.archived = prevArchived
      delete archivingChats.value[chatId]
      pendingArchived.value.delete(chatId)
      if (hadSocket) connectWs(chatId)
      if (wasBeside) void attachBesideChat(chatId)
      if (wasActive && activeChatId.value === null) {
        activeChatId.value = chatId
        persistState()
        import('../router').then(({ router }) => {
          if (!router.currentRoute.value.params.chatId) router.push(`/chat/${chatId}`)
        }).catch(() => {})
      }
      pushErrorToast('Could not archive chat', `${errorMessage(e)}`)
      throw e
    }

    lastArchivedChatId.value = chatId
    if (archiveWorkspace && !chatIsMemoryPass(chatId)) acknowledgeArchive(archiveWorkspace)
    if (res?.postprocess) {
      const c = chats.value.find(ch => ch.chat_id === chatId)
      // The response closes the race where the chat_postprocess event is
      // emitted after the archive request has already cleared this pane.
      if (c) c.postprocess = res.postprocess
    }
    // The archive committed, so the chat's needs-you actions died with it.
    // Not before: a refused archive leaves the chat, and its actions, alone.
    setChatActions(chatId, [])
    delete archivingChats.value[chatId]
    // Active already cleared optimistically; keep the guard for races where
    // the user switched chats between the optimistic clear and the response.
    if (activeChatId.value === chatId) {
      activeChatId.value = null
      persistState()
    }
  }

  async function continueArchivedChat(chatId: string) {
    const readStart = chatReadStart()
    const c = await api.post<ChatInfo>(`/api/chats/${chatId}/continue`)
    chats.value.push(c)
    // A continued chat starts with no needs-you actions: they belonged to the
    // archived conversation, and are not copied into the new one.
    applyChatActionsFromChatInfo(c, readStart)
    messages.value[c.chat_id] = []
    switchChat(c.chat_id)
    return c
  }

  async function refreshRetryAfterConflict(chatId: string) {
    try {
      const observed = chats.value.find(chat => chat.chat_id === chatId)?.retry
      const fresh = await api.get<ChatInfo>(`/api/chats/${encodeURIComponent(chatId)}`)
      const current = chats.value.find(chat => chat.chat_id === chatId)
      if (current && current.retry === observed) current.retry = fresh.retry
    } catch { /* The failed refresh must not mask the conflict. */ }
  }

  async function setChatRetry(chatId: string, prompt: string, images?: string[]) {
    const readStart = chatReadStart()
    try {
      const c = await api.post<ChatInfo>(`/api/chats/${encodeURIComponent(chatId)}/retry`, {
        action: 'set', prompt, images: images || [], require_empty: true,
      })
      replaceChat(c, readStart)
      return c
    } catch (e) {
      if ((e as { status?: number })?.status === 409) await refreshRetryAfterConflict(chatId)
      throw e
    }
  }

  async function literalRetryAction(chatId: string, scheduleId: string, action: 'stop' | 'try_now') {
    if (!scheduleId) throw new Error('The saved schedule has no verified identity.')
    const readStart = chatReadStart()
    try {
      const c = await api.post<ChatInfo>(`/api/chats/${encodeURIComponent(chatId)}/retry`, { action, schedule_id: scheduleId })
      replaceChat(c, readStart)
      if (action === 'try_now') reattachActiveChatSocket(chatId)
      return c
    } catch (e) {
      if ((e as { status?: number })?.status === 409) {
        await refreshRetryAfterConflict(chatId)
      }
      throw e
    }
  }

  // The server holds the request and checks both failure identity and replay mode.
  async function resendFailedTurn(chatId: string, failureId: string, confirmReplay = false) {
    const readStart = chatReadStart()
    try {
      const c = await api.post<ChatInfo>(`/api/chats/${encodeURIComponent(chatId)}/retry`, {
        action: confirmReplay ? 'confirm_replay' : 'resend_failed', failure_id: failureId,
      })
      replaceChat(c, readStart)
      reattachActiveChatSocket(chatId)
      return c
    } catch (e) {
      if ((e as { status?: number })?.status === 409) await refreshRetryAfterConflict(chatId)
      throw e
    }
  }

  async function stopChatRetry(chatId: string, scheduleId: string) { return literalRetryAction(chatId, scheduleId, 'stop') }
  async function tryChatRetryNow(chatId: string, scheduleId: string) { return literalRetryAction(chatId, scheduleId, 'try_now') }

  async function withRecoveryLock<T>(chatId: string, action: () => Promise<T>): Promise<T> {
    if (!navigator.locks?.request) throw new Error('Recovery is unavailable because cross-tab coordination is not supported.')
    return navigator.locks.request(`ciao-recovery:${chatId}`, { ifAvailable: true }, async lock => {
      if (!lock) throw new Error('A recovery request or reconciliation is already in progress in another tab.')
      return action()
    })
  }

  async function continueRecovery(chatId: string, failureId: string, now: boolean) {
    return withRecoveryLock(chatId, () => continueRecoveryLocked(chatId, failureId, now))
  }

  async function continueRecoveryLocked(chatId: string, failureId: string, now: boolean) {
    if (recoveryOutcomeStorageUnavailable.value) throw new Error('Recovery outcome is unknown. Check recovery status before trying again.')
    let marker: string
    try {
      refreshRecoveryOutcomes()
      if (unknownRecoveryOutcomes.value[chatId]) throw new Error('Recovery outcome is unknown. Check recovery status before trying again.')
    } catch {
      if (unknownRecoveryOutcomes.value[chatId]) throw new Error('Recovery outcome is unknown. Check recovery status before trying again.')
      recoveryOutcomeStorageUnavailable.value = true
      throw new Error('Recovery is unavailable because its safety state cannot be read.')
    }
    const receipt = await api.post<{ request_id: string; expires: number }>(`/api/chats/${encodeURIComponent(chatId)}/retry`, {
      action: 'issue_recovery_request',
    })
    const requestId = receipt?.request_id
    if (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(requestId) ||
        typeof receipt.expires !== 'number' || !Number.isFinite(receipt.expires) || receipt.expires * 1000 <= Date.now()) {
      throw new Error('The recovery receipt is invalid or expired. No recovery was submitted.')
    }
    try {
      marker = `${recoveryKeyPrefix}${encodeURIComponent(chatId)}:${requestId}`
      localStorage.setItem(marker, '1')
      // Keep the receipt durable during submission without presenting it as an abandoned request.
      recoveryInFlight.value.add(chatId)
      refreshRecoveryOutcomes()
    } catch {
      recoveryInFlight.value.delete(chatId)
      if (unknownRecoveryOutcomes.value[chatId]) throw new Error('Recovery outcome is unknown. Check recovery status before trying again.')
      recoveryOutcomeStorageUnavailable.value = true
      throw new Error('Recovery is unavailable because its safety state cannot be saved.')
    }
    const readStart = chatReadStart()
    let completed = false
    try {
      const response = await api.post<{ request_id: string; status: string; result?: { http_status?: number } }>(`/api/chats/${encodeURIComponent(chatId)}/retry`, {
        action: now ? 'continue_recovery_now' : 'continue_recovery',
        failure_id: failureId,
        request_id: requestId,
      })
      if (response.request_id !== requestId || response.status !== 'completed' || typeof response.result?.http_status !== 'number') {
        throw new Error('Recovery outcome is unknown. Check recovery status before trying again.')
      }
      completed = true
      if (response.result.http_status < 200 || response.result.http_status >= 300) {
        throw Object.assign(new Error('Recovery was not accepted; the failure or schedule may have changed.'), { status: response.result.http_status })
      }
      const c = await api.get<ChatInfo>(`/api/chats/${encodeURIComponent(chatId)}`)
      replaceChat(c, readStart)
      if (now) reattachActiveChatSocket(chatId)
      return c
    } catch (e) {
      if ((e as { status?: number })?.status === 409) {
        try {
          const observedRetry = chats.value.find(chat => chat.chat_id === chatId)?.retry
          const fresh = await api.get<ChatInfo>(`/api/chats/${encodeURIComponent(chatId)}`)
          const current = chats.value.find(chat => chat.chat_id === chatId)
          if (current?.failure_id === failureId && current.retry === observedRetry && fresh.failure_id === failureId) current.retry = fresh.retry
        } catch { /* Preserve the conflict if the follow-up read fails. */ }
      }
      throw e
    } finally {
      if (completed) {
        try {
          localStorage.removeItem(marker)
          refreshRecoveryOutcomes()
        } catch { recoveryOutcomeStorageUnavailable.value = true }
      }
      recoveryInFlight.value.delete(chatId)
    }
  }

  async function checkRecoveryStatus(chatId: string) {
    return api.post<{ status: string; mode: string; recovery_state?: string; recovery_id?: string; next_at?: string }>(
      `/api/chats/${chatId}/retry`, { action: 'recovery_status' },
    )
  }

  async function stopRecovery(chatId: string, recoveryId: string) {
    const observed = chats.value.find(chat => chat.chat_id === chatId)?.retry
    await api.post(`/api/chats/${chatId}/retry`, { action: 'stop_recovery', recovery_id: recoveryId })
    const chat = chats.value.find(c => c.chat_id === chatId)
    if (chat && chat.retry === observed) chat.retry = null
  }

  async function acknowledgeRecoveryReconciled(chatId: string) {
    return withRecoveryLock(chatId, () => acknowledgeRecoveryReconciledLocked(chatId))
  }

  async function acknowledgeRecoveryReconciledLocked(chatId: string) {
    const observedKeys = recoveryKeys(chatId)
    for (const key of observedKeys) {
      const requestId = key.slice(`${recoveryKeyPrefix}${encodeURIComponent(chatId)}:`.length)
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(requestId)) throw new Error('Invalid recovery request identity; the warning cannot be cleared.')
      const request = await api.post<{ request_id: string; status: string }>(`/api/chats/${encodeURIComponent(chatId)}/retry`, {
        action: 'recovery_request_status', request_id: requestId,
      })
      if (request.request_id !== requestId || !['cancelled', 'completed'].includes(request.status)) {
        throw new Error('The recovery request is still in progress or its outcome is unknown.')
      }
    }
    const status = await checkRecoveryStatus(chatId)
    if (!['', 'stopped'].includes(status.status) || status.recovery_state !== '') {
      throw new Error('A recovery is still pending. Inspect and stop it before clearing this warning.')
    }
    for (const key of observedKeys) localStorage.removeItem(key)
    refreshRecoveryOutcomes()
  }

  // If this tab is already on the chat, reconnect so the per-chat WS attaches
  // to a broker stream an HTTP action just started.
  function reattachActiveChatSocket(chatId: string) {
    if (isViewedChat(chatId)) {
      disconnectWs(chatId)
      connectWs(chatId)
    }
  }

  function replaceChat(incoming: ChatInfo, readStartedAt: number = chatReadClock) {
    const chat = keepLivePendingQuestion(incoming, readStartedAt)
    const idx = chats.value.findIndex(x => x.chat_id === chat.chat_id)
    if (idx >= 0) chats.value[idx] = chat
    else chats.value.push(chat)
    applyChatPinFromChatInfo(chat)
    applyChatActionsFromChatInfo(chat, readStartedAt)
    hydrateParkedQueues([chat])
  }

  function chatPinStateFromChat(chat: ChatInfo): ChatPinState {
    return {
      path: chat.pinned_file_path ?? '',
      dismissed_paths: chat.dismissed_pin_paths ?? [],
      revision: chat.pin_revision ?? 0,
    }
  }

  // Hydrate the server-owned pin state from one ChatInfo payload. Skips when
  // the payload carries no pin revision (a chat predating the feature, or a
  // payload that simply never had the fields). The revision guard inside
  // `applyChatPinState` keeps a GET that raced a newer event from rolling back.
  function applyChatPinFromChatInfo(chat: ChatInfo): void {
    if (typeof chat.pin_revision !== 'number') return
    applyChatPinState(chat.chat_id, chatPinStateFromChat(chat), { source: 'chat-payload' })
  }

  interface PinConflictPayload { error?: string; pin?: ChatPinState }

  // The PATCH behind a manual chat pin/unpin. `path === ''` closes the current
  // pin. Success returns the full `ChatInfo`; a stale revision throws a
  // `ChatPinConflict` carrying the 409 body's `pin` (server truth) so the caller
  // applies it without resubmitting.
  async function patchChatPin(
    chatId: string,
    path: string,
    expectedRevision: number,
  ): Promise<ChatPinState> {
    // The response is a whole ChatInfo, so it hydrates the transient needs-you
    // actions too: capture the watermark before the request, not when it lands.
    const readStart = chatReadStart()
    try {
      const c = await api.patch<ChatInfo>(`/api/chats/${chatId}`, {
        pin: { path, expected_revision: expectedRevision },
      })
      replaceChat(c, readStart)
      return chatPinStateFromChat(c)
    } catch (e) {
      const err = e as { status?: number; payload?: PinConflictPayload }
      if (err?.status === 409 && err.payload?.error === 'pin_revision_conflict' && err.payload.pin) {
        throw new ChatPinConflict(err.payload.pin)
      }
      throw e
    }
  }

  async function newSession(chatId: string) {
    const readStart = chatReadStart()
    const c = await api.post<ChatInfo>(`/api/chats/${chatId}/new`)
    // A reset clears `archived` server-side on the same chat_id, so any stale
    // local archive intent for it must go with it.
    pendingArchived.value.delete(chatId)
    const idx = chats.value.findIndex(x => x.chat_id === chatId)
    if (idx >= 0) chats.value[idx] = c
    applyChatPinFromChatInfo(c)
    // A new provider session starts with no needs-you actions: they belonged
    // to the session that is gone.
    applyChatActionsFromChatInfo(c, readStart)
    messages.value[chatId] = []
    persistMessages()
    // Reconnect WebSocket for fresh session
    disconnectWs(chatId)
    connectWs(chatId)
  }

  // ── Message loading from server ──────────────────────────────────────

  /**
   * `background: true` refreshes history without claiming the loading flag.
   * The 15s poll and the socket watchdog both re-read every open chat, and on
   * a chat with nothing to render yet (a brand-new one) the flag paints the
   * full-size "Loading conversation" skeleton — so an idle empty chat blinked
   * through that card on every tick. A user-initiated open still shows it.
   *
   * `waitForSettledReply: true` (switchChat's own open, not background polls)
   * keeps that same loading flag held past the first fetch when the chat's
   * last turn is an unanswered user message: the history endpoint can resolve
   * before the SDK session file catches up with the just-finished reply (e.g.
   * opening a chat right as its turn settles, or from a push notification),
   * which used to clear the loading flag and show an incomplete transcript
   * with no visible sign anything was still pending. Retries on the same
   * cadence as reconcileAfterResult until the reply lands, streaming visibly
   * takes over, or the budget runs out. A chat with no messages, or one
   * already ending in a settled reply, skips this — every open must not pay
   * for a wait nothing is actually pending.
   */
  async function loadMessages(
    chatId: string,
    opts?: { background?: boolean; waitForSettledReply?: boolean },
  ) {
    // Only a refresh started during this open can finish it early, and
    // only if it actually applied a completed transcript.
    const generation = opts?.background ? messageLoadGenerations.get(chatId) : Symbol()
    if (!opts?.background && generation) {
      messageLoadGenerations.set(chatId, generation)
      confirmedEmptyHistory.value.delete(chatId)
      loadingMessages.value[chatId] = true
    }
    let reveal = !opts?.background
    try {
      const applied = await loadMessagesFromServer(chatId)
      if (opts?.background) {
        reveal = Boolean(applied && messages.value[chatId]?.length && hasSettledHistory(chatId))
        return
      }
      if (applied === false) return
      if (applied === true && messageLoadGenerations.get(chatId) === generation
        && !messages.value[chatId]?.length && !historyMeta.value[chatId]?.total) {
        confirmedEmptyHistory.value.add(chatId)
      }
      if (opts?.waitForSettledReply) {
        // A direct chat link starts history and metadata in parallel. Wait for
        // the small catalog/detail response before deciding whether a missing
        // tail belongs to a live stream; archived chats never receive result WS.
        for (const delay of [50, 100, 150, 200, 300]) {
          if (chats.value.some(chat => chat.chat_id === chatId) || bootstrapped.value) break
          await sleep(delay)
        }
      }
      if (opts?.waitForSettledReply && !isArchivedChat(chatId)) {
        const last = (messages.value[chatId] || []).at(-1)
        // Anything that is not a settled row leaves the turn's answer missing:
        // the trailing user bubble of an unanswered question, or a trace-only
        // tail (commentary, thinking, activity, file card) the session file had
        // already written by the time this response was built.
        const awaitingReply = Boolean(last)
          && !isSettledHistoryRow(last)
          && !streaming.value[chatId]
          && !projectStreaming.value[chatId]
        if (awaitingReply) {
          for (const delay of [300, 700, 1500, 3000]) {
            if (messageLoadGenerations.get(chatId) !== generation) return
            await sleep(delay)
            if (messageLoadGenerations.get(chatId) !== generation) return
            await loadMessagesFromServer(chatId)
            if (hasSettledHistory(chatId) || streaming.value[chatId] || projectStreaming.value[chatId]) break
          }
        }
      }
    } finally {
      // A refresh can overlap a chat switch or a reconnect. Only the newest
      // request owns the loading flag, otherwise an older response can hide
      // the indicator while the current history is still pending.
      if (generation && messageLoadGenerations.get(chatId) === generation && reveal) {
        // Reveal the final rows together, falling back to the cache on failure.
        delete staleHistoryHidden.value[chatId]
        delete loadingMessages.value[chatId]
        messageLoadGenerations.delete(chatId)
      }
    }
  }

  async function loadMessagesFromServer(chatId: string) {
    // Restore the AskUserQuestion picker before touching history. Runs on every
    // chat open / reconnect, so a reloaded chat paused on a question shows the
    // interactive picker again instead of the dead trace row. Independent of
    // server history, so it survives the early returns below.
    rebuildPendingQuestion(chatId)
    rebuildPendingPermission(chatId)
    // Fetch authoritative history from the SDK session on the server.
    // This catches schedule outputs, turns from other devices, etc.
    // `limit=50` asks for the paginated envelope (newest tail window); an
    // older server answers with the legacy flat array and the code below
    // handles both transparently.
    type ServerEnvelope = {
      items: ServerRow[]; total: number; offset: number; limit: number; hasMore: boolean; nextOffset: number | null
      send_receipts?: Record<string, { pending?: boolean; turn_index?: number }>
    }
    const indexedEnd = (rows: ChatMessage[]) => {
      for (let p = rows.length - 1; p >= 0; p--) {
        const index = rows[p].i
        if (index != null) return index + 1
      }
      return 0
    }
    const fetchPage = async (ids: string[], limit: number, offset = 0) => {
      const query = new URLSearchParams({ limit: String(limit) })
      if (offset) query.set('offset', String(offset))
      for (const id of ids) query.append('send_id', id)
      const page = await api.get<ServerRow[] | ServerEnvelope>(`/api/chats/${chatId}/messages?${query}`)
      if (!Array.isArray(page)) {
        for (const id of ids) {
          const receipt = page.send_receipts?.[id]
          if (receipt?.pending !== true && !Number.isInteger(receipt?.turn_index)) continue
          acknowledgeSend(chatId, id)
          const frame = settleFrame(chatId, id)
          if (frame?.entry_id && receipt?.pending !== true) removeQueuedById(chatId, frame.entry_id)
        }
      }
      return page
    }
    // The activity stamp this response will reflect, read before the request
    // leaves: a turn that ends while it is in flight moves the stamp on, so the
    // cache is not mistaken for current at the next open.
    const requestChat = chatById(chatId)
    const activityAtRequest = requestChat ? chatActivity(requestChat) : undefined
    const streamEpochAtRequest = streamStartEpochs.get(chatId) || 0
    try {
      const requestSeq = (messageRequestsIssued.get(chatId) || 0) + 1
      messageRequestsIssued.set(chatId, requestSeq)
      const ids = (outstanding.value[chatId] || []).map(f => f.send_id)
      const latestId = unackedSends[chatId]?.id
      if (latestId && !ids.includes(latestId)) ids.unshift(latestId)
      // The server caps ownership lookups at 100 IDs per history page.
      // Extra batches only need receipts. Failure to read them must neither
      // discard a draft nor prevent the successful history read from rendering.
      const serverMsgs = await fetchPage(ids.splice(0, 100), 50)
      while (ids.length) await fetchPage(ids.splice(0, 100), 1).catch(() => {})
      // A suspended tab can miss more than a page of activity. Without
      // the intervening user row the merge would put the answer in the
      // preceding turn, above the still-unindexed local prompt. Bridge
      // only the gap to the cached server rows, before applying any page.
      if (!Array.isArray(serverMsgs) && serverMsgs.hasMore) {
        const cached = messages.value[chatId] ?? []
        const cachedEnd = indexedEnd(cached)
        let boundary = serverMsgs.items[0]?.i
        if (cachedEnd && boundary != null && boundary > cachedEnd) {
          const pages = [serverMsgs.items]
          let total = serverMsgs.total
          while (boundary > cachedEnd) {
            if (requestSeq < (messageRequestsApplied.get(chatId) || 0)) return
            const limit = Math.min(200, boundary - cachedEnd)
            let page = await fetchPage([], limit, total - boundary)
            if (Array.isArray(page) || page.total < serverMsgs.total) return
            // Offsets count back from the live end. Correct once if new
            // rows arrived while fetching this page (as in loadOlderMessages).
            if (page.total !== total) {
              page = await fetchPage([], limit, page.total - boundary)
              if (Array.isArray(page) || page.total < serverMsgs.total) return
            }
            const start = page.items[0]?.i
            if (start == null || start >= boundary || page.items.at(-1)?.i !== boundary - 1) return
            pages.push(page.items)
            boundary = start
            total = page.total
          }
          serverMsgs.items = pages.reverse().flat()
          serverMsgs.hasMore = cached[0].i !== 0
          serverMsgs.nextOffset = serverMsgs.hasMore ? serverMsgs.total - (cached[0].i ?? boundary) : null
        }
      }
      if (requestSeq < (messageRequestsApplied.get(chatId) || 0)) return
      messageRequestsApplied.set(chatId, requestSeq)
      const pending = pendingFinal.value[chatId]
      if (pending && pending === messages.value[chatId]?.at(-1)) {
        const rows = (Array.isArray(serverMsgs) ? serverMsgs : serverMsgs.items).map(toChatMessage)
        const tail = rows.at(-1)
        // A first page can otherwise replace the entire unindexed live turn
        // with just its user bubble and trace. Retry without flashing it.
        if (!isSettledHistoryRow(tail)) return false
        // The mid-stream cut below would discard even matching text before
        // its completion stamp lands. Only hand over if it will render.
        if (projectStreaming.value[chatId] && !historyEndsBelievedStream(chatId, rows, streamEpochAtRequest)) return false
        delete pendingFinal.value[chatId]
      }
      if (activityAtRequest === undefined) historySyncedActivity.delete(chatId)
      else historySyncedActivity.set(chatId, activityAtRequest)
      if (Array.isArray(serverMsgs) && !serverMsgs.length) {
        reconcileQueuedWithMessages(chatId)
        return true
      }

      // ── Envelope mode: merge the newest window into the cached timeline ──
      if (!Array.isArray(serverMsgs)) {
        const env = serverMsgs
        historyMeta.value[chatId] = {
          total: env.total,
          hasMore: Boolean(env.hasMore),
          nextOffset: env.nextOffset ?? null,
          limit: env.limit || 50,
        }

        let windowRows = normalizeMessages(env.items.map(toChatMessage))

        // Mid-stream guard, window-scoped version of the legacy rule below:
        // while the chat streams, the live trace owns the in-flight turn, so
        // drop trailing history past the last known user bubble unless the
        // window already ends in a settled reply.
        if (historyEndsBelievedStream(chatId, windowRows, streamEpochAtRequest)) markServerStreamEnded(chatId)
        if (projectStreaming.value[chatId] && windowRows.length) {
          const lastServer = windowRows[windowRows.length - 1]
          const serverTurnSettled = Boolean(
            lastServer
            && isSettledHistoryRow(lastServer)
            && !lastServer.is_error
            && lastServer.timestamp,
          )
          if (!serverTurnSettled) {
            const localMsgs = messages.value[chatId] || []
            let lastLocalUserIdx = -1
            for (let i = localMsgs.length - 1; i >= 0; i--) {
              if (localMsgs[i].role === 'user') {
                lastLocalUserIdx = i
                break
              }
            }
            if (lastLocalUserIdx >= 0) {
              const lastLocalUser = localMsgs[lastLocalUserIdx]
              let serverLastUserIdx = -1
              for (let i = windowRows.length - 1; i >= 0; i--) {
                if (windowRows[i].role === 'user' && windowRows[i].content === lastLocalUser.content) {
                  serverLastUserIdx = i
                  break
                }
              }
                if (serverLastUserIdx >= 0 && wakeStreaming.value[chatId]) {
                // A wake follows a settled turn: keep that turn and cut at the
                // wake's notice row, or nowhere when it has none yet.
                let noticeIdx = -1
                for (let i = windowRows.length - 1; i > serverLastUserIdx; i--) {
                  const row = windowRows[i]
                  if (row.role === 'system' && !row.tool_name) { noticeIdx = i; break }
                }
                if (noticeIdx >= 0) windowRows = windowRows.slice(0, noticeIdx + 1)
              } else if (serverLastUserIdx >= 0) {
                // The matched local bubble can be an older turn when the engine
                // started a new one while this chat was not open (a background
                // task wake, a drained queued follow-up). Cut after the newest
                // server user row instead: the in-flight turn is that row, so
                // its progress is still cut, and earlier settled replies stay.
                let newestUserIdx = serverLastUserIdx
                for (let i = windowRows.length - 1; i > serverLastUserIdx; i--) {
                  if (windowRows[i].role === 'user') { newestUserIdx = i; break }
                }
                windowRows = windowRows.slice(0, newestUserIdx + 1)
              }
            }
          }
        }

        const local = messages.value[chatId] || []
        const firstIndex = local.length ? local[0].i : undefined
        // How far the cache claims to reach, from its last INDEXED row: rows
        // added locally (a failed-send notice, say) carry no index and must not
        // inflate it, or a shrink check built on length would discard them.
        const cachedEnd = indexedEnd(local)
        if (
          !local.length ||
          // A local cache holding only un-indexed rows (the optimistic user
          // bubble on a brand-new chat's first turn, say) has no firstIndex
          // to merge by - but only adopt the window wholesale once the
          // server actually has rows to offer. An empty window here just
          // means the turn hasn't persisted yet (still "Thinking..."), and
          // wholesale-adopting it would wipe the pending optimistic bubble
          // until the next reload repopulates it.
          (typeof firstIndex !== 'number' && windowRows.length > 0) ||
          (typeof firstIndex === 'number' && env.total <= firstIndex) ||
          // The server assembled FEWER rows than we hold - a pruned or
          // unreadable session segment. Merging by index would refresh the
          // prefix and leave the stale tail untouched, showing messages that
          // are no longer part of the chat, so the window wins outright.
          (typeof firstIndex === 'number' && env.total < cachedEnd)
        ) {
          // Empty cache, cache from a pre-envelope server, or the session
          // reset/shrank: adopt the window wholesale.
          messages.value[chatId] = windowRows
        } else {
          // Index-addressed merge: refresh rows we already hold, append new
          // tail rows, keep older pages loaded via loadOlderMessages.
          //
          // Rows are looked up by their ABSOLUTE index, never by `abs -
          // firstIndex`: `local` is not a contiguous run of server-indexed
          // rows. An optimistic user bubble, flushed streaming rows and the
          // local system notices all sit in it with
          // `i === undefined`, and every one of them shifted the position
          // arithmetic by one - so the window's rows landed on the wrong slots,
          // rendering an assistant reply twice and silently overwriting the
          // failed-send warning on the next refresh.
          const posByIndex = new Map<number, number>()
          local.forEach((row, pos) => {
            if (typeof row.i === 'number') posByIndex.set(row.i, pos)
          })
          const merged = local.slice()
          // Where the un-indexed live tail begins: everything the client
          // rendered from streaming events (optimistic user bubble, activity
          // groups, the final answer) sits after the last server-indexed row.
          let tailStart = merged.length
          for (let p = merged.length - 1; p >= 0; p--) {
            if (typeof merged[p].i === 'number') {
              tailStart = p + 1
              break
            }
          }
          // Exact identity, except for wire-pruned lazy rows: the server
          // elides an oversized _thinking row's middle, so its content can
          // never equal the live copy that holds the full text. Match those
          // on head + tail + minimum length instead.
          const LAZY_MARKER_RE = /\n… \(\d+ chars hidden, expand to load\)\n/
          const sameRow = (row: ChatMessage, item: ChatMessage) => {
            if (row.role !== item.role) return false
            if ((row.tool_name || '') !== (item.tool_name || '')) return false
            if (row.content === item.content) return true
            if (item.lazy && item.full_length != null) {
              const m = item.content.match(LAZY_MARKER_RE)
              if (m && m.index !== undefined) {
                const head = item.content.slice(0, m.index)
                const tail = item.content.slice(m.index + m[0].length)
                return row.content.length >= item.full_length
                  && row.content.startsWith(head)
                  && row.content.endsWith(tail)
              }
            }
            return false
          }
          // Position of the last row the window has placed so far. Server rows
          // are placed in window order, each after the one before it, and a
          // new row goes at the END of the cursor's turn (just above the next
          // user bubble), so each turn keeps its own rows. Inserting at one
          // fixed boundary instead put a queued turn's activity and answer
          // above its own user bubble whenever the turn before it was still
          // un-indexed at reconcile time.
          //
          // Every splice below lands at or after tailStart, so the held rows'
          // positions in posByIndex never shift.
          let cursor = tailStart - 1
          const nextUserAfter = (pos: number) => {
            let p = pos + 1
            while (p < merged.length && merged[p].role !== 'user') p++
            return p
          }
          const turnStartOf = (pos: number) => {
            let p = pos
            while (p > tailStart && merged[p].role !== 'user') p--
            return Math.max(p, tailStart)
          }
          for (const item of windowRows) {
            const abs = item.i
            if (typeof abs !== 'number') continue
            const pos = posByIndex.get(abs)
            if (pos !== undefined) {
              // The server row is authoritative for content, but its footer
              // facts land only once `record_turn` has written the turn to the
              // durable transcript. Keep whatever the live stream already gave
              // us for the fields the row is still missing.
              merged[pos] = mergeMessageFields(item, merged[pos])
              cursor = pos
              continue
            }
            if (abs < cachedEnd) {
              // An index below cachedEnd that we don't hold is a hole in the
              // cache (loadOlderMessages fills those); skip it rather than
              // appending it out of order at the tail.
              continue
            }
            // A server row the cache holds only as an un-indexed live copy
            // (optimistic user bubble, streamed activity group or final
            // answer) must REPLACE that copy, not land next to it. A refresh
            // while the turn was live (WS reconnect, chat switch back, the
            // post-result reconcile) otherwise appended the server copy of
            // the whole turn — the reported "double message", on the user
            // bubble first and then on the Activity group + answer. A server
            // user row pairs with a later live bubble, by the server-assigned
            // turn_index first and then by text; any other row only with a
            // copy inside the cursor's own turn. Identical texts pair
            // one-to-one, so a genuine repeat send keeps both copies countable.
            // A new row always lands after every held row.
            cursor = Math.max(cursor, tailStart - 1)
            const end = nextUserAfter(cursor)
            let match = -1
            if (item.role === 'user') {
              // The next bubble is normally this row's live copy, but an
              // undelivered one (a failed send kept in the transcript) can sit
              // ahead of it. Skipped bubbles stay above, in their own turn.
              let byText = -1
              for (let p = end; p < merged.length; p++) {
                const row = merged[p]
                if (row.role !== 'user' || typeof row.i === 'number') continue
                if (item.turn_index != null && row.turn_index === item.turn_index) {
                  match = p
                  break
                }
                // A bubble the server already numbered as another turn is not
                // this row's copy, however alike the text.
                const otherTurn = item.turn_index != null && row.turn_index != null
                if (byText < 0 && !otherTurn && sameRow(row, item)) byText = p
              }
              if (match < 0) match = byText
            } else {
              for (let p = turnStartOf(cursor); p < end; p++) {
                const row = merged[p]
                if (typeof row.i !== 'number' && sameRow(row, item)) {
                  match = p
                  break
                }
              }
            }
            if (match < 0) {
              merged.splice(end, 0, item)
              cursor = end
              continue
            }
            // The live copy is the richer one for streamed turns (usage,
            // phase, duration); the server row contributes only its index.
            // A user bubble is the exception: the server owns the canonical
            // turn_index/sent_at, so merge onto the server row.
            const row = merged[match]
            const placed = item.role === 'user'
              ? mergeMessageFields(item, row)
              : { ...row, i: item.i }
            if (match < cursor) {
              // Rows placed since sit above the live copy; move it after them
              // so the turn reads in the server's order.
              merged.splice(match, 1)
              merged.splice(cursor, 0, placed)
            } else {
              merged[match] = placed
              cursor = match
            }
          }
          // The pairing loop above already matched a server row to its live
          // copy. The prune is the leftover case: a hole below `cachedEnd`, an
          // archived transcript window, or a turn the loop could not pair left
          // an optimistic user bubble with no server counterpart of its own.
          messages.value[chatId] = dropSupersededLiveTail(
            pruneOrphanOptimisticUsers(merged, windowRows),
            tailStart,
            windowRows,
          )
        }
        persistMessages()
        // Same rule the flat branch below applies, through the same predicate:
        // a trace-only tail is the turn still being written, not its end.
        if (
          streaming.value[chatId]
          && !projectStreaming.value[chatId]
          && !queuedMessages.value[chatId]?.length
          && hasSettledHistory(chatId)
        ) {
          clearStreamingState(chatId)
        }
        reconcileQueuedWithMessages(chatId)
        return true
      }

      let normalizedServer = normalizeMessages(serverMsgs.map(toChatMessage))

      // While the server declares this chat is actively streaming, don't let
      // /messages pull in the assistant's progress into the historical timeline:
      // the live trace already owns the current turn. Loading mid-turn activity
      // creates a duplicate Activity row below the live one.
      //
      // But `projectStreaming` reflects the events-WS view, which can lag the
      // server truth — for example when the chat is opened from a push
      // notification before the events socket re-snapshots `chat_streaming_done`.
      // When the server's history already ends in a *completed* assistant reply
      // (it carries a completion `sent_at`/timestamp overlaid by the
      // orchestration layer), the turn is settled server-side and truncating
      // would silently drop the real answer, leaving only the user's last turn.
      // In that case skip the truncation so the finished reply renders.
      if (historyEndsBelievedStream(chatId, normalizedServer, streamEpochAtRequest)) markServerStreamEnded(chatId)
      if (projectStreaming.value[chatId]) {
        const lastServer = normalizedServer[normalizedServer.length - 1]
        const serverTurnSettled = Boolean(
          lastServer
          && isSettledHistoryRow(lastServer)
          && !lastServer.is_error
          && lastServer.timestamp,
        )
        if (!serverTurnSettled) {
          const localMsgs = messages.value[chatId] || []
          let lastLocalUserIdx = -1
          for (let i = localMsgs.length - 1; i >= 0; i--) {
            if (localMsgs[i].role === 'user') {
              lastLocalUserIdx = i
              break
            }
          }
          if (lastLocalUserIdx >= 0) {
            const lastLocalUser = localMsgs[lastLocalUserIdx]
            let serverLastUserIdx = -1
            for (let i = normalizedServer.length - 1; i >= 0; i--) {
              if (normalizedServer[i].role === 'user' && normalizedServer[i].content === lastLocalUser.content) {
                serverLastUserIdx = i
                break
              }
            }
            if (serverLastUserIdx >= 0) {
              // Cut after the newest server user row, not the matched local
              // one: an engine-started turn (a background task wake, a drained
              // queued follow-up) is not in the local cache yet, so the matched
              // bubble can be an older turn whose finished reply must stay.
              let newestUserIdx = serverLastUserIdx
              for (let i = normalizedServer.length - 1; i > serverLastUserIdx; i--) {
                if (normalizedServer[i].role === 'user') { newestUserIdx = i; break }
              }
              normalizedServer = normalizedServer.slice(0, newestUserIdx + 1)
            }
          }
        }
      }

      let normalizedLocal = normalizeMessages(messages.value[chatId] || [])

      // Heal orphaned optimistic user bubbles. A send queued behind a still
      // streaming turn can leave a turn_index-less copy that the live echo
      // failed to reconcile (see the user_echo handler). The SDK session is
      // authoritative and holds each turn exactly once, so drop any local
      // null-turn_index user bubble whose text already appears as a server
      // user turn before comparing lengths — otherwise the "never shrink
      // history" guard below would preserve the duplicate forever. The
      // pairing is one-to-one, so a genuine repeat keeps both copies.
      if (normalizedServer.some(m => m.role === 'user')) {
        normalizedLocal = pruneOrphanOptimisticUsers(normalizedLocal, normalizedServer)
      }

      if (historySignature(normalizedServer) !== historySignature(normalizedLocal)) {
        // Guard: never replace a longer local history with a shorter server
        // history. This can happen when the SDK session was reset (e.g. resume
        // failure caused a fresh session) and the new session file has fewer
        // messages than the frontend accumulated from streaming events.
        const serverUserCount = normalizedServer.filter(m => m.role === 'user').length
        const localUserCount = normalizedLocal.filter(m => m.role === 'user').length
        if (serverUserCount < localUserCount) {
          const serverUsers = normalizedServer.filter(m => m.role === 'user')
          const localUsers = normalizedLocal.filter(m => m.role === 'user')
          let isPrefix = true
          for (let i = 0; i < serverUsers.length; i++) {
            if (serverUsers[i].content !== localUsers[i].content) {
              isPrefix = false
              break
            }
          }
          const extraLocalUsers = localUsers.slice(serverUsers.length)
          const allExtraAreOptimistic = extraLocalUsers.every(m => m.turn_index == null)
          if (!isPrefix || !allExtraAreOptimistic) {
            console.warn(
              `[loadMessages] Server returned ${serverUserCount} user turns but local has ${localUserCount}; keeping local to avoid data loss`,
            )
            return
          }
        }
        messages.value[chatId] = mergeMetadata(normalizedServer, normalizedLocal)
        persistMessages()
      } else if (historySignature(normalizedLocal) !== historySignature(messages.value[chatId] || [])) {
        messages.value[chatId] = normalizedLocal
        persistMessages()
      }
      if (
        streaming.value[chatId]
        && !projectStreaming.value[chatId]
        && !queuedMessages.value[chatId]?.length
        && hasSettledHistory(chatId)
      ) {
        clearStreamingState(chatId)
      }
      reconcileQueuedWithMessages(chatId)
      return true
    } catch {
      // Server may not have history yet, that's fine
      return false
    }
  }

  // ── Paginated history: older pages + lazy part expansion ────────────

  const canLoadOlderByChat = computed(() => Object.fromEntries(
    Object.entries(historyMeta.value).map(([chatId, meta]) => [chatId, Boolean(meta?.hasMore)]),
  ))
  const isLoadingOlderByChat = computed(() => Object.fromEntries(
    [...new Set([...Object.keys(historyMeta.value), ...Object.keys(loadingOlder.value)])]
      .map(chatId => [chatId, Boolean(loadingOlder.value[chatId])]),
  ))

  /** Fetch the previous page above the loaded window and prepend it. The
   * caller (ChatPanel) preserves scroll position across the prepend. */
  async function loadOlderMessages(chatId: string): Promise<void> {
    const meta = historyMeta.value[chatId]
    if (!meta?.hasMore || meta.nextOffset == null || loadingOlder.value[chatId]) return
    loadingOlder.value[chatId] = true
    type OlderPage = { items: Parameters<typeof toChatMessage>[0][]; total: number; limit: number; hasMore: boolean; nextOffset: number | null }
    try {
      const firstIndex = messages.value[chatId]?.[0]?.i
      const fetchPage = (offset: number) => api.get<OlderPage>(
        `/api/chats/${chatId}/messages?offset=${offset}&limit=${meta.limit}`
      )
      // `offset` counts BACKWARD from the server's CURRENT total, so
      // `meta.nextOffset` — computed when the tail window was loaded — aims at
      // the wrong boundary as soon as the session grows in between. A 75-row
      // history loaded as indices 25-74 asks for offset 50; once two more rows
      // exist that same offset answers with 0-26, the continuity check below
      // rejects the overlap, and the rejected page's `hasMore: false` used to
      // be persisted — freezing pagination so the oldest messages became
      // permanently unreachable. Address the page by the index we actually
      // need (`total - firstIndex`) and, when the response reveals a newer
      // total, retry once against that index-stable boundary.
      let requestedTotal = meta.total
      let offset = typeof firstIndex === 'number'
        ? Math.max(0, meta.total - firstIndex)
        : meta.nextOffset
      let env = await fetchPage(offset)
      if (Array.isArray(env)) return
      if (typeof firstIndex === 'number' && env.total !== requestedTotal) {
        const corrected = Math.max(0, env.total - firstIndex)
        if (corrected !== offset) {
          requestedTotal = env.total
          offset = corrected
          env = await fetchPage(offset)
          if (Array.isArray(env)) return
        }
      }
      // A reopen or background refresh can replace the timeline while this
      // request is in flight. Prepend to the current rows only if the same
      // boundary still exists, and keep the refresh's newer end offset.
      const current = messages.value[chatId]
      const latest = historyMeta.value[chatId]
      if (!current || current[0]?.i !== firstIndex || !latest) return
      if (latest !== meta && latest.total < meta.total) return
      const total = latest === meta ? env.total : Math.max(latest.total, env.total)
      const older = normalizeMessages(env.items.map(toChatMessage))
      const pageMeta = {
        total,
        hasMore: Boolean(env.hasMore),
        nextOffset: env.nextOffset == null ? null : env.nextOffset + total - env.total,
        limit: env.limit || meta.limit,
      }
      if (!older.length || typeof firstIndex !== 'number') {
        historyMeta.value[chatId] = pageMeta
        return
      }
      // The page must continue directly above the loaded window; anything
      // else means the session changed underneath us and the next full
      // refresh will resync — don't splice misaligned rows in.
      if (older[0].i === firstIndex - older.length) {
        historyMeta.value[chatId] = pageMeta
        messages.value[chatId] = [...older, ...current]
        persistMessages()
        return
      }
      // Still misaligned after the retry: take the fresher total, but keep the
      // previous `hasMore`/`nextOffset` so scrolling can try again. Adopting a
      // rejected page's `hasMore: false` is what made the remaining history
      // unreachable for the rest of the session.
      historyMeta.value[chatId] = { ...latest, total }
    } catch {
      // Transient failure: leave state so the user can retry by scrolling.
    } finally {
      delete loadingOlder.value[chatId]
    }
  }

  /** Fetch the full content of one pruned row by absolute index and splice
   * it back into the timeline. Concurrent expands of the same row dedup. */
  function expandMessagePart(chatId: string, index: number): Promise<void> {
    const key = `${chatId}:${index}`
    const existing = partRequests.get(key)
    if (existing) return existing
    const request = (async () => {
      try {
        const row = await api.get<{ content: string }>(`/api/chats/${chatId}/messages/part?i=${index}`)
        const list = messages.value[chatId] || []
        const pos = list.findIndex(m => m.i === index)
        if (pos >= 0) {
          const next = list.slice()
          next[pos] = { ...next[pos], content: row.content, lazy: false }
          messages.value[chatId] = next
          persistMessages()
        }
      } catch {
        // Leave the row collapsed; the marker stays so the user can retry.
      } finally {
        partRequests.delete(key)
      }
    })()
    partRequests.set(key, request)
    return request
  }

  // Post-result reconciliation: the SDK session file is sometimes a beat
  // behind the result event (buffered writes, WS reconnect races). Retry
  // loadMessages until the server's history ends with a settled row, so the
  // bubble lands without needing a manual close/reopen.
  // Background: this fires on every turn while the chat is already open and
  // rendered, so it must not flash the "Updating conversation…" indicator on
  // each of its up-to-6 retries.
  async function reconcileAfterResult(chatId: string) {
    const epoch = streamStartEpochs.get(chatId)
    const delays = [0, 300, 700, 1500, 3000, 5000]
    for (const delay of delays) {
      if (delay) await sleep(delay)
      if (streamStartEpochs.get(chatId) !== epoch) return
      await loadMessages(chatId, { background: true })
      // The events socket owns `projectStreaming`, and it can flip back on
      // while this loop is awaiting: a new turn has started. Nothing read from
      // history before that moment describes it, so end here rather than
      // clearing the live turn's buffers. Its own result frame reconciles it.
      if (projectStreaming.value[chatId] || streamStartEpochs.get(chatId) !== epoch) return
      const msgs = messages.value[chatId] || []
      const last = msgs[msgs.length - 1]
      if (last && pendingFinal.value[chatId] === last) continue
      if (!last) {
        // A turn can legitimately end with nothing on the transcript (the
        // image-capability pre-flight aborts before dispatch, so /messages
        // stays empty). Retrying cannot change that: clear the stale spinner
        // instead of running out the retry budget with "Thinking…" on screen.
        clearStreamingState(chatId)
        return
      }
      // Stop once the turn is capped by an answer, an explicit error, or a
      // system notice. A trace-only tail — commentary, thinking, activity, a
      // file card — is the turn still being written, so keep retrying: settling
      // on one is what left the answer unrendered until the user opened
      // Activity.
      if (isSettledHistoryRow(last)) {
        clearStreamingState(chatId)
        return
      }
    }
    // Retries exhausted with the transcript still ending in a user row or bare
    // tool activity. That is exactly what a stopped turn looks like when it
    // produced no reply, and the loop used to just give up -- leaving the
    // spinner running over a turn the server had already finished, until the
    // next send silently replaced it. The server says this chat is idle, so
    // the turn is over whatever the last row is.
    delete pendingFinal.value[chatId]
    if (!projectStreaming.value[chatId]) clearStreamingState(chatId)
    // But a missing reply is not proof there is none: a fetch that failed
    // while a resumed phone was still waking its network reads the same as an
    // empty answer here. Keep checking, more slowly, so the user's own bubble
    // is never left last until they reload.
    if (!hasSettledHistory(chatId)) awaitLateReply(chatId)
  }

  // Follow-up checks for a finished turn whose reply history has not shown:
  // about two minutes in all, then the turn really ended without one (a stop).
  const LATE_REPLY_DELAYS_MS = [5000, 10000, 15000, 30000, 60000]
  const lateReplyTimers: Record<string, ReturnType<typeof setTimeout>> = {}

  function awaitLateReply(chatId: string, attempt = 0) {
    cancelTimer(lateReplyTimers[chatId])
    delete lateReplyTimers[chatId]
    if (attempt >= LATE_REPLY_DELAYS_MS.length) return
    if (attempt === 0) console.warn(`chat ${chatId}: turn ended but history has no reply yet; checking again`)
    lateReplyTimers[chatId] = scheduleTimer(async () => {
      delete lateReplyTimers[chatId]
      // Another chat is open, or a new turn owns the timeline: its own result
      // reconciles it, and the next open of this chat fetches afresh.
      if (!isViewedChat(chatId) || streaming.value[chatId] || projectStreaming.value[chatId]) return
      await loadMessages(chatId, { background: true })
      if (!hasSettledHistory(chatId)) awaitLateReply(chatId, attempt + 1)
    }, LATE_REPLY_DELAYS_MS[attempt])
  }

  // ── Chat switching ──────────────────────────────────────────────────

  /**
   * "Can this be the *live* active chat?" The liveness predicate, asked by
   * reloadAndReconnectChat — the funnel behind resume-from-background, the
   * liveness watchdog, reconnectNow and re-opening the already-active chat from
   * a notification. An archived chat must answer no there: the provider already
   * reclaimed its session, so treating it as live would re-dial a socket that
   * can never deliver and hammer a `/messages` round-trip that cannot change.
   *
   * `canOpenChat` is the deliberately wider question (may this be *opened*?),
   * and `isArchivedChat` the narrow one asked where the chat is known to be in
   * the list.
   */
  function chatExistsInList(chatId: string, list: ChatInfo[] = chats.value): boolean {
    return list.some(ch => ch.chat_id === chatId && !ch.archived)
  }

  /**
   * "Can this be *opened* at all?" Deliberately wider than `chatExistsInList`:
   * an archived chat is viewable, just inert. ChatPanel already has an archived
   * branch, so the only thing that used to stand between a deep link and that
   * branch was the liveness predicate rejecting the id (#619).
   */
  function canOpenChat(chatId: string, list: ChatInfo[] = chats.value): boolean {
    return list.some(ch => ch.chat_id === chatId)
  }

  /**
   * An archived chat is viewable but inert: no socket, no history refetch. The provider already reclaimed its session, so there is
   * nothing to stream and nothing to reconcile; "Continue in new chat" is how
   * you pick the conversation back up.
   */
  function isArchivedChat(chatId: string): boolean {
    return chats.value.some(ch => ch.chat_id === chatId && ch.archived)
  }

  /**
   * Put the chat's own workspace on screen before the chat is opened.
   *
   * Resolves false when a workspace-switch guard refused the move (an overlay
   * with a draft that cannot be saved): the caller must not go on to open a
   * chat that belongs to the workspace it was told to stay out of.
   */
  async function ensureWorkspaceForChat(chatId: string, shouldOpen?: () => boolean): Promise<boolean> {
    if (shouldOpen && !shouldOpen()) return false
    const project = projectFor(chatId)
    if (!project || project.workspace === activeWorkspace.value) return true
    if (!(await workspaceSwitchAllowed(activeWorkspace.value))) return false
    if (shouldOpen && !shouldOpen()) return false
    if (activeChatId.value) disconnectWs(activeChatId.value)
    activeWorkspace.value = project.workspace
    persistState()
    return true
  }

  async function ensureChatInfo(chatId: string): Promise<void> {
    if (canOpenChat(chatId)) return
    const readStart = chatReadStart()
    try {
      replaceChat(await api.get<ChatInfo>(`/api/chats/${encodeURIComponent(chatId)}`), readStart)
    } catch {
      // A deleted or inaccessible deep link must not select an unknown chat.
    }
  }

  /** Deep-link / tray / notification navigation into a specific chat. */
  async function openChatFromDeepLink(chatId: string) {
    await ensureChatInfo(chatId)
    if (!canOpenChat(chatId)) return
    if (!(await ensureWorkspaceForChat(chatId))) return
    if (activeChatId.value === chatId) {
      // switchChat's "already active" fast path only marks read — fine for
      // e.g. re-clicking the same sidebar entry, but arriving via a
      // notification is exactly the signal that local state may be stale
      // (the socket can go half-open while backgrounded, leaving `streaming`
      // stuck true and the finished reply never pulled in). Force the same
      // reconcile the liveness watchdog and resume-from-background path use.
      const { router } = await import('../router')
      if (router.currentRoute.value.params.chatId !== chatId) {
        router.push(`/chat/${chatId}`)
      }
      void markRead(chatId)
      // For an archived chat this reconcile is a no-op by design: there is no
      // socket to re-attach and no live history to re-pull. See the liveness
      // gate in reloadAndReconnectChat below, which is what stops it.
      await reloadAndReconnectChat(chatId)
      return
    }
    await switchChat(chatId)
  }

  /**
   * `skipHistory` is for a chat this client just created: its history is
   * provably empty, so the /messages round-trip can only return nothing while
   * the "Loading conversation" skeleton sits on screen for its duration. Every
   * other entry point still fetches.
   */
  async function switchChat(
    chatId: string,
    opts?: { skipHistory?: boolean; shouldOpen?: () => boolean; awaitNavigation?: boolean },
  ) {
    if (!(await ensureWorkspaceForChat(chatId, opts?.shouldOpen))) return
    if (opts?.shouldOpen && !opts.shouldOpen()) return
    // Ask the same guards that veto a workspace switch before anything moves.
    // A guard belongs to a surface holding a draft it cannot save — the task
    // overlay is the first — and refusing here is what keeps that draft's view
    // intact: the URL stays, so the chat under it must stay too.
    if (!(await workspaceSwitchAllowed(activeWorkspace.value))) return
    if (opts?.shouldOpen && !opts.shouldOpen()) return
    // Always sync URL, even if activeChatId already matches (we may have
    // landed here from /settings or /schedules where the chat route isn't
    // currently active).
    const { router } = await import('../router')
    if (opts?.shouldOpen && !opts.shouldOpen()) return
    const currentRoute = router.currentRoute.value
    const currentRouteChatId = currentRoute.params.chatId
    if (currentRouteChatId !== chatId) {
      // A care question must wait for navigation before sending. Ordinary
      // switches can activate immediately, as before.
      const navigation = router.push(`/chat/${chatId}`)
      if (opts?.awaitNavigation && (await navigation || router.currentRoute.value.params.chatId !== chatId)) return
    }
    if (activeChatId.value === chatId) {
      void markRead(chatId)
      return
    }
    // The second chat becomes the main one. Its socket stays: connectWs no-ops when one exists.
    if (besideChatId.value === chatId) besideChatId.value = null
    // Disconnect old
    if (activeChatId.value) disconnectWs(activeChatId.value)
    // Before the panel renders: a cache an unseen turn may have outdated stays
    // hidden behind the loading state until this open's history answers.
    if (!opts?.skipHistory) hideStaleHistory(chatId)
    activeChatId.value = chatId
    persistState()
    // Fire-and-forget: clears overlay + SW cache + hits /read for cross-device sync.
    void markRead(chatId)
    // An archived chat stops after one history fetch. /messages serves the
    // archived vault transcript (the provider already reclaimed the session),
    // and ChatPanel renders it with no composer. Without the fetch a browser
    // that had not cached the transcript showed an empty chat. The socket would
    // buy nothing: nothing can stream.
    if (isArchivedChat(chatId)) {
      if (!opts?.skipHistory) await loadMessages(chatId)
      return
    }
    // Attach the socket before history: an engine-started turn's buffered
    // user_echo must reach the page even while /messages is still pending.
    connectWs(chatId)
    if (!opts?.skipHistory) await loadMessages(chatId, { waitForSettledReply: true })
  }

  /** The second chat is gone (deleted or archived): close its socket and free the slot. */
  function dropBesideChat(chatId: string): void {
    if (besideChatId.value === chatId) {
      disconnectWs(chatId)
      besideChatId.value = null
    }
  }

  /** Keep a second chat live beside the active one (or stop, with null). Mirrors switchChat's
   *  open path without touching the route or the active selection. */
  async function attachBesideChat(chatId: string | null): Promise<void> {
    const next = chatId && chatId !== activeChatId.value && canOpenChat(chatId) ? chatId : null
    const previous = besideChatId.value
    if (previous === next) return
    if (previous && previous !== activeChatId.value) disconnectWs(previous)
    if (next) hideStaleHistory(next)
    besideChatId.value = next
    if (!next) return
    void markRead(next)
    if (isArchivedChat(next)) { await loadMessages(next); return }
    connectWs(next)
    await loadMessages(next, { waitForSettledReply: true })
  }

  // Set by the open Settings workspace editor so a switch away from unsaved
  // edits asks first. Returns false to keep the current workspace.
  let workspaceSwitchGuard: ((from: WorkspaceName) => Promise<boolean>) | null = null
  function setWorkspaceSwitchGuard(guard: ((from: WorkspaceName) => Promise<boolean>) | null): void {
    workspaceSwitchGuard = guard
  }
  function clearWorkspaceSwitchGuard(guard: (from: WorkspaceName) => Promise<boolean>): void {
    if (workspaceSwitchGuard === guard) workspaceSwitchGuard = null
  }

  /**
   * Guards that run after the Settings slot, in registration order.
   *
   * A registry rather than a second slot because more than one surface can own
   * unsaved state at once (the task overlay is the first), and whichever mounts
   * last must not take the slot from the one before it. `false` keeps the
   * workspace and stops the switch; the returned function unregisters.
   */
  const workspaceSwitchGuards = new Set<(from: WorkspaceName) => Promise<boolean>>()
  function registerWorkspaceSwitchGuard(guard: (from: WorkspaceName) => Promise<boolean>): () => void {
    workspaceSwitchGuards.add(guard)
    return () => { workspaceSwitchGuards.delete(guard) }
  }

  /** Every guard that must agree before `from` may be left; false refuses the switch. */
  async function workspaceSwitchAllowed(from: WorkspaceName): Promise<boolean> {
    if (workspaceSwitchGuard && !(await workspaceSwitchGuard(from))) return false
    // A snapshot, because a guard that unregisters itself while it runs must
    // not make the iteration skip the next one.
    for (const guard of [...workspaceSwitchGuards]) {
      if (!(await guard(from))) return false
    }
    return true
  }

  // Resolves true once the workspace is active (or already was), false when a
  // guard declined: a caller that goes on to act in `ws` must stop.
  //
  // `isCurrent` lets an asynchronous caller (a deep-link resolver) withdraw: it
  // is asked before anything else and again once the guards have answered, and
  // a false answer returns false without touching the scope, so a switch that
  // was superseded while a guard was open can never apply late.
  async function switchWorkspace(
    ws: WorkspaceName,
    options?: { transition?: boolean; isCurrent?: () => boolean },
  ): Promise<boolean> {
    const transition = options?.transition !== false
    if (options?.isCurrent && !options.isCurrent()) return false
    if (activeWorkspace.value === ws) return true
    if (!(await workspaceSwitchAllowed(activeWorkspace.value))) return false
    if (options?.isCurrent && !options.isCurrent()) return false
    if (activeWorkspace.value === ws) return true
    if (activeChatId.value) disconnectWs(activeChatId.value)
    if (besideChatId.value) { disconnectWs(besideChatId.value); besideChatId.value = null }
    activeWorkspace.value = ws
    lastWorkspaceSwitch.value = { workspace: ws }
    // A workspace switch expresses scope, not a request to open an arbitrary
    // conversation. Selecting the first chat here also made the switch (and
    // cross-workspace "new chat") wait for that chat's complete transcript
    // before the home screen could render. Without a transition the caller
    // stays on its own view (schedules, tasks, memory, settings).
    activeChatId.value = null
    persistState()
    if (transition) {
      const { router } = await import('../router')
      await router.push('/')
    }
    return true
  }

  // ── WebSocket ───────────────────────────────────────────────────────

  function _currentFocused(chatId: string): boolean {
    if (typeof document === 'undefined') return true
    return isViewedChat(chatId)
      && document.visibilityState === 'visible'
      && document.hasFocus()
  }

  function sendFocus(chatId: string) {
    const ws = sockets.value[chatId]
    if (!ws || ws.readyState !== WebSocket.OPEN) return
    ws.send(JSON.stringify({ type: 'focus', focused: _currentFocused(chatId) }))
  }

  function connectWs(chatId: string) {
    if (sockets.value[chatId]) return
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:'
    // chatId comes from server state; pinning it to one encoded path segment
    // keeps a crafted id from rewriting the rest of the WebSocket URL.
    const ws = new WebSocket(`${proto}//${location.host}/ws/chat/${encodeURIComponent(chatId)}`)
    sockets.value[chatId] = ws
    lastChatFrameAt[chatId] = nowMs()
    let opened = false

    ws.onopen = () => {
      if (toRaw(sockets.value[chatId]) !== ws) return
      opened = true
      lastChatFrameAt[chatId] = nowMs()
      sendFocus(chatId)
      flushQueuedResponses(chatId)
      for (const entryId of queuedTakeAcks[chatId] || []) {
        ws.send(JSON.stringify({ type: 'queue_take_ack', entry_id: entryId }))
      }
      delete queuedTakeAcks[chatId]
    }

    ws.onmessage = (ev) => {
      if (toRaw(sockets.value[chatId]) !== ws) return
      // Any frame (including the server keepalive) proves the socket is live.
      lastChatFrameAt[chatId] = nowMs()
      // A working socket clears the reconnect backoff so a later drop starts
      // from a fast first retry again.
      chatReconnectAttempts[chatId] = 0
      const event: WsEvent = JSON.parse(ev.data)
      // Liveness and an auth challenge are not chat events: neither may reach
      // history, and the reconnect policy owns what happens after the second.
      if (event.type === 'keepalive' || event.type === 'auth_required') return
      // First real frame after a drop/half-open recovery: drop the frozen
      // ephemeral timeline so broker replay rebuilds without duplicating it.
      const sendRejection = (event.type === 'error' || event.type === 'server_restarting') && event.send_id
      if (!sendRejection && event.type !== 'queue_send_error' && pendingStreamResync.delete(chatId)) {
        streamingText.value[chatId] = ''
        streamingThinking.value[chatId] = ''
        streamingTimeline.value[chatId] = []
        delete streamingTextPhase.value[chatId]
      }
      handleEvent(chatId, event)
    }

    ws.onclose = (event: CloseEvent) => {
      const isCurrent = toRaw(sockets.value[chatId]) === ws
      if (isCurrent) {
        releaseFrames(chatId)
        delete sockets.value[chatId]
        delete lastChatFrameAt[chatId]
        // The answer may have reached the server just before the socket died.
        // Keep the complete frame so onopen can retry it instead of silently
        // losing a response that blocks the native V2 form.
        const submission = questionSubmissions.value[chatId]
        if (submission?.pending && !submission.queued) {
          queueQuestionResponse(chatId, submission)
        }
        const permission = permissionSubmissions.value[chatId]
        if (permission?.pending && !permission.queued) {
          queuePermissionResponse(chatId, permission)
        }
      }

      const wasIntentional = intentionalCloses.delete(ws)
      if (wasIntentional) return
      if (!isCurrent) return
      // The handshake was refused (no session, or an origin the server will not
      // serve). Re-dialling it would spin forever against the same answer.
      if (isTerminalWsClose(event?.code)) return

      // Auto-reconnect the chat the user is actually viewing when the socket
      // drops unexpectedly (server per-turn churn, transient network blip),
      // so live deltas and the final result resume within ~50ms instead of
      // waiting for the 15s poll or a manual reload. Intentional closes
      // (disconnectWs, e.g. switching chats) are skipped.
      if (typeof window === 'undefined' || typeof WebSocket === 'undefined') return
      if (!isViewedChat(chatId)) return

      // Handshake never completed (auth 403 / origin reject). Do not spin
      // reloadAndReconnectChat — that also hammers /messages and fills logs.
      if (!opened) {
        const attempt = (chatReconnectAttempts[chatId] = (chatReconnectAttempts[chatId] || 0) + 1)
        if (attempt >= 5) {
          void api.get('/api/projects').catch(() => {})
          return
        }
        const delay = Math.min(2000 * 2 ** Math.min(attempt, 5), 64000)
        cancelTimer(chatReconnectTimers[chatId])
        chatReconnectTimers[chatId] = scheduleTimer(() => {
          delete chatReconnectTimers[chatId]
          if (isViewedChat(chatId) && !sockets.value[chatId]) {
            connectWs(chatId)
          }
        }, delay)
        return
      }

      // Keep the live Activity/timeline frozen across the gap. Clearing it
      // here made mid-turn drops look like a hard disconnect even though the
      // server broker was still running.
      pendingStreamResync.add(chatId)
      const attempt = (chatReconnectAttempts[chatId] = (chatReconnectAttempts[chatId] || 0) + 1)
      const delay = chatWsReconnectDelayMs(attempt)
      cancelTimer(chatReconnectTimers[chatId])
      chatReconnectTimers[chatId] = scheduleTimer(() => {
        delete chatReconnectTimers[chatId]
        // Only if still the viewed chat and not reconnected in the meantime.
        if (isViewedChat(chatId) && !sockets.value[chatId]) {
          void reloadAndReconnectChat(chatId)
        }
      }, delay)
    }
  }

  function checkPendingTarget() {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return
    const ctrl = navigator.serviceWorker.controller
    if (!ctrl) return
    try {
      ctrl.postMessage({ type: 'get-pending-target' })
    } catch { /* ignore */ }
  }

  // Re-pull authoritative history then reconnect the per-chat WS. Used on
  // resume-from-background and by the liveness watchdog: a bare reconnect can
  // miss events the broker already flushed, so loadMessages first, then let
  // connectWs replay whatever the broker still buffers on top.
  async function reloadAndReconnectChat(chatId: string, opts?: { holdStaleHistory?: { trustLiveState: boolean } }) {
    // The liveness gate, and what `chatExistsInList` is for. An archived chat
    // is viewable but inert: the provider already reclaimed its session, so a
    // re-dialed socket can only stay silent and the `/messages` fetch has
    // nothing new to report. Resume-from-background, the watchdog, reconnectNow
    // and re-opening the already-active chat all land here, so this is the one
    // place that must know — otherwise backgrounding a tab on an archived chat
    // quietly re-attaches the very socket the open was supposed to avoid.
    //
    // Only the list's word counts. An id the chat list has not caught up with
    // is left alone: the store only holds ids it selected itself, so refusing
    // those would change watchdog/resume behaviour this fix never set out to
    // change.
    if (chats.value.some(c => c.chat_id === chatId) && !chatExistsInList(chatId)) return
    pendingStreamResync.add(chatId)
    disconnectWs(chatId)
    // Re-attach immediately so an in-flight broker stream can replay while
    // /messages catches up in parallel. Waiting on history first left the UI
    // frozen for the full round-trip on every blip.
    connectWs(chatId)
    void markRead(chatId)
    // A resume is the user looking at this chat again: a transcript that may
    // be stale stays behind the loading state until this reload answers, as
    // on an open. Every other caller refreshes silently under what is shown.
    const held = opts?.holdStaleHistory
      ? hideStaleHistory(chatId, opts.holdStaleHistory.trustLiveState)
      : false
    await loadMessages(chatId, { background: !held })
    if (
      streaming.value[chatId]
      && !projectStreaming.value[chatId]
      && !queuedMessages.value[chatId]?.length
      && hasSettledHistory(chatId)
    ) {
      clearStreamingState(chatId)
      pendingStreamResync.delete(chatId)
    }
  }

  // Detect and recover half-open sockets (readyState OPEN, no keepalive for
  // WS_STALE_MS). The replacement events socket's snapshot reconciles missed
  // turn and subagent state. Reload history alongside the per-chat reconnect
  // so a reply delivered during the gap appears without another message.
  function checkWsLiveness() {
    if (typeof WebSocket === 'undefined') return
    const now = nowMs()
    const ews = eventsSocket.value
    if (ews && ews.readyState === WebSocket.OPEN && lastEventsFrameAt && now - lastEventsFrameAt > WS_STALE_MS) {
      reconnectEventsWs()
    }
    for (const chatId of viewedChatIds()) {
      const cws = sockets.value[chatId]
      const seen = lastChatFrameAt[chatId]
      if (cws && cws.readyState === WebSocket.OPEN && seen && now - seen > WS_STALE_MS) {
        lastChatFrameAt[chatId] = now
        void reloadAndReconnectChat(chatId)
      }
    }
  }

  if (typeof document !== 'undefined') {
    // On resume from background we must both reconnect sockets AND re-pull
    // the persisted history: if the assistant reply landed while the PWA
    // was suspended (e.g. user tapped a "chat ready" notification), the
    // broker may have already flushed its replay buffer, so a bare WS
    // reconnect brings no events and the UI stays on the stale state.
    // Mirrors what switchChat does, so users don't have to re-tap the
    // chat in the sidebar.
    const resumeActiveChat = () => {
      // Read before the reconnect replaces it: an events socket that kept
      // hearing the engine while the page was away (a tab switch, a hidden but
      // running window) means the list's activity stamps and the streaming
      // flags are current. One that went quiet (a suspended phone, a sleeping
      // Mac) may have missed a turn's end, so no cache counts as current.
      const ews = eventsSocket.value
      const trustLiveState = Boolean(
        ews && typeof WebSocket !== 'undefined' && ews.readyState === WebSocket.OPEN && lastEventsFrameAt && nowMs() - lastEventsFrameAt <= WS_STALE_MS,
      )
      reconnectEventsWs()
      for (const id of viewedChatIds()) void reloadAndReconnectChat(id, { holdStaleHistory: { trustLiveState } })
    }

    // Liveness watchdog: cheap timer, only acts on genuinely stale sockets.
    everyMs(checkWsLiveness, WS_LIVENESS_CHECK_MS)

    // WKWebView can keep the document visible while the native window loses
    // key focus (another app, hide, or minimize). Report those standard
    // browser focus transitions so the engine does not suppress a native
    // notification for a chat the user cannot currently see.
    listen(window, 'focus', () => {
      for (const id of viewedChatIds()) sendFocus(id)
    })
    listen(window, 'blur', () => {
      for (const id of viewedChatIds()) sendFocus(id)
    })

    // The network can return while someone is reading a chat. Retry missed
    // reads immediately, but keep the rendered transcript and its scroll
    // anchor in place, as the socket watchdog does.
    listen(window, 'online', reconnectNow)

    listen(document, 'visibilitychange', () => {
      documentVisible.value = document.visibilityState === 'visible'
      if (document.visibilityState === 'visible') {
        // iOS Safari / WKWebView suspends JS and sockets when the PWA
        // is backgrounded (screen lock, home button). On resume the
        // WebSockets can be silently dead — `readyState` may still
        // report OPEN, but no messages flow.
        resumeActiveChat()
        void syncLatest()
        // A claim expires server-side, and a window left open on one chat never
        // changes its own boolean, so nothing else would renew it. This handler
        // and the pageshow one below are the app's existing wake points; adding
        // a third listener elsewhere would just split wake handling further.
        const chatId = (() => {
          if (typeof window === 'undefined') return undefined
          return window.location.pathname.match(/^\/chat\/([^/]+)/)?.[1]
        })()
        if (chatId) void openChatFromDeepLink(chatId)
      } else {
        // Visibility → hidden: just notify the server of focus state.
        for (const id of viewedChatIds()) sendFocus(id)
      }
    })

    // pageshow fires when the PWA is restored from the bfcache (iOS
    // home→back pattern). visibilitychange often doesn't fire in that
    // case, so force-refresh here too.
    listen(window, 'pageshow', ((ev: Event) => {
      if ((ev as PageTransitionEvent).persisted || document.visibilityState === 'visible') {
        resumeActiveChat()
        checkPendingTarget()
      }
    }) as EventListener)

    // Both WebKit and the service worker wait on their own one-shot port.
    function presentAndAcknowledge(event: MessageEvent) {
      const data = event.data
      if (!data || typeof data !== 'object') return
      const url = location.href
      const workspace = activeWorkspace.value
      const port = event.ports?.[0]
      if (!port) return
      const current = () => Number.isFinite(data.deadline) && Date.now() < data.deadline &&
        location.href === url && activeWorkspace.value === workspace &&
        document.visibilityState === 'visible' && document.hasFocus()
      const reply = (shown: boolean) => {
        port.postMessage({ shown })
        port.close()
      }
      if (!current()) { reply(false); return }
      requestAnimationFrame(async () => {
        const previousId = toastCounter
        if (!current() || !presentForegroundPush(data)) { reply(false); return }
        const stagedId = toastCounter !== previousId ? toastCounter : null
        // Vue commits before this frame paints. A paused frame must not
        // produce a late toast after the system already chose its fallback.
        await nextTick()
        const shown = current() && notificationOnScreen(data)
        if (!shown && stagedId !== null) dismissToast(stagedId)
        if (shown && !isViewedChat(data.chat_id)) {
          unread.value[data.chat_id] = 1
          persistUnread()
        }
        reply(shown)
      })
    }
    listen(window, 'ciaobot-present-notification', presentAndAcknowledge as EventListener)

    if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
      listen(navigator.serviceWorker, 'message', ((ev: Event) => {
        const data = (ev as MessageEvent).data
        if (data && data.type === 'open-chat' && data.chat_id) {
          void openChatFromDeepLink(data.chat_id)
        } else if (data && data.type === 'pending-target' && data.chat_id) {
          void openChatFromDeepLink(data.chat_id)
        } else if (data && data.type === 'push-foreground-event') {
          presentAndAcknowledge(ev as MessageEvent)
        }
      }) as EventListener)
    }
  }

  /** Reconnect every live socket immediately (engine just recovered); resets the backoff so nothing waits out a 64 s delay. */
  function reconnectNow(): void {
    eventsWsFailureStreak = 0
    for (const chatId of viewedChatIds()) {
      chatReconnectAttempts[chatId] = 0
      void reloadAndReconnectChat(chatId)
    }
    reconnectEventsWs()
  }

  function disconnectWs(chatId: string) {
    // Cancel any pending auto-reconnect and mark this as an intentional close
    // so onclose does not schedule a new one.
    if (chatReconnectTimers[chatId]) {
      cancelTimer(chatReconnectTimers[chatId])
      delete chatReconnectTimers[chatId]
    }
    const ws = toRaw(sockets.value[chatId])
    if (ws) {
      releaseFrames(chatId)
      intentionalCloses.add(ws)
      ws.close()
      delete sockets.value[chatId]
    }
  }

  // ── Global events WS (cross-chat awareness) ─────────────────────────

  // The reload loop of the drain in progress, so a cancel can stop it: an
  // update drain that gives up leaves a healthy engine running, and a loop
  // left behind would hard-reload every tab at the end of its timeout.
  let restartReloadAbort: AbortController | null = null

  function beginServerRestart(message?: string) {
    if (serverRestarting.value) return
    serverRestarting.value = true
    serverRestartMessage.value = restartMessageForDisplay(message)
    // A drain that never went up (or a fresh one replacing an abandoned loop)
    // must not leave the previous loop's reload pending.
    restartReloadAbort?.abort()
    restartReloadAbort = new AbortController()
    void reloadWhenServerReady(undefined, restartReloadAbort.signal)
  }

  function cancelServerRestart() {
    serverRestarting.value = false
    serverRestartMessage.value = ''
    restartReloadAbort?.abort()
    restartReloadAbort = null
  }

  function undoOptimisticSend(chatId: string) {
    // A send that was rejected for restart drain already pushed a local user
    // bubble and flipped streaming on. Roll that back so the chat doesn't
    // keep a phantom turn / "Fix this error" affordance.
    const msgs = messages.value[chatId]
    if (msgs && msgs.length > 0) {
      const last = msgs[msgs.length - 1]
      if (last.role === 'user') {
        messages.value[chatId] = msgs.slice(0, -1)
        persistMessages()
      }
    }
    streaming.value[chatId] = false
    streamingText.value[chatId] = ''
    streamingThinking.value[chatId] = ''
    delete streamingTextPhase.value[chatId]
    delete liveSubagentActivity.value[chatId]
    delete liveUsage.value[chatId]
    delete streamStartedAt.value[chatId]
    persistStreamStartedAt()
  }

  // Consecutive handshakes that closed without ever opening. A server that
  // rejects the upgrade (403 after a token rotation or restart) fails
  // identically on every attempt, so a fixed 2s retry becomes a request
  // storm that fills the server log.
  let eventsWsFailureStreak = 0

  function reconnectEventsWs() {
    // A suspended WebKit socket can delay onclose. Detach it first so neither
    // a late close nor buffered frames can affect the replacement.
    const previous = eventsSocket.value
    eventsSocket.value = null
    if (previous && previous.readyState <= WebSocket.OPEN) {
      try { previous.close() } catch { /* ignore */ }
    }
    connectEventsWs()
  }

  function connectEventsWs() {
    if (eventsSocket.value && eventsSocket.value.readyState <= WebSocket.OPEN) return
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:'
    const ws = new WebSocket(`${proto}//${location.host}/ws/events`)
    eventsSocket.value = ws
    lastEventsFrameAt = nowMs()
    let opened = false

    ws.onopen = () => {
      if (toRaw(eventsSocket.value) !== ws) return
      opened = true
      eventsWsFailureStreak = 0
      lastEventsFrameAt = nowMs()
      // The engine accepted the socket: it is up and serving.
      lastEngineAliveAt = nowMs()
    }

    ws.onmessage = (ev) => {
      if (toRaw(eventsSocket.value) !== ws) return
      // Any frame (including the server keepalive) proves the socket is live.
      lastEventsFrameAt = nowMs()
      lastEngineAliveAt = nowMs()
      let msg: EventsWsMessage
      try { msg = JSON.parse(ev.data) } catch { return }
      // An auth challenge is not an awareness event, and the keepalive is
      // liveness only; neither is handed to the store's event switch.
      if (msg.type === 'keepalive' || msg.type === 'auth_required') return
      handleEventsMessage(msg)
    }

    ws.onclose = (event: CloseEvent) => {
      const isCurrent = toRaw(eventsSocket.value) === ws
      if (isCurrent) {
        eventsSocket.value = null
      }
      if (!isCurrent) return
      // The handshake was refused (no session, or an origin the server will
      // not serve). Re-dialling it would spin forever against the same answer.
      if (isTerminalWsClose(event?.code)) return

      if (opened) {
        eventsWsFailureStreak = 0
        // A previously-live awareness socket should come back immediately so
        // chat_streaming_done / result_ready are not delayed after a blip.
        scheduleTimer(() => {
          if (!eventsSocket.value) connectEventsWs()
        }, 50)
        return
      }
      eventsWsFailureStreak += 1
      if (eventsWsFailureStreak >= 5) {
        // Likely an auth rejection: probe the HTTP API so its 401
        // handling can redirect this stale tab to /login. Re-probe on every
        // failure past the threshold (not just the 5th) so a tab that keeps
        // flapping still gets redirected.
        void api.get('/api/projects').catch(() => {})
      }
      // Reconnect with exponential backoff on repeated handshake failures
      // (2s → 64s cap); cross-chat awareness is best-effort.
      const delay = Math.min(2000 * 2 ** Math.min(eventsWsFailureStreak, 5), 64000)
      scheduleTimer(() => {
        if (!eventsSocket.value) connectEventsWs()
      }, delay)
    }

    ws.onerror = () => {
      try { ws.close() } catch { /* ignore */ }
    }
  }

  // A single automation lifecycle call can fan out several `schedules_changed`
  // frames (create-then-enable), and each one would otherwise cost a full
  // GET /api/schedules per open tab. Coalesce a burst into one refetch. The
  // tasks store is imported lazily to keep it out of this module's import graph.
  let schedulesRefetchTimer: ReturnType<typeof setTimeout> | null = null
  function scheduleSchedulesRefetch(): void {
    if (schedulesRefetchTimer !== null) return
    schedulesRefetchTimer = scheduleTimer(() => {
      schedulesRefetchTimer = null
      void import('./tasks')
        .then(({ useTaskStore }) => {
          const tasks = useTaskStore()
          tasks.scheduleEventVersion++
          return tasks.fetchSchedules()
        })
        .catch(() => {})
    }, 150)
  }

  // Bumped when another tab or device archived or restored a workspace, so
  // views holding their own copy of the registry (Settings) refetch it too.
  const workspaceRegistryRevision = ref(0)
  const workspaceRegistryEvent = shallowRef<Extract<EventsWsMessage, { type: 'workspaces_changed' }>>()
  let workspacesRefetchTimer: ReturnType<typeof setTimeout> | null = null
  function scheduleWorkspacesRefetch(): void {
    if (workspacesRefetchTimer !== null) return
    workspacesRefetchTimer = scheduleTimer(() => {
      workspacesRefetchTimer = null
      void refreshWorkspaceRegistry().catch(() => {})
    }, 150)
  }

  // The workspace list and the projects in it, from the server. An archived
  // workspace's projects are gone from /api/projects; a restored one's
  // General project appears there.
  async function refreshWorkspaceRegistry(): Promise<void> {
    const [, fresh] = await Promise.all([
      fetchWorkspaces(),
      api.get<ProjectInfo[]>('/api/projects'),
    ])
    const known = new Set(fresh.map(p => p.project_id))
    const dropped = projects.value.filter(p => !known.has(p.project_id)).map(p => p.project_id)
    projects.value = fresh
    bumpProjectOrderEpoch()
    if (dropped.length) {
      const gone = new Set(dropped)
      dropped.forEach(clearDraftsForProject)
      const selected = activeChat.value
      // The dropped projects' chats go with them, and so do their needs-you
      // actions.
      clearChatActionsForProjects(gone)
      chats.value = chats.value.filter(c => !gone.has(c.project_id))
      if (selected && gone.has(selected.project_id) && activeChatId.value === selected.chat_id) {
        disconnectWs(selected.chat_id)
        activeChatId.value = null
        persistState()
      }
    }
    workspaceRegistryRevision.value++
  }

  function handleEventsMessage(msg: EventsWsMessage) {
    switch (msg.type) {
      case 'snapshot': {
        if (msg.keyboard_shortcuts || msg.keyboard_send_mode) {
          applyKeyboardSettings({
            keyboard_shortcuts: msg.keyboard_shortcuts,
            keyboard_send_mode: msg.keyboard_send_mode,
            revision: msg.keyboard_revision,
          })
        }
        if (msg.appearance) applyAppearanceSettings(msg.appearance)
        // Reset broker-streaming state to match server truth. Keep the viewed
        // chats that were streaming before the reset, so a stream that ended
        // while the events socket was down still reconciles below.
        const wasStreaming = new Set(viewedChatIds().filter(id => projectStreaming.value[id]))
        projectStreaming.value = {}
        wakeStreaming.value = {}
        for (const entry of msg.active_streams) {
          projectStreaming.value[entry.chat_id] = true
          if (entry.background) wakeStreaming.value[entry.chat_id] = true
        }
        // Authoritative per-chat pin state for every persisted chat (including
        // closed/archived), so a client that missed a pin/unpin while its socket
        // was down heals to server truth instead of writing stale browser state.
        applyChatPinsSnapshot(msg.chat_pins)
        applyChatActionsSnapshot(msg.chat_actions)
        runningShells.value = {}
        for (const [chatId, count] of Object.entries(msg.running_shells ?? {})) applyRunningShells(chatId, count)
        runningAgents.value = {}
        for (const [chatId, count] of Object.entries(msg.running_agents ?? {})) applyRunningAgents(chatId, count)
        if (msg.restarting) {
          beginServerRestart()
        }
        // Recovery: if a viewed chat was streaming (locally, or before this
        // snapshot) but the snapshot shows no stream running for it, the turn
        // ended server-side while our events socket was disconnected (and the
        // per-chat WS likely also missed the result). Refetch /messages
        // so the UI doesn't stay stuck on the prior turn / "Working..."
        // until a manual reload.
        for (const viewed of viewedChatIds()) {
          if (projectStreaming.value[viewed] || !(streaming.value[viewed] || wasStreaming.has(viewed))) continue
          // If the reply is already visible, an idle snapshot can clear the
          // stale trace now. History can still refresh independently.
          const last = messages.value[viewed]?.at(-1)
          if (streaming.value[viewed] && !optimisticStreamOwner[viewed] && last && isSettledHistoryRow(last)) {
            clearStreamingState(viewed)
          }
          void reconcileAfterResult(viewed)
        }
        // A `tasks_changed` published while the socket was down is gone (the
        // hub keeps no replay), so every (re)connect re-reads the board.
        if (bootstrapped.value) reloadTaskSignals()
        break
      }
      case 'keyboard_settings_changed':
        applyKeyboardSettings(msg)
        break
      case 'appearance_settings_changed':
        applyAppearanceSettings(msg)
        break
      case 'server_restarting':
        beginServerRestart(msg.message)
        break
      // The engine reopened admission: an update drain that timed out. The
      // overlay would otherwise stick and block a perfectly working engine.
      case 'server_restart_cancelled':
        cancelServerRestart()
        break
      case 'chat_shells':
        applyRunningShells(msg.chat_id, msg.running_shells)
        break
      case 'chat_agents':
        applyRunningAgents(msg.chat_id, msg.running_agents)
        break
      case 'chat_streaming_started':
        {
          const startedChat = chats.value.find(c => c.chat_id === msg.chat_id)
          if (startedChat) { startedChat.failure_id = ''; startedChat.recovery_eligible = false; startedChat.resend_eligible = false; startedChat.replay_eligible = false }
        }
        // A new stream (a wake, a provider's own continuation) starts a new reply: the
        // previous turn's text must not run on into it in the same bubble.
        if (streamingText.value[msg.chat_id]) _commitStreamingTextToTimeline(msg.chat_id)
        projectStreaming.value[msg.chat_id] = true
        noteStreamStart(msg.chat_id)
        if (msg.background) wakeStreaming.value[msg.chat_id] = true
        else delete wakeStreaming.value[msg.chat_id]
        if (
          isViewedChat(msg.chat_id) &&
          shouldReconnectActiveChatOnStreamingStarted(sockets.value[msg.chat_id])
        ) {
          disconnectWs(msg.chat_id)
          connectWs(msg.chat_id)
        }
        break
      case 'chat_streaming_done': {
        markServerStreamEnded(msg.chat_id)
        const doneChat = chats.value.find(c => c.chat_id === msg.chat_id)
        if (doneChat) {
          doneChat.last_error = msg.last_error || ''
          doneChat.failure_id = msg.failure_id || ''
          doneChat.recovery_eligible = false
          doneChat.resend_eligible = false
          doneChat.replay_eligible = false
        }
        if (doneChat && msg.repo_location) doneChat.repo_location = msg.repo_location
        // The per-chat WS may have missed the `result` event for this
        // turn (WS flap mid-stream, or the broker stream finished and
        // was cleared between the disconnect and reconnect, leaving no
        // events to replay). When that happens the local UI is stuck
        // showing the prior turn with the streaming spinner on. Reconcile
        // against /messages so the new assistant bubble shows up without
        // requiring a manual refresh. Limit to the active chat — inactive
        // chats refetch on their next open via switchChat → loadMessages.
        if (isViewedChat(msg.chat_id)) {
          const localMsgs = messages.value[msg.chat_id]
          const last = localMsgs && localMsgs.length > 0 ? localMsgs[localMsgs.length - 1] : null
          // A trailing trace row is not the turn's answer: with the spinner
          // already down, skipping reconciliation here is what left the reply
          // blank until the user opened Activity to force a refetch.
          const turnSettled = last !== null && !last.is_error && isSettledHistoryRow(last)
          if (!turnSettled || streaming.value[msg.chat_id] || pendingFinal.value[msg.chat_id]) {
            void reconcileAfterResult(msg.chat_id)
          }
        } else if (streaming.value[msg.chat_id]) {
          // Inactive chat finished. Its per-chat WS was detached when the user
          // switched away, so the `result` event that normally clears the local
          // optimistic `streaming` flag will never arrive — leaving
          // isChatStreaming() (projectStreaming || streaming) true and the
          // sidebar dot stuck "working" until a full reload. The server has
          // declared the turn done, so clear the local streaming state now.
          // The chat's final history is refetched on its next open.
          clearStreamingState(msg.chat_id)
        }
        break
      }
      case 'chat_result_ready': {
        const resultChat = chats.value.find(c => c.chat_id === msg.chat_id)
        const resultProject = projects.value.find(p => p.project_id === msg.project_id) || null
        const resultIsPass = isMemoryPassChat(resultChat, resultProject)
        const isFocused = isViewedChat(msg.chat_id) &&
          (typeof document === 'undefined' || document.visibilityState === 'visible')
        if (isFocused) {
          // User is looking at this chat right now. Advance server read state
          // so the delayed-push scheduler skips this chat and our other
          // devices clear their unread automatically.
          void markRead(msg.chat_id)
        } else if (!resultIsPass) {
          // Optimistic local flag: binary, hydrated by the server fetch below.
          unread.value[msg.chat_id] = 1
          persistUnread()
          if (msg.snippet) {
            lastResultSnippet.value[msg.chat_id] = msg.snippet
            if (resultChat) {
              // The chat record has not reconciled yet, so its current
              // last_activity_at IS this turn's activity time. Once the
              // reconciled record is newer, the persisted snippet wins.
              lastResultSnippetAt.value[msg.chat_id] = resultChat.last_activity_at || ''
            } else {
              // Chat unknown locally (created on another client): stamp with
              // receipt time and flag for rebase on the chat's first
              // reconcile — receipt time is millisecond-precise while the
              // server truncates to whole seconds, so without the rebase a
              // delayed event would pin this snippet over a fresher record.
              lastResultSnippetAt.value[msg.chat_id] = new Date().toISOString()
              lastResultSnippetNeedsRebase.add(msg.chat_id)
            }
          }
          // In-app toast for the document-visible-but-different-chat case.
          // A memory pass is app housekeeping, not a conversation the owner
          // started: it never sets unread or toasts. Its lifecycle is reported
          // by the memory-insight row on Home, including a blocked pass.
          if (typeof document !== 'undefined' && document.visibilityState === 'visible' &&
              !(msg.event_id && toasts.value.some(t => t.notificationEventId === msg.event_id && t.chat_id === msg.chat_id && t.notificationKind === 'result'))) {
            pushToast({
              chat_id: msg.chat_id,
              notificationEventId: msg.event_id,
              project_id: msg.project_id,
              notificationKind: 'result',
              title: msg.title || 'ciaobot',
              body: msg.snippet || 'New message',
            })
          }
        }
        // Refresh the chats list so last_activity_at + recent ordering update.
        const listReadStart = chatReadStart()
        api.get<ChatInfo[]>('/api/chats?active_only=1')
          .then(c => reconcileActiveChats(c, listReadStart))
          .catch(() => { /* ignore */ })
        // Ensure the active chat's transcript refreshes even when the tab is
        // hidden — otherwise the answer stays invisible until the user opens
        // the Activity view (which fires a visibilitychange).
        if (isViewedChat(msg.chat_id)) {
          void reconcileAfterResult(msg.chat_id)
        }
        break
      }
      case 'chat_read': {
        // Another tab/device marked this chat read: sync our state and
        // clear the SW cache entry so the native badge stays accurate.
        const chat = chats.value.find(c => c.chat_id === msg.chat_id)
        if (chat) chat.last_read_at = msg.last_read_at
        if (unread.value[msg.chat_id]) {
          delete unread.value[msg.chat_id]
          persistUnread()
        }
        postServiceWorkerMessage({ type: 'chat-focused', chat_id: msg.chat_id })
        break
      }
      case 'chat_unread': {
        // Another tab/device marked this chat unread on purpose ("come back
        // to this"): raise the dot and badge here too. No overlay write — the
        // server field is the state and the getter derives unread from it.
        const chat = chats.value.find(c => c.chat_id === msg.chat_id)
        if (chat) chat.last_read_at = msg.last_read_at
        break
      }
      case 'chat_created': {
        // A new chat (fresh or fork) was created on this instance. Other
        // tabs/devices have no other real-time signal for this: create/fork
        // emit no streaming event, so without this handler the sidebar only
        // learns about the chat via the 15s syncLatest poll or a manual
        // refresh. replaceChat is idempotent (update-in-place if we already
        // pushed optimistically, push otherwise).
        replaceChat(msg.chat)
        break
      }
      case 'chat_title': {
        const chat = chats.value.find(c => c.chat_id === msg.chat_id)
        if (chat) {
          chat.title = msg.title
          // Server emits status='pending' when a title generation is
          // in flight (shows shimmer placeholder), status='ready' (or
          // omitted, for back-compat) once the final title arrives.
          chat.title_status = msg.status ?? 'ready'
        }
        break
      }
      case 'chat_moved': {
        const chat = chats.value.find(c => c.chat_id === msg.chat_id)
        if (chat) chat.project_id = msg.project_id
        break
      }
      case 'chat_retry': {
        const chat = chats.value.find(c => c.chat_id === msg.chat_id)
        if (chat) {
          chat.retry = msg.status ? {
            status: msg.status,
            next_at: msg.next_at || '',
            last_error: msg.last_error || '',
            attempts: msg.attempts || 0,
            interval_seconds: msg.interval_seconds || 3600,
            kind: msg.kind,
            mode: msg.mode,
            schedule_id: msg.schedule_id,
            manual_only: msg.manual_only,
          } : null
        }
        break
      }
      case 'chat_archived': {
        lastArchivedChatId.value = msg.chat_id
        disconnectWs(msg.chat_id)
        dropBesideChat(msg.chat_id)
        const chat = chats.value.find(c => c.chat_id === msg.chat_id)
        if (chat) {
          chat.archived = true
          if (msg.archive_path) chat.archive_path = msg.archive_path
        }
        // This event precedes Memory Queue capture. Only the initiating
        // request knows when its work has finished.
        setChatActions(msg.chat_id, [])
        // Hold the local flag until a chat-list payload agrees: a GET that left
        // before the archive committed can still resolve after this event.
        pendingArchived.value.add(msg.chat_id)
        if (activeChatId.value === msg.chat_id) {
          activeChatId.value = null
          persistState()
        }
        break
      }
      case 'chat_postprocess': {
        // The post-archive pipeline reporting itself: which step is running, and
        // once it settles, what it produced. Written onto the chat so the
        // archived transcript keeps the record after the events stop.
        const chat = chats.value.find(c => c.chat_id === msg.chat_id)
        if (chat) chat.postprocess = msg.postprocess || null
        break
      }
      case 'chat_repo_location': {
        const c = chats.value.find(ch => ch.chat_id === msg.chat_id)
        if (c) c.repo_location = msg.repo_location
        break
      }
      case 'chat_pin_changed': {
        // A pin/replace/unpin happened on another device. Apply server truth and
        // nothing else: this must not select or navigate the chat, mark it read,
        // stop a stream, or emit any mutation (the revision guard dedups an event
        // that echoes a write this client itself just acknowledged).
        applyChatPinState(msg.chat_id, {
          path: msg.path,
          dismissed_paths: msg.dismissed_paths,
          revision: msg.revision,
        }, { source: 'event' })
        break
      }
      case 'chat_actions_changed': {
        // The engine raised, updated or dropped a needs-you action. An archived
        // chat holds none, so a late event cannot give it one.
        const chat = chats.value.find(c => c.chat_id === msg.chat_id)
        if (chat?.archived) break
        setChatActions(msg.chat_id, normalizeChatActions(msg.actions))
        break
      }
      case 'chat_deleted': {
        // Fires when the server prunes an empty chat (user created a "New
        // Chat" and never sent a message, then moved on) or when another
        // tab issued an explicit DELETE. Drop the row and detach the active
        // selection if it was the one removed.
        chats.value = chats.value.filter(c => c.chat_id !== msg.chat_id)
        if (activeChatId.value === msg.chat_id) {
          activeChatId.value = null
        }
        dropBesideChat(msg.chat_id)
        // The chat is gone, and so are its needs-you actions.
        setChatActions(msg.chat_id, [])
        dropChatPinState(msg.chat_id)
        if (messages.value[msg.chat_id]) delete messages.value[msg.chat_id]
        if (streaming.value[msg.chat_id]) delete streaming.value[msg.chat_id]
        if (streamingText.value[msg.chat_id]) delete streamingText.value[msg.chat_id]
        delete pendingFinal.value[msg.chat_id]
        delete pendingTrace.value[msg.chat_id]
        delete streamingTextPhase.value[msg.chat_id]
        clearQueued(msg.chat_id)
        if (unread.value[msg.chat_id]) {
          delete unread.value[msg.chat_id]
          persistUnread()
        }
        break
      }
      case 'project_created': {
        const exists = projects.value.some(p => p.project_id === msg.project.project_id)
        if (!exists) projects.value.push(msg.project)
        bumpProjectOrderEpoch()
        break
      }
      case 'project_updated': {
        const idx = projects.value.findIndex(p => p.project_id === msg.project.project_id)
        if (idx >= 0) projects.value[idx] = msg.project
        else projects.value.push(msg.project)
        break
      }
      case 'project_deleted': {
        // Read before the chats are filtered: afterwards `activeChat` no
        // longer finds the chat and the selection would never be cleared.
        const selectedChatId = activeChat.value?.project_id === msg.project_id
          ? activeChatId.value
          : null
        // The project's chats go with it, and so do their needs-you actions.
        clearChatActionsForProjects(new Set([msg.project_id]))
        projects.value = projects.value.filter(p => p.project_id !== msg.project_id)
        bumpProjectOrderEpoch()
        chats.value = chats.value.filter(c => c.project_id !== msg.project_id)
        if (selectedChatId) {
          disconnectWs(selectedChatId)
          activeChatId.value = null
          persistState()
        }
        break
      }
      case 'projects_reordered': {
        // Server-authoritative order after a drag-reorder (this or another
        // device). Rewrite local order so workspaceProjects re-sorts.
        const orderMap = new Map<string, number>(
          (msg.order as string[]).map((pid, i) => [pid, i]),
        )
        projects.value.forEach(p => {
          const next = orderMap.get(p.project_id)
          if (next !== undefined) p.order = next
        })
        bumpProjectOrderEpoch()
        break
      }
      case 'workspaces_changed': {
        invalidateWorkspaceRegistry()
        workspaceRegistryEvent.value = msg
        // A workspace was archived, restored, renamed or reordered in another tab or
        // device. Refetch the registry so the sidebar and pickers stop
        // offering it (or show it again) without a reload. A rename also
        // moves the selection, so the renamed workspace stays selected here.
        if (msg.from !== undefined && msg.to !== undefined && activeWorkspace.value === msg.from) {
          followRenamedWorkspace(msg.from, msg.to)
        }
        scheduleWorkspacesRefetch()
        break
      }
      case 'tasks_changed': {
        // A task or one of its attempts moved: created, edited, delegated,
        // stopped, or a delegated turn settled (needs you, ready for review).
        // Only the active workspace's tasks are held, so another one's change
        // has nothing to refresh here.
        if (msg.workspace === activeWorkspace.value) reloadTaskSignals()
        break
      }
      case 'schedules_changed': {
        // An automation was created/edited/paused/resumed/deleted elsewhere
        // (the model mid-turn, the Automations page, another tab). Refetch so
        // the chat's automation banner and the sidebar/home markers appear
        // without a manual reload.
        scheduleSchedulesRefetch()
        break
      }
    }
  }

  // ── Send messages ───────────────────────────────────────────────────

  // Deferred-send retry limit. When the chat WS is down, sendMessage defers
  // the actual WS send by 500ms and retries. Without a cap this loops forever
  // when the server is unreachable, keeping the composer frozen and never
  // surfacing an error. After this many attempts the deferred send is
  // abandoned and a system error bubble tells the user the message didn't go.
  const DEFERRED_SEND_MAX_RETRIES = 20

  // ── Deferred sends ──────────────────────────────────────────────────
  // A send made while the chat socket is down waits on that 500ms retry
  // chain. It used to render *nothing at all* in the meantime: no bubble, no
  // pending marker, and the composer kept the text because sendMessage
  // returned false. For up to 10s the user had no evidence their message was
  // accepted, so they pressed send again — and each press started its own
  // independent chain with no de-duplication. When the socket finally opened
  // every chain fired; a turn was running by then, so they all took the
  // `alreadyStreaming` queue branch and N identical entries appeared in the
  // queue at once ("many times the same message queued").
  //
  // Two things fix that: render the message immediately as an optimistic
  // bubble, and keep a per-chat registry of the sends still waiting so a
  // re-send can collapse into the one already in flight.
  //
  // `pendingSend` marks a bubble that is rendered but not yet on the wire, so
  // the send-out path can promote that exact bubble in place instead of
  // pushing a second copy. It deliberately carries no `turn_index`, which is
  // the invariant the `user_echo` handler relies on to reconcile an
  // optimistic bubble rather than duplicate the turn. The promotion stamps
  // the bubble with the same `send_id` the frame carries, so the echo
  // recognises the promoted bubble as this send instead of pushing a second
  // copy of the same turn.
  type PendingUserMessage = ChatMessage & { pendingSend?: true }
  interface DeferredSend { composed: string; images?: string[]; origin?: 'retry' }
  const deferredSends: Record<string, DeferredSend[]> = {}

  function sameDeferredPayload(a: DeferredSend, b: DeferredSend): boolean {
    if (a.composed.trim() !== b.composed.trim()) return false
    // A deliberate retry is a new intent, so it never collapses into a
    // pending ordinary send of the same words.
    if ((a.origin || '') !== (b.origin || '')) return false
    const ai = a.images || []
    const bi = b.images || []
    return ai.length === bi.length && ai.every((v, i) => v === bi[i])
  }

  function findDeferredSend(chatId: string, entry: DeferredSend): DeferredSend | undefined {
    return deferredSends[chatId]?.find(d => sameDeferredPayload(d, entry))
  }

  function registerDeferredSend(chatId: string, entry: DeferredSend) {
    if (!deferredSends[chatId]) deferredSends[chatId] = []
    deferredSends[chatId].push(entry)
  }

  function dropDeferredSend(chatId: string, entry: DeferredSend) {
    const list = deferredSends[chatId]
    if (!list) return
    const idx = list.findIndex(d => sameDeferredPayload(d, entry))
    if (idx === -1) return
    list.splice(idx, 1)
    if (!list.length) delete deferredSends[chatId]
  }

  function pushPendingSendBubble(chatId: string, entry: DeferredSend) {
    const msgs = messages.value[chatId] || []
    const bubble: PendingUserMessage = {
      role: 'user',
      content: entry.composed,
      timestamp: new Date().toISOString(),
      images: entry.images,
      origin: entry.origin,
      pendingSend: true,
    }
    msgs.push(bubble)
    messages.value[chatId] = msgs
    persistMessages()
  }

  // A history reload (mergeMetadata keeps only turns the server knows about)
  // can wipe the optimistic bubble while the retry chain is still waiting, so
  // every caller must tolerate "not found". Matching on the whole payload, not
  // just the text, keeps two same-text sends carrying different attachments
  // from promoting or deleting each other's bubble.
  function findPendingSendBubble(chatId: string, entry: DeferredSend): number {
    const msgs = messages.value[chatId] || []
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i] as PendingUserMessage
      if (m.role !== 'user' || !m.pendingSend) continue
      // The tag is part of the payload: a pending retry bubble is the
      // retry's own, never an ordinary send's.
      const origin = m.origin === 'retry' ? 'retry' : undefined
      if (sameDeferredPayload({ composed: m.content || '', images: m.images, origin }, entry)) return i
    }
    return -1
  }

  // The frame is on the wire (or the send was abandoned): this is an ordinary
  // optimistic bubble now. Clearing the marker keeps a later deferred send
  // from promoting or deleting a bubble that is not its own, and guarantees
  // no bubble can stay "pending" forever. When the frame carried a send id,
  // the bubble gets it too: the `user_echo` reconciliation matches bubbles by
  // send id, so a promoted bubble that never learned the id could not be
  // recognised and the echo pushed a second copy of the same turn. An
  // abandoned send has no id to stamp, and keeps none.
  function settlePendingSendBubble(chatId: string, entry: DeferredSend, sendId?: string): boolean {
    const idx = findPendingSendBubble(chatId, entry)
    if (idx === -1) return false
    const bubble = messages.value[chatId][idx] as PendingUserMessage
    delete bubble.pendingSend
    if (sendId) bubble.send_id = sendId
    return true
  }

  function dropPendingSendBubble(chatId: string, entry: DeferredSend) {
    const idx = findPendingSendBubble(chatId, entry)
    if (idx === -1) return
    messages.value[chatId].splice(idx, 1)
  }

  function revealQuestionCard() {
    if (typeof document === 'undefined') return
    const card = document.querySelector<HTMLElement>('.question-card')
    card?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
    card?.querySelector<HTMLElement>('.question-option, .question-other')?.focus()
  }

  // A native form whose provider is gone (engine restart, or the last reply came back
  // retryable while nothing is running) no longer owns the turn: the composer may supersede it.
  function nativeQuestionIsDead(chatId: string): boolean {
    const qs = activeQuestions.value[chatId]
    if (!qs?.some(q => q.requestId)) return false
    if (isChatStreaming(chatId)) return false
    if (qs.some(q => q.stale)) return true
    const sub = questionSubmissions.value[chatId]
    return Boolean(sub && !sub.pending && sub.retryable && sub.error)
  }

  function toastQuestionBlocksSend(chatId: string) {
    const existing = questionBlockToastIds[chatId]
    if (existing && toasts.value.some(t => t.id === existing)) return
    questionBlockToastIds[chatId] = pushToast({
      chat_id: chatId,
      title: 'Answer the open question first',
      body: 'The model is waiting for the question above before it can continue.',
      actionLabel: 'Show question',
      onAction: revealQuestionCard,
    }).id
  }

  function sendMessage(
    chatId: string,
    text: string,
    prepared?: PreparedMessage,
    onSent?: () => void,
    corrections?: LiveDictation['corrections'],
    _deferredAttempt = 0,
  ): boolean {
    // A native V2 form owns the turn until its reply/cancel is acknowledged.
    // Do not silently dismiss it by sending an unrelated composer message.
    if (activeQuestions.value[chatId]?.some(q => q.requestId) && !nativeQuestionIsDead(chatId)) {
      toastQuestionBlocksSend(chatId)
      return false
    }
    // Legacy pickers and dead native forms are superseded by the next ordinary message;
    // the server clears a dead form in start_stream.
    if (activeQuestions.value[chatId]) {
      clearQuestion(chatId)
    }
    // A send also implicitly dismisses any open image-capability question:
    // the user is re-sending through the normal path (e.g. after opening the
    // model picker), so the stale card must not linger.
    if (activeCapabilityQuestions.value[chatId]) {
      delete activeCapabilityQuestions.value[chatId]
    }
    const answeredChat = chats.value.find(c => c.chat_id === chatId)
    if (answeredChat?.pending_question) answeredChat.pending_question = ''
    const message = prepared || prepareMessage(chatId, text)
    // A reconnect can outlive the user's next edit. Freeze the complete
    // attachment bundle now, before a retry callback can read another
    // message's staged attachments from the shared composer bucket.
    if (!prepared) consumePreparedAttachments(chatId, message)
    const { composed, imageRefs, origin } = message
    // Only a retry can own an optimistic pending bubble / registry entry: the
    // first call either sends straight away or creates them below.
    const wasDeferred = _deferredAttempt > 0
    const deferredEntry: DeferredSend = { composed, images: imageRefs, origin }
    const ws = sockets.value[chatId]
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      if (!wasDeferred) {
        // Re-send de-duplication. An identical payload already waiting on the
        // socket collapses into that send instead of starting a second retry
        // chain — that stacking is what produced N copies of the same message
        // in the queue. Only an *identical* payload collapses; a genuinely
        // different message still gets its own chain, so nothing is dropped.
        if (findDeferredSend(chatId, deferredEntry)) {
          // The message is already visible as a pending bubble, so treat the
          // press as accepted: clearing the composer stops it from holding
          // text that invites yet another re-send.
          onSent?.()
          return true
        }
        registerDeferredSend(chatId, deferredEntry)
        // Render it now. Nothing appeared here until the socket opened, which
        // is exactly what "I sent the message, nothing happens" meant.
        pushPendingSendBubble(chatId, deferredEntry)
        onSent?.()
      }
      // Retry limit: if the socket stays down, abandon the deferred send and
      // surface a system error bubble so the user knows the message didn't
      // go through.
      if (_deferredAttempt >= DEFERRED_SEND_MAX_RETRIES) {
        dropDeferredSend(chatId, deferredEntry)
        // Keep the user's message in the transcript — the composer was cleared
        // when we accepted it, so this bubble is their only copy, and
        // ChatPanel's error retry resends the user turn above the error — but
        // stop calling it pending now that no further attempt is coming.
        settlePendingSendBubble(chatId, deferredEntry)
        const errorMsgs = messages.value[chatId] || []
        errorMsgs.push({
          role: 'system',
          content: 'Error: Could not send — chat connection is down. Please retry.',
          timestamp: new Date().toISOString(),
        })
        messages.value[chatId] = errorMsgs
        streaming.value[chatId] = false
        delete streamStartedAt.value[chatId]
        persistStreamStartedAt()
        return false
      }
      connectWs(chatId)
      scheduleTimer(
        () => sendMessage(chatId, text, message, onSent, corrections, _deferredAttempt + 1),
        500,
      )
      // Accepted, not sent: the bubble is on screen and the composer is
      // clear. Returning false here left the text in the composer with no
      // bubble anywhere, which read as "nothing happened".
      return true
    }
    const alreadyStreaming = isChatStreaming(chatId)
    // One send id per logical send. A recovery resend reuses the id it
    // already has, so the engine can tell it apart from a deliberate repeat.
    // Two distinct submissions can have identical text and attachments.
    const tracked = unackedSends[chatId]
    const sendId = message.sendId ?? newSendId()
    // Attach spelling hints on the wire only, never to persisted retry frames.
    const pairs = corrections?.length && !origin ? spellingHints(text, corrections) : []
    const hints = pairs.length ? { voice_corrections: pairs } : undefined
    if (alreadyStreaming) {
      // Queue: don't push to the main messages list yet. Queued messages live
      // in queuedMessages until the server echoes them.
      if (wasDeferred) {
        // This deferred send is becoming a real queue entry. Drop its
        // optimistic bubble so the message isn't rendered twice (bubble in
        // the transcript *and* a queued chip).
        dropDeferredSend(chatId, deferredEntry)
        dropPendingSendBubble(chatId, deferredEntry)
      }
      if (!queuedMessages.value[chatId]) queuedMessages.value[chatId] = []
      // A turn that raced queue admission can echo only its send id. Use it
      // for the chip too, including after a queue snapshot replaces the list.
      const queueId = sendId
      queuedMessages.value[chatId].push({ id: queueId, text: composed, images: imageRefs })
      const payload: SendFrame = {
        type: 'message', text: composed, mode: 'queue', send_id: sendId,
      }
      if (imageRefs) payload.images = imageRefs
      if (origin) payload.origin = origin
      payload.entry_id = queueId
      retainFrame(chatId, payload)
      sendingIds.value.add(sendId)
      ws.send(JSON.stringify({ ...payload, ...hints }))
      onSent?.()
      return true
    }

    // A deferred send already rendered its message; promote that same bubble
    // in place rather than pushing a second copy. `settlePending…` returns
    // false when a history reload wiped it, in which case we push fresh.
    if (wasDeferred) dropDeferredSend(chatId, deferredEntry)
    if (!wasDeferred || !settlePendingSendBubble(chatId, deferredEntry, sendId)) {
      const msgs = messages.value[chatId] || []
      // A recovery resend reuses the send id and the original optimistic
      // bubble survives a history reload, so a second push would render the
      // turn twice.
      const held = msgs.some(
        m => m.role === 'user' && m.turn_index == null && typeof m.i !== 'number' && m.send_id === sendId,
      )
      if (!held) {
        msgs.push({
          role: 'user',
          content: composed,
          timestamp: new Date().toISOString(),
          images: imageRefs,
          // A deliberate retry is tagged, so the bubble says what the turn is.
          origin,
          // The id marks this bubble as the client's own optimistic copy, so
          // the server's copy of the same turn is never mistaken for it.
          send_id: sendId,
        })
      }
      messages.value[chatId] = msgs
    }
    // Persist immediately so the user's own message survives app close even
    // if the assistant response never arrives (dropped WS, closed window).
    persistMessages()
    streaming.value[chatId] = true
    optimisticStreamOwner[chatId] = sendId
    streamingText.value[chatId] = ''
    streamingThinking.value[chatId] = ''
    delete streamingTextPhase.value[chatId]
    streamStartedAt.value[chatId] = Date.now()
    persistStreamStartedAt()
    delete liveUsage.value[chatId]

    const payload: Record<string, unknown> = { type: 'message', text: composed, send_id: sendId }
    if (imageRefs) payload.images = imageRefs
    // A deliberate retry is tagged on the wire, so the engine records the
    // turn as a retry and echoes the tag back.
    if (origin) payload.origin = origin
    if (tracked && tracked.id !== sendId) retainFrame(chatId, frameForUnacked(tracked))
    unackedSends[chatId] = { id: sendId, text: composed, images: imageRefs, origin }
    persistUnackedSends()
    ws.send(JSON.stringify({ ...payload, ...hints }))
    onSent?.()
    return true
  }

  function removeQueued(chatId: string, index: number) {
    const list = queuedMessages.value[chatId]
    if (!list) return
    const entry = list[index]
    if (!entry) return
    settleFrame(chatId, undefined, entry.id)
    list.splice(index, 1)
    replaceQueue(chatId, list)
    const ws = sockets.value[chatId]
    if (ws?.readyState === WebSocket.OPEN && entry?.id) {
      ws.send(JSON.stringify({ type: 'queue_remove', entry_id: entry.id }))
    }
  }

  function requestQueuedEdit(chatId: string, entryId: string): boolean {
    const ws = sockets.value[chatId]
    const index = queuedMessages.value[chatId]?.findIndex(q => q.id === entryId) ?? -1
    if (index < 0 || ws?.readyState !== WebSocket.OPEN) return false
    ws.send(JSON.stringify({ type: 'queue_take', entry_id: entryId, request_id: makeQueuedId() }))
    return true
  }

  function ackQueuedEdit(chatId: string, entryId: string) {
    (acknowledgedQueueTakes[chatId] ||= new Set()).add(entryId)
    const ws = sockets.value[chatId]
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'queue_take_ack', entry_id: entryId }))
    else (queuedTakeAcks[chatId] ||= new Set()).add(entryId)
  }

  function removeQueuedById(chatId: string, entryId: string) {
    const list = queuedMessages.value[chatId]
    if (!list) return
    const idx = list.findIndex(q => q.id === entryId)
    if (idx === -1) return
    list.splice(idx, 1)
    replaceQueue(chatId, list)
  }

  function removeEchoedQueued(chatId: string, entryId: string | undefined, text: string) {
    const list = queuedMessages.value[chatId]
    if (!list?.length) return
    // Newer servers identify the exact queue item that started. The text
    // fallback keeps rolling upgrades working, while removing only one match
    // preserves a later duplicate prompt in the queue.
    const idx = entryId
      ? list.findIndex(q => q.id === entryId)
      : list.findIndex(q => q.text.trim() === text.trim())
    if (idx === -1) return
    list.splice(idx, 1)
    replaceQueue(chatId, list)
  }

  function canReorderQueued(chatId: string, fromIndex: number, toIndex: number): boolean {
    const list = queuedFor(chatId)
    const from = list[fromIndex]
    const to = list[toIndex]
    return Math.abs(toIndex - fromIndex) === 1 && !!from && !!to && Boolean(from.waiting) === Boolean(to.waiting)
  }

  function reorderQueued(chatId: string, fromIndex: number, toIndex: number) {
    if (!canReorderQueued(chatId, fromIndex, toIndex)) return
    const list = queuedFor(chatId)
    const [moved] = list.splice(fromIndex, 1)
    list.splice(toIndex, 0, moved)
    queuedMessages.value[chatId] = [...list]
    const ws = sockets.value[chatId]
    if (ws?.readyState === WebSocket.OPEN && moved?.id) {
      // The engine reorders the parked and live lists separately. Null appends
      // to the moved entry’s own list, including at the parked/live boundary.
      const beforeId = list.slice(toIndex + 1).find(q => Boolean(q.waiting) === Boolean(moved.waiting))?.id ?? null
      ws.send(JSON.stringify({ type: 'queue_reorder', entry_id: moved.id, before_id: beforeId }))
    }
  }

  /**
   * "Send now" on waiting entries: starts a turn from them when nothing runs,
   * or moves them into the live queue to run after the current reply. The
   * entries leave through `user_echo` or the next `queue_state`, so nothing
   * is changed optimistically.
   */
  function sendQueuedNow(chatId: string, entryIds: string[], interrupt = false): void {
    const wanted = new Set(entryIds)
    const chosen = (queuedMessages.value[chatId] || []).filter(q => wanted.has(q.id))
    if (!chosen.length || (interrupt && chosen.length !== 1) || chosen.some(q => q.settling)) return
    const ids = chosen.map(q => q.id)
    connectWs(chatId)
    const ws = sockets.value[chatId]
    if (ws?.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify({
          type: 'queue_send_now',
          entry_ids: ids,
          ...(interrupt ? { interrupt: true } : {}),
        }))
        return
      } catch {
        // The socket closed between the state check and the write.
      }
    }
    reportQueueError(chatId, 'The chat is reconnecting. Retry once connected.', ids)
  }

  function queueErrorFor(chatId: string) {
    return toasts.value.find(t => t.chat_id === chatId && t.queueEntryIds)
  }

  function reportQueueError(chatId: string, message: string, entryIds?: string[]) {
    // A second click can be refused after the first has already succeeded.
    // Generic failures (e.g. an oversized batch) apply to the current queue.
    const queueEntryIds = queuedFor(chatId).map(q => q.id).filter(id => !entryIds || entryIds.includes(id))
    if (!queueEntryIds.length) return
    const existing = queueErrorFor(chatId)
    if (existing) {
      existing.queueEntryIds = queueEntryIds
      existing.body = existing.errorText = message
      return
    }
    pushToast({
      chat_id: chatId, queueEntryIds, title: 'Queued messages not sent', body: message,
      variant: 'error', errorText: message, noFix: true,
    })
  }

  function replaceQueue(chatId: string, entries: QueuedMessage[]) {
    if (entries.length) queuedMessages.value[chatId] = entries
    else delete queuedMessages.value[chatId]
    const error = queueErrorFor(chatId)
    if (error && !entries.some(q => error.queueEntryIds?.includes(q.id))) dismissToast(error.id)
  }

  function clearQueued(chatId: string) {
    replaceQueue(chatId, [])
  }

  function stopChat(chatId: string) {
    const ws = sockets.value[chatId]
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'stop' }))
      return
    }
    // The socket can be mid-reconnect (liveness watchdog, a network blip)
    // right when the user clicks Stop, silently dropping the WS message with
    // no way to retry from here. Fall back to the HTTP route so Stop always
    // reaches the server even while the socket is unusable.
    void api.post(`/api/chats/${chatId}/stop`, {})
  }

  // Compact requests in flight, per chat. The Compact button reads this while
  // the POST is out; once the server's stream starts, its own status events
  // and streaming state take over.
  const compactRequests = ref<Record<string, boolean>>({})

  // Live compaction per chat, from the stream's status events, so an automatic
  // compaction also shows on the Compact button.
  const compactState = ref<Record<string, { running: boolean }>>({})
  // The newest context occupancy the stream reported per chat. A compaction
  // turn leaves no reply to carry its usage, so the meter reads it from here.
  const contextReports = ref<Record<string, LiveContextReport>>({})
  // A turn that ends mid-compaction (stop, error) must not leave the button stuck.
  function settleCompactState(chatId: string) {
    const cs = compactState.value[chatId]
    if (cs?.running) compactState.value[chatId] = { ...cs, running: false }
  }

  // Compact a chat's provider session to shrink its context window. The server
  // runs it as a stream, so progress arrives on the chat socket like a turn.
  async function compactChat(chatId: string) {
    if (compactRequests.value[chatId]) return
    compactRequests.value[chatId] = true
    try {
      await api.post(`/api/chats/${chatId}/compact`, {})
      reattachActiveChatSocket(chatId)
    } catch (e) {
      pushErrorToast('Could not compact chat', errorMessage(e))
    } finally {
      delete compactRequests.value[chatId]
    }
  }

  function armPermissionSubmissionTimer(
    chatId: string,
    requestId: string,
    sessionId: string,
  ) {
    armResponseTimer(
      permissionSubmissionTimers,
      chatId,
      requestId,
      sessionId,
      () => {
        const current = permissionSubmissions.value[chatId]
        if (
          !current
          || current.requestId !== requestId
          || (sessionId && current.sessionId !== sessionId)
          || !current.pending
        ) return
        queuedPermissionResponses.set(
          responseKey(chatId, requestId, current.sessionId),
          {
            requestId: current.requestId,
            sessionId: current.sessionId,
            approved: current.approved,
            reason: current.reason,
          },
        )
        permissionSubmissions.value[chatId] = {
          ...current,
          pending: false,
          queued: true,
          error: 'No acknowledgement arrived; try again.',
        }
      },
    )
  }

  function queuePermissionResponse(chatId: string, response: PermissionResponse) {
    queuedPermissionResponses.set(
      responseKey(chatId, response.requestId, response.sessionId),
      response,
    )
    const current = permissionSubmissions.value[chatId]
    if (
      !current
      || (
        current.requestId === response.requestId
        && (!response.sessionId
          || !current.sessionId
          || current.sessionId === response.sessionId)
      )
    ) {
      permissionSubmissions.value[chatId] = {
        ...response,
        pending: true,
        queued: true,
        error: '',
        retryable: true,
      }
    }
    armPermissionSubmissionTimer(
      chatId,
      response.requestId,
      response.sessionId,
    )
  }

  function sendPermissionResponse(chatId: string, response: PermissionResponse) {
    const ws = sockets.value[chatId]
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      queuePermissionResponse(chatId, response)
      return false
    }
    try {
      const payload: Record<string, unknown> = {
        type: 'permission_response',
        request_id: response.requestId,
        approved: response.approved,
        reason: response.reason,
      }
      if (response.sessionId) payload.session_id = response.sessionId
      ws.send(JSON.stringify(payload))
      queuedPermissionResponses.delete(
        responseKey(chatId, response.requestId, response.sessionId),
      )
      const current = permissionSubmissions.value[chatId]
      if (
        !current
        || (
          current.requestId === response.requestId
          && (!response.sessionId
            || !current.sessionId
            || current.sessionId === response.sessionId)
        )
      ) {
        permissionSubmissions.value[chatId] = {
          ...response,
          pending: true,
          queued: false,
          error: '',
          retryable: true,
        }
      }
      armPermissionSubmissionTimer(
        chatId,
        response.requestId,
        response.sessionId,
      )
      return true
    } catch {
      queuePermissionResponse(chatId, response)
      return false
    }
  }

  function respondPermission(
    chatId: string,
    requestId: string,
    approved: boolean,
    reason = '',
    sessionId = '',
  ) {
    const request = pendingPermissions.value[chatId]?.find(permission => (
      permission.request_id === requestId
      && (!sessionId || !permission.session_id || permission.session_id === sessionId)
    ))
    if (!request) return false
    const current = permissionSubmissions.value[chatId]
    if (
      current?.requestId === requestId
      && (!sessionId || !current.sessionId || current.sessionId === sessionId)
      && current.pending
    ) return true
    return sendPermissionResponse(chatId, {
      requestId,
      sessionId: request.session_id || '',
      approved,
      reason,
    })
  }

  function queueQuestionResponse(chatId: string, response: QuestionResponse) {
    queuedQuestionResponses.set(
      responseKey(chatId, response.requestId, response.sessionId),
      response,
    )
    const current = questionSubmissions.value[chatId]
    if (
      !current
      || (
        current.requestId === response.requestId
        && (!response.sessionId
          || !current.sessionId
          || current.sessionId === response.sessionId)
      )
    ) {
      questionSubmissions.value[chatId] = {
        ...response,
        pending: true,
        queued: true,
        error: '',
        retryable: true,
      }
    }
    armQuestionSubmissionTimer(
      chatId,
      response.requestId,
      response.sessionId,
    )
  }

  function sendQuestionResponse(chatId: string, response: QuestionResponse) {
    const ws = sockets.value[chatId]
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      queueQuestionResponse(chatId, response)
      return false
    }
    try {
      const payload: Record<string, unknown> = {
        type: 'question_response',
        request_id: response.requestId,
        action: response.action,
        answers: response.action === 'cancel' ? {} : response.answers,
      }
      if (response.sessionId) payload.session_id = response.sessionId
      ws.send(JSON.stringify(payload))
      queuedQuestionResponses.delete(
        responseKey(chatId, response.requestId, response.sessionId),
      )
      const current = questionSubmissions.value[chatId]
      if (
        !current
        || (
          current.requestId === response.requestId
          && (!response.sessionId
            || !current.sessionId
            || current.sessionId === response.sessionId)
        )
      ) {
        questionSubmissions.value[chatId] = {
          ...response,
          answers: response.action === 'cancel' ? {} : response.answers,
          pending: true,
          queued: false,
          error: '',
          retryable: true,
        }
      }
      armQuestionSubmissionTimer(
        chatId,
        response.requestId,
        response.sessionId,
      )
      return true
    } catch {
      queueQuestionResponse(chatId, response)
      return false
    }
  }

  function flushQueuedResponses(chatId: string) {
    const prefix = `${chatId}\u0000`
    const questions = [...queuedQuestionResponses.entries()]
      .filter(([key]) => key.startsWith(prefix))
    for (const [key, response] of questions) {
      queuedQuestionResponses.delete(key)
      sendQuestionResponse(chatId, response)
    }
    const permissions = [...queuedPermissionResponses.entries()]
      .filter(([key]) => key.startsWith(prefix))
    for (const [key, response] of permissions) {
      queuedPermissionResponses.delete(key)
      sendPermissionResponse(chatId, response)
    }
  }

  function respondQuestion(
    chatId: string,
    requestId: string,
    answers: Record<string, string[]>,
    action: 'reply' | 'cancel' = 'reply',
    sessionId = '',
  ) {
    const question = activeQuestions.value[chatId]?.find(candidate => (
      candidate.requestId === requestId
      && (!sessionId || !candidate.sessionId || candidate.sessionId === sessionId)
    ))
    if (!question) return false
    const current = questionSubmissions.value[chatId]
    if (
      current?.requestId === requestId
      && (!sessionId || !current.sessionId || current.sessionId === sessionId)
      && current.pending
    ) return true
    return sendQuestionResponse(chatId, {
      requestId,
      sessionId: question.sessionId || '',
      action,
      answers,
    })
  }

  function respondCapability(
    chatId: string,
    requestId: string,
    action: 'switch' | 'picker' | 'cancel',
    modelId = '',
  ) {
    // Pop the card optimistically so rapid taps don't double-send. The
    // server resolves its pending future on timeout/disconnect regardless.
    const list = activeCapabilityQuestions.value[chatId]
    if (list) {
      const next = list.filter(q => q.request_id !== requestId)
      if (next.length) {
        activeCapabilityQuestions.value[chatId] = next
      } else {
        delete activeCapabilityQuestions.value[chatId]
      }
    }
    const ws = sockets.value[chatId]
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({
        type: 'capability_response',
        request_id: requestId,
        action,
        model_id: modelId,
      }))
    }
  }

  // ── Images ──────────────────────────────────────────────────────────

  /** Stage uploaded images on the chat. A HEIC photo the engine could not
   *  convert comes back as a file: it is staged as one, and the user told.
   *  An image the engine refused is not staged, and the user is told which
   *  one and why, so nothing goes out without it unnoticed. */
  async function uploadImages(chatId: string, files: File[], onProgress?: UploadProgressHandler): Promise<ImageUploadResult> {
    const result = await postImages(chatId, files, onProgress)
    addPendingImageRefs(chatId, result.refs)
    if (result.files.length) addPendingFiles(chatId, result.files)
    for (const notice of result.notices) pushUploadNotice(notice)
    return result
  }

  /** Upload images for a comment, which takes image refs only: a HEIC photo
   *  the engine could not convert is not attached there, and the user is told. */
  async function uploadImageRefs(chatId: string, files: File[], onProgress?: UploadProgressHandler): Promise<string[]> {
    const result = await postImages(chatId, files, onProgress)
    for (const notice of result.notices) {
      pushToast({
        chat_id: '',
        title: `${notice.filename} not attached`,
        body: 'Comments take images only, and this photo could not be converted to one. Attach it to the message instead.',
      })
    }
    return result.refs
  }

  async function postImages(
    chatId: string,
    files: File[],
    onProgress?: UploadProgressHandler,
    reportFailures = true,
  ): Promise<ImageUploadResult> {
    const form = new FormData()
    for (const f of files) form.append(f.name, f)
    const { status, body } = await postFormWithProgress(`/api/chats/${chatId}/images`, form, onProgress)
    // The status lets a caller tell a 401 (sign-in) or 404 (chat gone) apart:
    // XHR uploads never pass through api.ts's 401 handler.
    if (status < 200 || status >= 300) throw Object.assign(new Error('Image upload failed'), { status })
    const result = parseImageUploadResults(body)
    // A refused image is an input limit (size, format), not an engine fault:
    // a fix chat could only restate it, so the toast offers none.
    if (reportFailures) {
      for (const failure of result.failures) {
        pushErrorToast(`Could not attach ${failure.filename}`, failure.error, { noFix: true })
      }
    }
    return result
  }

  /** Upload images into a chat without staging them: no addPendingImageRefs,
   *  addPendingFiles, failure toasts or notice toasts. The caller owns the
   *  result (the quick entry page, which must not write shared annotation keys). */
  async function uploadImagesUnstaged(chatId: string, files: File[], onProgress?: UploadProgressHandler): Promise<ImageUploadResult> {
    return postImages(chatId, files, onProgress, false)
  }

  /** Deliver a chat's first message over HTTP so the caller knows the engine
   *  accepted it. Lays out `text.trim()` and `composeAttachmentBlock(files)` as
   *  prepareMessage does (prompt, blank line, attachment block). Never reads or
   *  writes annotation state or localStorage. Throws before posting when the
   *  text is blank; throws the ApiError on refusal. */
  async function submitPrompt(
    chatId: string,
    text: string,
    attachments: { imageRefs?: string[]; files?: AttachedFile[] } = {},
  ): Promise<void> {
    const typed = text.trim()
    if (!typed) throw new Error('Type a message to send.')
    const block = composeAttachmentBlock(attachments.files ?? [])
    const prompt = block ? `${typed}\n\n${block}` : typed
    const images = attachments.imageRefs?.length ? attachments.imageRefs : undefined
    await api.post<{ ok: boolean }>(`/api/chats/${encodeURIComponent(chatId)}/prompt`, images ? { prompt, images } : { prompt })
  }

  /** Best-effort DELETE /api/chats/{id}?only_if_empty=1. Never throws, never
   *  touches localStorage (unlike deleteChat, whose clearChatDraft rewrites
   *  ciao-chat-drafts); drops the chat from `chats` only when the server deleted it. */
  async function discardEmptyChat(chatId: string): Promise<void> {
    try {
      const r = await api.del<{ deleted?: boolean }>(`/api/chats/${encodeURIComponent(chatId)}?only_if_empty=1`)
      if (r?.deleted) chats.value = chats.value.filter(c => c.chat_id !== chatId)
    } catch { /* best effort */ }
  }

  function pushUploadNotice(notice: UploadNotice): InAppToast {
    return pushToast({ chat_id: '', title: `${notice.filename} attached as a file`, body: notice.message })
  }

  // ── Event handling ──────────────────────────────────────────────────

  /** Currently accumulated timeline entries for the active turn (tools + intermediate text). */
  const currentTimeline = computed<StreamEntry[]>(() => timelineFor(activeChatId.value || ''))
  const currentDeniedToolUseIds = computed<string[]>(() => deniedToolUseIdsFor(activeChatId.value || ''))
  /** Live token totals for the active turn, or null when none reported yet. */
  const currentLiveUsage = computed<{ input: number; output: number } | null>(
    () => liveUsage.value[activeChatId.value || ''] || null
  )
  /** Epoch millis when the active turn started streaming, or 0 if unknown. */
  const currentStreamStartedAt = computed<number>(() => streamStartedAtFor(activeChatId.value || ''))
  /** Legacy: flat list of just the tool lines (for callers that only care about tool activity). */
  const currentActivity = computed(() => {
    const lines: string[] = []
    for (const e of currentTimeline.value) {
      if (e.kind === 'tool') lines.push(...e.content.split('\n'))
    }
    return lines
  })

  function _commitStreamingTextToTimeline(chatId: string) {
    const text = (streamingText.value[chatId] || '').trim()
    const phase = streamingTextPhase.value[chatId]
    if (!text) {
      delete streamingTextPhase.value[chatId]
      return
    }
    if (!streamingTimeline.value[chatId]) streamingTimeline.value[chatId] = []
    streamingTimeline.value[chatId].push({ kind: 'text', content: text, phase })
    streamingText.value[chatId] = ''
    delete streamingTextPhase.value[chatId]
  }

  function _commitStreamingThinkingToTimeline(chatId: string) {
    const text = (streamingThinking.value[chatId] || '').trim()
    if (!text) return
    if (!streamingTimeline.value[chatId]) streamingTimeline.value[chatId] = []
    streamingTimeline.value[chatId].push({ kind: 'thinking', content: text })
    streamingThinking.value[chatId] = ''
  }

  // The open card of a subagent call in this turn's timeline, if there is one.
  // The card of a subagent call: in this turn's timeline, else in an earlier turn's row. A
  // background subagent outlives the turn that launched it, so its later steps and its end
  // arrive in a later stream and still belong to that row's card.
  function _findSubagentCard(chatId: string, toolUseId: string): SubagentCard | undefined {
    for (const entry of streamingTimeline.value[chatId] || []) {
      if (entry.kind === 'subagent' && entry.card.tool_use_id === toolUseId) return entry.card
    }
    const rows = messages.value[chatId] || []
    for (let index = rows.length - 1; index >= 0; index--) {
      if (rows[index].subagent?.tool_use_id === toolUseId) return rows[index].subagent
    }
    return undefined
  }

  // The open card of a shell call in this turn's timeline, if there is one.
  function _findShellCard(chatId: string, toolUseId: string): ShellCard | undefined {
    for (const entry of streamingTimeline.value[chatId] || []) {
      if (entry.kind === 'shell' && entry.card.tool_use_id === toolUseId) return entry.card
    }
    return undefined
  }

  function _pushToolLine(chatId: string, line: string, toolUseId?: string, workflowId?: string) {
    if (!streamingTimeline.value[chatId]) streamingTimeline.value[chatId] = []
    const arr = streamingTimeline.value[chatId]
    const last = arr[arr.length - 1]
    // One slot per *rendered* line. The template renders `activityLines(content)`,
    // which trims and drops blanks, so normalise the same way here — a raw
    // split('\n') desyncs the moment a tool input carries a newline (#1416).
    const added = activityLines(line)
    if (!added.length) return
    if (last && last.kind === 'tool' && last.workflow_tool_use_id === workflowId && last.tool_use_ids && last.failed) {
      const owned = activityLines(last.content)
      const ids = last.tool_use_ids
      const flags = last.failed
      const lastOwned = owned[owned.length - 1]
      const lastId = ids[ids.length - 1]
      const toolName = added[0].split(' ')[1]
      // A provider can re-announce one call with a fuller summary, reusing its
      // tool_use_id: replace that call's lines instead of stacking a duplicate.
      // Frames without an id keep the old heuristic (same tool name, longer
      // line replaces) — the permission line is built that way.
      const sameCall = toolUseId !== undefined && lastId === toolUseId
      const grew = toolUseId === undefined
        && lastOwned !== undefined
        && lastOwned.split(' ')[1] === toolName
        && line.trim().length > lastOwned.length
      if (sameCall || grew) {
        let start = ids.length
        if (sameCall) {
          // Drop the whole trailing run owned by this call, not just one line.
          while (start > 0 && ids[start - 1] === toolUseId) start--
        } else {
          start = Math.max(0, start - 1)
        }
        last.content = owned.slice(0, start).concat(added).join('\n')
        last.tool_use_ids = ids.slice(0, start).concat(added.map(() => toolUseId))
        last.failed = flags.slice(0, start).concat(added.map(() => false))
        return
      }
      // A repeated id-less frame — the permission line re-announcing the same
      // request — is the same line, not a new one (the pre-#1416 behaviour).
      // Id-bearing calls are never deduped this way: two identical calls are two
      // calls (#1416 review round 2), and an id-bearing call is never swallowed
      // by an identical id-less line above it (round 3).
      if (toolUseId === undefined && lastId === undefined && added.join('\n') === lastOwned) return
      last.content = last.content + '\n' + added.join('\n')
      last.tool_use_ids = ids.concat(added.map(() => toolUseId))
      last.failed = flags.concat(added.map(() => false))
      return
    }
    arr.push({
      kind: 'tool',
      content: added.join('\n'),
      ...(workflowId && { workflow_tool_use_id: workflowId }),
      tool_use_ids: added.map(() => toolUseId),
      failed: added.map(() => false),
    })
  }

  function _pushStatusLine(chatId: string, text: string) {
    // Compaction (and similar) status ticks arrive repeatedly while a turn
    // works — fold them into one live line in the trace instead of stacking
    // a new bubble per tick.
    if (!streamingTimeline.value[chatId]) streamingTimeline.value[chatId] = []
    const arr = streamingTimeline.value[chatId]
    const last = arr[arr.length - 1]
    if (last && last.kind === 'status') {
      last.content = text
    } else {
      arr.push({ kind: 'status', content: text })
    }
  }

  function _pushFileCard(
    chatId: string,
    payload: { file_path: string; action: string; tool: string; tool_use_id?: string },
  ) {
    // Ignore shell false positives ("There") that are not real paths.
    if (!isPlausibleFilePath(payload.file_path)) return
    if (!streamingTimeline.value[chatId]) streamingTimeline.value[chatId] = []
    streamingTimeline.value[chatId].push({
      kind: 'filecard',
      content: payload.file_path,
      file_path: payload.file_path,
      action: payload.action,
      tool: payload.tool,
      tool_use_id: payload.tool_use_id,
    })
  }

  // The `file_surface` MCP tool is the engine's durable surface-intent writer:
  // it records the pin server-side, and the browser learns about it through the
  // `chat_pin_changed` event / snapshot, never by re-deriving a pin from replayed
  // `tool_use` touches. Ordinary Write/Edit touches still get an inline card
  // (`_pushFileCard`), but no client-side pin mutation or auto-open remains here.

  function _flushTimeline(chatId: string): StreamEntry[] {
    const entries = streamingTimeline.value[chatId] || []
    streamingTimeline.value[chatId] = []
    delete deniedToolUseIds.value[chatId]
    delete liveSubagentActivity.value[chatId]
    return entries
  }

  function lastWorkflowRow(rows: (StreamEntry | ChatMessage)[], workflowId: string): number {
    for (let index = rows.length - 1; index >= 0; index--) {
      const row = rows[index]
      if ('workflow_tool_use_id' in row && row.workflow_tool_use_id === workflowId) return index
    }
    return -1
  }

  function handleEvent(chatId: string, event: WsEvent) {
    const msgs = messages.value[chatId] || []

    // A Workflow can launch its next batch after the answer, even while a
    // different turn streams. Attach it to its owner before touching the
    // foreground spinner, partial answer or timeline.
    if (event.type === 'tool_result' && event.workflow_tool_use_id && event.tool_use_id) {
      const card = _findSubagentCard(chatId, event.tool_use_id)
      if (card) settleSubagentCard(card, event)
      return
    }
    if (event.type === 'tool_use' && event.workflow_tool_use_id && event.tool_use_id && isSubagentCallName(event.tool_name)) {
      const known = _findSubagentCard(chatId, event.tool_use_id)
      if (known) {
        rememberSubagentCall(known, event.tool_input || '')
        return
      }
      const workflowId = event.workflow_tool_use_id
      const card = newSubagentCard(event.tool_use_id, event.tool_input || '')
      const live = streamingTimeline.value[chatId] || []
      const last = lastWorkflowRow(live, workflowId)
      if (last >= 0) {
        live.splice(last + 1, 0, { kind: 'subagent', card, started_at: Date.now(), workflow_tool_use_id: workflowId })
        return
      }
      const owner = lastWorkflowRow(msgs, workflowId)
      if (owner >= 0) {
        msgs.splice(owner + 1, 0, {
          role: 'system', tool_name: '_subagent', subagent: card, content: subagentTitle(card),
          timestamp: msgs[owner].timestamp, workflow_tool_use_id: workflowId,
        })
      }
      // A replay can arrive before the owning page of history is loaded.
      return
    }

    // Any event that implies an in-flight stream flips the flag, so a resumed
    // stream (WS reconnect with buffered-event replay from the server broker)
    // renders as "streaming" without the client having called sendMessage.
    // `user_echo` is included so a fresh subscribe that only has the echo
    // buffered (turn just started, no deltas yet) still shows the indicator.
    // `model_changed` is intentionally omitted: it is emitted after a
    // successful capability fallback's terminal `result`, so including it
    // here would flip streaming back on after the turn already ended.
    // `status: stopped` is excluded too: it is the Stop request's ack, sent
    // after the turn's terminal `result`, so counting it would put the
    // spinner back on a finished turn until history reconciliation gave up.
    const streamingEventTypes = new Set(['text_delta', 'tool_use', 'thinking', 'status', 'user_echo', 'wake_notice', 'token_usage'])
    const impliesStreaming = streamingEventTypes.has(event.type)
      // A background child can keep reporting after the foreground answer.
      && !('parent_tool_use_id' in event && event.parent_tool_use_id)
      && !(event.type === 'status' && event.message === 'stopped')
      // A duplicate echo repeats a send the engine already owns; it must not
      // put the spinner back on a finished turn.
      && !(event.type === 'user_echo' && event.duplicate)
    if (impliesStreaming) delete optimisticStreamOwner[chatId]
    if (impliesStreaming && !streaming.value[chatId]) {
      streaming.value[chatId] = true
      if (streamingText.value[chatId] === undefined) streamingText.value[chatId] = ''
      if (streamingThinking.value[chatId] === undefined) streamingThinking.value[chatId] = ''
    }
    // Anchor the live elapsed timer the first time we see this turn stream.
    // On a WS reconnect mid-turn we don't know the true start, so this is a
    // lower bound (timer resumes from now); the final duration on the result
    // bubble remains authoritative.
    if (impliesStreaming && !streamStartedAt.value[chatId]) {
      streamStartedAt.value[chatId] = Date.now()
      persistStreamStartedAt()
    }

    // Who spoke last in this turn: a subagent (its events carry the call they
    // nest under) or the main agent. A status line is neither.
    if (event.type === 'text_delta' || event.type === 'thinking' || event.type === 'tool_use' || event.type === 'tool_result') {
      if (event.parent_tool_use_id) liveSubagentActivity.value[chatId] = event.parent_tool_use_id
      else delete liveSubagentActivity.value[chatId]
    }

    switch (event.type) {
      case 'user_echo': {
        // Broker echoes the user prompt first, so a reconnecting client can
        // render the user turn without depending on /messages being ready.
        const trimmed = (event.text || '').trim()
        // Queued follow-ups are drained as individual turns. Remove only the
        // entry that just started so later messages remain visible/editable.
        const frame = settleFrame(chatId, event.send_id, event.entry_id)
        // The server received and started the send: drop the recovery copy.
        acknowledgeSend(chatId, event.send_id)
        if (!trimmed && !event.images?.length) break
        // A duplicate without a turn index acknowledges an entry still in
        // the server's queue. It hasn't started and owns no foreground state.
        if (event.duplicate && event.turn_index == null && event.send_id) break
        if (!event.duplicate) noteStreamStart(chatId)
        removeEchoedQueued(chatId, event.entry_id || frame?.entry_id || event.send_id, trimmed)
        if (event.duplicate) {
          // A resent queue frame was already accepted. Its acknowledgement
          // does not own the live transcript or the foreground stream.
          if (frame) break
          // The engine already owns this send id: the frame was a repeat of
          // a turn that ran. Nothing to render — the transcript already holds
          // the turn — but the client state has to settle: the send is
          // delivered, and no turn is streaming.
          // `streaming` is truthful here, so the last transcript user turn is the running one.
          const runningTurn = streaming.value[chatId]
            ? msgs.filter(m => m.role === 'user' && m.turn_index != null).at(-1)?.turn_index ?? null
            : null
          if (runningTurn != null && event.turn_index === runningTurn) {
            // A recovery resend of the turn that is still running: the echo is a
            // repeat, but this turn owns the live buffer. Only settle the send.
            break
          }
          clearStreamingState(chatId)
          void loadMessages(chatId, { background: true })
          break
        }
        const turnIndex = event.turn_index
        // Dedup by server-assigned turn_index when available. Covers the
        // mid-stream reload case: /messages hydrates user bubbles with their
        // turn_index, so the replayed user_echo for the same turn is a no-op
        // regardless of what else is in the tail.
        if (turnIndex != null) {
          const existingWithTurn = msgs.find(
            m => m.role === 'user' && m.turn_index === turnIndex,
          )
          if (existingWithTurn) {
            // Already rendered (either from loadMessages on reload or from a
            // previous receipt of the same echo). Don't push a duplicate, but
            // do reflect the implied streaming state.
            if (event.unattended) existingWithTurn.unattended = true
            if (event.origin) existingWithTurn.origin = event.origin
            if (!streaming.value[chatId]) streaming.value[chatId] = true
            break
          }
          // Look for an optimistic user message with matching content but no
          // assigned turn_index yet — reconcile it instead of pushing a
          // duplicate. A hydrated or already-echoed bubble always carries a
          // turn_index, so a user entry with turn_index == null is necessarily
          // an un-reconciled optimistic bubble we rendered at send time; that
          // invariant lets us scan the whole tail safely.
          //
          // Two shapes:
          //  - Fast path: the optimistic bubble is still the last thing in the
          //    tail (nothing streamed between send and echo). Upgrade it in
          //    place.
          //  - Stranded: the send was queued server-side behind a still-running
          //    turn, so that turn's assistant/activity blocks rendered before
          //    the echo arrived. The optimistic bubble now sits *above* those
          //    blocks. Drop the stale copy and fall through to push a fresh
          //    bubble at the tail, matching the server's turn order. The old
          //    "stop at the first assistant message" scan bailed here and left
          //    the bubble orphaned, rendering the turn twice.
          let upgraded = false
          let sawAssistant = false
          for (let i = msgs.length - 1; i >= 0; i--) {
            const m = msgs[i]
            if (m.role === 'user' && m.turn_index == null && m.content === trimmed) {
              // The send id names the exact bubble this echo belongs to. A
              // repeated text has several optimistic bubbles, and only one
              // of them is this send.
              const isThisSend = !event.send_id || m.send_id === event.send_id
              if (sawAssistant || !isThisSend) {
                if (sawAssistant) {
                  msgs.splice(i, 1)
                  break
                }
                continue
              }
              m.turn_index = turnIndex
              // The echo carries the send id the engine recorded for this
              // turn: stamp it on the bubble we own, so the server's copy of
              // the same turn is never mistaken for it.
              if (event.send_id) m.send_id = event.send_id
              if (event.unattended) m.unattended = true
              if (event.origin) m.origin = event.origin
              upgraded = true
              break
            }
            if (m.role === 'assistant') sawAssistant = true
          }
          if (upgraded) {
            if (!streaming.value[chatId]) streaming.value[chatId] = true
            break
          }
        } else {
          // Legacy path (older servers without turn_index): fall back to the
          // last-message content check.
          const last = msgs[msgs.length - 1]
          if (last && last.role === 'user' && last.content === trimmed) break
        }
        msgs.push({
          role: 'user',
          content: trimmed,
          timestamp: event.sent_at || new Date().toISOString(),
          images: event.images?.length ? event.images : undefined,
          turn_index: turnIndex,
          // Loop/schedule tick: marked so the bubble reads as self-driven
          // rather than something the user typed.
          unattended: event.unattended || undefined,
          origin: event.origin || undefined,
        })
        messages.value[chatId] = normalizeMessages([...msgs])
        // Flushed turn = we're streaming again. Make sure the flag reflects it.
        if (!streaming.value[chatId]) streaming.value[chatId] = true
        break
      }

      case 'wake_notice': {
        // The notice a provider's own continuation answers. History records it
        // as a system row with this origin and no turn index, so it is drawn as
        // that row: the post-result reconcile then pairs the two by content.
        const text = (event.text || '').trim()
        if (!text) break
        // A reconnect replays the stream's buffer: the row is already drawn when
        // the current turn (the rows after the last user bubble) holds it.
        let lastUser = -1
        for (let i = msgs.length - 1; i >= 0; i--) {
          if (msgs[i].role === 'user') { lastUser = i; break }
        }
        const drawn = msgs.slice(lastUser + 1).some(
          m => m.role === 'system' && m.origin === event.origin && m.content === text,
        )
        if (drawn) break
        msgs.push({ role: 'system', content: text, timestamp: '', origin: event.origin })
        messages.value[chatId] = normalizeMessages([...msgs])
        break
      }

      case 'queued': {
        // A send made while the chat looked idle drew an optimistic bubble
        // and a Thinking spinner. When the engine queues it instead (a turn
        // raced it, or background work holds the chat), the message is a
        // queue chip now: drop the bubble and the spinner it owns, or the
        // chat shows a send stuck on Thinking until a reload.
        let heldOptimistic = false
        if (event.send_id) {
          const before = (messages.value[chatId] || []).length
          dropOptimisticTurn(chatId, event.send_id)
          heldOptimistic = (messages.value[chatId] || []).length < before
        }
        const confirmed = settleFrame(chatId, event.send_id, event.id) || heldOptimistic
        if (event.send_id) acknowledgeSend(chatId, event.send_id)
        // Server confirms the message was buffered. If we already pushed it
        // locally for optimistic rendering (matching id), skip. Otherwise (e.g.
        // another client queued it), add it so chips stay consistent. Older
        // servers may omit id, so fall back to content matching.
        const trimmed = (event.text || '').trim()
        if (!trimmed && !event.images?.length) break
        if (!confirmed && queuedTextAlreadyRendered(messages.value[chatId] || [], trimmed)) break
        const list = (queuedMessages.value[chatId] ||= [])
        const entryId = event.id || null
        if (!entryId && list.some(q => q.text === trimmed)) break
        const entry = queueChip(event)
        const index = list.findIndex(q => q.id === entry.id)
        if (index === -1) list.push(entry)
        else list[index] = entry
        break
      }

      case 'queue_take_result': {
        if (!event.ok) {
          queueTakeFailures.value[chatId] = (queueTakeFailures.value[chatId] || 0) + 1
          break
        }
        removeQueuedById(chatId, event.entry_id)
        const takes = pendingQueueTakes.value[chatId] || []
        if (!takes.some(t => t.entry_id === event.entry_id)) {
          pendingQueueTakes.value[chatId] = [...takes, { entry_id: event.entry_id, text: event.text, images: event.images }]
        }
        break
      }

      case 'queue_send_error': {
        reportQueueError(chatId, event.message, event.entry_ids)
        break
      }

      case 'queue_state': {
        // Authoritative queue order from the backend (e.g. after a reorder/edit
        // from another client, or on reconnect). Rebuild local chips to match.
        const incoming = event.queue || []
        for (const entry of incoming) settleFrame(chatId, undefined, entry.id)
        replaceQueue(chatId, incoming.map(queueChip))
        break
      }

      case 'prompt_cancelled': {
        // The turn never started: drop its optimistic bubble and any partial.
        // The prompt returns as a waiting chip through queue_state.
        const kept = msgs.filter(m => !(m.role === 'user' && m.turn_index === event.turn_index))
        if (kept.length !== msgs.length) {
          messages.value[chatId] = normalizeMessages(kept)
          persistMessages()
        }
        streamingText.value[chatId] = ''
        streamingThinking.value[chatId] = ''
        streamingTimeline.value[chatId] = []
        delete streamingTextPhase.value[chatId]
        break
      }

      case 'text_delta':
        // A subagent's words stay out of the parent's reply, as the history
        // renderer keeps them out: a reload must not show what the live view did not.
        if (event.parent_tool_use_id) break
        // Visible text starts: any pending thinking block has ended, lock it
        // into the timeline so the Reasoning bubble renders it after the turn.
        _commitStreamingThinkingToTimeline(chatId)
        // Some providers start a new agent-message item when moving from progress
        // commentary to the terminal answer. Preserve that boundary instead
        // of concatenating both items into the final response buffer.
        if (
          event.phase
          && streamingText.value[chatId]
          && streamingTextPhase.value[chatId] !== event.phase
        ) {
          _commitStreamingTextToTimeline(chatId)
        }
        if (event.phase) streamingTextPhase.value[chatId] = event.phase
        streamingText.value[chatId] = (streamingText.value[chatId] || '') + event.text
        break

      case 'tool_use': {
        // AskUserQuestion is rendered as an interactive picker above the
        // composer, not as a trace line. The headless CLI auto-cancels the
        // call with empty answers; the user's next message implicitly
        // resolves the question. Parse the questions JSON the backend stuffs
        // into tool_input and stash it for the picker. Falls through to the
        // generic path on parse failure so the call still shows up in the
        // trace as a regular tool entry.
        if (event.tool_name === 'AskUserQuestion' && event.tool_input) {
          const qs = parseQuestions(
            event.tool_input,
            event.request_id || '',
            event.session_id || '',
          )
          if (qs.length) {
            const signature = questionsSignature(qs)
            const currentQuestions = activeQuestions.value[chatId]
            const sameRequest = Boolean(
              event.request_id
              && currentQuestions?.some(
                question => question.requestId === event.request_id
                && (!event.session_id || !question.sessionId || question.sessionId === event.session_id),
              ),
            )
            const sameLegacyQuestion = !event.request_id
              && questionsSignature(currentQuestions) === signature
            // Broker replay is common after reconnect. Replacing the array for
            // the same request makes the component watcher erase in-progress
            // answers and can cancel the retry state while its frame is queued.
            if (
              sameRequest
              || sameLegacyQuestion
              || resolvedQuestions.value[chatId]?.has(signature)
            ) break

            delete resolvedQuestions.value[chatId]
            const submission = questionSubmissions.value[chatId]
            if (!submission?.pending) delete questionSubmissions.value[chatId]
            activeQuestions.value[chatId] = qs
            // Mirror the engine's persisted `pending_question` on the local
            // chat. The question pause ends the turn and reloads history, and
            // `rebuildPendingQuestion` would otherwise read the pre-question
            // snapshot, dismiss this picker and mark it resolved.
            const askingChat = chats.value.find(c => c.chat_id === chatId)
            if (askingChat) {
              askingChat.pending_question = mirroredPendingQuestion(
                event.tool_input,
                event.request_id || '',
                event.session_id || '',
              )
              liveQuestionClock[chatId] = nextChatReadClock()
            }
            // Nudge the user when the tab is backgrounded so they don't
            // miss a question that the model needs answered. A memory pass is
            // housekeeping: its question stays on the chat and the Home
            // memory-insight row, never in a toast.
            if (
              !chatIsMemoryPass(chatId)
              && typeof document !== 'undefined' && document.visibilityState !== 'visible'
            ) {
              const first = qs[0]
              pushToast({
                chat_id: chatId,
                title: 'ciaobot has a question',
                body: first?.question || first?.header || 'The model needs your input',
              })
            }
            break
          }
        }

        // Only a foreground tool ends a block of the parent's reply. A
        // nested tool can arrive in the middle of a word or Markdown link.
        if (!event.parent_tool_use_id) {
          _commitStreamingThinkingToTimeline(chatId)
          _commitStreamingTextToTimeline(chatId)
        }

        // A subagent call is one card keyed by its tool_use_id. The events it
        // launches (parent_tool_use_id set) nest under that card, not the trace.
        if (event.tool_use_id && !event.parent_tool_use_id && isSubagentCallName(event.tool_name)) {
          const known = _findSubagentCard(chatId, event.tool_use_id)
          if (known) {
            rememberSubagentCall(known, event.tool_input || '')
          } else {
            if (!streamingTimeline.value[chatId]) streamingTimeline.value[chatId] = []
            streamingTimeline.value[chatId].push({
              kind: 'subagent',
              card: newSubagentCard(event.tool_use_id, event.tool_input || ''),
              started_at: Date.now(),
            })
          }
          break
        }
        // Workflow input is executable script. Its child Agent calls carry
        // the display labels; the wrapper gets only its name in the trace.
        const workflow = event.tool_name.toLowerCase() === 'workflow'
        const detail = workflow ? '' : event.tool_input
        const line = `${toolIcon(event.tool_name)} ${event.tool_name}${detail ? ` ${detail}` : ''}`
        const parentCard = event.parent_tool_use_id
          ? _findSubagentCard(chatId, event.parent_tool_use_id)
          : undefined
        if (parentCard) {
          const touches = event.file_touches?.length
            ? event.file_touches
            : (event.file_touch?.file_path ? [event.file_touch] : [])
          const files = touches.filter(touch => touch?.file_path)
          if (files.length) {
            for (const touch of files) {
              addSubagentStep(parentCard, {
                kind: 'file',
                file_path: touch.file_path,
                action: touch.action || 'touched',
                tool: event.tool_name,
                tool_use_id: event.tool_use_id,
              })
            }
          } else {
            addSubagentStep(parentCard, {
              kind: 'activity',
              line,
              tool_use_id: event.tool_use_id,
            })
          }
          break
        }

        // A shell call is one card keyed by its tool_use_id: its command and background flag now,
        // its state and output tail on the result. Its file cards (below) still show.
        if (event.shell && event.tool_use_id && !event.parent_tool_use_id) {
          const known = _findShellCard(chatId, event.tool_use_id)
          if (known) {
            rememberShellCall(known, event.tool_input || '', event.shell_background === true)
          } else {
            if (!streamingTimeline.value[chatId]) streamingTimeline.value[chatId] = []
            streamingTimeline.value[chatId].push({
              kind: 'shell',
              card: newShellCard(event.tool_use_id, event.tool_input || '', event.shell_background === true),
              started_at: Date.now(),
            })
          }
        }

        // File-mutating tool calls (Write/Edit/MultiEdit/NotebookEdit/Bash
        // creates) get their own inline preview card. Backend tags these with
        // `file_touch` / `file_touches` in chat_broker.event_to_json. Subagent
        // file writes also get a card, with the dispatch label preserved in
        // the `tool` field for context.
        const touches = event.file_touches?.length
          ? event.file_touches
          : (event.file_touch?.file_path ? [event.file_touch] : [])
        if (touches.length) {
          for (const touch of touches) {
            if (!touch?.file_path) continue
            _pushFileCard(chatId, {
              file_path: touch.file_path,
              action: touch.action || 'touched',
              tool: event.tool_name,
              tool_use_id: event.tool_use_id,
            })
          }
          break
        }

        // The shell card carries a shell call, so it gets no activity line.
        if (event.shell && event.tool_use_id && !event.parent_tool_use_id) break

        // Tool calls that fire from inside a subagent arrive with
        // parent_tool_use_id set. They nest under the parent's dispatch row as
        // an indented turnstile line (`isSubagentLine` styles it).
        _pushToolLine(chatId, event.parent_tool_use_id ? `↳ ${line}` : line, event.tool_use_id,
          workflow ? event.tool_use_id : undefined)
        break
      }

      case 'tool_result': {
        // A saved schedule gets its own card after the call's trace line.
        const schedule = scheduleCardFromResult(event)
        if (schedule) {
          if (!streamingTimeline.value[chatId]) streamingTimeline.value[chatId] = []
          streamingTimeline.value[chatId].push({ kind: 'schedule', card: schedule })
        }
        // A subagent call's result settles its card: a launch acknowledgement
        // (background) leaves it running, a terminal child status or a plain
        // completion closes it. Child results (parent_tool_use_id) are steps.
        if (event.tool_use_id && !event.parent_tool_use_id) {
          const subagent = _findSubagentCard(chatId, event.tool_use_id)
          if (subagent) {
            settleSubagentCard(subagent, event)
            break
          }
        }
        // A shell call's result settles its card: a background launch leaves it running, a
        // foreground result sets its exit state and output tail.
        if (event.tool_use_id && !event.parent_tool_use_id) {
          const shell = _findShellCard(chatId, event.tool_use_id)
          if (shell) {
            settleShellCard(shell, event)
            break
          }
        }
        // A call's completion arrives as its own frame. Mark the line the call
        // already painted; never push a second one (#1416). A success needs no
        // mark, so only `is_error` does anything. Claude sends no such frame.
        if (!event.is_error || !event.tool_use_id) break
        const entries = streamingTimeline.value[chatId]
        if (!entries) break
        const wanted = event.tool_use_id
        for (const entry of entries) {
          if (entry.kind !== 'tool' || !entry.tool_use_ids || !entry.failed) continue
          const ids = entry.tool_use_ids
          const flags = entry.failed
          for (let at = 0; at < ids.length; at++) {
            if (ids[at] === wanted) flags[at] = true
          }
          if (ids.includes(wanted)) break
        }
        break
      }

      case 'tool_denied': {
        if (event.tool_use_id) {
          const denied = deniedToolUseIds.value[chatId] || []
          if (!denied.includes(event.tool_use_id)) deniedToolUseIds.value[chatId] = [...denied, event.tool_use_id]
        }
        // The call was refused, so it never ran. Drop the file card it already
        // painted: the chip is emitted on request, which made a denied Write
        // look like a created file. Its activity line stays, so the attempt is
        // still visible in the trace.
        const timeline = streamingTimeline.value[chatId]
        if (timeline?.length && event.tool_use_id) {
          streamingTimeline.value[chatId] = timeline.filter(
            e => !(e.kind === 'filecard' && e.tool_use_id === event.tool_use_id),
          )
        }
        break
      }

      case 'question_response_result': {
        const submission = questionSubmissions.value[chatId]
        const matches = submission?.requestId === event.request_id
          && (!event.session_id || !submission.sessionId || submission.sessionId === event.session_id)
        if (!matches || !submission) break
        const responseSession = event.session_id || submission.sessionId
        queuedQuestionResponses.delete(
          responseKey(chatId, event.request_id, responseSession),
        )
        clearQuestionSubmissionTimer(
          chatId,
          event.request_id,
          responseSession,
        )
        if (event.ok) {
          clearQuestion(chatId, event.request_id, responseSession)
          if (event.delivered_as_message) {
            // The engine started a turn carrying the answer; its user_echo brings the bubble.
            streaming.value[chatId] = true
          }
        } else {
          questionSubmissions.value[chatId] = {
            ...submission,
            pending: false,
            queued: false,
            error: event.error || 'OpenCode rejected the answer; retry the form.',
            retryable: event.retryable !== false,
          }
        }
        break
      }

      case 'question_resolved': {
        const question = activeQuestions.value[chatId]?.find(
          candidate => candidate.requestId === event.request_id
            && (!event.session_id || !candidate.sessionId || candidate.sessionId === event.session_id),
        )
        if (question) {
          clearQuestion(chatId, event.request_id, question.sessionId || '')
        }
        break
      }

      case 'thinking':
        // Thinking deltas fired from inside a Task subagent arrive with
        // parent_tool_use_id set. Subagent reasoning is not shown: accumulating
        // it into the parent's thinking buffer would leak it into the parent
        // turn's trace.
        if (event.parent_tool_use_id) break
        // Accumulate into the thinking buffer. Committed to the timeline
        // when the model switches to visible text or fires a tool_use
        // (those signal the end of this thinking block). For Anthropic
        // models thinking is usually short and the buffer flushes within
        // the same turn; for some models the
        // thinking block can be long and is the user's main view into
        // the model's actual reasoning, so dropping it would hurt.
        if (event.text) {
          streamingThinking.value[chatId] =
            (streamingThinking.value[chatId] || '') + event.text
        }
        break

      case 'status': {
        // Surface descriptive status notes (capability fallback "retrying
        // on …") as system messages. Ephemeral control tokens stay silent
        // so "thinking"/"stopped"/"requesting"/rate-limit markers do not
        // pollute history. Claude emits "requesting" while tools are pending;
        // those belong in the Activity trace via tool_use, not as chat lines.
        const message = (event.message || '').trim()
        if (message === 'stopped' && pendingTrace.value[chatId]) clearStreamingState(chatId)
        const ephemeral = new Set(['thinking', 'stopped', 'requesting', 'rate_limit', 'model_rerouted'])
        // Drop rate-limit telemetry — allowance pings, warnings, and rejected ticks alike.
        // They are usage status for Settings, not conversation. A hard "Rate limit exceeded"
        // still shows as an error. Shared predicate mirrors the backend (see rateLimit.ts).
        const isTelemetry = isRateLimitTelemetry(message)
        // Compaction ticks repeat several times per pass. Unlike the
        // rate-limit pings they're useful operator signal, so fold them into
        // the live Thinking/Working trace (one line, updated in place)
        // instead of dropping them or stacking a chat bubble per tick.
        const isCompacting = /compact/i.test(message)
        if (isCompactedStatus(message)) {
          compactState.value[chatId] = { running: false }
          // The figure before the compaction no longer holds; the turn's result brings the new one.
          contextReports.value[chatId] = { usage: null, at: stampAfter(messages.value[chatId] ?? []) }
        } else if (isCompacting) {
          compactState.value[chatId] = { running: true }
        }
        if (isCompacting) {
          _pushStatusLine(chatId, message)
        } else if (message && !ephemeral.has(message) && !message.startsWith('error:') && !isTelemetry) {
          msgs.push({
            role: 'system',
            content: message,
            timestamp: new Date().toISOString(),
          })
          messages.value[chatId] = normalizeMessages([...msgs])
          persistMessages()
        }
        break
      }

      case 'model_changed': {
        const chat = chats.value.find(c => c.chat_id === chatId)
        if (chat && event.model) {
          chat.model = event.model
        }
        break
      }

      case 'token_usage':
        // Cumulative, monotonic totals for the turn. Store the latest snapshot
        // so the live trace meta can show a running token count.
        liveUsage.value[chatId] = {
          input: event.input_tokens || 0,
          output: event.output_tokens || 0,
        }
        break

      case 'result': {
        delete pendingTrace.value[chatId]
        const compacting = compactState.value[chatId]?.running || timelineFor(chatId).some(e => e.kind === 'status')
        settleCompactState(chatId)
        // The broker replays its whole event buffer to every new subscriber,
        // so a reconnect receives the terminal `result` of a turn the history
        // reload already hydrated. Rendering it again appended a second
        // identical answer bubble — the "one reply, two bubbles" report. The
        // answer is already on screen: clear the live state and reconcile,
        // but materialize nothing.
        const replayed = hasRenderedFinalAnswer(messages.value[chatId] || [], event.text || '')
        if (replayed) {
          streaming.value[chatId] = false
          streamingText.value[chatId] = ''
          streamingThinking.value[chatId] = ''
          delete streamingTextPhase.value[chatId]
          delete liveUsage.value[chatId]
          delete streamStartedAt.value[chatId]
          persistStreamStartedAt()
          persistMessages()
          void reconcileAfterResult(chatId)
          break
        }
        // Final flush before the result event is materialized: lock any
        // trailing thinking/text deltas into the timeline so they render
        // in the correct order.
        _commitStreamingThinkingToTimeline(chatId)
        // A completed/interrupted turn may legitimately end after a
        // commentary item with no final answer. Keep that text in the trace;
        // never promote it into the response bubble via the defensive merge.
        //
        // The one exception is `fallback_final`: the provider already decided
        // this commentary IS the answer (a completed turn that emitted no
        // final_answer at all) and sent it as the result text. Committing it
        // to the trace too would render the same text twice, in Activity and
        // in the response bubble, so leave it for the result to carry.
        if (!event.fallback_final && streamingTextPhase.value[chatId] === 'commentary') {
          _commitStreamingTextToTimeline(chatId)
        }
        // Flush accumulated timeline preserving order: tool runs → _activity
        // system msgs, thinking → _thinking system msgs (rendered in the
        // Reasoning trace, never as the final answer), intermediate text →
        // assistant msgs. Matches how a reload from the server renders.
        const entries = _flushTimeline(chatId)
        // Defensive merge: the SDK's ResultEvent sometimes only captures the
        // first assistant text block in a tool loop, while post-tool text
        // deltas were already streamed into streamingText. Don't let a
        // partial event.text discard the rest.
        let text = (event.text || '').trim()
        const st = (streamingText.value[chatId] || '').trim()
        // Containment is checked whitespace-insensitively: the provider may
        // re-join the same streamed parts with different separators (opencode
        // joins text parts with a blank line, while the deltas were
        // concatenated raw), and that must not read as new content — it would
        // append both copies and render the answer twice.
        const squash = (s: string) => s.replace(/\s+/g, '')
        if (st && !squash(text).includes(squash(st))) {
          if (squash(st).includes(squash(text))) {
            text = st
          } else {
            text = text ? text + '\n\n' + st : st
          }
        }
        const now = new Date().toISOString()
        for (const entry of entries) {
          if (entry.kind === 'tool') {
            msgs.push({
              role: 'system',
              content: entry.content,
              timestamp: now,
              tool_name: '_activity',
              ...(entry.workflow_tool_use_id && { workflow_tool_use_id: entry.workflow_tool_use_id }),
            })
          } else if (entry.kind === 'filecard') {
            msgs.push({
              role: 'system',
              content: entry.file_path,
              timestamp: now,
              tool_name: '_filecard',
              file_path: entry.file_path,
              action: entry.action,
              tool: entry.tool,
            })
          } else if (entry.kind === 'thinking') {
            msgs.push({
              role: 'system',
              content: entry.content,
              timestamp: now,
              tool_name: '_thinking',
            })
          } else if (entry.kind === 'subagent') {
            // The card keeps its bounded steps; step_count stays the full count.
            msgs.push({
              role: 'system',
              content: subagentTitle(entry.card),
              timestamp: now,
              tool_name: '_subagent',
              ...(entry.workflow_tool_use_id && { workflow_tool_use_id: entry.workflow_tool_use_id }),
              subagent: { ...entry.card, steps: entry.card.steps.slice(0, SUBAGENT_STEP_LIMIT) },
            })
          } else if (entry.kind === 'shell') {
            msgs.push({
              role: 'system',
              content: shellTitle(entry.card),
              timestamp: now,
              tool_name: '_shell',
              shell: { ...entry.card },
            })
          } else if (entry.kind === 'schedule') {
            msgs.push({
              role: 'system',
              content: entry.card.title || 'Schedule',
              timestamp: now,
              tool_name: '_schedule',
              schedule: { ...entry.card },
            })
          } else if (entry.kind === 'status') {
            // Transient trace-only line (e.g. compaction ticks) — never
            // persisted as a chat message, live view only.
            continue
          } else {
            // Skip timeline text entries that are already represented in the
            // final merged text so the trace doesn't duplicate the answer bubble.
            const entryText = entry.content.trim()
            if (
              entry.phase !== 'commentary'
              && text
              && entryText
              && text.indexOf(entryText) >= 0
            ) continue
            msgs.push({
              role: 'assistant',
              content: entry.content,
              timestamp: now,
              // A background-progress wake is a note as a whole, as history draws it.
              ...(event.background_progress
                ? { phase: 'commentary' as const, background_progress: true }
                : { phase: entry.phase }),
            })
          }
        }
        if (event.session_id) {
          const chat = chats.value.find(c => c.chat_id === chatId)
          if (chat) chat.session_id = event.session_id
        }
        const finishedAt = event.completed_at || new Date().toISOString()
        // A compaction turn ends with no reply, so its usage would reach no message.
        if (event.usage?.context_pct) contextReports.value[chatId] = { usage: event.usage, at: finishedAt }
        if (event.background_progress && text.trim() && !event.is_error) {
          // A wake while the agent's background work still runs (a Monitor
          // event, one of several shells ending): a progress note for the
          // Activity trace, not a reply. No footer facts (the turn's own reply
          // keeps them) and no unread badge (nothing here needs the person).
          msgs.push({
            role: 'assistant',
            content: text.trim(),
            timestamp: finishedAt,
            phase: 'commentary',
            background_progress: true,
          })
        } else if (text.trim() || event.is_error) {
          msgs.push({
            role: 'assistant',
            content: text.trim(),
            timestamp: finishedAt,
            is_error: event.is_error,
            effective_model: event.effective_model,
            usage: event.usage,
            quota: event.quota,
            duration_ms: event.duration_ms,
            phase: 'final_answer',
          })
          const isActive = isViewedChat(chatId) &&
            (typeof document === 'undefined' || document.visibilityState === 'visible')
          // A turn the user stopped is not an answer. Its partial text still
          // renders so the transcript matches what they watched arrive, but
          // badging it would put an unread marker on the half sentence they
          // just cancelled -- on their other devices too, since every client
          // receives this frame.
          if (!isActive && !event.stopped) {
            unread.value[chatId] = 1
            persistUnread()
          }
        }
        if (event.warning) {
          msgs.push({
            role: 'system',
            content: event.warning,
            timestamp: finishedAt,
          })
        }
        messages.value[chatId] = normalizeMessages([...msgs])
        const last = messages.value[chatId].at(-1)
        const successful = !event.is_error && !event.stopped && !event.background_progress
        if (successful && text && last?.phase === 'final_answer') pendingFinal.value[chatId] = last
        // A result with no answer can beat the transcript write. Keep the
        // existing live trace until reconciliation swaps it for the answer
        // (or its bounded retry budget expires for a genuinely empty turn).
        const waiting = successful && !text && !compacting && isViewedChat(chatId)
          && streaming.value[chatId] && !isSettledHistoryRow(last)
        if (waiting) pendingTrace.value[chatId] = entries
        else streaming.value[chatId] = false
        streamingText.value[chatId] = ''
        streamingThinking.value[chatId] = ''
        delete streamingTextPhase.value[chatId]
        delete liveUsage.value[chatId]
        if (!waiting) delete streamStartedAt.value[chatId]
        persistStreamStartedAt()
        // A terminal SSE frame is not proof that an OpenCode permission was
        // delivered. Keep the card until its response result or authoritative
        // resolution event arrives.
        persistMessages()
        // Reconcile with the authoritative SDK session. Handles the reconnect
        // case where /messages already had this turn (dedups) and the race
        // where the SDK session file lags the result event (retries until the
        // final bubble is visible).
        void reconcileAfterResult(chatId)
        break
      }

      case 'chat_retry': {
        const chat = chats.value.find(c => c.chat_id === chatId)
        if (chat) {
          chat.retry = event.status ? {
            status: event.status,
            next_at: event.next_at || '',
            last_error: event.last_error || '',
            attempts: event.attempts || 0,
            interval_seconds: event.interval_seconds || 3600,
            kind: event.kind,
            mode: event.mode,
            schedule_id: event.schedule_id,
            manual_only: event.manual_only,
          } : null
        }
        break
      }

      case 'error': {
        if (event.send_id) {
          rejectSend(chatId, event.send_id, event.message)
          if (isRestartDrainMessage(event.message)) beginServerRestart(event.message)
          break
        }
        settleCompactState(chatId)
        if (isRestartDrainMessage(event.message)) {
          undoOptimisticSend(chatId)
          beginServerRestart(event.message)
          break
        }
        delete pendingTrace.value[chatId]
        _flushTimeline(chatId)
        msgs.push({
          role: 'system',
          content: `Error: ${event.message}`,
          timestamp: new Date().toISOString(),
        })
        messages.value[chatId] = normalizeMessages([...msgs])
        streaming.value[chatId] = false
        streamingText.value[chatId] = ''
        streamingThinking.value[chatId] = ''
        delete streamingTextPhase.value[chatId]
        delete liveUsage.value[chatId]
        delete streamStartedAt.value[chatId]
        persistStreamStartedAt()
        persistMessages()
        break
      }

      case 'server_restarting': {
        if (event.send_id) rejectSend(chatId, event.send_id, event.message)
        else undoOptimisticSend(chatId)
        beginServerRestart(event.message)
        break
      }

      case 'permission_response_result': {
        const submission = permissionSubmissions.value[chatId]
        const matches = submission?.requestId === event.request_id
          && (!event.session_id || !submission.sessionId || submission.sessionId === event.session_id)
        if (!matches || !submission) break
        const responseSession = event.session_id || submission.sessionId
        queuedPermissionResponses.delete(
          responseKey(chatId, event.request_id, responseSession),
        )
        clearResponseTimer(
          permissionSubmissionTimers,
          chatId,
          event.request_id,
          responseSession,
        )
        if (event.ok) {
          clearPermission(chatId, event.request_id, responseSession)
          if (event.expired && submission.approved) {
            // The turn that asked is gone (engine restart): the approval could not be applied.
            pushToast({
              chat_id: chatId,
              title: 'Approval not applied',
              body: 'That request belonged to a turn that is no longer running, so the tool did not run. Send a message to continue.',
            })
          }
        } else {
          permissionSubmissions.value[chatId] = {
            ...submission,
            pending: false,
            queued: false,
            error: event.error || 'The permission reply failed; retry the request.',
            retryable: event.retryable !== false,
          }
        }
        break
      }

      case 'permission_resolved': {
        const request = pendingPermissions.value[chatId]?.find(
          permission => permission.request_id === event.request_id
            && (!event.session_id || !permission.session_id || permission.session_id === event.session_id),
        )
        if (request) {
          clearPermission(
            chatId,
            event.request_id,
            request.session_id || event.session_id || '',
          )
        }
        break
      }

      case 'permission_request': {
        const list = pendingPermissions.value[chatId] || []
        const existing = list.find(permission =>
          permission.request_id === event.request_id
          && (!event.session_id || !permission.session_id || permission.session_id === event.session_id),
        )
        if (existing) break
        // Auto mode classifier escalated: model wants to run a tool, pop the
        // Approve/Deny bubble. Keep a visible timeline line too so the user
        // sees the context even if they dismiss the buttons by scrolling.
        _commitStreamingTextToTimeline(chatId)
        _pushToolLine(chatId, permissionActivityLine(event.tool_name, event.message))
        pendingPermissions.value[chatId] = [
          ...list,
          {
            request_id: event.request_id,
            session_id: event.session_id,
            tool_name: event.tool_name,
            tool_input: event.tool_input || '',
            shell_command: event.shell_command === true,
            shell_cwd: event.shell_cwd,
            message: event.message,
            received_at: Date.now(),
          },
        ]
        // If the window is backgrounded, nudge the user via an in-app toast.
        // The server ships a push notification too (routed separately through
        // the service-worker); this toast covers the tab-visible case. A memory
        // pass never nudges; its blocked card stays on the chat and the
        // memory-insight row.
        if (
          !chatIsMemoryPass(chatId)
          && typeof document !== 'undefined' && document.visibilityState !== 'visible'
        ) {
          pushToast({
            chat_id: chatId,
            title: event.shell_command ? 'Shell command needs approval' : 'ciaobot needs approval',
            body: event.shell_command ? 'Review the command in the active chat.' : `${event.tool_name}: ${event.message}`,
          })
        }
        break
      }

      case 'model_capability_question': {
        // The selected model cannot see the attached images; the engine is
        // holding the turn until the user picks a vision-capable model,
        // opens the full picker, or cancels. Keep the card per request_id
        // (a reconnect replay must not duplicate it).
        const list = activeCapabilityQuestions.value[chatId] || []
        if (!list.some(q => q.request_id === event.request_id)) {
          activeCapabilityQuestions.value[chatId] = [
            ...list,
            parseCapabilityQuestion(event),
          ]
        }
        break
      }

      case 'chat_title': {
        const chat = chats.value.find(c => c.chat_id === event.chat_id)
        if (chat) chat.title = event.title
        break
      }
    }
  }

  restoreState()
  restoreUnread()

  return {
    // State
    projects, chats, workspaces, workspaceRegistryStatus, workspaceRegistryError, workspaceScopeReady, lastWorkspaceSwitch,
    workspaceProviderOptions, claudeTrimOptions, activeWorkspace, activeChatId, besideChatId, bootstrapped, chatsHealth, messages, messageHistoryLoading, unread, lastResultSnippet, lastResultSnippetAt, lastResultSnippetNeedsRebase,
    streaming, streamingText, streamingThinking, pendingImages, pendingComments, pendingChatComments, fileComments, queuedMessages,
    projectStreaming, runningShells, wakeStreaming, isWakeStreaming, toasts, pendingPermissions, permissionSubmissions, activeQuestions, questionSubmissions, activeCapabilityQuestions, creatingChatProjectIds,
    chatActions, pendingChatModeWrites,
    serverRestarting, serverRestartMessage,
    // Computed
    workspaceProjects, workspaceOptions, activeChat, activeProject, activeMessages,
    isViewedChat, viewedChatIds, chatById, messagesFor, isMessageHistoryLoading, isChatWakeStreaming,
    streamingTextFor, narrationFor, liveSubagentActivityFor, streamingThinkingFor, queuedFor, timelineFor,
    deniedToolUseIdsFor, streamStartedAtFor, pendingImagesFor, pendingFilesFor, pendingCommentsFor, pendingChatCommentsFor,
    isStreaming, currentStreamingText, currentStreamingThinking, currentQueued, currentActivity, currentTimeline, currentDeniedToolUseIds, currentLiveUsage, currentStreamStartedAt, projectChats,
    chatUnread, chatNeedsInput, chatFailed, chatNeedsManualRetry, chatNeedsYou, chatPendingQuestion, chatLastSnippet, chatIsAttentionItem, projectNeedsInput, projectUnread, workspaceUnread, workspaceNeedsInput, totalUnread, attentionChatCount, clearUnread, markRead, markUnread, markAllRead,
    recentChats, activeChatsAll, projectIsStreaming, isChatStreaming, chatIsWorking, chatIsRunning, chatRunningShells, chatRunningAgents, runningAgents, workspaceIsStreaming, projectFor,
    chatPostprocess,
    memoryPassNeedsAttention, memoryInsightRows,
    archivingChats, isArchiving, recentArchiveCount,
    canLoadOlderByChat, isLoadingOlderByChat,
    // Actions
    sendQueuedNow, unsentFor, retryUnsent, dismissUnsent,
    fetchAll, bootstrapQuickEntry, fetchWorkspaces, createWorkspace, reorderWorkspaces, updateWorkspace,
    archiveWorkspace, fetchArchivedWorkspaces, restoreArchivedWorkspace,
    lastArchivedChatId, workspaceRegistryRevision, workspaceRegistryEvent, refreshWorkspaceRegistry,
    createProject, updateProject, reorderProjects, reorderableProjects, projectOrderEpoch, deleteProject, completeProject,
    fetchCompletedProjects, restoreProject,
    generalProject,
    createChat, recoverDiscussionDraft, newChatInGeneral, newChatInProject, renameChat, updateChat, handoverChat, forkChat, moveChat, deleteChat, discardEmptyChat, closeChat, clearActiveChatView, archiveChat, continueArchivedChat, newSession,
    setChatRetry, stopChatRetry, stopRecovery, tryChatRetryNow, continueRecovery, resendFailedTurn, checkRecoveryStatus, acknowledgeRecoveryReconciled, unknownRecoveryOutcomes, recoveryInFlight, recoveryOutcomeStorageUnavailable,
    switchChat, attachBesideChat, switchWorkspace, setWorkspaceSwitchGuard, clearWorkspaceSwitchGuard, registerWorkspaceSwitchGuard, registerHomeDraftGuard, hasHomeDraft, registerMountedChat, openChatFromDeepLink, ensureWorkspaceForChat,
    syncLatest, reconcileChatList,
    sendMessage, stopChat, compactChat, compactRequests, compactState, contextReports, respondPermission, respondQuestion, respondCapability, markResolvedQuestion, uploadImages, uploadImagesUnstaged, submitPrompt, uploadImageRefs, pushUploadNotice, addPendingImageRefs, removePendingImage, clearPendingImages, addPendingFiles, removePendingFile,
    addPendingComment, removePendingComment, clearPendingComments,
    addPendingChatComment, removePendingChatComment, clearPendingChatComments, updatePendingChatComment,
    addPendingChatCommentImage, removePendingChatCommentImage,
    addFileCommentImage, removeFileCommentImage,
    fileCommentsFor, removeFileComment, updateFileComment,
    pinFile, unpinFile, pinnedFileFor, applyChatPinState, applyChatPinsSnapshot, dropChatPinState, pruneChatPins, isChatPinPending,
    chatReadStart,
    startChatAction, dismissChatAction, continueChatAction, answerChatAction,
    removeQueued, removeQueuedById, requestQueuedEdit, ackQueuedEdit, pendingQueueTakes, queueTakeFailures, canReorderQueued, reorderQueued, clearQueued,
    loadMessages, hasConfirmedEmptyHistory,
    loadOlderMessages, expandMessagePart,
    connectWs, disconnectWs, connectEventsWs, reconnectNow,
    engineSeenAliveWithin,
    beginServerRestart, restoreState,
    pushToast, presentForegroundPush, pushErrorToast, dismissToast, fixError, restoreDraft,
    packageStatus, checkPackageStatus,
  }
})
