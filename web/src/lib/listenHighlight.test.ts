// @vitest-environment jsdom
import { expect, test, vi } from 'vitest'
import { listenHighlight, listenPhrases } from './listenHighlight'

test('keeps voice text exact and breaks long sentences at natural pauses', () => {
  const first = 'Dr. Smith checked the 3.50 fare for the train,'
  const second = 'then took the long way home through the park.'
  expect(listenPhrases(`${first} ${second} Next stop!`)).toEqual([first, second, 'Next stop!'])
  for (const text of ['Hello. 你好。再见。', 'Visit https://example.org/a.b before lunch.', 'à'.repeat(2000)]) {
    expect(listenPhrases(text).join(' ')).toBe(text)
  }
})

test('tracks inline emphasis and ignores rendered code controls across requests', ({ onTestFinished }) => {
  const highlights = new Map<string, Set<Range>>()
  vi.stubGlobal('CSS', { highlights })
  vi.stubGlobal('Highlight', class extends Set<Range> {
    constructor(...ranges: Range[]) { super(ranges) }
  })
  onTestFinished(() => { vi.unstubAllGlobals() })
  const body = document.createElement('div')
  body.innerHTML = '<p>Try <em>foo_bar</em>. Try foobar.</p><div class="code-block-head">Copy</div><pre>Copy</pre>'
  const highlight = listenHighlight(body)
  const first = highlight.prepare('Try *foo_bar*. Try foobar.')
  first.show(0)
  expect([...highlights.get('ciao-listen')!][0].toString()).toBe('Try foo_bar.')
  first.show(1)
  expect([...highlights.get('ciao-listen')!][0].toString()).toBe('Try foobar.')
  const next = highlight.prepare('Copy')
  expect(highlights.size).toBe(0)
  next.show(0)
  expect([...highlights.get('ciao-listen')!][0].startContainer.parentElement).toBe(body.querySelector('pre'))
})
