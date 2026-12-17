import { describe, expect, test } from 'vitest'
import { REASON_MAX, cleanReason } from './decisionReasons'

describe('decisionReasons', () => {
  test('cleanReason trims and caps', () => {
    expect(cleanReason('  hi  ')).toBe('hi')
    expect(cleanReason('y'.repeat(REASON_MAX + 5))).toHaveLength(REASON_MAX)
  })
})
