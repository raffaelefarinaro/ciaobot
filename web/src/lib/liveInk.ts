import type { ObjectDirective } from 'vue'
import type { LiveDictation } from './liveDictation'
import type { WritingField } from '../composables/useComposerDictation'
import { isDesktopClient } from './pwaPlatform'
import './liveInk.css'

type LiveInk = Pick<LiveDictation, 'typedRanges' | 'speechCaret'>

// A textarea can't color individual words. Paint a non-interactive copy only
// during capture; the original owns focus, input, selection and accessibility.
function attach(el: WritingField) {
  const ink = document.createElement('div')
  ink.className = 'chat-input live-ink'
  if (isDesktopClient()) ink.style.setProperty('--speech-marker', 'var(--success)')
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
  }
  function fit() {
    if (field && el instanceof HTMLInputElement) {
      const style = getComputedStyle(el)
      ink.style.lineHeight = `${el.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom)}px`
    }
    Object.assign(ink.style, {
      left: `${el.offsetLeft + (field ? el.clientLeft : 0)}px`, top: `${el.offsetTop + (field ? el.clientTop : 0)}px`,
      width: `${el.clientWidth}px`, height: `${el.clientHeight}px`,
    })
    scroll()
  }
  const observer = new ResizeObserver(fit)
  observer.observe(el)
  const suspend = () => el.classList.remove('live-ink-active')
  el.addEventListener('scroll', scroll)
  el.addEventListener('compositionstart', suspend)
  let lastText: string | undefined
  let lastInk: LiveInk | undefined
  return {
    render(state: LiveInk) {
      if ('composing' in el && el.composing) return
      const text = el.value
      if (lastText !== text || lastInk !== state) {
        lastText = text
        lastInk = state
        const { typedRanges, speechCaret } = state
        const fragment = document.createDocumentFragment()
        const marker = document.createElement('span')
        marker.className = 'speech-caret'
        let pos = 0
        // The pending selection can start inside a typed run. Split only
        // the mirror's text node, never the textarea or its selection.
        const appendTo = (parent: ParentNode, end: number) => {
          if (!marker.parentNode && speechCaret <= end) {
            parent.append(text.slice(pos, speechCaret), marker)
            pos = speechCaret
          }
          parent.append(text.slice(pos, end))
          pos = end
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
      observer.disconnect()
      el.removeEventListener('scroll', scroll)
      el.removeEventListener('compositionstart', suspend)
      suspend()
      ink.remove()
    },
  }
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
    layer = attach(el)
    layers.set(el, layer)
  }
  layer.render(state)
}
export { remove as removeLiveInk }
export const vLiveInk: ObjectDirective<HTMLTextAreaElement, LiveInk | undefined> = {
  updated(el, { value }) { renderLiveInk(el, value) },
  beforeUnmount: remove,
}
