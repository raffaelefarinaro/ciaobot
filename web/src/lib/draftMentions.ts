import type { ObjectDirective } from 'vue'
import './draftMentions.css'

export interface DraftMention {
  start: number
  end: number
  label: string
  icon?: Node
}
export interface DraftMentions { text: string; items: DraftMention[] }

const COPIED = ['padding', 'font', 'line-height', 'letter-spacing', 'word-spacing', 'text-align', 'text-indent', 'text-wrap', 'tab-size', 'direction']

// A textarea can't hold elements. Cover each known token with its name and
// leave the field's own text, caret, selection, IME and value untouched.
function attach(el: HTMLTextAreaElement) {
  const layer = document.createElement('div')
  layer.className = 'draft-mentions'
  layer.setAttribute('aria-hidden', 'true')
  el.after(layer)
  let spans: { node: HTMLElement; start: number; end: number }[] = []
  let shown = ''

  const scroll = () => { layer.scrollTop = el.scrollTop }
  const select = () => {
    const focused = document.activeElement === el
    const from = el.selectionStart, to = el.selectionEnd
    for (const { node, start, end } of spans) {
      node.classList.toggle('is-raw', focused && from < end && to > start)
    }
  }
  const fit = () => {
    const style = getComputedStyle(el)
    for (const key of COPIED) layer.style.setProperty(key, style.getPropertyValue(key))
    Object.assign(layer.style, {
      left: `${el.offsetLeft + el.clientLeft}px`, top: `${el.offsetTop + el.clientTop}px`,
      width: `${el.clientWidth}px`, height: `${el.clientHeight}px`,
    })
    for (const { node } of spans) node.classList.toggle('is-split', node.getClientRects().length > 1)
    scroll()
  }
  // Composition and native edits reach the field before the draft updates.
  const sync = () => { layer.hidden = el.value !== shown }

  const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(fit)
  observer?.observe(el)
  // Chips above the field move it without resizing it.
  if (el.parentElement) observer?.observe(el.parentElement)
  el.addEventListener('scroll', scroll)
  el.addEventListener('input', sync)
  el.addEventListener('focus', select)
  el.addEventListener('blur', select)
  document.addEventListener('selectionchange', select)

  return {
    render({ text, items }: DraftMentions) {
      shown = text
      spans = []
      layer.replaceChildren()
      let cursor = 0
      for (const { start, end, label, icon } of items) {
        const node = document.createElement('span')
        node.className = 'draft-mention'
        const cover = document.createElement('span')
        const name = document.createElement('b')
        name.textContent = label
        if (icon) cover.append(icon)
        cover.append(name)
        node.append(text.slice(start, end), cover)
        layer.append(text.slice(cursor, start), node)
        spans.push({ node, start, end })
        cursor = end
      }
      // A final newline needs content after it to take a line, as in the field.
      layer.append(text.slice(cursor) + (text.endsWith('\n') ? '\u200b' : ''))
      sync()
      select()
      fit()
    },
    dispose() {
      observer?.disconnect()
      el.removeEventListener('scroll', scroll)
      el.removeEventListener('input', sync)
      el.removeEventListener('focus', select)
      el.removeEventListener('blur', select)
      document.removeEventListener('selectionchange', select)
      layer.remove()
    },
  }
}

const layers = new WeakMap<HTMLTextAreaElement, ReturnType<typeof attach>>()
function remove(el: HTMLTextAreaElement) {
  layers.get(el)?.dispose()
  layers.delete(el)
}
function render(el: HTMLTextAreaElement, value: DraftMentions) {
  if (!value.items.length) return remove(el)
  let layer = layers.get(el)
  if (!layer) layers.set(el, layer = attach(el))
  layer.render(value)
}

/** Show names over the known references in a composer's textarea. */
export const vDraftMentions: ObjectDirective<HTMLTextAreaElement, DraftMentions> = {
  mounted: (el, { value }) => render(el, value),
  updated(el, { value, oldValue }) { if (value !== oldValue) render(el, value) },
  beforeUnmount: remove,
}
