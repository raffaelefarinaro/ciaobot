import { describe, expect, test } from 'vitest'
import { REASON_MAX, cleanReason, singleProcedure } from './decisionReasons'

describe('decisionReasons', () => {
  test('only exact progress lines naming a single distinct procedure qualify', () => {
    const note = { text: 'Finished.\r\nProcedure: review-2\r\nChecked.' }
    expect(singleProcedure([note, note])).toBe('review-2')
    expect(singleProcedure([note, { text: 'Procedure: other' }])).toBe('')
    expect(singleProcedure([{ text: `Procedure: ${'a'.repeat(39)}` }])).toBe('a'.repeat(39))
    for (const text of [' Procedure: x', 'Procedure: x ', 'Procedure: X', 'Procedure: 3', 'Procedure: a.b', `Procedure: ${'a'.repeat(40)}`]) {
      expect(singleProcedure([{ text }])).toBe('')
    }
  })

  test('cleanReason trims and caps', () => {
    expect(cleanReason('  hi  ')).toBe('hi')
    expect(cleanReason('y'.repeat(REASON_MAX + 5))).toHaveLength(REASON_MAX)
  })
})
