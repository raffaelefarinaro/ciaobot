// @vitest-environment jsdom
import { expect, test, vi } from 'vitest'
import { listenHighlight } from './listenHighlight'

test('keeps short sentences together and fits native prompts and requests', () => {
  const first = 'Dr. Smith checked the 3.50 fare for the train,'
  const second = 'then took the long way home through the park.'
  const body = document.createElement('div')
  body.textContent = `${first} ${second} Next stop!`
  expect(listenHighlight(body).prepare().phrases).toEqual([body.textContent])
  body.textContent = 'Hello. 你好。再见。 ' + 'Walk slowly. '.repeat(220).trim()
  const plan = listenHighlight(body)
  expect(plan.chunks.join(' ')).toBe(body.textContent)
  for (const chunk of plan.chunks) {
    expect(chunk.length).toBeLessThanOrEqual(2000)
    const { phrases } = plan.prepare()
    expect(phrases.join(' ')).toBe(chunk)
    for (const phrase of phrases) {
      expect(new TextEncoder().encode(phrase).length).toBeLessThanOrEqual(320)
      expect(phrase.endsWith('.')).toBe(true)
    }
  }
  body.textContent = '🍏'.repeat(2000)
  expect(listenHighlight(body).chunks.join('')).toBe(body.textContent)
})

test('tracks inline emphasis and ignores rendered code controls across requests', async ({ onTestFinished }) => {
  const highlights = new Map<string, Set<Range>>()
  vi.stubGlobal('CSS', { highlights })
  vi.stubGlobal('Highlight', class extends Set<Range> {
    constructor(...ranges: Range[]) { super(ranges) }
  })
  onTestFinished(() => { vi.unstubAllGlobals() })
  const body = document.createElement('div')
  body.innerHTML = '<p>Try <em>foo_bar</em>.</p><p>Try foobar.</p><div class="code-block-head">Copy</div><pre>Copy</pre>'
  const highlight = listenHighlight(body)
  const first = highlight.prepare()
  expect(first.phrases).toEqual(['Try foo_bar.', 'Try foobar.', 'Copy'])
  first.show(0)
  expect([...highlights.get('ciao-listen')!][0].toString()).toBe('Try foo_bar.')
  const firstPaint = highlights.get('ciao-listen')
  first.show(0)
  highlight.refresh()
  expect(highlights.get('ciao-listen')).toBe(firstPaint)
  body.querySelector('p')!.innerHTML = 'Try <em><mark>foo_bar</mark></em>.'
  await Promise.resolve()
  expect(highlights.get('ciao-listen')).not.toBe(firstPaint)
  expect([...highlights.get('ciao-listen')!][0].toString()).toBe('Try foo_bar.')
  first.show(1)
  expect([...highlights.get('ciao-listen')!][0].toString()).toBe('Try foobar.')
  first.show(2)
  expect([...highlights.get('ciao-listen')!][0].startContainer.parentElement).toBe(body.querySelector('pre'))
  highlight.clear()
  expect(highlights.size).toBe(0)
})

test('rebinds the playing phrase and seeking to the remounted answer', ({ onTestFinished }) => {
  const highlights = new Map<string, Set<Range>>()
  vi.stubGlobal('CSS', { highlights })
  vi.stubGlobal('Highlight', class extends Set<Range> {
    constructor(...ranges: Range[]) { super(ranges) }
  })
  const body = document.createElement('div')
  body.innerHTML = '<p>First.</p><p>Second.</p>'
  const next = body.cloneNode(true) as HTMLElement
  document.body.append(body)
  const tracker = listenHighlight(body)
  onTestFinished(() => { tracker.clear(); next.remove(); vi.unstubAllGlobals() })
  const restart = vi.fn()
  tracker.enableSeeking(restart, () => next)
  tracker.prepare().show(1)
  body.replaceWith(next)
  tracker.refresh()
  expect([...highlights.get('ciao-listen')!][0].startContainer.parentElement).toBe(next.lastElementChild)
  const ranges = Object.getOwnPropertyDescriptor(Range.prototype, 'getClientRects')
  Object.defineProperty(Range.prototype, 'getClientRects', {
    configurable: true, value: () => [{ left: 0, top: 0, right: 5, bottom: 5 }],
  })
  onTestFinished(() => {
    if (ranges) Object.defineProperty(Range.prototype, 'getClientRects', ranges)
    else Reflect.deleteProperty(Range.prototype, 'getClientRects')
  })
  next.click()
  expect(restart).toHaveBeenCalledOnce()
})

test('starts at the unread text and refuses an answer that does not match', () => {
  const body = document.createElement('div')
  body.innerHTML = '<p>It costs <b>4.200</b> euros (net).</p><p>-5 degrees outside.</p>'
  const plan = listenHighlight(body, { rest: '-5 degrees outside.', playing: 'It costs 4.200 euros (net).' })!
  expect(plan.chunks).toEqual(['-5 degrees outside.'])
  const update = listenHighlight(body, { rest: body.textContent!, playing: 'I am checking.' })!
  expect(update.passage()).toBe(false)
  expect(update.chunks).toEqual(['It costs 4.200 euros (net). -5 degrees outside.'])
  expect(listenHighlight(body, { rest: '', playing: 'I am checking.' })).toBeUndefined()
  expect(listenHighlight(body, { rest: 'Another answer.' })).toBeUndefined()
  expect(listenHighlight(body, { rest: '' })).toBeUndefined()
})
