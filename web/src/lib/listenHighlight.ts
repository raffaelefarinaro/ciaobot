import { MAX_PLAIN_TEXT } from './searchText'

const name = 'ciao-listen'
const previewName = 'ciao-listen-preview'
// Phonon's prompt limit is in UTF-8 bytes. The bridge request limit is UTF-16.
const promptBytes = 320
const blocks = 'p,div,li,blockquote,h1,h2,h3,h4,h5,h6,pre,th,td,dt,dd'
type Position = { node: Text; offset: number }
type Batch = { phrases: string[]; ranges: Range[] }
type Tracker = {
  clear: () => void
  enableSeeking: (restart: () => void, find: () => Element | null | undefined) => void
  reveal: (scroll: (range: Range) => void) => void
  chunks: string[]
  phrases: string[][]
  /** Paint what was already playing. True when the reader can see it. */
  passage: () => boolean
  /** Paint the same words again after the page changed. */
  refresh: () => boolean
  prepare: () => { phrases: string[]; show: (index: number) => boolean; visible: boolean }
}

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

// Only letters and digits survive both Markdown stripping and rendering, so they
// align the text still to be read with the rendered answer.
const closes = /[\s.,;:!?…)\]}"'”’。！？、]/
const silent = '.code-block-head,[aria-hidden="true"],[hidden],script,style'
const spoken = /[\p{L}\p{N}]/u
const letters = (text: string) => text.split('').filter(char => spoken.test(char)).join('')

// Speech and paint share one traversal of the rendered answer. Each block
// (including each table cell) owns its offsets even when its text repeats.
function readBatches(body: Element, heard = 0) {
  const batches: Batch[] = []
  let length = 0
  let skip = heard
  // Punctuation that closes the last heard sentence belongs to it.
  let closing = heard > 0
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
        if (skip) {
          if (spoken.test(char)) skip--
          continue
        }
        if (closing && closes.test(char)) continue
        closing = false
        if (/\s/.test(char)) {
          if (!text || text.endsWith(' ')) continue
          text += ' '
        } else text += char
        positions.push({ node, offset })
      }
    } else if (node instanceof Element && !node.matches(silent)) {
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

const PASSAGE = -2
/** The rendered text from one letter to another, by their position among the letters. */
function passageRange(body: Element, from: number, to: number) {
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT)
  const range = document.createRange()
  let count = 0
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    if (node.parentElement?.closest(silent)) continue
    for (let offset = 0; offset < node.length; offset++) {
      if (!spoken.test(node.data[offset])) continue
      if (count === from) range.setStart(node, offset)
      if (++count !== to) continue
      while (offset + 1 < node.length && closes.test(node.data[offset + 1]) && node.data[offset + 1].trim()) offset++
      range.setEnd(node, offset + 1)
      return range
    }
  }
  return undefined
}

type Unread = {
  /** The end of the answer still to read. Marking starts there. */
  rest: string
  /** What is already playing, just before `rest`. */
  playing?: string
  /** The answer again, after its row was rebuilt. */
  find?: () => Element | null | undefined
}

