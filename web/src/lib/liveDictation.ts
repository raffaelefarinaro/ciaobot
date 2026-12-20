interface Slot {
  speech?: string
  space?: string
  // Undefined follows speech; an empty string is a deliberate deletion.
  typed?: string
  noHint?: boolean
  absent?: boolean
}

const visible = (slot: Slot) => slot.typed ?? slot.speech ?? ''
// Split unspaced runs so a correction doesn't own the rest of a sentence.
const unspaced = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u
const token = new RegExp(`\\s*(?:${unspaced.source}\\p{M}*|[^\\s${unspaced.source.slice(1, -1)}]+)`, 'gu')
const words = (text: string) => text.trimEnd().match(token) ?? []
const clean = (word: string) => word.trim().match(/[^\p{P}](?:.*[^\p{P}])?/u)?.[0] ?? ''
const key = (word: string) => clean(word).toLowerCase()
const space = (word: string) => word.slice(0, word.length - word.trimStart().length)

// Never forward arbitrary discarded spans, identifiers, or whole phrases.
const spelling = /^\p{L}[\p{L}’'-]{1,23}$/u
const nonSpellings = new Set((
  'mon tue tues wed thu thur thurs fri sat sun monday tuesday wednesday thursday friday saturday sunday ' +
  'jan feb mar apr may jun jul aug sep sept oct nov dec january february march april june july august ' +
  'september october november december morning afternoon evening night tonight noon midnight midday ' +
  "am pm o'clock second minute hour day week month year zero one two three four five six seven eight " +
  'nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty thirty ' +
  'forty fifty sixty seventy eighty ninety hundred thousand million billion trillion first third fourth ' +
  'fifth sixth seventh eighth ninth tenth eleventh twelfth thirteenth fourteenth fifteenth sixteenth ' +
  'seventeenth eighteenth nineteenth twentieth thirtieth'
).split(' '))

function isSpelling(word: string) {
  return spelling.test(word) && !unspaced.test(word)
    && !word.toLowerCase().replaceAll('’', "'").split('-').some(part => nonSpellings.has(part))
}

// Both spellings have already passed the 24-letter limit. Require at least
// 60% of the longer one to appear in order, allowing phonetic insertions.
function similar(heard: string, intended: string): boolean {
  const a = [...heard.toLowerCase()], b = [...intended.toLowerCase()]
  const row = new Uint8Array(b.length + 1)
  for (const letter of a) {
    let diagonal = 0
    for (let j = 1; j <= b.length; j++) {
      const above = row[j]
      row[j] = letter === b[j - 1] ? diagonal + 1 : Math.max(above, row[j - 1])
      diagonal = above
    }
  }
  return row[b.length] >= 0.6 * Math.max(a.length, b.length)
}

export function spellingHints(text: string, corrections: LiveDictation['corrections']) {
  const sent = new Set(text.match(/[\p{L}\p{N}’'_-]+/gu))
  return corrections.filter(({ heard, intended }) =>
    isSpelling(heard) && isSpelling(intended)
    && sent.has(intended) && !sent.has(heard) && similar(heard, intended),
  ).slice(-8)
}

// Resync on a nearby common word after an insertion or deletion. Pair unmatched
// words left to right as substitutions, leaving extra words at the end as new.
// Fixed lookahead avoids a transcript-sized quadratic diff on every partial.
function* align(before: string[], after: string[]): Generator<[number, number]> {
  let i = 0, j = 0
  while (i < before.length || j < after.length) {
    if (i === before.length) yield [-1, j++]
    else if (j === after.length) yield [i++, -1]
    else if (before[i] === after[j]) yield [i++, j++]
    else {
      // Prefer substitutions over shifting repeated words by one position.
      let left = 1, right = 1
      search: for (let d = 1; d <= 12; d++) {
        for (let k = d; k >= 0; k--) {
          if (i + d < before.length && before[i + d] === after[j + k]) {
            left = d
            right = k
            break search
          }
          if (j + d < after.length && before[i + k] === after[j + d]) {
            left = k
            right = d
            break search
          }
        }
      }
      for (let n = 0; n < Math.max(left, right); n++) {
        yield [n < left ? i++ : -1, n < right ? j++ : -1]
      }
    }
  }
}

// If recognition catches up with a manual edit, anchor on the visible words
// rather than making the old spelling consume the next spoken word. This is
// per hypothesis: a later partial may go back to the original spelling.
function adoptEdits(slots: Slot[], next: string[]) {
  const shown = slots.filter(slot => visible(slot))
  const before = shown.map(slot => key(visible(slot)))
  const after = next.map(key)
  const matches = new Map<Slot, number>()
  for (const [i, j] of align(before, after)) {
    if (i >= 0 && j >= 0 && shown[i].typed && before[i] && before[i] === after[j]
      && key(shown[i].speech ?? '') !== after[j]) matches.set(shown[i], j)
  }
  if (!matches.size) return slots
  const result: Slot[] = []
  for (let i = 0; i < slots.length; i++) {
    const slot = slots[i]
    const at = matches.get(slot)
    if (at === undefined) { result.push(slot); continue }
    result.push({ ...slot, speech: next[at], noHint: true })
    while (slots[i + 1]?.typed === '' && key(slots[i + 1].speech ?? '') !== after[at + 1]) i++
  }
  return result
}

// Align only the side being updated. Invisible deletions and typed insertions
// stay in their original gaps, including before any newly appended speech.
function merge(slots: Slot[], text: string, editing: boolean): Slot[] {
  const next = words(text)
  if (!editing) slots = adoptEdits(slots, next)
  const source = editing ? visible : (slot: Slot) => slot.speech ?? ''
  const old = slots.map(source).filter(Boolean)
  const result: Slot[] = []
  let cursor = 0
  function copyGaps() {
    while (cursor < slots.length && !source(slots[cursor])) {
      const slot = slots[cursor++]
      if (!editing || slot.speech) result.push(slot)
    }
  }
  for (const [i, j] of align(old.map(key), next.map(key))) {
    // Backspacing all the way through a word, then typing in the same gap,
    // is still a replacement (or an undo), even across separate input events.
    const refill = editing && i < 0 && slots[cursor]?.typed === ''
    const word = next[j]
    const inserted = slots[cursor]
    const echo = !editing && i < 0 && !inserted?.speech && inserted?.typed && key(inserted.typed) === key(word)
    if (!refill && !echo) copyGaps()
    const slot = i >= 0 || refill || echo ? slots[cursor++] : {}
    if (editing) {
      if (word && word.trim() === slot.speech?.trim() && word.trim() !== slot.typed?.trim()) {
        result.push({ speech: slot.speech, space: space(word) })
      } else if (word || slot.speech) {
        result.push({ ...slot, space: undefined, typed: word ?? '', noHint: slot.noHint || !slot.speech })
      }
    } else if (word) {
      result.push({ ...slot, speech: word, absent: false })
    } else if (slot.typed !== undefined) {
      // Keep the anchor even if another edit rebases on this shorter partial.
      result.push({ ...slot, absent: true })
    }
  }
  copyGaps()
  // Mark the entire edited run, including deletions. A later recognition
  // update or backspace must not turn a phrase rewrite into a spelling hint.
  if (editing) {
    for (let i = 1; i < result.length; i++) {
      if (result[i - 1].typed !== undefined && result[i].typed !== undefined) {
        result[i - 1].noHint = result[i].noHint = true
      }
    }
  }
  const trailing = text.slice(text.trimEnd().length)
  if (trailing) result.push({ space: trailing })
  return result
}

interface Draft {
  text: string
  start: number
  end: number
}

const joinsRight = new RegExp(`(?:[\\s\\p{Ps}\\p{Pi}]|${unspaced.source})$`, 'u')
const joinsLeft = new RegExp(`^(?:[\\s.,!?;:…，。！？、\\p{Pe}\\p{Pf}]|${unspaced.source})`, 'u')
const separator = (left: string, right: string) =>
  left && right && !joinsRight.test(left) && !joinsLeft.test(right) ? ' ' : ''

// A textarea input gives us the whole value. Map its changed span back to
// the live interval so draft words never enter the recognizer's alignment.
function moveInterval({ text, start, end }: Draft, value: string, pending: boolean): Draft {
  let from = 0
  while (from < text.length && text[from] === value[from]) from++
  const delta = value.length - text.length
  let to = text.length
  while (to > from && to + delta > from && text[to - 1] === value[to + delta - 1]) to--
  if (to <= start && (pending || from < start)) return { text: value, start: start + delta, end: end + delta }
  if (from >= end && (pending || from > end)) return { text: value, start, end }
  // Both draft edges can change in one input. Keep an unambiguous intact
  // middle anchored instead of absorbing the suffix as a typed insertion.
  if (from < start && to > end && start < end) {
    const middle = text.slice(start, end)
    const at = value.indexOf(middle, from)
    if (at >= 0 && at === value.lastIndexOf(middle, to + delta - middle.length)) {
      return { text: value, start: at, end: at + middle.length }
    }
  }
  if (pending) return { text: value, start: to + delta, end: to + delta }
  return { text: value, start: Math.min(start, from), end: Math.max(end, to) + delta }
}

export class LiveDictation {
  // Rebase only on user input. A transient shorter partial must not forget
  // which speech a correction replaced when the longer final arrives.
  private edited: Slot[] = []
  private current: Slot[] = []
  private ranges: { start: number; end: number }[] = []
  private draft?: Draft
  private pending = true
  private leading = ''
  private trailing = ''
  private caret = 0

  constructor(initial?: Draft) {
    this.draft = initial
  }

  get awaitingSpeech(): boolean {
    return this.pending && !!this.draft
  }

  get selectionEnd(): number {
    return this.draft?.end ?? this.caret
  }

  get speechCaret(): number {
    return this.pending && this.draft ? this.draft.start : this.selectionEnd
  }

  get typedRanges(): { start: number; end: number }[] {
    if (!this.draft) return this.ranges
    const { text, start, end } = this.draft
    if (this.pending) return text ? [{ start: 0, end: text.length }] : []
    const ranges = this.ranges.map(range => ({ start: start + range.start, end: start + range.end }))
    const prefix = start - this.leading.length, suffix = end + this.trailing.length
    if (prefix) ranges.unshift({ start: 0, end: prefix })
    if (suffix < text.length) ranges.push({ start: suffix, end: text.length })
    return ranges
  }

  get corrections(): { heard: string; intended: string }[] {
    const pairs = new Map<string, { heard: string; intended: string }>()
    for (const { speech, typed, noHint, absent } of this.current) {
      if (!speech || !typed || noHint || absent || unspaced.test(speech + typed)) continue
      const heard = clean(speech), intended = clean(typed)
      if (!heard || !intended || heard === intended || heard.length > 64 || intended.length > 64) continue
      pairs.set(`${heard}\n${intended}`.toLowerCase(), { heard, intended })
      if (pairs.size === 32) break
    }
    return [...pairs.values()]
  }

  recognize(raw: string): string {
    const draft = this.draft
    if (draft && this.pending && !raw.trim()) return draft.text
    if (draft) raw = raw.trim()
    let speech = raw
    if (!this.edited.length) {
      this.current = words(raw).map(speech => ({ speech }))
      this.ranges = []
    } else {
      this.current = merge(this.edited, raw, false)
      speech = this.render()
    }
    if (!draft) {
      this.caret = speech.length
      return speech
    }
    this.pending = false
    const before = draft.text.slice(0, draft.start - this.leading.length)
    const after = draft.text.slice(draft.end + this.trailing.length)
    this.leading = separator(before, speech)
    this.trailing = separator(speech, after)
    const start = before.length + this.leading.length
    const text = before + this.leading + speech + this.trailing + after
    this.draft = { text, start, end: start + speech.length }
    return text
  }

  private render(): string {
    this.ranges = []
    let text = ''
    let pending = ''
    let previous = ''
    for (const slot of this.current) {
      const word = visible(slot)
      if (!word) {
        pending += slot.space ?? ''
        continue
      }
      const gap = slot.space ?? space(word)
      if (pending) text += pending
      else if (text) text += gap || (unspaced.test(word) || unspaced.test(previous) ? '' : ' ')
      else if (slot.typed || slot.space !== undefined) text += gap
      pending = ''
      previous = word
      const start = text.length
      text += word.trimStart()
      if (slot.typed) this.ranges.push({ start, end: text.length })
    }
    return text + pending
  }

  edit(value: string): void {
    if (this.draft?.text === value) return
    if (this.draft) {
      const previous = this.draft
      const draft = this.draft = moveInterval(previous, value, this.pending)
      if (this.pending) return
      if (value[draft.start - 1] !== ' ') this.leading = ''
      if (value[draft.end] !== ' ') this.trailing = ''
      value = value.slice(draft.start, draft.end)
      if (value === previous.text.slice(previous.start, previous.end)) return
    }
    this.edited = this.current = merge(this.current, value, true)
    this.render()
    this.caret = value.length
  }
}
