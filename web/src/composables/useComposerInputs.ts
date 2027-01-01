import { t } from '../i18n'
import { getCurrentScope, onScopeDispose, ref, type Ref } from 'vue'
import type { UploadProgressHandler } from '../lib/chatAttachments'
import { clearNativeDropCapture, dropHost, requestNativeDropGrant, type DropZone, type NativeDropGrant } from '../lib/nativeDrop'

// A composer can unmount before the file operation finishes or the user
// returns to their Home draft. Neither lifetime belongs to the active pane.
export const retainedHomeDrafts = new WeakMap<object, () => boolean>()
let fileOperations = 0
export function composerFilesPending() { return fileOperations > 0 }

interface ComposerInputOptions {
  files: (files: File[]) => void | Promise<void>
  native: (grant: NativeDropGrant) => void | Promise<void>
  beginInPlace: () => (grant: NativeDropGrant) => void | Promise<void>
  inPlacePending?: Ref<number>
  error: (title: string, detail: string) => void
  hostWindow?: Parameters<typeof dropHost>[0]
}

/** Both surfaces read file input the same way. The caller decides whether to
 * upload to an existing chat or stage until the destination exists. */
export function useComposerFileInputs(options: ComposerInputOptions) {
  const hostWindow = options.hostWindow ?? (globalThis as unknown as Parameters<typeof dropHost>[0])
  const host = dropHost(hostWindow)
  const dragOver = ref(false)
  const hoverZone = ref<DropZone | null>(null)
  const inPlacePending = options.inPlacePending ?? ref(0)

  async function handleFileSelect(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement
    if (!input.files?.length) return
    const files = Array.from(input.files)
    input.value = ''
    await options.files(files)
  }

  async function handlePaste(event: ClipboardEvent): Promise<void> {
    const items = Array.from(event.clipboardData?.items || []).filter(item => item.type.startsWith('image/'))
    if (!items.length) return
    event.preventDefault()
    await options.files(items.flatMap(item => {
      const file = item.getAsFile()
      return file ? [file] : []
    }))
  }

  async function useInPlace(op: 'grant' | 'pick'): Promise<void> {
    const applyGrant = options.beginInPlace()
    inPlacePending.value++
    fileOperations++
    try {
      const grant = await requestNativeDropGrant(op, hostWindow)
      if (!grant) {
        if (op === 'grant') throw new Error(t('The app did not see the dropped files. Drop them again.'))
        return
      }
      await applyGrant(grant)
    } catch (error) {
      options.error(t('Could not use the file in place'), error instanceof Error ? error.message : String(error))
    } finally {
      inPlacePending.value--
      fileOperations--
    }
  }

  async function pickInPlace(): Promise<void> {
    if (host === 'native') await useInPlace('pick')
  }

  // Finder can cancel without sending a final leave. Each file dragover
  // renews the hint while the drag is still active.
  let expiry: ReturnType<typeof setTimeout> | undefined
  let expiredInPlace = false
  if (getCurrentScope()) onScopeDispose(() => clearTimeout(expiry))

  function handleNativeFileDragEnter(): void {
    clearTimeout(expiry)
    expiredInPlace = false
    expiry = setTimeout(() => {
      expiredInPlace = hoverZone.value === 'in-place'
      handleNativeFileDragLeave()
    }, 3000)
    dragOver.value = true
  }

  function handleNativeFileDragLeave(): void {
    clearTimeout(expiry)
    dragOver.value = false
    hoverZone.value = null
  }

  function handleNativeFileDrop(event: Event): void {
    handleNativeFileDragLeave()
    const detail = (event as CustomEvent<{ grantId?: string; names?: string[]; error?: string }>).detail || {}
    if (detail.error || !detail.grantId) {
      options.error(t('Could not attach file'), detail.error || t('The native file-drop grant was missing.'))
      return
    }
    void options.native({ grantId: detail.grantId, names: detail.names || [] })
  }

  async function handleDrop(event: DragEvent, zone: DropZone | null = null): Promise<void> {
    handleNativeFileDragLeave()
    if (zone === 'in-place' && host === 'native') {
      await useInPlace('grant')
      return
    }
    if (host === 'native') clearNativeDropCapture(hostWindow)
    // A late release over a vanished in-place target must never upload a copy.
    if (!zone && expiredInPlace) {
      expiredInPlace = false
      options.error(t('Could not attach file'), t('The app did not see the dropped files. Drop them again.'))
      return
    }
    const transfer = event.dataTransfer
    if (!transfer) return

    // Capture DataTransfer contents before any asynchronous work.
    const files: File[] = []
    let hasFolder = false
    const items = Array.from(transfer.items || [])
    if (items.length) {
      for (const item of items) {
        if (item.kind !== 'file') continue
        if (item.webkitGetAsEntry?.()?.isDirectory) {
          hasFolder = true
          continue
        }
        const file = item.getAsFile()
        if (file) files.push(file)
      }
    } else {
      files.push(...Array.from(transfer.files || []))
    }

    if (hasFolder) options.error(t('Could not attach folder'), host === 'native'
      ? t('Only files are copied. Drop a folder on "Use in place" to hand the agent its path.')
      : t('Only files are copied. Drop individual files instead.'))
    await options.files(files)
  }

  return {
    dropHost: host, dragOver, hoverZone, inPlacePending, handleFileSelect, handlePaste,
    handleDrop, pickInPlace, handleNativeFileDragEnter, handleNativeFileDragLeave, handleNativeFileDrop,
  }
}

