export const CHAT_DRAFTS_STORAGE_KEY = 'ciao-chat-drafts'
const CHAT_SENT_PROMPTS_STORAGE_KEY = 'ciao-chat-sent-prompts'
const SENT_PROMPT_HISTORY_LIMIT = 50
// A draft this old is no longer offered for recovery when its chat is gone.
const ORPHAN_DRAFT_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000

type DraftStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

interface DraftEntry {
  reviewImages?: true | 'pending'
  text: string
  projectId: string
  updatedAt: number
  // The workspace the draft's project lived in. Captured at write time
  // because it can no longer be looked up once the project is deleted —
  // the only case where an orphaned draft needs it (restoring into the
  // right workspace's General project). '' for drafts written before this
  // field existed.
  workspace: string
}

export type OrphanDraft = DraftEntry & { chatId: string }

function defaultStorage(): DraftStorage | null {
  if (typeof localStorage === 'undefined') return null
  return localStorage
}

// NOTE: this read feeds `isEmptyDraft` in stores/projects, which DELETES the
// chat when it finds nothing. So dropping a stored shape here does not merely
// fail to restore a draft — it discards the draft and the chat holding it. The
// object shape landed 2026-08-18, so a legacy entry from any earlier release is
// still sitting in somebody's localStorage until they reopen that chat. Do not
// remove the legacy branch until a legacy entry provably cannot exist.
//
// Accepts both the current object shape and the legacy plain-string shape
// (pre-#277: `Record<chatId, string>`). A legacy string is stamped with the
// current time on read — it gets one fair chance at the orphan-recovery TTL
// rather than being treated as permanently ageless or instantly expired.
// Anything else (number, array, null, an object missing `text`) is dropped,
// matching the previous "ignore malformed values" contract.
//
// The migrated shape (with its fresh timestamp) is written back to storage
// immediately so the stamp is set exactly once. Without this, a caller that
// never persists via `writeChatDraft` (e.g. `readOrphanCandidates`, which is
// read-only) would otherwise get a brand-new `Date.now()` on every call,
// and the orphan-recovery TTL would never elapse for that draft.
function readDrafts(storage: DraftStorage): Record<string, DraftEntry> {
  try {
    const parsed = JSON.parse(storage.getItem(CHAT_DRAFTS_STORAGE_KEY) || '{}')
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}

    const out: Record<string, DraftEntry> = {}
    let migrated = false
    for (const [chatId, value] of Object.entries(parsed)) {
      if (typeof value === 'string') {
        if (value) {
          out[chatId] = { text: value, projectId: '', updatedAt: Date.now(), workspace: '' }
          migrated = true
        }
      } else if (value && typeof value === 'object' && typeof (value as { text?: unknown }).text === 'string') {
        const entry = value as Partial<DraftEntry>
        const reviewImages = entry.reviewImages === 'pending' ? 'pending' : entry.reviewImages === true
        if (entry.text || reviewImages) {
          const hasTimestamp = typeof entry.updatedAt === 'number'
          out[chatId] = {
            text: entry.text ?? '',
            ...(reviewImages && { reviewImages }),
            projectId: typeof entry.projectId === 'string' ? entry.projectId : '',
            updatedAt: hasTimestamp ? (entry.updatedAt as number) : Date.now(),
            workspace: typeof entry.workspace === 'string' ? entry.workspace : '',
          }
          if (!hasTimestamp) migrated = true
        }
      }
    }
    if (migrated) {
      try {
        writeDrafts(storage, out)
      } catch {
        // Persisting the migration is best-effort; the in-memory result is
        // still correct for this call either way.
      }
    }
    return out
  } catch {
    return {}
  }
}

function writeDrafts(storage: DraftStorage, drafts: Record<string, DraftEntry>): void {
  if (Object.keys(drafts).length) {
    storage.setItem(CHAT_DRAFTS_STORAGE_KEY, JSON.stringify(drafts))
  } else {
    storage.removeItem(CHAT_DRAFTS_STORAGE_KEY)
  }
}

function readSentPromptHistories(storage: DraftStorage): Record<string, string[]> {
  try {
    const parsed = JSON.parse(storage.getItem(CHAT_SENT_PROMPTS_STORAGE_KEY) || '{}')
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}

    return Object.fromEntries(
      Object.entries(parsed)
        .map(([chatId, prompts]) => {
          if (!Array.isArray(prompts)) return null
          const uniquePrompts = prompts.filter(
            (prompt): prompt is string => typeof prompt === 'string' && prompt.length > 0,
          ).filter((prompt, index, all) => all.indexOf(prompt) === index)
          return [chatId, uniquePrompts.slice(-SENT_PROMPT_HISTORY_LIMIT)] as const
        })
        .filter((entry): entry is readonly [string, string[]] => entry !== null),
    )
  } catch {
    return {}
  }
}

