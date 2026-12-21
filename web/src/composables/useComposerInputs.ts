import { ref, type Ref } from 'vue'
import type { UploadProgressHandler } from '../lib/chatAttachments'
import { clearNativeDropCapture, dropHost, requestNativeDropGrant, type DropZone, type NativeDropGrant } from '../lib/nativeDrop'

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
    try {
      const grant = await requestNativeDropGrant(op, hostWindow)
      if (!grant) {
        if (op === 'grant') throw new Error('The app did not see the dropped files. Drop them again.')
        return
      }
      await applyGrant(grant)
    } catch (error) {
      options.error('Could not use the file in place', error instanceof Error ? error.message : String(error))
    } finally {
      inPlacePending.value--
    }
  }

  async function pickInPlace(): Promise<void> {
    if (host === 'native') await useInPlace('pick')
  }

  function handleNativeFileDragEnter(): void {
    dragOver.value = true
  }

  function handleNativeFileDragLeave(): void {
    dragOver.value = false
    hoverZone.value = null
  }

  function handleNativeFileDrop(event: Event): void {
    handleNativeFileDragLeave()
    const detail = (event as CustomEvent<{ grantId?: string; names?: string[]; error?: string }>).detail || {}
    if (detail.error || !detail.grantId) {
      options.error('Could not attach file', detail.error || 'The native file-drop grant was missing.')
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

    if (hasFolder) options.error('Could not attach folder', host === 'native'
      ? 'Only files are copied. Drop a folder on "Use in place" to hand the agent its path.'
      : 'Only files are copied. Drop individual files instead.')
    await options.files(files)
  }

  return {
    dropHost: host, dragOver, hoverZone, inPlacePending, handleFileSelect, handlePaste,
    handleDrop, pickInPlace, handleNativeFileDragEnter, handleNativeFileDragLeave, handleNativeFileDrop,
  }
}

/** Remove `[Image removed]` (with one adjoining space) and shift every higher
 *  `[Image N]` down by one. */
export function renumberImageRefs(text: string, removed: number): string {
  return text
    .replace(new RegExp(`( ?)\\[Image ${removed}\\]( ?)`, 'g'), (_m, a: string, b: string) => (a && b ? ' ' : ''))
    .replace(/\[Image (\d+)\]/g, (m, n: string) => (Number(n) > removed ? `[Image ${Number(n) - 1}]` : m))
}

export function composerInsertion(text: string, token: string, start = text.length, end = start) {
  const before = text.slice(0, start)
  const prefix = before && !/\s$/.test(before) ? ' ' : ''
  const inserted = `${before}${prefix}${token}`
  const after = text.slice(end)
  const separator = /^\s/.test(after) ? '' : ' '
  return { text: inserted + separator + after, caret: inserted.length + 1 }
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
    try {
      return await run(onProgress)
    } finally {
      uploads.value = uploads.value.filter(upload => upload.id !== id)
    }
  }
  return { uploads, trackUpload }
}