export function composerInsertion(text: string, token: string, start = text.length, end = start) {
  const before = text.slice(0, start)
  const prefix = before && !/\s$/.test(before) ? ' ' : ''
  const inserted = `${before}${prefix}${token}`
  const after = text.slice(end)
  const separator = /^\s/.test(after) ? '' : ' '
  return { text: inserted + separator + after, caret: inserted.length + 1 }
}

// An empty slot has no known insertion. Only an unchanged insertion is ours
// to edit. Losing this transient evidence (e.g. reload) defaults to review.
export type ImageReservations = (string | undefined)[]

/** Keep the DOM in sync so a second selection starts after the first reservation. */
export function reserveImageRefs(slots: ImageReservations, text: string, first: number, count: number, el?: HTMLTextAreaElement | null): string {
  if (!count) return text
  slots.length = first
  const tokens: string[] = []
  for (let n = first; n < first + count; n++) {
    const token = `[Image ${n}]`
    if (!text.includes(token)) {
      slots[n] = text
      tokens.push(token)
    }
  }
  if (!tokens.length) return text
  const at = el?.value === text ? el.selectionStart : text.length
  // Attaching an image must not delete the selected words even on failure.
  const insertion = composerInsertion(text, tokens.join(' '), at, at)
  slots.forEach((snapshot, n) => { if (snapshot === text) slots[n] = insertion.text })
  if (el && el.value === text) {
    el.value = insertion.text
    el.setSelectionRange(insertion.caret, insertion.caret)
  }
  return insertion.text
}

/** Deletion and renumbering require the same evidence of ownership. */
export function reconcileImageRefs(
  slots: ImageReservations, text: string, first: number, missing: number[], last: number, el?: HTMLTextAreaElement | null,
): string | null {
  if (!missing.length) return text
  for (const [token, digits] of text.matchAll(/\[Image (\d+)\]/g)) {
    const n = Number(digits)
    if (n < first + missing[0] || n > last) continue
    if (digits !== String(n) || slots[n] !== text || text.indexOf(token) !== text.lastIndexOf(token)) return null
  }
  const updated = compactImageRefs(text, first, missing, last, el)
  for (const i of [...missing].reverse()) slots.splice(first + i, 1)
  slots.forEach((snapshot, n) => { if (snapshot === text) slots[n] = updated })
  return updated
}

/** A full legacy result is ordered. A partial result needs positions:
 * neither filenames (which may repeat) nor a count identifies survivors. */
