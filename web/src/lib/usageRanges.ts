export const STATS_RANGES = ['today', 'yesterday', 7, 30, 90, 365] as const
export type StatsRange = (typeof STATS_RANGES)[number]

export function periodLabel(range: StatsRange): string {
  return range === 'today' ? 'yesterday' : range === 'yesterday' ? 'the day before yesterday' : range === 365 ? 'previous year' : `previous ${range} days`
}
export function rangeLabel(range: StatsRange): string { return range === 'today' ? 'Today' : range === 'yesterday' ? 'Yesterday' : range === 365 ? 'Year' : `${range} days` }
export function periodText(range: StatsRange | number): string {
  return range === 'today' || range === 'yesterday' ? range : `last ${range === 365 ? 'year' : `${range} days`}`
}
