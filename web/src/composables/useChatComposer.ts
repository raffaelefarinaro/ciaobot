import { t } from '../i18n'
import { computed, reactive, ref, toValue, watch, nextTick, getCurrentScope, onScopeDispose, type MaybeRefOrGetter, type Ref } from 'vue'
import {
  importDesktopDrop,
  isImageUpload,
  postFormWithProgress,
  readDesktopPaths,
  splitDropNames,
  uploadChatAttachments,
  type AttachedFile,
  type FormPoster,
  type ImageUploadResult,
  type UploadNotice,
  type UploadProgressHandler,
} from '../lib/chatAttachments'
import { clearChatDraft, markImageUpload, needsImageReview, readChatDraft, readSentPromptHistory, writeChatDraft } from '../lib/chatDrafts'
import type { dropHost, DropHost, DropZone, NativeDropGrant } from '../lib/nativeDrop'
import { composerInsertion, missingImageSlots, reconcileImageRefs, reserveImageRefs, resizeComposerInput, useComposerFileInputs, useComposerUploads, type ComposerUpload, type ImageReservations } from './useComposerInputs'
import { voiceSource } from '../lib/voiceSource'

/**
 * Composer, draft and attachment behaviour for one chat.
 *
 * Extracted from `ChatPanel.vue` so it can be exercised without mounting the
 * panel. Everything it touches outside itself arrives through `options`:
 * no Pinia store, no router, no lifecycle hooks. `ChatPanel` still owns the
 * pickers (slash commands, @-mentions), the send path and the scroll
 * behaviour, and calls into this for the textarea, the draft and attachments.
 */

/** The slice of the project store the composer needs. The Pinia store
 *  satisfies this structurally; a test can pass a plain object of spies. */
export interface ComposerAttachmentStore {
  uploadImagesUnstaged(chatId: string, files: File[], onProgress?: UploadProgressHandler): Promise<ImageUploadResult>
  stageImageUpload(chatId: string, result: ImageUploadResult): void
  addPendingImageRefs(chatId: string, refs: string[]): void
  removePendingImage(chatId: string, index: number): void
  pendingImagesFor(chatId: string): string[]
  addPendingFiles(chatId: string, files: AttachedFile[]): void
  removePendingFile(chatId: string, index: number): void
  pushErrorToast(title: string, errorText: string, opts?: { fixRoute?: string; fixLabel?: string; noFix?: boolean }): unknown
  pushUploadNotice(notice: UploadNotice): unknown
  pushToast(toast: { chat_id: string; title: string; body: string }): unknown
}

export interface ChatComposerOptions {
  /** While dictating, the caret belongs to the live transcript, not the saved draft. */
  liveEditor?: () => Ref<string> | undefined
  /** Prevent hands-free submission of a message missing a requested attachment. */
  onAttachmentFailure?: () => void
  /** Draft key. `ChatLayout` keys the panel by chat id, so one panel
   *  instance owns exactly one draft and this never changes for its life. */
  draftChatId: string | null | undefined
  /** The live chat id, used for upload and attachment endpoints. */
  chatId: MaybeRefOrGetter<string>
  /** Project the chat belongs to; tags the persisted draft and scopes the
   *  desktop file-drop grant. */
  projectId?: MaybeRefOrGetter<string | undefined>
  /** Workspace the draft belongs to; tags the persisted draft. */
  workspace?: MaybeRefOrGetter<string | undefined>
  /** The project's vault folder. Dropped non-image files can only be
   *  uploaded when the project has one. */
  vaultFolder?: MaybeRefOrGetter<string | undefined>
  store: ComposerAttachmentStore
  /** Injected for tests; defaults to the global `fetch`. */
  fetchImpl?: typeof fetch
  /** Injected for tests; defaults to XHR `postFormWithProgress` (fetch cannot report upload progress). */
  postForm?: FormPoster
  /** Injected for tests; defaults to the page's own window. */
  hostWindow?: Parameters<typeof dropHost>[0]
}

