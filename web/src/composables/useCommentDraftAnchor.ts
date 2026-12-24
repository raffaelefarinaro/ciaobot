import { onScopeDispose, ref, watch } from 'vue'

type Point = { top: number; left: number }

export function useCommentDraftAnchor() {
  const draftAnchor = ref<Point | null>(null)
  const offsets = new Map<Element, Point>()
  let root: Element | null = null
  let observer: ResizeObserver | undefined

  // A late font or image can reflow the document without changing scrollTop.
  // Measure the painted selection, since wrapping it replaced the Range.
  function align() {
    const anchor = draftAnchor.value
    const marks = root?.querySelectorAll('.comment-highlight[data-comment-id="__draft__"]')
    if (!anchor || !marks?.length) return
    const rects = marks[marks.length - 1].getClientRects()
    const end = rects[rects.length - 1]
    if (end) {
      anchor.top = end.bottom + 2
      anchor.left = end.right + 6
    }
  }

  function move(event: Event) {
    const anchor = draftAnchor.value
    const target = event.target === document ? document.scrollingElement : event.target
    if (!anchor || !(target instanceof Element)) return
    const old = offsets.get(target)
    if (!old) return
    anchor.top += old.top - target.scrollTop
    anchor.left += old.left - target.scrollLeft
    old.top = target.scrollTop
    old.left = target.scrollLeft
    align()
  }

  function reset() {
    window.removeEventListener('scroll', move, true)
    offsets.clear()
    observer?.disconnect()
    root = null
  }
  watch(draftAnchor, reset, { flush: 'sync' })
  onScopeDispose(reset)

  // Painting the draft replaces selected text nodes, invalidating the Range.
  // Keep the scroll offsets of its ancestors instead, including nested code
  // blocks. Always move from the original point so clamping is reversible.
  function followSelection(point: Point, range: Range | null, content?: Element | null) {
    draftAnchor.value = point
    if (!range) return
    root = content ?? null
    if (root && typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(align)
      observer.observe(root)
    }
    const end = range.endContainer
    for (let el = end instanceof Element ? end : end.parentElement; el; el = el.parentElement) {
      offsets.set(el, { top: el.scrollTop, left: el.scrollLeft })
    }
    window.addEventListener('scroll', move, true)
  }

  return { draftAnchor, followSelection }
}
