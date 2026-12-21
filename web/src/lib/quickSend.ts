/**
 * The quick entry bar's send (`HomeIntake` with `variant="quick"` on `/quick`).
 * Home and quick entry share the draft upload cache, loaded on first attachment.
 *
 * It creates the chat without opening it, uploads each staged item on its own
 * without staging anything in the store, and delivers the first message over
 * HTTP, so the caller learns whether the engine accepted it. A failed send keeps
 * the created chat and the items already uploaded into it in `draft.quickRetry`.
 */
import {
  importDesktopDrop,
  postFormWithProgress,
  trimPrompt,
  uploadChatAttachments,
  type AttachedFile,
  type FormPoster,
  type UploadProgressHandler,
} from './chatAttachments'
import { QUICK_SIGN_IN_REQUIRED_EVENT } from './quickPanelBridge'
import { draftImages, renumberImageRefs } from '../composables/useComposerInputs'
import type { NewChatRuntime, useProjectStore } from '../stores/projects'

/** Uploads belong to a single chat and are keyed by stable draft item id. */
export interface QuickRetry {
  chatId: string
  projectId: string
  runtimeKey: string
  uploaded: Record<number, { imageRefs: string[]; imageSourceIndices?: number[]; files: AttachedFile[] }>
}

/** A staged composer item (`HomeIntake`'s StagedItem). */
export interface QuickItem {
  id: number
  name: string
  image: boolean
  file?: File
  grantId?: string
  grantImages?: number[]
  preview?: string
}

type TrackUpload = <T>(item: QuickItem, total: number, run: (onProgress: UploadProgressHandler) => Promise<T>) => Promise<T>

export interface QuickSendContext {
  store: ReturnType<typeof useProjectStore>
  /** The submitting workspace's Home draft. */
  draft: { prompt: string; staged: QuickItem[]; quickRetry: QuickRetry | null; attachmentSequence: number }
  projectId: string
  runtime: NewChatRuntime | undefined
  trackUpload: TrackUpload
  setNotice(text: string): void
  /** Show the inline failure and report `sendFailed`. */
  fail(message: string): void
  /** Drop and delete the retry chat (a different project or model). */
  discardRetry(): void
  /** The engine accepted the first message. */
  created(chatId: string): void
}

interface QuickUpload {
  ok: boolean
  error: string
  notices: string[]
  chatGone: boolean
  signInRequired: boolean
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : 'The request failed.'
}

function chatGone(error: unknown): boolean {
  const { status, payload } = (error ?? {}) as { status?: number; payload?: { archived?: unknown } }
  return status === 404 || (status === 409 && payload?.archived === true)
}

/** Upload the staged items into the quick chat, one item per request, without
 *  staging anything in the store. Items already uploaded into this chat are
 *  reused. Never throws. */
async function uploadDraftItems(ctx: Pick<QuickSendContext, 'store' | 'trackUpload' | 'projectId'>, items: QuickItem[], retry: QuickRetry): Promise<QuickUpload> {
  const { store, trackUpload, projectId } = ctx
  const result: QuickUpload = { ok: true, error: '', notices: [], chatGone: false, signInRequired: false }
  // XHR uploads and desktop drops bypass api.ts's 401 handler: watch their status.
  const noteStatus = (status: number | undefined) => {
    if (status === 401) result.signInRequired = true
    if (status === 404) result.chatGone = true
  }
  const watchedPost: FormPoster = async (url, form, onProgress) => {
    const response = await postFormWithProgress(url, form, onProgress)
    noteStatus(response.status)
    return response
  }
  const watchedFetch: typeof fetch = async (input, init) => {
    const response = await fetch(input, init)
    noteStatus(response.status)
    return response
  }
  const failed = (name: string, reason: string) => {
    if (result.ok) result.error = `Could not attach ${name}. ${reason}`
    result.ok = false
  }
  for (const item of items) {
    if (retry.uploaded[item.id]) continue
    try {
      if (item.file && item.image) {
        const file = item.file
        const upload = await trackUpload(item, file.size, onProgress => store.uploadImagesUnstaged(retry.chatId, [file], onProgress))
        result.notices.push(...upload.notices.map(notice => `${notice.filename} attached as a file: ${notice.message}`))
        if (upload.failures.length) failed(upload.failures[0].filename, upload.failures[0].error)
        else if (upload.refs.length + upload.files.length !== 1) failed(item.name, 'The upload did not finish.')
        else retry.uploaded[item.id] = { imageRefs: upload.refs, files: upload.files }
      } else if (item.file) {
        const file = item.file
        const upload = await trackUpload(item, file.size, onProgress => uploadChatAttachments(retry.chatId, [file], onProgress, watchedPost))
        if (upload.failures.length) failed(upload.failures[0].filename, upload.failures[0].error)
        else if (!upload.files.length) failed(item.name, 'The upload did not finish.')
        else retry.uploaded[item.id] = { imageRefs: [], files: upload.files }
      } else if (item.grantId) {
        const grantId = item.grantId
        const upload = await trackUpload(item, 0, () => importDesktopDrop(grantId, { chatId: retry.chatId, projectId }, watchedFetch))
        result.notices.push(...upload.notices.map(notice => `${notice.filename} attached as a file: ${notice.message}`))
        if (upload.failures.length) failed(upload.failures[0].filename, upload.failures[0].error)
        else if (!upload.imageRefs.length && !upload.files.length) failed(item.name || 'images', 'Drop the files again.')
        else retry.uploaded[item.id] = upload
      } else failed(item.name, 'Drop the files again.')
    } catch (error) {
      noteStatus((error as { status?: number } | null)?.status)
      failed(item.name || 'images', errorText(error))
    }
  }
  if (result.signInRequired) result.error = 'Sign in to Ciaobot to send.'
  return result
}