function writeSentPromptHistories(
  storage: DraftStorage,
  histories: Record<string, string[]>,
): void {
  const nonEmptyHistories = Object.fromEntries(
    Object.entries(histories).filter(([, prompts]) => prompts.length > 0),
  )
  if (Object.keys(nonEmptyHistories).length) {
    storage.setItem(CHAT_SENT_PROMPTS_STORAGE_KEY, JSON.stringify(nonEmptyHistories))
  } else {
    storage.removeItem(CHAT_SENT_PROMPTS_STORAGE_KEY)
  }
}

/** Read the shared bucket once for a list, including image-only drafts. */
export function chatDraftIds(): Set<string> {
  const storage = defaultStorage()
  return new Set(storage ? Object.keys(readDrafts(storage)) : [])
}

export function readChatDraft(
  chatId: string | null | undefined,
  storage: DraftStorage | null = defaultStorage(),
): string {
  if (!chatId || !storage) return ''
  return readDrafts(storage)[chatId]?.text || ''
}

export function needsImageReview(chatId: string, storage: DraftStorage | null = defaultStorage(), uploading = false): boolean {
  const review = storage && readDrafts(storage)[chatId]?.reviewImages
  return review === true || (review === 'pending' && !uploading)
}

/** The live queue owns only the temporary guard. Never clear an explicit review. */
export function markImageUpload(chatId: string, pending: boolean): void {
  const storage = defaultStorage()
  if (!storage) return
  const entry = readDrafts(storage)[chatId]
  if (entry?.reviewImages === true || (!pending && entry?.reviewImages !== 'pending')) return
  writeChatDraft(chatId, entry?.text ?? '', storage, { reviewImages: pending ? 'pending' : false })
}

export function writeChatDraft(
  chatId: string | null | undefined,
  text: string,
  storage: DraftStorage | null = defaultStorage(),
  opts?: { projectId?: string; workspace?: string; reviewImages?: boolean | 'pending' },
): void {
  if (!chatId || !storage) return

  try {
    const drafts = readDrafts(storage)
    const reviewImages = opts?.reviewImages ?? drafts[chatId]?.reviewImages
    if (text || reviewImages) {
      drafts[chatId] = {
        text,
        ...(reviewImages && { reviewImages }),
        projectId: opts?.projectId ?? drafts[chatId]?.projectId ?? '',
        updatedAt: Date.now(),
        workspace: opts?.workspace ?? drafts[chatId]?.workspace ?? '',
      }
    } else {
      delete drafts[chatId]
    }
    writeDrafts(storage, drafts)
  } catch {
    // Draft persistence must never prevent typing or sending a message.
  }
}

/** Discard one chat's draft — used once its text has a new home, or on explicit dismissal. */
export function clearChatDraft(
  chatId: string | null | undefined,
  storage: DraftStorage | null = defaultStorage(),
): void {
  writeChatDraft(chatId, '', storage, { reviewImages: false })
}

/**
 * Drafts whose chat no longer exists (e.g. swept as an abandoned empty
 * chat) and are still within the recovery window. `validChatIds` is
 * authoritative: whatever the caller currently knows to be a real chat.
 */
export function readOrphanCandidates(
  validChatIds: Set<string>,
  storage: DraftStorage | null = defaultStorage(),
): OrphanDraft[] {
  if (!storage) return []
  const now = Date.now()
  const out: OrphanDraft[] = []
  for (const [chatId, entry] of Object.entries(readDrafts(storage))) {
    if (!entry.text) continue
    if (validChatIds.has(chatId)) continue
    if (now - entry.updatedAt > ORPHAN_DRAFT_MAX_AGE_MS) continue
    out.push({
      chatId,
      text: entry.text,
      projectId: entry.projectId,
      updatedAt: entry.updatedAt,
      workspace: entry.workspace,
    })
  }
  return out
}

/** Return sent prompts from oldest to newest for one chat session. */
export function readSentPromptHistory(
  chatId: string | null | undefined,
  storage: DraftStorage | null = defaultStorage(),
): string[] {
  if (!chatId || !storage) return []
  return readSentPromptHistories(storage)[chatId] || []
}

/** Add one sent prompt, keeping the session history bounded and deduplicated. */
export function recordSentPrompt(
  chatId: string | null | undefined,
  text: string,
  storage: DraftStorage | null = defaultStorage(),
): void {
  const prompt = text.trim()
  if (!chatId || !storage || !prompt) return

  try {
    const history = readSentPromptHistories(storage)
    const existing = history[chatId] || []
    history[chatId] = [...existing.filter((entry) => entry !== prompt), prompt].slice(-SENT_PROMPT_HISTORY_LIMIT)
    writeSentPromptHistories(storage, history)
  } catch {
    // History persistence must never prevent sending a message.
  }
}
