// Type-to-comment: with a selection live, the next keystroke opens the comment
// composer instead of doing nothing.
//
// The floating "Comment" pill stays — it's the discoverable path — but once you
// know the gesture, selecting and typing is one step instead of two. Modelled on
// document editors: the selection captures the keyboard until you dismiss it.
//
// Two entry points, both gated on `isActive()` (a selection is anchored and no
// draft is open yet):
//   - a printable character opens the composer seeded with that character
//   - a paste opens it seeded with clipboard text and passes images to the popover
//
// Keystrokes aimed at a field (the chat composer, the comment textarea itself,
// a search box) are left alone, so this never steals typing from a focused
// input.
import { onBeforeUnmount, onMounted, shallowRef, watchPostEffect } from 'vue'
import { isImageUpload } from '../lib/chatAttachments'

export type TypeToCommentOptions = {
  /** True when a selection is anchored and no comment draft is open yet. */
  isActive: () => boolean
  /** Open the composer, seeded with `initialText` (may be empty). */
  open: (initialText: string) => void
  draft: () => object | null
  popover: () => { attach(files: File[]): void } | null
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  return !!target.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"]')
}

/** True for a keystroke that should start a comment: one printable character,
 *  no modifiers, not a space (which stays a scroll key) and not mid-IME. */
function isTypeThrough(e: KeyboardEvent): boolean {
  // Safari reports a key that starts IME composition as keyCode 229 without
  // setting isComposing.
  if (e.metaKey || e.ctrlKey || e.altKey || e.isComposing || e.keyCode === 229) return false
  if (e.key === ' ') return false
  return Array.from(e.key).length === 1
}

export function useTypeToComment(options: TypeToCommentOptions): void {
  // Chat loads its popover asynchronously; file viewers keep it mounted.
  // Wait for the opening render in both cases, and never seed a later draft.
  const seed = shallowRef<{ draft: object; files: File[] } | null>(null)
  watchPostEffect(() => {
    const pending = seed.value
    if (!pending) return
    if (options.draft() !== pending.draft) {
      seed.value = null
      return
    }
    const popover = options.popover()
    if (!popover) return
    seed.value = null
    void popover.attach(pending.files)
  })

  function onKeydown(e: KeyboardEvent): void {
    if (!options.isActive() || isEditableTarget(e.target)) return
    // Cmd/Ctrl+V arrives as a paste event instead, with the clipboard attached.
    if (!isTypeThrough(e)) return
    e.preventDefault()
    options.open(e.key)
  }

  function onPaste(e: ClipboardEvent): void {
    if (!options.isActive() || isEditableTarget(e.target)) return
    const data = e.clipboardData
    if (!data || e.defaultPrevented) return
    const text = data.getData('text/plain')
    const files = Array.from(data.files ?? []).filter(isImageUpload)
    if (!text.trim() && !files.length) return
    e.preventDefault()
    options.open(text)
    const draft = options.draft()
    if (draft && files.length) seed.value = { draft, files }
  }

  onMounted(() => {
    document.addEventListener('keydown', onKeydown)
    document.addEventListener('paste', onPaste)
  })
  onBeforeUnmount(() => {
    document.removeEventListener('keydown', onKeydown)
    document.removeEventListener('paste', onPaste)
  })
}
