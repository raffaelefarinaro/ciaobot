import { watch, type ObjectDirective } from 'vue'
import type { LiveDictation } from './liveDictation'
import type { WritingField } from '../composables/useComposerDictation'
import './liveInk.css'

type LiveInk = Pick<LiveDictation, 'typedRanges' | 'speechCaret'> & { since: number; levels: number[] }

// A textarea can't color individual words. Paint a non-interactive copy only
// during capture; the original owns focus, input, selection and accessibility.
function attach(el: WritingField, recording: LiveInk) {
  const ink = document.createElement('div')
  ink.className = 'chat-input live-ink'
  const marker = document.createElement('span')
  marker.className = 'speech-caret'
  const bars = Array.from({ length: 5 }, () => marker.appendChild(document.createElement('i')))
  const stopLevels = watch(() => recording.levels.slice(-bars.length), samples => {
    bars.forEach((bar, i) => {
      bar.style.height = `${3 + 11 * (samples[i] ?? 0)}px`
    })
  }, { immediate: true })
  function tick() {
    const seconds = Math.floor((performance.now() - recording.since) / 1000)
    marker.dataset.elapsed = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
  }
  tick()
  const clock = window.setInterval(tick, 1000)
  ink.setAttribute('aria-hidden', 'true')
  el.after(ink)
  const field = !el.parentElement?.classList.contains('composer-surface')
  if (field) {
    const style = getComputedStyle(el)
    ink.className = 'field-ink live-ink'
    for (const key of ['padding', 'font', 'line-height', 'letter-spacing', 'text-align', 'text-indent', 'text-wrap', 'tab-size', 'word-spacing']) {
      ink.style.setProperty(key, style.getPropertyValue(key))
    }
    if (el instanceof HTMLInputElement) ink.style.whiteSpace = 'pre'
  }
  const scroll = () => {
    ink.scrollTop = el.scrollTop
    ink.scrollLeft = el.scrollLeft
    if (!el.clientHeight) return
    const target = ink.querySelector('.typing-caret') ?? marker
    const frame = ink.getBoundingClientRect()
    const rect = target.getBoundingClientRect()
    if (rect.bottom > frame.bottom && el.scrollTop + el.clientHeight >= el.scrollHeight - 1) {
      ink.scrollTop += Math.ceil(rect.bottom - frame.bottom)
    }
    if (rect.right > frame.right) ink.scrollLeft += Math.ceil(rect.right - frame.right)
  }
  function fit() {
    if (field && el instanceof HTMLInputElement) {
      const style = getComputedStyle(el)
      ink.style.lineHeight = `${el.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom)}px`
    }
    Object.assign(ink.style, {
      left: `${el.offsetLeft + (field ? el.clientLeft : 0)}px`, top: `${el.offsetTop + (field ? el.clientTop : 0)}px`,
      width: `${el.clientWidth}px`, height: 'auto',
    })
    if (!field) el.style.setProperty('--recording-height', `${Math.min(200, ink.scrollHeight)}px`)
    ink.style.height = `${el.clientHeight}px`
    scroll()
  }
  const observer = new ResizeObserver(fit)
  observer.observe(el)
  const suspend = () => el.classList.remove('live-ink-active')
  el.addEventListener('scroll', scroll)
  el.addEventListener('compositionstart', suspend)
  let lastText: string | undefined
  let lastInk: LiveInk | undefined
  let selection = ''
  // The native field doesn't include the width of the timer. Map a tap
  // through the visible text, keeping browser focus and input on the field.
  function place(event: Event) {
    if (!(event instanceof MouseEvent) || event.detail !== 1 || event.shiftKey || !ink.clientWidth) return
    ink.style.pointerEvents = 'auto'
    ink.style.userSelect = 'text'
    const hit = document.caretRangeFromPoint?.(event.clientX, event.clientY)
    ink.style.removeProperty('pointer-events')
    ink.style.removeProperty('user-select')
    if (!hit || !ink.contains(hit.startContainer)) return
    const range = document.createRange()
    range.selectNodeContents(ink)
    range.setEnd(hit.startContainer, hit.startOffset)
    const pos = range.toString().length
    el.setSelectionRange(pos, pos)
  }
  el.addEventListener('click', place)
  function updateSelection() {
    if (lastInk) layer.render(lastInk)
  }
  el.addEventListener('selectionchange', updateSelection)
  el.addEventListener('focus', updateSelection)
  el.addEventListener('blur', updateSelection)
  const layer = {
    render(state: LiveInk) {
      if ('composing' in el && el.composing) return
      const text = el.value
      const start = document.activeElement === el ? el.selectionStart ?? -1 : -1
      const endSelection = start < 0 ? -1 : el.selectionEnd ?? start
      const key = `${start}:${endSelection}`
      if (lastText !== text || lastInk !== state || selection !== key) {
        selection = key
        lastText = text
        lastInk = state
        const { typedRanges, speechCaret } = state
        const fragment = document.createDocumentFragment()
        marker.remove()
        let pos = 0
        let placed = false
        const appendText = (parent: ParentNode, end: number) => {
          if (!placed && start === endSelection && start !== speechCaret && start >= pos && start <= end) {
            placed = true
            const caret = document.createElement('b')
            caret.className = 'typing-caret'
            parent.append(text.slice(pos, start), caret)
            pos = start
          }
          if (start < endSelection && endSelection > pos && start < end) {
            const selected = document.createElement('mark')
            selected.textContent = text.slice(Math.max(pos, start), Math.min(endSelection, end))
            parent.append(text.slice(pos, Math.max(pos, start)), selected)
            pos = Math.min(endSelection, end)
          }
          parent.append(text.slice(pos, end))
          pos = end
        }
        // The pending selection can start inside a typed run. Split only
        // the mirror's text node, never the textarea or its selection.
        const appendTo = (parent: ParentNode, end: number) => {
          if (!marker.parentNode && speechCaret <= end) {
            appendText(parent, speechCaret)
            parent.append(marker)
          }
          appendText(parent, end)
        }
        for (const { start, end } of typedRanges) {
          appendTo(fragment, start)
          const typed = document.createElement('span')
          appendTo(typed, end)
          fragment.append(typed)
        }
        appendTo(fragment, text.length)
        if (text.endsWith('\n')) fragment.append('\u200b')
        ink.replaceChildren(fragment)
      }
      el.classList.add('live-ink-active')
      fit()
    },
    dispose() {
      window.clearInterval(clock)
      stopLevels()
      el.removeEventListener('click', place)
      el.removeEventListener('selectionchange', updateSelection)
      el.removeEventListener('focus', updateSelection)
      el.removeEventListener('blur', updateSelection)
      el.style.removeProperty('--recording-height')
      observer.disconnect()
      el.removeEventListener('scroll', scroll)
      el.removeEventListener('compositionstart', suspend)
      suspend()
      ink.remove()
    },
  }
  return layer
}

const layers = new WeakMap<WritingField, ReturnType<typeof attach>>()
function remove(el: WritingField) {
  layers.get(el)?.dispose()
  layers.delete(el)
}
/** Paint typed ranges and the speech insertion point; none removes the layer. */
export function renderLiveInk(el: WritingField, state: LiveInk | undefined) {
  if (!state || typeof ResizeObserver === 'undefined') return remove(el)
  let layer = layers.get(el)
  if (!layer) {
    layer = attach(el, state)
    layers.set(el, layer)
  }
  layer.render(state)
}
export { remove as removeLiveInk }
export const vLiveInk: ObjectDirective<HTMLTextAreaElement, LiveInk | undefined> = {
  updated(el, { value }) { renderLiveInk(el, value) },
  beforeUnmount: remove,
}