export function missingImageSlots(reserved: number[], count: number, sources?: number[]): number[] | null {
  if (sources === undefined && count === reserved.length) return []
  if (!count) return reserved.map((_, i) => i)
  if (!Array.isArray(sources) || sources.length !== count ||
    !sources.every((n, i) => reserved.includes(n) && (i === 0 || n > sources[i - 1]))) return null
  return reserved.flatMap((n, i) => sources.includes(n) ? [] : [i])
}

/** Only touch actual reservations. Map both ends of the current selection
 * through the token edits before Vue synchronizes the textarea. */
export function compactImageRefs(
  text: string, first: number, missing: number[], last: number, el?: HTMLTextAreaElement | null,
): string {
  if (!missing.length) return text
  const field = el?.value === text ? el : null
  const direction = field?.selectionDirection
  const range = [field?.selectionStart ?? 0, field?.selectionEnd ?? 0]
  const original = text
  for (const slot of [...missing].reverse()) {
    const removed = first + slot
    let delta = 0
    const edit = (match: string, replacement: string, offset: number) => {
      const start = offset + delta
      const difference = replacement.length - match.length
      range.forEach((p, i) => {
        if (p > start) range[i] = p >= start + match.length ? p + difference : Math.min(p, start + replacement.length)
      })
      delta += difference
      return replacement
    }
    text = text.replace(new RegExp(`( ?)\\[Image ${removed}\\]( ?)`, 'g'),
      (match, a: string, b: string, offset: number) => edit(match, a && b ? ' ' : '', offset))
    delta = 0
    text = text.replace(/\[Image ([1-9]\d*)\]/g, (match, digits: string, offset: number) => {
      const n = Number(digits)
      return n > removed && n <= last ? edit(match, `[Image ${n - 1}]`, offset) : match
    })
    last--
  }
  if (field && original !== text) {
    field.value = text
    field.setSelectionRange(range[0], range[1], direction)
  }
  return text
}

export function resizeComposerInput(input?: HTMLTextAreaElement): void {
  if (!input) return
  const bar = input.closest('.input-bar')
  input.style.height = 'auto'
  // A wrapped placeholder can inflate scrollHeight in WebKit. Keep the
  // natural one-row height until there is actual draft text to measure.
  if (!input.value) {
    bar?.classList.remove('tall')
    return
  }
  const height = input.scrollHeight
  input.style.height = `${Math.min(Math.max(height, 44), 200)}px`
  // Hysteresis keeps buttons from flickering when text is near the threshold.
  if (height >= 120) bar?.classList.add('tall')
  else if (height < 80) bar?.classList.remove('tall')
}

/** Finder returns a single-use grant for the whole selection. Reserve its
 * image positions until the server splits it into individual attachments. */
export function draftImages<T extends { image: boolean; grantImages?: number[] }>(items: T[]): T[] {
  return items.flatMap(item => item.grantImages?.map(() => item) ?? (item.image ? [item] : []))
}

/** A null image is a Finder reservation with no local preview. */
export interface ComposerUpload { id: number; itemId?: number; image?: File | null; label: string; loaded: number; total: number }

export function useComposerUploads() {
  const uploads = ref<ComposerUpload[]>([])
  let seq = 0

  async function trackUpload<T>(
    target: string | { id: number; name: string },
    total: number,
    run: (onProgress: UploadProgressHandler) => Promise<T>,
  ): Promise<T> {
    const id = ++seq
    const identity = typeof target === 'string' ? { label: target } : { label: target.name, itemId: target.id }
    uploads.value = [...uploads.value, { id, ...identity, loaded: 0, total }]
    const onProgress: UploadProgressHandler = (loaded, nextTotal) => {
      uploads.value = uploads.value.map(upload => upload.id === id ? { ...upload, loaded, total: nextTotal } : upload)
    }
    fileOperations++
    try {
      return await run(onProgress)
    } finally {
      fileOperations--
      uploads.value = uploads.value.filter(upload => upload.id !== id)
    }
  }
  return { uploads, trackUpload }
}
