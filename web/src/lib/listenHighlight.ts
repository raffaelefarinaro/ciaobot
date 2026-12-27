import { MAX_PLAIN_TEXT } from './searchText'

const name = 'ciao-listen'
// Phonon's prompt limit is in UTF-8 bytes. The bridge request limit is UTF-16.
const promptBytes = 320
const blocks = 'p,div,li,blockquote,h1,h2,h3,h4,h5,h6,pre,th,td,dt,dd'
type Position = { node: Text; offset: number }
type Batch = { phrases: string[]; ranges: Range[] }

// Pack whole sentences when possible. Only split inside a sentence if it
// cannot fit on its own. Iterate by code point so a hard cut preserves UTF-16.
function* spans(text: string) {
  const ends = new Set<number>()
  for (const { segment, index } of new Intl.Segmenter(undefined, { granularity: 'sentence' }).segment(text)) {
    if (!/(?:\b(?:Dr|Mr|Mrs|Ms|Prof|St|vs)|\b[A-Z])\.$/u.test(segment.trimEnd()))
      ends.add(index + segment.trimEnd().length)
  }
  for (let start = 0; start < text.length;) {
    let bytes = 0, end = start, sentence = 0, space = 0
    while (end < text.length) {
      const point = text.codePointAt(end)!
      if (point === 32) space = end
      bytes += point < 128 ? 1 : point < 2048 ? 2 : point < 65536 ? 3 : 4
      if (bytes > promptBytes) break
      end += point > 65535 ? 2 : 1
      if (ends.has(end)) sentence = end
    }
    if (end < text.length) end = sentence || space || end
    yield { start, end }
    start = end + Number(text[end] === ' ')
  }
}

// Speech and paint share one traversal of the rendered answer. Each block
// (including each table cell) owns its offsets even when its text repeats.
function readBatches(body: Element) {
  const batches: Batch[] = []
  let length = 0
  let text = ''
  const positions: Position[] = []
  function flush() {
    text = text.trimEnd()
    if (!text) return
    for (const { start, end } of spans(text)) {
      const phrase = text.slice(start, end)
      // The native bridge joins markers with spaces. A hard cut inside a
      // continuous script or identifier needs a fresh request instead.
      if (!batches.length || length + 1 + phrase.length > MAX_PLAIN_TEXT || (start && text[start - 1] !== ' ')) {
        batches.push({ phrases: [], ranges: [] })
        length = 0
      }
      const batch = batches.at(-1)!
      length += (length ? 1 : 0) + phrase.length
      batch.phrases.push(phrase)
      const first = positions[start], last = positions[end - 1]
      const range = document.createRange()
      range.setStart(first.node, first.offset)
      range.setEnd(last.node, last.offset + 1)
      batch.ranges.push(range)
    }
    text = ''
    positions.length = 0
  }
  function visit(node: Node) {
    if (node instanceof Text) {
      for (let offset = 0; offset < node.length; offset++) {
        const char = node.data[offset]
        if (/\s/.test(char)) {
          if (!text || text.endsWith(' ')) continue
          text += ' '
        } else text += char
        positions.push({ node, offset })
      }
    } else if (node instanceof Element && !node.matches('.code-block-head,[aria-hidden="true"],[hidden],script,style')) {
      const block = node.matches(blocks) || node.tagName === 'BR'
      if (block) flush()
      for (const child of node.childNodes) visit(child)
      if (block) flush()
    }
  }
  visit(body)
  flush()
  return batches
}

export function listenHighlight(body: Element) {
  let batches = readBatches(body)
  const phrases = batches.map(batch => batch.phrases)
  let index = -1
  let current = -1
  let active: Highlight | undefined
  function show(i: number) {
    current = i
    if (active && CSS.highlights.get(name) === active) CSS.highlights.delete(name)
    active = undefined
    const range = batches[index]?.ranges[i]
    if (!range) return
    active = new Highlight(range)
    CSS.highlights.set(name, active)
  }
  // Applying or removing comment marks replaces text nodes and collapses live
  // ranges. Rebind only if the new text still matches the queued audio.
  const observer = new MutationObserver(() => {
    const updated = readBatches(body)
    batches = updated.length === phrases.length && updated.every((b, i) =>
      b.phrases.length === phrases[i].length && b.phrases.every((part, j) => part === phrases[i][j]))
      ? updated : []
    show(current)
  })
  return {
    clear() {
      observer.disconnect()
      show(-1)
    },
    chunks: phrases.map(parts => parts.join(' ')),
    phrases,
    prepare() {
      show(-1)
      if (index === -1) observer.observe(body, { childList: true, characterData: true, subtree: true })
      return { phrases: phrases[++index], show }
    },
  }
}
