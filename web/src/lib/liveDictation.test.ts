import { describe, expect, it } from 'vitest'
import { LiveDictation } from './liveDictation'
import { spellingHints } from './voiceSpelling'

describe('LiveDictation', () => {
  it('waits for speech before replacing the selection and tracks the live caret', () => {
    const d = new LiveDictation({ text: '📞 call Sam!', start: 8, end: 11 })
    expect(d.selectionEnd).toBe(11)
    expect(d.typedRanges).toEqual([{ start: 0, end: 12 }])
    expect(d.recognize('')).toBe('📞 call Sam!')
    expect(d.recognize('John')).toBe('📞 call John!')
    expect(d.selectionEnd).toBe(12)
    expect(d.recognize('John now')).toBe('📞 call John now!')
    expect(d.selectionEnd).toBe(16)
    expect(d.typedRanges).toEqual([{ start: 0, end: 8 }, { start: 16, end: 17 }])
  })

  it.each([
    ['onetwo', 3, 'and', 'one and two'],
    ['one two', 4, 'and', 'one and two'],
    ['one', 3, ', two', 'one, two'],
    ['(two)', 1, 'one', '(one two)'],
    ['今天', 1, '明', '今明天'],
  ] as const)('spaces speech within %s', (text, start, speech, expected) => {
    const d = new LiveDictation({ text, start, end: start })
    expect(d.recognize(speech)).toBe(expected)
    expect(d.selectionEnd).toBe(expected.indexOf(speech) + speech.length)
  })

  it('isolates changes on both sides from spoken spelling corrections', () => {
    const d = new LiveDictation({ text: 'call Sam today', start: 5, end: 8 })
    d.edit('please call Sam today')
    expect(d.recognize('john')).toBe('please call john today')
    d.edit('please call Jo today')
    d.edit('ask Jo today')
    d.edit('ask Jo tomorrow instead')
    expect(d.recognize('John and Jane')).toBe('ask Jo and Jane tomorrow instead')
    expect(d.selectionEnd).toBe(15)
    expect(d.corrections).toEqual([{ heard: 'John', intended: 'Jo' }])
    expect(d.typedRanges).toEqual([{ start: 0, end: 4 }, { start: 4, end: 6 }, { start: 15, end: 32 }])
  })

  it('retains text typed over a pending selection', () => {
    const d = new LiveDictation({ text: 'call Sam!', start: 5, end: 8 })
    d.edit('call Jo!')
    expect(d.recognize('now')).toBe('call Jo now!')
    expect(d.corrections).toEqual([])
  })

  it('keeps both rewritten draft edges outside a revised partial', () => {
    const d = new LiveDictation({ text: 'one two', start: 4, end: 4 })
    expect(d.recognize('meet')).toBe('one meet two')
    d.edit('please meet today')
    expect(d.recognize('Meet me')).toBe('please Meet me today')
    expect(d.selectionEnd).toBe(14)
    expect(d.corrections).toEqual([])
  })

  it('keeps an edited suffix behind speech when a draft starts with speech', () => {
    const d = new LiveDictation({ text: 'tomorrow', start: 0, end: 0 })
    expect(d.recognize('call')).toBe('call tomorrow')
    d.edit('call today')
    expect(d.recognize('Call John')).toBe('Call John today')
    expect(d.selectionEnd).toBe(9)
  })

  it('never consumes new speech when recognition adopts a merged spelling', () => {
    const d = new LiveDictation()
    d.recognize('tell chow bot')
    d.edit('tell Ciaobot')
    expect(d.recognize('tell chow bot not to deploy')).toBe('tell Ciaobot not to deploy')
    expect(d.recognize('tell Ciaobot not to deploy')).toBe('tell Ciaobot not to deploy')
    expect(d.recognize('Please tell Ciaobot not to deploy')).toBe('Please tell Ciaobot not to deploy')
  })

  it('absorbs an echoed insertion even if the next word is revised', () => {
    const d = new LiveDictation()
    d.recognize('do deploy today')
    d.edit('do not deploy today')
    expect(d.recognize('do not redeploy today')).toBe('do not redeploy today')
    expect(d.recognize('Please do not redeploy today')).toBe('Please do not redeploy today')
  })

  it('keeps number and date substitutions off the wire', () => {
    expect(spellingHints('thirty Thursday', [
      { heard: 'thirteen', intended: 'thirty' },
      { heard: 'Tuesday', intended: 'Thursday' },
    ])).toEqual([])
  })
  it('forwards only similar spellings present in the submitted text', () => {
    const pairs = [
      { heard: 'Moonbin', intended: 'Moonbeam' },
      { heard: 'Chowbot', intended: 'Ciaobot' },
      { heard: 'Hospital', intended: 'Moonbeam' },
    ]
    expect(spellingHints('Moonbeam and Ciaobot', pairs)).toEqual(pairs.slice(0, 2))
  })

  it('retains a deletion when editing a partial that omits the deleted word', () => {
    const d = new LiveDictation()
    d.recognize('do not deploy today')
    d.edit('do deploy today')
    expect(d.recognize('do deploy today')).toBe('do deploy today')
    d.edit('do deploy today!')
    expect(d.recognize('do not deploy today')).toBe('do deploy today!')
  })

  it.each([
    ['Please book lunch'],
    ['', 'P', 'Please', 'Please book', 'Please book lunch'],
    ['Please has cancer', 'Please book cancer', 'Please book lunch'],
  ])('never treats a rewritten phrase as spelling corrections (starting with %s)', (...edits) => {
    const d = new LiveDictation()
    d.recognize('Alice has cancer')
    for (const value of edits) d.edit(value)
    expect(d.corrections).toEqual([])
    expect(d.recognize('Alice has cancer tomorrow')).toBe('Please book lunch tomorrow')
    expect(d.corrections).toEqual([])
  })

  it('coalesces a typed insertion with matching new speech in the same gap', () => {
    const d = new LiveDictation()
    d.recognize('do deploy')
    d.edit('do not deploy')
    expect(d.recognize('do not deploy today')).toBe('do not deploy today')
    expect(d.typedRanges).toEqual([{ start: 3, end: 6 }])
    expect(d.corrections).toEqual([])
  })

  it('appends unspaced speech without forwarding whole phrases', () => {
    const d = new LiveDictation()
    d.recognize('今天去北京')
    d.edit('今天去上海')
    expect(d.recognize('今天去北京吃饭')).toBe('今天去上海吃饭')
    expect(d.corrections).toEqual([])
    expect(spellingHints('今天去上海', [{ heard: '今天去北京', intended: '今天去上海' }])).toEqual([])
  })

  it('accepts cumulative revisions, shorter partials and duplicate finals', () => {
    const d = new LiveDictation()
    expect(d.recognize('')).toBe('')
    expect(d.recognize('meet me at home')).toBe('meet me at home')
    expect(d.recognize('Meet me')).toBe('Meet me')
    expect(d.recognize('Meet me here.')).toBe('Meet me here.')
    expect(d.recognize('Meet me here.')).toBe('Meet me here.')
  })

  it('keeps a typed correction while updating speech on both sides', () => {
    const d = new LiveDictation()
    d.recognize('ask john about the car')
    d.edit('ask Jo about the car')
    expect(d.recognize('Ask Jon, about the card tomorrow.')).toBe('Ask Jo about the card tomorrow.')
    expect(d.recognize('Please ask Jo about the card tomorrow.')).toBe('Please ask Jo about the card tomorrow.')
    expect(d.recognize('Please ask John about the cards.')).toBe('Please ask Jo about the cards.')
  })

  it('keeps deleted words out across punctuation and case changes', () => {
    const d = new LiveDictation()
    d.recognize('well bring some milk please')
    d.edit('bring milk')
    expect(d.recognize('Well, bring some milk, please. And eggs.')).toBe('bring milk, And eggs.')
  })

  it('anchors edits to occurrences and keeps later edits independent', () => {
    const d = new LiveDictation()
    d.recognize('go go go to Rome')
    d.edit('go stop go to Rome')
    d.edit('go stop go to Paris')
    expect(d.recognize('Go, go, go to Rome now')).toBe('Go, stop go to Paris now')
    d.edit('Go, stop go to Paris now!')
    expect(d.recognize('Go, go, go to Rome now and then')).toBe('Go, stop go to Paris now! and then')
  })

  it.each(['', 'new draft'])('appends only new speech after replacing everything with "%s"', value => {
    const d = new LiveDictation()
    d.recognize('old text')
    d.edit(value)
    expect(d.recognize('Old text.')).toBe(value)
    expect(d.recognize('Old text. Next word')).toBe(`${value} Next word`.trimStart())
  })

  it('keeps typed prefixes, insertions and trailing text ahead of new speech', () => {
    const d = new LiveDictation()
    d.edit('Notes:\n')
    expect(d.recognize('buy bread')).toBe('Notes:\nbuy bread')
    d.edit('Notes:\nbuy fresh bread today')
    expect(d.recognize('Buy bread and milk')).toBe('Notes:\nBuy fresh bread today and milk')
  })

  it('handles long transcripts with an early edit and a revised tail', () => {
    const d = new LiveDictation()
    const body = ' word'.repeat(10000)
    d.recognize(`start${body} end`)
    d.edit(`Intro${body} end`)
    expect(d.recognize(`Start${body} ending here`)).toBe(`Intro${body} ending here`)
  })

  it('reports UTF-16 word offsets and only the latest replacement', () => {
    const d = new LiveDictation()
    d.recognize('call john today')
    d.edit('call J today')
    d.edit('call Jo today')
    d.edit('📞 call Jo today please')
    expect(d.typedRanges).toEqual([{ start: 0, end: 2 }, { start: 8, end: 10 }, { start: 17, end: 23 }])
    expect(d.corrections).toEqual([{ heard: 'john', intended: 'Jo' }])
    expect(d.recognize('Call John, today at noon')).toBe('📞 Call Jo today please at noon')
    expect(d.corrections).toEqual([{ heard: 'John', intended: 'Jo' }])
    d.edit('Call John, today at noon')
    expect(d.typedRanges).toEqual([])
    expect(d.corrections).toEqual([])
    expect(d.recognize('Call Jane today')).toBe('Call Jane today')
  })

  it('deduplicates replacements and excludes deleted or punctuation-only edits', () => {
    const d = new LiveDictation()
    d.recognize('john and john please now')
    d.edit('Jo and Jo now!')
    expect(d.corrections).toEqual([{ heard: 'john', intended: 'Jo' }])
    d.edit('')
    expect(d.corrections).toEqual([])
    expect(d.typedRanges).toEqual([])
  })

  it('preserves a correction across a temporarily shortened partial', () => {
    const d = new LiveDictation()
    d.recognize('send to john')
    d.edit('send to Jo')
    expect(d.recognize('send to')).toBe('send to Jo')
    expect(d.recognize('Send to John now')).toBe('Send to Jo now')
  })

  it('recognizes a replacement typed after backspacing a word, including undo', () => {
    const d = new LiveDictation()
    d.recognize('call john')
    d.edit('call ')
    d.edit('call J')
    d.edit('call Jo')
    expect(d.corrections).toEqual([{ heard: 'john', intended: 'Jo' }])
    d.edit('call ')
    d.edit('call john')
    expect(d.typedRanges).toEqual([])
    expect(d.recognize('Call Jane')).toBe('Call Jane')
  })

  it('bounds hints without truncating the text', () => {
    const d = new LiveDictation()
    const raw = Array.from({ length: 100 }, (_, i) => `old${i} and`).join(' ')
    const value = raw.replaceAll('old', 'new')
    d.recognize(raw)
    d.edit(value)
    expect(d.corrections).toHaveLength(32)
    expect(d.recognize(raw)).toBe(value)
  })
})