export interface ChatComposer {
  /** The textarea's text. `v-model` binds straight to it. */
  draft: Ref<string>
  /** Template ref for the textarea. */
  input: Ref<HTMLTextAreaElement | undefined>
  /** True while a drag hovers the panel, for the drop overlay. */
  dragOver: Ref<boolean>
  /** What a drop can do here: the Mac app on its own engine can use a file
   *  in place; a browser on that machine or elsewhere can only attach a copy. */
  dropHost: DropHost
  /** The drop zone under the drag, while the overlay shows zones. */
  hoverZone: Ref<DropZone | null>
  /** The keyboard path to "Use in place": the app's panel for files and folders. */
  pickInPlace(): Promise<void>
  inPlacePending: Ref<number>
  autoResize(): void
  /** ArrowUp/ArrowDown recall of this session's sent prompts. Returns true
   *  when the key was consumed. */
  handlePromptHistoryKey(e: KeyboardEvent): boolean
  insertTextAtCursor(token: string): void
  /** Attach picked files: images stage as thumbnails, others as file chips. */
  handleFileSelect(e: Event): Promise<void>
  handlePaste(e: ClipboardEvent): Promise<void>
  /** A drop on the panel; `zone` is where it landed (null: outside both, a copy). */
  handleDrop(e: DragEvent, zone?: DropZone | null): Promise<void>
  removePendingImage(index: number): void
  removePendingFile(index: number): void
  /** Uploads in flight. Send is disabled while this is non-empty. */
  uploads: Ref<ComposerUpload[]>
  imageChips: Ref<ImageChip[]>
  reviewImages: Ref<boolean>
  handleNativeFileDragEnter(): void
  handleNativeFileDragLeave(): void
  handleNativeFileDrop(event: Event): void
  /** Clear the draft and its persisted copy. Called once a send is accepted. */
  clearDraft(chatId: string): void
  /** Write the user's own draft back to storage. Called when the panel
   *  unmounts, so a recalled history entry is never mistaken for a draft. */
  persistDraft(): void
}

type DraftSelection = { text: string; start?: number; end?: number }
type InsertPaths = (token: string, selection: DraftSelection) => void
// A picker may resolve after its panel unmounts and the user reopens that chat.
type CompactImages = (first: number, missing: number[], last: number) => void
type ImageChip = { key: number | string; source: File | string | null; label: string; upload?: ComposerUpload; ref?: string }
const mountedDrafts = new Map<string, { insertPaths: InsertPaths; compactImages: CompactImages; reviewImages: Ref<boolean>; imageKeys: Map<string, number> }>()
const pendingByChat = reactive(new Map<string, number>())
// Keep reservations across panel remounts. Transfers run concurrently, but
// only the front batch may append refs to the chat and release its slots.
let nextImageKey = 0
type ImageBatch = { images: (File | null)[]; keys: number[]; loaded: number; total: number; done: Promise<void> }
const imageBatches = reactive(new Map<string, ImageBatch[]>())

async function inImageOrder<T>(
  id: string, images: (File | null)[],
  transfer: (progress: UploadProgressHandler) => Promise<T>,
  stage: (result: T, keys: number[]) => void,
  failed: () => void,
): Promise<void> {
  if (!imageBatches.has(id)) imageBatches.set(id, [])
  const queue = imageBatches.get(id)!
  const previous = queue.at(-1)?.done
  let release!: () => void
  const done = new Promise<void>(resolve => { release = resolve })
  const total = images.reduce((sum, file) => sum + (file?.size ?? 0), 0)
  const batch = reactive({ images, keys: images.map(() => ++nextImageKey), loaded: 0, total, done })
  queue.push(batch)
  try {
    let result: T
    try {
      result = await transfer((loaded, total) => {
        batch.loaded = loaded
        batch.total = total
      })
      batch.loaded = batch.total
    } catch (error) {
      // Even a rejected request must not let the next one jump the queue.
      await previous
      failed()
      throw error
    }
    await previous
    stage(result, batch.keys)
  } finally {
    queue.shift()
    if (!queue.length) {
      imageBatches.delete(id)
      markImageUpload(id, false)
    }
    release()
  }
}