/** Without a match between the unread text and the rendered answer, nothing is marked. */
export function listenHighlight(body: Element): Tracker
export function listenHighlight(body: Element, unread: Unread): Tracker | undefined
export function listenHighlight(body: Element, unread?: Unread): Tracker | undefined {
  let heard = 0
  let from = 0
  if (unread) {
    const all = letters(readBatches(body).flatMap(batch => batch.phrases).join(''))
    const rest = letters(unread.rest)
    const playing = letters(unread.playing ?? '')
    // A progress update may be playing instead of the start of this answer.
    const joined = !!playing && all.endsWith(playing + rest)
    if (!joined && (!rest || !all.endsWith(rest))) return undefined
    heard = all.length - rest.length
    from = joined ? heard - playing.length : heard
  }
  let batches = readBatches(body, heard)
  const phrases = batches.map(batch => batch.phrases)
  let queue = phrases
  let firstBatch = 0, firstPhrase = 0
  let index = -1
  let current = -1
  let active: Highlight | undefined
  let painted: Range | undefined
  let preview: Highlight | undefined
  let hovered: Range | undefined
  let events = new AbortController()
  let find = unread?.find
  let seek: (() => void) | undefined
  let revealPending: ((range: Range) => void) | undefined
  function previewRange(range?: Range) {
    if (hovered === range) return
    if (preview && CSS.highlights.get(previewName) === preview) CSS.highlights.delete(previewName)
    hovered = range
    preview = range && new Highlight(range)
    if (preview) CSS.highlights.set(previewName, preview)
    body.classList.toggle('listen-target', !!range)
  }
  function target(event: MouseEvent) {
    if (event.defaultPrevented || event.button !== 0 || event.altKey || event.metaKey ||
        event.ctrlKey || event.shiftKey || !(event.target instanceof Element) ||
        event.target.closest('a,button,input,select,textarea,summary,[role="button"],.comment-highlight') ||
        document.getSelection()?.isCollapsed === false) return
    const { clientX: x, clientY: y } = event
    // WebKit can return the nearest caret even in the gutter. Check the
    // actual line rectangles before treating a point as a passage.
    const caret = document.caretRangeFromPoint?.(x, y)
    for (const [i, batch] of batches.entries()) {
      for (const [j, range] of batch.ranges.entries()) {
        if (caret && !range.isPointInRange(caret.startContainer, caret.startOffset)) continue
        for (const rect of range.getClientRects()) {
          if (x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom)
            return { i, j, range }
        }
      }
    }
  }
  /** Paint a phrase. True when the reader can see it. */
  function show(i: number): boolean {
    current = i
    if (!body.isConnected) {
      const next = find?.()
      if (next && next !== body) {
        previewRange()
        events.abort()
        events = new AbortController()
        body = next
        observer.disconnect()
        observer.observe(body, options)
        rebind()
        if (seek) bindSeeking(seek)
      }
    }
    const range = i === PASSAGE ? passageRange(body, from, heard) : batches[index]?.ranges[i]
    // A bridge can report the same marker repeatedly. Preserve the highlight
    // unless the rendered text changed or a different reader took ownership.
    if (range && range === painted && active && CSS.highlights.get(name) === active && !revealPending)
      return inView(range)
    if (active && CSS.highlights.get(name) === active) CSS.highlights.delete(name)
    active = undefined
    painted = range
    if (!range) return false
    if (range === hovered) previewRange()
    active = new Highlight(range)
    CSS.highlights.set(name, active)
    if (revealPending && body.isConnected) {
      const scroll = revealPending
      revealPending = undefined
      scroll(range)
    }
    return inView(range)
  }
  function inView(range: Range) {
    const phrase = range.getBoundingClientRect?.()
    const pane = body.closest('.messages')?.getBoundingClientRect()
    return !!phrase && !!pane && phrase.bottom > pane.top && phrase.top < pane.bottom
  }
  // Applying or removing comment marks replaces text nodes and collapses live
  // ranges. Rebind only if the new text still matches the queued audio.
  const options = { childList: true, characterData: true, subtree: true }
  function rebind() {
    previewRange()
    const updated = readBatches(body, heard)
    batches = updated.length === phrases.length && updated.every((b, i) =>
      b.phrases.length === phrases[i].length && b.phrases.every((part, j) => part === phrases[i][j]))
      ? updated : []
  }
  const observer = new MutationObserver(() => {
    rebind()
    show(current)
  })
  function bindSeeking(restart: () => void) {
    const options = { signal: events.signal }
    body.addEventListener('mousemove', event => {
      const hit = target(event as MouseEvent)
      previewRange(hit && (hit.i !== index || hit.j !== current) ? hit.range : undefined)
    }, options)
    body.addEventListener('mouseleave', () => previewRange(), options)
    body.addEventListener('click', event => {
      const hit = target(event as MouseEvent)
      previewRange()
      if (!hit || (hit.i === index && hit.j === current)) return
      // Keep all original ranges for backwards jumps. Native marker zero
      // now corresponds to the chosen passage in the first request only.
      firstBatch = hit.i
      firstPhrase = hit.j
      index = firstBatch - 1
      queue = phrases.slice(firstBatch)
      queue[0] = queue[0].slice(firstPhrase)
      restart()
    }, options)
  }
  return {
    clear() {
      find = undefined
      events.abort()
      previewRange()
      observer.disconnect()
      show(-1)
    },
    enableSeeking(restart, lookup) {
      find = lookup
      seek = restart
      bindSeeking(restart)
    },
    reveal(scroll) {
      revealPending = scroll
      show(current)
    },
    get chunks() { return queue.map(parts => parts.join(' ')) },
    get phrases() { return queue },
    passage() {
      if (from === heard) return false
      if (index === -1) observer.observe(body, options)
      return show(PASSAGE)
    },
    refresh: () => show(current),
    prepare() {
      show(-1)
      if (index === -1) observer.observe(body, options)
      const offset = ++index === firstBatch ? firstPhrase : 0
      const range = batches[index]?.ranges[offset]
      return { phrases: queue[index - firstBatch], show: i => show(i + offset), visible: !!range && inView(range) }
    },
  }
}
