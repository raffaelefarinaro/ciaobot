import { onScopeDispose, ref, watch } from 'vue'

type Point = { top: number; left: number }

export function useCommentDraftAnchor() {
  const draftAnchor = ref<Point | null>(null)
  const offsets = new Map<Element, Point>()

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
  }

  function reset() {
    window.removeEventListener('scroll', move, true)
    offsets.clear()
  }
  watch(draftAnchor, reset, { flush: 'sync' })
  onScopeDispose(reset)

  // Painting the draft replaces selected text nodes, invalidating the Range.
  // Keep the scroll offsets of its ancestors instead, including nested code
  // blocks. Always move from the original point so clamping is reversible.
  function followSelection(point: Point, range: Range | null) {
    draftAnchor.value = point
    if (!range) return
    const end = range.endContainer
    for (let el = end instanceof Element ? end : end.parentElement; el; el = el.parentElement) {
      offsets.set(el, { top: el.scrollTop, left: el.scrollLeft })
    }
    window.addEventListener('scroll', move, true)
  }

  return { draftAnchor, followSelection }
}