export function useChatComposer(options: ChatComposerOptions): ChatComposer {
  const { draftChatId, store } = options
  const slots: ImageReservations = []
  const doFetch: typeof fetch = options.fetchImpl ?? ((...args) => fetch(...args))
  const postForm: FormPoster = options.postForm ?? postFormWithProgress
  const { uploads: fileUploads, trackUpload } = useComposerUploads()

  const draft = ref(readChatDraft(draftChatId))
  const input = ref<HTMLTextAreaElement>()
  const fileInputs = useComposerFileInputs({
    files: attachFiles,
    native: importNativeGrant,
    beginInPlace,
    inPlacePending: draftChatId ? computed({
      get: () => pendingByChat.get(draftChatId) ?? 0,
      set: count => {
        if (count) pendingByChat.set(draftChatId, count)
        else pendingByChat.delete(draftChatId)
      },
    }) : undefined,
    error: attachmentError,
    hostWindow: options.hostWindow,
  })

  const promptHistoryIndex = ref(-1)
  const promptHistoryDraft = ref('')
  let settingPromptHistoryText = false

  const chatId = () => toValue(options.chatId)
  const id = draftChatId || ''
  const reviewImages = ref(needsImageReview(id, undefined, imageBatches.has(id)))
  // A reload lost the transfer. A later successful upload cannot resolve it.
  if (reviewImages.value) writeChatDraft(id, draft.value, undefined, { reviewImages: true })
  watch(reviewImages, value => {
    slots.length = 0
    writeChatDraft(draftChatId, readChatDraft(draftChatId), undefined, { reviewImages: value })
  }, { flush: 'sync' })
  const uploads = computed(() => {
    const batches = imageBatches.get(chatId())
    if (!batches) return fileUploads.value
    let index = store.pendingImagesFor(chatId()).length
    return [...batches.flatMap(batch => batch.images.map((image, i) => ({
      id: batch.keys[i], label: t('Image {n}').replace('{n}', String(++index)), image, loaded: batch.loaded, total: batch.total,
    }))), ...fileUploads.value]
  })

  // Only mounted chips need a bridge from selection identity to server ref.
  const imageKeys = new Map<string, number>()
  const imageChips = computed<ImageChip[]>(() => [
    ...store.pendingImagesFor(chatId()).map((ref, i) => ({
      key: imageKeys.get(ref) ?? ref, source: `/api/images/${ref}`, ref, label: t('Image {n}').replace('{n}', String(i + 1)),
    })),
    ...uploads.value.flatMap(upload => upload.image === undefined ? [] : [{
      key: upload.id, source: upload.image, label: upload.label, upload,
    }]),
  ])
  let disposed = false
  if (draftChatId && getCurrentScope()) {
    watch(() => store.pendingImagesFor(draftChatId), refs => {
      for (const ref of imageKeys.keys()) if (!refs.includes(ref)) imageKeys.delete(ref)
    })
    mountedDrafts.set(draftChatId, { insertPaths, compactImages, reviewImages, imageKeys })
    onScopeDispose(() => {
      disposed = true
      if (mountedDrafts.get(draftChatId)?.insertPaths === insertPaths) mountedDrafts.delete(draftChatId)
    })
  }

  // Persist synchronously to avoid losing the last keystroke when switching
  // chats immediately after typing.
  watch(draft, (text) => {
    if (settingPromptHistoryText) return
    promptHistoryIndex.value = -1
    promptHistoryDraft.value = ''
    writeChatDraft(draftChatId, text, undefined, {
      projectId: toValue(options.projectId),
      workspace: toValue(options.workspace),
    })
  }, { flush: 'sync' })

  // Re-fit on every draft change, not only on the textarea's input event: an
  // inserted [Image N], a renumbered image ref, a slash insert or a recalled
  // prompt sets the draft in code, and a stale height clips the new line.
  // `post` runs after Vue has written the new value into the textarea.
  watch(draft, () => autoResize(), { flush: 'post' })

  function clearDraft(id: string): void {
    slots.length = 0
    reviewImages.value = false
    clearChatDraft(id)
    draft.value = ''
  }

  function persistDraft(): void {
    writeChatDraft(
      draftChatId,
      promptHistoryIndex.value < 0 ? draft.value : promptHistoryDraft.value,
      undefined,
      { projectId: toValue(options.projectId), workspace: toValue(options.workspace) },
    )
  }

  function promptHistory(): string[] {
    return readSentPromptHistory(draftChatId)
  }

  function setPromptHistoryText(text: string): void {
    settingPromptHistoryText = true
    draft.value = text
    settingPromptHistoryText = false
    nextTick(() => autoResize())
  }

  function handlePromptHistoryKey(e: KeyboardEvent): boolean {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return false
    const history = promptHistory()
    if (!history.length) return false

    if (e.key === 'ArrowUp') {
      if (promptHistoryIndex.value < 0 && draft.value.trim() !== '') return false
      e.preventDefault()
      if (promptHistoryIndex.value < 0) promptHistoryDraft.value = draft.value
      promptHistoryIndex.value = promptHistoryIndex.value < 0
        ? history.length - 1
        : Math.max(0, promptHistoryIndex.value - 1)
      setPromptHistoryText(history[promptHistoryIndex.value])
      return true
    }

    if (promptHistoryIndex.value < 0) return false
    e.preventDefault()
    if (promptHistoryIndex.value >= history.length - 1) {
      promptHistoryIndex.value = -1
      setPromptHistoryText(promptHistoryDraft.value)
      promptHistoryDraft.value = ''
    } else {
      promptHistoryIndex.value += 1
      setPromptHistoryText(history[promptHistoryIndex.value])
    }
    return true
  }

  function autoResize(): void {
    resizeComposerInput(input.value)
  }

  function insertTextAtCursor(token: string, focus = true): void {
    const el = input.value
    if (!el) return
    applyInsertion(token, el.selectionStart, el.selectionEnd, focus)
  }

  function applyInsertion(token: string, start?: number, end?: number, focus = false): void {
    const el = input.value
    const editor = options.liveEditor?.() ?? draft
    const insertion = composerInsertion(editor.value, token, start, end)
    editor.value = insertion.text
    nextTick(() => {
      if (!el || input.value !== el || editor.value !== insertion.text) return
      el.setSelectionRange(insertion.caret, insertion.caret)
      if (focus) el.focus()
    })
  }

  function insertPaths(token: string, selection: DraftSelection): void {
    if (draft.value === selection.text) applyInsertion(token, selection.start, selection.end)
    else applyInsertion(token, input.value?.selectionStart, input.value?.selectionEnd)
  }

  function beginInPlace() {
    const id = chatId()
    const projectId = toValue(options.projectId)
    const workspace = toValue(options.workspace)
    const selection = { text: draft.value, start: input.value?.selectionStart, end: input.value?.selectionEnd }
    return async (grant: NativeDropGrant) => {
      const result = await trackUpload(uploadLabel(grant.names), 0,
        () => readDesktopPaths(grant.grantId, { chatId: id, projectId: projectId || '' }, doFetch))
      // A named file the engine refused is the file's own limit, not an engine
      // fault, so the toast offers no fix chat (as the image path does).
      for (const failure of result.failures) store.pushErrorToast(t('Could not use {name}').replace('{name}', () => failure.filename), failure.error, { noFix: true })
      if (!result.token) return
      const insert = mountedDrafts.get(id)?.insertPaths ?? (!disposed && id === chatId() ? insertPaths : undefined)
      if (insert) insert(result.token, selection)
      else {
        const token = result.token
        const addPath = (text: string) => {
          const range = text === selection.text ? selection : undefined
          return composerInsertion(text, token, range?.start, range?.end).text
        }
        // Keep the live transcript in sync without saving provisional speech.
        if (voiceSource.value?.chatId === id) voiceSource.value.editDetached(addPath)
        writeChatDraft(id, addPath(readChatDraft(id)), undefined, { projectId, workspace })
      }
      if (result.notice) store.pushToast(result.notice)
    }
  }

  function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
  }

  function attachmentError(...args: Parameters<ComposerAttachmentStore['pushErrorToast']>) {
    options.onAttachmentFailure?.()
    store.pushErrorToast(...args)
  }

  function uploadLabel(names: string[]): string {
    return names.length === 1 ? (names[0] || t('file')) : t('{n} files').replace('{n}', String(names.length))
  }

  const totalBytes = (files: File[]) => files.reduce((sum, f) => sum + (f.size || 0), 0)

  function imageCount(id: string): number {
    return store.pendingImagesFor(id).length +
      (imageBatches.get(id)?.reduce((sum, batch) => sum + batch.images.length, 0) ?? 0)
  }

  function compactImages(first: number, missing: number[], last: number) {
    const live = options.liveEditor?.()
    const saved = reconcileImageRefs(live ? slots.slice() : slots, draft.value, first, missing, last, live ? undefined : input.value)
    const current = live && saved !== null ? reconcileImageRefs(slots, live.value, first, missing, last, input.value) : undefined
    if (saved === null || current === null) {
      reviewImages.value = true
      return
    }
    draft.value = saved
    if (live && current !== undefined) live.value = current
  }

  function reserveBatch(id: string, sources: number[]) {
    const projectId = toValue(options.projectId)
    const workspace = toValue(options.workspace)
    // Voice mode has no textarea. Never insert into a recovered transcript
    // or use a different selection when the request finishes.
    if (input.value && sources.length) {
      markImageUpload(id, true)
      const editor = options.liveEditor?.() ?? draft
      editor.value = reserveImageRefs(slots, editor.value, imageCount(id) + 1, sources.length, input.value)
    }
    return (refs: string[] = [], positions?: number[], keys: number[] = []) => {
      const missing = missingImageSlots(sources, refs.length, positions)
      const target = mountedDrafts.get(id) ?? (!disposed && id === chatId() ? { compactImages, reviewImages, imageKeys } : undefined)
      if (!missing) {
        if (target) target.reviewImages.value = true
        else writeChatDraft(id, readChatDraft(id), undefined, { projectId, workspace, reviewImages: true })
        options.onAttachmentFailure?.()
        return
      }
      const kept = keys.filter((_, i) => !missing.includes(i))
      refs.forEach((ref, i) => target?.imageKeys.set(ref, kept[i]))
      if (!missing.length || (target?.reviewImages.value ?? needsImageReview(id, undefined, true))) return
      const first = store.pendingImagesFor(id).length + 1
      const last = imageCount(id)
      if (target) target.compactImages(first, missing, last)
      else {
        const text = readChatDraft(id)
        const updated = reconcileImageRefs(slots, text, first, missing, last)
        // Only the final queue drain may clear the pending marker.
        if (updated !== text) writeChatDraft(id, updated ?? text, undefined, {
          projectId, workspace, reviewImages: updated === null ? true : undefined,
        })
      }
    }
  }

  async function attachImages(id: string, images: File[]): Promise<void> {
    const reconcile = reserveBatch(id, images.map((_, i) => i))
    function stage(result: ImageUploadResult, keys: number[]) {
      const { refs, files } = result
      reconcile(refs, result.imageSourceIndices, keys)
      store.stageImageUpload(id, result)
      // A HEIC fallback staged as a file also counts as a successful attachment.
      if (refs.length + files.length < images.length) options.onAttachmentFailure?.()
    }
    try {
      await inImageOrder(id, images, progress => store.uploadImagesUnstaged(id, images, progress), stage, reconcile)
    } catch (error) {
      attachmentError(t('Could not attach images'), errorText(error))
    }
  }

  async function attachDocuments(id: string, documents: File[]): Promise<void> {
    try {
      if (!toValue(options.vaultFolder)) throw new Error(t('This project has no folder for uploaded files.'))
      const result = await trackUpload(uploadLabel(documents.map(f => f.name)), totalBytes(documents),
        onProgress => uploadChatAttachments(id, documents, onProgress, postForm))
      for (const failure of result.failures) attachmentError(t('Could not attach {name}').replace('{name}', () => failure.filename), failure.error, { noFix: true })
      store.addPendingFiles(id, result.files)
    } catch (error) {
      attachmentError(t('Could not attach file'), errorText(error))
    }
  }

  async function attachFiles(files: File[]): Promise<void> {
    const id = chatId()
    const images = files.filter(isImageUpload)
    const documents = files.filter(f => !isImageUpload(f))
    await Promise.all([
      documents.length ? attachDocuments(id, documents) : Promise.resolve(),
      images.length ? attachImages(id, images) : Promise.resolve(),
    ])
  }

  /** Drop an image and its `[Image N]` from the prompt; later images move up
   *  one, so their references are renumbered to match what is sent. */
  function removePendingImage(index: number): void {
    const last = imageCount(chatId())
    store.removePendingImage(chatId(), index)
    if (!reviewImages.value) compactImages(index + 1, [0], last)
  }

  function removePendingFile(index: number): void {
    store.removePendingFile(chatId(), index)
  }

  async function importNativeGrant(grant: NativeDropGrant): Promise<void> {
    const id = chatId()
    const { documents, imageIndices } = splitDropNames(grant.names)
    const reconcile = reserveBatch(id, imageIndices)
    const redeem = () => importDesktopDrop(grant.grantId, { chatId: id, projectId: toValue(options.projectId) || '' }, doFetch)
    const transfer = () => documents.length || !imageIndices.length
      ? trackUpload(uploadLabel(documents.length ? documents : [t('files')]), 0, redeem)
      : redeem()
    function stage(result: Awaited<ReturnType<typeof redeem>>, keys: number[]) {
      reconcile(result.imageRefs, result.imageSourceIndices, keys)
      for (const failure of result.failures) {
        attachmentError(t('Could not attach {name}').replace('{name}', () => failure.filename), failure.error, { noFix: true })
      }
      for (const notice of result.notices) store.pushUploadNotice(notice)
      store.addPendingFiles(id, result.files)
      store.addPendingImageRefs(id, result.imageRefs)
    }
    try {
      await inImageOrder(id, imageIndices.map(() => null), transfer, stage, reconcile)
    } catch (error) {
      attachmentError(t('Could not attach file'), errorText(error))
    }
  }
  return {
    ...fileInputs,
    draft,
    input,
    autoResize,
    handlePromptHistoryKey,
    insertTextAtCursor,
    removePendingImage,
    removePendingFile,
    uploads,
    imageChips,
    reviewImages,
    clearDraft,
    persistDraft,
  }
}