/** Reconcile the tray with the actual types returned by the upload endpoints. */
export async function prepareDraftItems(
  ctx: Pick<QuickSendContext, 'store' | 'trackUpload' | 'projectId'>,
  draft: QuickSendContext['draft'],
  retry: QuickRetry,
): Promise<QuickUpload> {
  const items = draft.staged.slice()
  const result = await uploadDraftItems(ctx, items, retry)
  if (draft.quickRetry !== retry) return result
  for (const item of items) {
    const uploaded = retry.uploaded[item.id]
    if (!uploaded || !draft.staged.includes(item)) continue
    if (item.grantId) {
      // A Finder grant is single-use. Replace it with independently removable chips.
      let position = draft.staged.indexOf(item)
      const reserved = item.grantImages ?? []
      const sources = uploaded.imageSourceIndices
      // Only the original grant positions identify survivors. Repeated names
      // and HEIC fallbacks make filename matching and count-based guesses unsafe.
      // If an older engine omits the mapping, clear this grant's reservations
      // and append its images after all other numbered references.
      const mapped = Array.isArray(sources) && sources.length === uploaded.imageRefs.length
        && sources.every((source, i) => Number.isInteger(source) && source >= 0 && (!i || source > sources[i - 1]))
      const retained = new Set(mapped ? sources : [])
      const first = draftImages(draft.staged).indexOf(item)
      for (let i = reserved.length - 1; i >= 0; i--) {
        if (!retained.has(reserved[i])) draft.prompt = renumberImageRefs(draft.prompt, first + i + 1)
      }
      draft.staged.splice(position, 1)
      delete retry.uploaded[item.id]
      for (const [index, ref] of uploaded.imageRefs.entries()) {
        const id = ++draft.attachmentSequence
        // An unnamed grant reserved no positions. Append unexpected refs
        // after already numbered images to preserve their prompt tokens.
        const at = mapped && reserved.includes(sources[index]) ? position++ : draft.staged.length
        draft.staged.splice(at, 0, { id, name: ref, image: true, preview: `/api/images/${ref}` })
        retry.uploaded[id] = { imageRefs: [ref], files: [] }
      }
      for (const file of uploaded.files) {
        const id = ++draft.attachmentSequence
        draft.staged.push({ id, name: file.name, image: false })
        retry.uploaded[id] = { imageRefs: [], files: [file] }
      }
    } else if (item.image && uploaded.files.length) {
      const index = draftImages(draft.staged).indexOf(item)
      draft.prompt = renumberImageRefs(draft.prompt, index + 1)
      item.image = false
    }
  }
  return result
}

/** Run one quick send. Ends with exactly one `fail` or `created`; never throws. */
export async function quickSend(ctx: QuickSendContext): Promise<void> {
  const { store, draft, projectId, runtime } = ctx
  const runtimeKey = JSON.stringify(runtime ?? null)
  if (draft.quickRetry && (draft.quickRetry.projectId !== projectId || draft.quickRetry.runtimeKey !== runtimeKey)) {
    ctx.discardRetry() // trigger (a): a different project or model
  }
  // A second pass runs only when a reused retry chat turned out to be gone.
  for (let attempt = 0; attempt < 2; attempt++) {
    let retry = draft.quickRetry
    const reused = !!retry
    if (!retry) {
      try {
        const chat = await store.createChat(projectId, undefined, undefined, runtime, { deferOpen: true })
        draft.quickRetry = { chatId: chat.chat_id, projectId, runtimeKey, uploaded: {} }
        retry = draft.quickRetry
      } catch (error) { return ctx.fail(`Could not start the chat. ${errorText(error)}`) }
    }
    // A retry can still convert a photo to a file. Reconcile before reading
    // the numbered prompt and collecting refs in the tray's final order.
    const upload = await prepareDraftItems(ctx, draft, retry)
    if (upload.notices.length) ctx.setNotice(upload.notices.join(' '))
    if (upload.chatGone && reused && attempt === 0) { draft.quickRetry = null; continue }
    if (upload.signInRequired) window.dispatchEvent(new Event(QUICK_SIGN_IN_REQUIRED_EVENT))
    if (!upload.ok) return ctx.fail(upload.error)
    const items = draft.staged.slice()
    const text = draft.prompt
    const attachments = items.map(item => retry.uploaded[item.id])
    if (draft.quickRetry !== retry || attachments.some(item => !item)) return ctx.fail('Review the attachments and try again.')
    try {
      await store.submitPrompt(retry.chatId, trimPrompt(text), {
        imageRefs: attachments.flatMap(item => item.imageRefs),
        files: attachments.flatMap(item => item.files),
      })
    } catch (error) {
      if (reused && attempt === 0 && chatGone(error)) { draft.quickRetry = null; continue }
      return ctx.fail(`Message not sent. ${errorText(error)}`)
    }
    draft.staged = draft.staged.filter(item => !items.includes(item))
    draft.quickRetry = null
    if (draft.prompt === text) draft.prompt = ''
    ctx.created(retry.chatId)
    return
  }
  ctx.fail('Message not sent. The chat is no longer available.')
}
