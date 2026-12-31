import { expect, it, vi } from 'vitest'
import { formatRelative as compact } from './relativeTime'
import { formatRelative } from './elapsedTime'
import { formatCompact, formatCount } from './usageStats'
import { formatTaskDue } from './taskBoard'
import { untilNext } from './scheduleList'

vi.mock('../i18n', () => ({
  formatLocale: { value: 'de-DE' },
  t: (text: string) => text === 'due' ? 'fällig' : text,
}))

it('uses the interface locale for numbers, calendar dates and elapsed time', () => {
  const now = new Date('2026-03-22T12:00:00Z')
  const then = '2026-03-20T12:00:00Z'
  expect(formatCount(12345)).toBe('12.345')
  expect(formatCompact(1234600)).toBe(new Intl.NumberFormat('de-DE', {
    notation: 'compact', maximumFractionDigits: 1,
  }).format(1234600))
  expect(formatTaskDue('2026-03-20')).toBe('20. März')
  expect(formatRelative(then, now)).toBe('vor 2 Tagen')
  expect(compact(then, { now, suffix: true })).toBe(
    new Intl.RelativeTimeFormat('de-DE', { style: 'short' }).format(-2, 'day'),
  )
})

it('determines if a run is due independently of the words used for relative time', () => {
  const now = Date.parse('2026-03-22T12:00:00Z')
  expect(untilNext('2026-03-22T10:00:00Z', now)).toBe('fällig')
  expect(untilNext('2026-03-22T14:00:00Z', now)).toEqual(
    new Intl.RelativeTimeFormat('de-DE', { style: 'short' }).format(2, 'hour'),
  )
})
