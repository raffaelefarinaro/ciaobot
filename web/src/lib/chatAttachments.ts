import { t } from '../i18n'

/** Keep paths containing spaces or punctuation intact in the chat prompt. */
export function formatAttachedFilePath(path: string): string {
  if (/[\r\n`]/.test(path)) return JSON.stringify(path)
  return `\`${path}\``
}

const FILE_REF_RE = /^drop_[0-9a-f]{32}$/
const TOKEN_RE = /^ciao-drop:(drop_[0-9a-f]{32})$/
const ATTACHED_HEADER = 'Attached files:'
const BLOCK_RE = /(?:^|\n\n)Attached files:\n((?:- .+(?:\n|$))+)$/
const LINE_RE = /^- (.+?): `(.+)`$/

type FileRef = { ref: string; name?: string; outside?: boolean; sensitive?: boolean; path?: string }
export type UploadFailure = { filename: string; error: string }
/** A file the engine kept, but not the way it was sent (a HEIC photo it could not convert). */
export type UploadNotice = { filename: string; message: string }

const HEIF_NAME_RE = /\.(heic|heif|heics|heifs|hif)$/i

/** Finder grants expose names only. Match the engine's desktop-drop suffixes
 * until it returns the actual image refs (a HEIC can come back as a file). */
export function splitDropNames(names: string[]) {
  const documents: string[] = []
  const imageIndices: number[] = []
  names.forEach((name, index) => {
    if (HEIF_NAME_RE.test(name) || /\.(png|jpe?g|gif|webp)$/i.test(name)) imageIndices.push(index)
    else documents.push(name)
  })
  return { documents, imageIndices }
}

/** Whether a picked, dropped or pasted file uploads as an image. Some browsers
 *  send an iPhone photo (HEIC) with an empty type; the engine converts it to
 *  JPEG, so it goes with the images rather than the document files. */
export function isImageUpload(file: File): boolean {
  return file.type.startsWith('image/') || HEIF_NAME_RE.test(file.name)
}

export type UploadProgressHandler = (loaded: number, total: number) => void
export interface FormPostResult { status: number; body: unknown }
export type FormPoster = (url: string, form: FormData, onProgress?: UploadProgressHandler) => Promise<FormPostResult>
/** A file the server stored for a chat, staged in the composer before send.
 *  `inPlace`: a desktop drop used where it is (nothing copied), with the
 *  engine-validated `path` the send uses as it is (the opaque ref expires
 *  after 10 minutes or an engine restart); `outside`: the path is outside the
 *  chat's own folders; `sensitive`: it is in a folder that holds credentials. */
export interface AttachedFile {
  ref: string
  name: string
  inPlace?: boolean
  path?: string
  outside?: boolean
  sensitive?: boolean
}

export function sensitiveAttachmentNotice(files: Pick<AttachedFile, 'name' | 'sensitive'>[]): { chat_id: string; title: string; body: string } | undefined {
  const sensitive = files.filter(file => file.sensitive)
  if (!sensitive.length) return
  return {
    chat_id: '',
    title: sensitive.length === 1
      ? t('{name} is in a folder that holds secrets').replace('{name}', () => sensitive[0].name ?? '')
      : t('{n} items are in folders that hold secrets').replace('{n}', String(sensitive.length)),
    body: t('Keys and credentials live there. Remove the path unless the agent should read it: the permission mode decides, and bypass reads it without asking.'),
  }
}

/** An engine-validated absolute path that quotes safely, or undefined. */
function inPlacePath(value: unknown): string | undefined {
  return typeof value === 'string' && value.startsWith('/') && !/[\x00-\x1f\x7f\x85\u2028\u2029`]/.test(value)
    ? value
    : undefined
}
/** An attachment parsed back out of a sent message (token before expansion, path after). */
export interface MessageAttachment { name: string; ref: string | null; path: string | null }

export interface AttachmentUploadResult {
  /** Files the server stored, ready to stage on the chat. */
  files: AttachedFile[]
  /** Image refs to stage on the chat, from a desktop drop. */
  imageRefs: string[]
  /** Positions in the original Finder selection, parallel to imageRefs. */
  imageSourceIndices?: number[]
  /** Per-file failures the server reported alongside a successful request. */
  failures: UploadFailure[]
  /** Files attached differently from how they were sent, to tell the user about. */
  notices: UploadNotice[]
}

export interface ImageUploadResult {
  /** Image refs the engine stored. */
  refs: string[]
  /** Original multipart positions, parallel to refs, including gaps for failures. */
  imageSourceIndices?: number[]
  /** Photos the engine kept as plain files because it could not convert them. */
  files: AttachedFile[]
  notices: UploadNotice[]
  /** Images the engine refused, e.g. over its size limit. The request still
   *  succeeds (HTTP 200), so these must be shown or the image goes missing. */
  failures: UploadFailure[]
}

/** Read `POST /api/chats/{id}/images`: one entry per file, with a `ref`, or a
 *  `file_ref` and a `notice` for a HEIC photo kept as a file, or an `error`. */
export function parseImageUploadResults(body: unknown, expectedCount?: number): ImageUploadResult {
  const entries = Array.isArray(body)
    ? (body as { ref?: string; file_ref?: FileRef; notice?: string; filename?: string; error?: unknown }[])
    : []
  const imageSourceIndices = entries.flatMap((entry, index) => typeof entry.ref === 'string' && entry.ref ? [index] : [])
  return {
    refs: imageSourceIndices.map(index => entries[index].ref!),
    imageSourceIndices: expectedCount == null || expectedCount === entries.length ? imageSourceIndices : undefined,
    files: attachedFiles(entries.flatMap(e => (e.file_ref ? [e.file_ref] : []))),
    notices: entries
      .filter(e => e.file_ref && typeof e.notice === 'string')
      .map(e => ({ filename: cleanName(e.filename), message: e.notice as string })),
    failures: entries
      .filter(e => e.error !== undefined && e.error !== null && !e.ref && !e.file_ref)
      .map(e => ({
        filename: cleanName(e.filename),
        error: typeof e.error === 'string' && e.error.trim() ? e.error.trim() : t('The engine could not store this image.'),
      })),
  }
}

/** POST a multipart form with upload progress (fetch cannot report it). */
export function postFormWithProgress(
  url: string,
  form: FormData,
  onProgress: UploadProgressHandler = () => {},
  createXhr: () => XMLHttpRequest = () => new XMLHttpRequest(),
): Promise<FormPostResult> {
  return new Promise((resolve, reject) => {
    const xhr = createXhr()
    xhr.open('POST', url)
    xhr.upload.onprogress = (event) => { if (event.lengthComputable) onProgress(event.loaded, event.total) }
    xhr.onload = () => {
      let body: unknown = {}
      try { body = JSON.parse(xhr.responseText) } catch { body = {} }
      resolve({ status: xhr.status, body })
    }
    xhr.onerror = () => reject(new Error(t('Upload failed: the connection was interrupted.')))
    xhr.onabort = () => reject(new Error(t('Upload cancelled.')))
    xhr.send(form)
  })
}

function cleanName(name: unknown): string {
  const text = typeof name === 'string' ? name.replace(/[\r\n`]/g, ' ').trim() : ''
  return text || 'file'
}

function attachedFiles(entries: FileRef[] | undefined): AttachedFile[] {
  return (entries || [])
    .filter(entry => typeof entry.ref === 'string' && FILE_REF_RE.test(entry.ref))
    .map(entry => ({ ref: entry.ref, name: cleanName(entry.name) }))
}

/** Keep Markdown code indentation so examples cannot become slash commands. */
export function trimPrompt(text: string): string {
  const body = text.trimEnd().replace(/^\s*[\r\n]/, '')
  return /^( {4}| {0,3}\t)/.test(body) ? body : body.trimStart()
}

/** The labelled block a send appends; the engine expands each token in place. */
export function composeAttachmentBlock(files: AttachedFile[]): string {
  if (!files.length) return ''
  return [ATTACHED_HEADER, ...files.map(f => {
    const target = f.inPlace && f.path ? f.path : `ciao-drop:${f.ref}`
    return `- ${cleanName(f.name)}: ${formatAttachedFilePath(target)}`
  })].join('\n')
}

/** Split a user message into its text and the trailing attachment block (token or expanded-path form). */
export function splitAttachmentBlock(content: string): { text: string; attachments: MessageAttachment[] } {
  if (!content.includes(ATTACHED_HEADER)) return { text: content, attachments: [] }
  const trimmed = content.trimEnd()
  const match = BLOCK_RE.exec(trimmed)
  if (!match) return { text: content, attachments: [] }
  const attachments: MessageAttachment[] = []
  for (const line of match[1].split('\n')) {
    if (!line) continue
    const parts = LINE_RE.exec(line)
    if (!parts) return { text: content, attachments: [] }
    const token = TOKEN_RE.exec(parts[2])
    attachments.push({ name: parts[1], ref: token ? token[1] : null, path: token ? null : parts[2] })
  }
  return { text: trimmed.slice(0, match.index).trimEnd(), attachments }
}

/** Upload non-image files as a chat's attachments (into its project folder). */
export async function uploadChatAttachments(
  chatId: string,
  files: File[],
  onProgress?: UploadProgressHandler,
  post: FormPoster = postFormWithProgress,
): Promise<AttachmentUploadResult> {
  const form = new FormData()
  files.forEach((file, index) => form.append(`file${index}`, file, file.name))
  const { status, body } = await post(`/api/chats/${encodeURIComponent(chatId)}/attachments?opaque=1`, form, onProgress)
  const result = (body || {}) as { file_refs?: FileRef[]; errors?: UploadFailure[]; error?: string }
  if (status < 200 || status >= 300) throw new Error(result.error || t('Upload failed (HTTP {status})').replace('{status}', String(status)))
  return { files: attachedFiles(result.file_refs), imageRefs: [], failures: result.errors || [], notices: [] }
}

type DropTarget = { chatId: string; projectId: string }

async function consumeDesktopDrop(
  grantId: string,
  target: DropTarget,
  fetchImpl: typeof fetch,
  mode: 'import' | 'in_place',
) {
  const response = await fetchImpl('/api/desktop-drop', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    redirect: 'manual',
    body: JSON.stringify({
      grant_id: grantId,
      project_id: target.projectId,
      chat_id: target.chatId,
      ...(mode === 'in_place' ? { mode } : {}),
    }),
  })
  const result = await response.json().catch(() => ({})) as {
    file_refs?: FileRef[]; image_refs?: string[]; image_source_indices?: number[]; errors?: UploadFailure[]; notices?: UploadNotice[]; error?: string
  }
  if (!response.ok) throw new Error(result.error || t('Native file import failed (HTTP {status})').replace('{status}', String(response.status)))
  return result
}

export async function readDesktopPaths(grantId: string, target: DropTarget, fetchImpl: typeof fetch = fetch) {
  const result = await consumeDesktopDrop(grantId, target, fetchImpl, 'in_place')
  const failures = result.errors || []
  const paths: string[] = []
  const sensitive: { name: string; sensitive: true }[] = []
  for (const entry of result.file_refs || []) {
    const path = inPlacePath(entry.path)
    const name = cleanName(entry.name)
    if (path) {
      paths.push(formatAttachedFilePath(path))
      if (entry.sensitive) sensitive.push({ name, sensitive: true })
    } else {
      failures.push({ filename: name, error: t('The engine did not return a usable absolute path.') })
    }
  }
  return { token: paths.join(' '), failures, notice: sensitiveAttachmentNotice(sensitive) }
}

export async function importDesktopDrop(
  grantId: string, target: DropTarget, fetchImpl: typeof fetch = fetch,
): Promise<AttachmentUploadResult> {
  const result = await consumeDesktopDrop(grantId, target, fetchImpl, 'import')
  return {
    files: attachedFiles(result.file_refs),
    imageRefs: result.image_refs || [],
    imageSourceIndices: result.image_source_indices,
    failures: result.errors || [],
    notices: result.notices || [],
  }
}
