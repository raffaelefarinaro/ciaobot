import { nextTick, type ObjectDirective } from 'vue'
import type { LiveDictation } from './liveDictation'
import type { WritingField } from '../composables/useComposerDictation'
import './liveInk.css'

type LiveInk = Pick<LiveDictation, 'typedRanges' | 'speechCaret'>

// A textarea can't color individual words. Paint a non-interactive copy only
// during capture; the original owns focus, input, selection and accessibility.
function attach(el: WritingField) {
  const host = el.parentElement!
  const ink = document.createElement('div')
  ink.className = 'chat-input live-ink'
  const marker = document.createElement('span')
  marker.className = 'speech-caret'
  const stem = document.createElement('span')
  stem.className = 'dictation-stem'
  stem.setAttribute('aria-hidden', 'true')
  ink.setAttribute('aria-hidden', 'true')
  el.after(ink, stem)
  const field = !host.classList.contains('composer-surface')
  if (field) ink.className = 'field-ink live-ink'
  function copyStyle() {
    const style = getComputedStyle(el)
    for (const key of ['padding', 'font', 'line-height', 'letter-spacing', 'text-align', 'text-indent', 'text-wrap', 'tab-size', 'word-spacing']) {
      ink.style.setProperty(key, style.getPropertyValue(key))
    }
    if (el instanceof HTMLInputElement) {
      ink.style.whiteSpace = 'pre'
      ink.style.lineHeight = `${el.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom)}px`
    }
  }
  const variables = ['--wave-left', '--wave-width', '--wave-top', '--wave-tip']
  let foldDistance = 0
  const scroll = () => {
    ink.scrollTop = el.scrollTop
    ink.scrollLeft = el.scrollLeft
    if (!el.clientHeight) return
    const frame = ink.getBoundingClientRect()
    const rect = marker.getBoundingClientRect()
    const x = ink.offsetLeft + Math.max(3, Math.min(ink.clientWidth - 4, rect.left - frame.left))
    const y = ink.offsetTop + Math.max(2, Math.min(ink.clientHeight - 4, rect.top - frame.top))
    const width = Math.min(138, ink.clientWidth)
    const left = Math.max(ink.offsetLeft, Math.min(ink.offsetLeft + ink.clientWidth - width, x - width / 2))
    const top = field ? el.offsetTop - 24 : -32
    const bottom = top + (field ? 22 : 36)
    foldDistance = Math.max(0, y - bottom)
    host.style.setProperty('--wave-left', `${left}px`)
    host.style.setProperty('--wave-width', `${width}px`)
    host.style.setProperty('--wave-top', `${top}px`)
    host.style.setProperty('--wave-tip', `${x - left}px`)
    Object.assign(stem.style, { left: `${x}px`, top: `${bottom}px`, height: `${foldDistance}px` })
  }
  function fit() {
    if (field) copyStyle()
    Object.assign(ink.style, {
      left: `${el.offsetLeft + (field ? el.clientLeft : 0)}px`, top: `${el.offsetTop + (field ? el.clientTop : 0)}px`,
      width: `${el.clientWidth}px`, height: `${el.clientHeight}px`,
    })
    scroll()
  }
  const observer = new ResizeObserver(fit)
  observer.observe(el)
  observer.observe(host)
  const suspend = () => el.classList.remove('live-ink-active')
  el.addEventListener('scroll', scroll)
  el.addEventListener('compositionstart', suspend)
  let lastText: string | undefined
  let lastInk: LiveInk | undefined
  let selection = ''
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
    finish(text: string, end: number) {
      const wave = host.querySelector<HTMLElement>(':scope > .dictation-wave')
      const start = lastInk?.speechCaret
      if (!wave || start === undefined || start >= end || !wave.animate ||
          window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return
      // Capture geometry before Vue removes the signal. Only paint after the
      // owner has accepted the native final (validation can reject the write).
      const ghost = wave.cloneNode(true) as HTMLElement
      ghost.classList.remove('waves', 'dictation-wave')
      ghost.classList.add('dictation-exit')
      for (const key of variables) ghost.style.setProperty(key, host.style.getPropertyValue(key))
      void nextTick(() => {
        if (!el.isConnected || el.parentElement !== host || el.value !== text || layers.has(el)) return
        host.append(ghost)
        const fold = ghost.animate([{ opacity: 1, transform: 'scale(1)' },
          { opacity: 0, transform: `translateY(${foldDistance}px) scale(.06)` }], { duration: 175, easing: 'ease-in' })
        fold.onfinish = fold.oncancel = () => ghost.remove()
        // Reuse the mirror's wrapping rules without obscuring the real text.
        const mark = document.createElement('span')
        mark.textContent = text.slice(start, end)
        ink.className = 'dictation-highlight'
        ink.replaceChildren(text.slice(0, start), mark, text.slice(end))
        copyStyle()
        Object.assign(ink.style, {
          left: `${el.offsetLeft + el.clientLeft}px`, top: `${el.offsetTop + el.clientTop}px`,
          width: `${el.clientWidth}px`, height: `${el.clientHeight}px`,
        })
        host.append(ink)
        ink.scrollTop = el.scrollTop
        ink.scrollLeft = el.scrollLeft
        const flash = ink.animate([{ opacity: 0 }, { opacity: 1, offset: .24 }, { opacity: 0 }], 730)
        const clear = () => {
          ink.remove()
          el.removeEventListener('input', clear)
          el.removeEventListener('scroll', clear)
        }
        flash.onfinish = flash.oncancel = clear
        el.addEventListener('input', clear)
        el.addEventListener('scroll', clear)
      })
    },
    dispose() {
      stem.remove()
      for (const key of variables) host.style.removeProperty(key)
      el.removeEventListener('selectionchange', updateSelection)
      el.removeEventListener('focus', updateSelection)
      el.removeEventListener('blur', updateSelection)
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
    layer = attach(el)
    layers.set(el, layer)
  }
  layer.render(state)
}
export { remove as removeLiveInk }
export function finishLiveInk(el: WritingField, text: string, end: number) {
  layers.get(el)?.finish(text, end)
}
export const vLiveInk: ObjectDirective<HTMLTextAreaElement, LiveInk | undefined> = {
  mounted(el, { value }) { renderLiveInk(el, value) },
  updated(el, { value }) { renderLiveInk(el, value) },
  beforeUnmount: remove,
}
