const name = 'ciao-listen'

// Keep the spoken text identical to the existing flattened Markdown. Break at
// sentence boundaries and longer clauses, not decimals, initials or URLs.
export function listenPhrases(text: string) {
  const sentences: string[] = []
  for (const { segment } of new Intl.Segmenter(undefined, { granularity: 'sentence' }).segment(text)) {
    const sentence = segment.trim()
    if (!sentence) continue
    if (sentences.length && /(?:\b(?:Dr|Mr|Mrs|Ms|Prof|St|vs)|\b[A-Z])\.$/u.test(sentences.at(-1)!)) {
      sentences[sentences.length - 1] += ' ' + sentence
    } else sentences.push(sentence)
  }
  const phrases: string[] = []
  for (const sentence of sentences) {
    let rest = sentence
    while (rest.length > 60) {
      const clause = rest.slice(24, 110).search(/[,;:—] /u)
      const split = clause >= 0 ? clause + 25 : rest.lastIndexOf(' ', 90)
      if (split < 1 || rest.length - split < 18 || (clause < 0 && rest.length <= 120)) break
      phrases.push(rest.slice(0, split))
      rest = rest.slice(split + 1)
    }
    phrases.push(rest)
  }
  // Some languages don't put spaces between sentences. Never insert one
  // into a native request or otherwise change the text being read.
  return phrases.join(' ') === text ? phrases : [text]
}

// Source offsets aren't DOM offsets (links, list markers, inline formatting).
// Walk the rendered answer once, then match forward so repeats stay distinct.
export function listenHighlight(body: Element) {
  const nodes: { node: Text; start: number; end: number; offsets: number[] }[] = []
  let content = ''
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT)
  while (walker.nextNode()) {
    const node = walker.currentNode as Text
    if (node.parentElement?.closest('.code-block-head, [aria-hidden="true"]')) continue
    const start = content.length
    const offsets: number[] = []
    for (const match of node.data.matchAll(/\S/g)) offsets.push(match.index!)
    content += node.data.replace(/\s/g, '')
    if (offsets.length) nodes.push({ node, start, end: content.length, offsets })
  }
  let cursor = 0
  let index = 0
  let active: Highlight | undefined
  function clear() {
    if (active && CSS.highlights.get(name) === active) CSS.highlights.delete(name)
    active = undefined
  }
  function locate(phrase: string) {
    let needle = phrase.replace(/\s/g, '')
    let start = content.indexOf(needle, cursor)
    // Only remove flanking emphasis, never underscores inside identifiers.
    // Prefer the first occurrence even if later code contains literal stars.
    if (start !== cursor && /[*_]/.test(phrase)) {
      const plain = phrase.replace(/(?<![\p{L}\p{N}])[*_](?=\S)|(?<=\S)[*_](?![\p{L}\p{N}])/gu, '').replace(/\s/g, '')
      const match = plain ? content.indexOf(plain, cursor) : -1
      if (match >= 0 && (start < 0 || match < start)) {
        needle = plain
        start = match
      }
    }
    if (start < 0) return
    cursor = start + needle.length
    while (nodes[index].end <= start) index++
    const first = nodes[index]
    while (nodes[index].end < cursor) index++
    const last = nodes[index]
    const range = document.createRange()
    range.setStart(first.node, first.offsets[start - first.start])
    range.setEnd(last.node, last.offsets[cursor - last.start - 1] + 1)
    return range
  }
  return {
    clear,
    prepare(text: string) {
      clear()
      const phrases = listenPhrases(text)
      const ranges = phrases.map(locate)
      return {
        phrases,
        show(i: number) {
          clear()
          const range = ranges[i]
          if (!range) return
          active = new Highlight(range)
          CSS.highlights.set(name, active)
        },
      }
    },
  }
}
