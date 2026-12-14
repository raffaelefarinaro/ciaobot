import type { ObjectDirective } from 'vue'
import type { LiveDictation } from './liveDictation'
import './liveInk.css'

// A textarea can't color individual words. Paint a non-interactive copy only
// during capture; the original owns focus, input, selection and accessibility.
function attach(el: HTMLTextAreaElement) {
  const ink = document.createElement('div')
  ink.className = 'chat-input live-ink'
  ink.setAttribute('aria-hidden', 'true')
  el.after(ink)
  const scroll = () => { ink.scrollTop = el.scrollTop }
  function fit() {
    Object.assign(ink.style, {
      left: `${el.offsetLeft}px`, top: `${el.offsetTop}px`,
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
  let lastRanges: LiveDictation['typedRanges'] | undefined
  return {
    render(ranges: LiveDictation['typedRanges']) {
      if ('composing' in el && el.composing) return
      const text = el.value
      if (lastText !== text || lastRanges !== ranges) {
        lastText = text
        lastRanges = ranges
        const fragment = document.createDocumentFragment()
        let pos = 0
        for (const { start, end } of ranges) {
          const typed = document.createElement('span')
          typed.textContent = text.slice(start, end)
          fragment.append(text.slice(pos, start), typed)
          pos = end
        }
        fragment.append(text.slice(pos), text.endsWith('\n') ? '\u200b' : '')
        ink.replaceChildren(fragment)
      }
      el.classList.toggle('live-ink-active', !!text)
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

const layers = new WeakMap<HTMLTextAreaElement, ReturnType<typeof attach>>()
function remove(el: HTMLTextAreaElement) {
  layers.get(el)?.dispose()
  layers.delete(el)
}
/** Paint `ranges` (typed during capture) over the textarea; none removes the layer. */
export function renderLiveInk(el: HTMLTextAreaElement, ranges: LiveDictation['typedRanges'] | undefined) {
  if (!ranges || typeof ResizeObserver === 'undefined') return remove(el)
  let layer = layers.get(el)
  if (!layer) {
    layer = attach(el)
    layers.set(el, layer)
  }
  layer.render(ranges)
}
export { remove as removeLiveInk }
export const vLiveInk: ObjectDirective<HTMLTextAreaElement, LiveDictation['typedRanges'] | undefined> = {
  updated(el, { value }) { renderLiveInk(el, value) },
  beforeUnmount: remove,
}
