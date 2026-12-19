import { t } from '../i18n'

export const STATS_RANGES = ['today', 'yesterday', 7, 30, 90, 365] as const
export type StatsRange = (typeof STATS_RANGES)[number]

export function periodLabel(range: StatsRange): string {
  if (range === 'today') return t('yesterday')
  if (range === 'yesterday') return t('the day before yesterday')
  return range === 365 ? t('previous year') : t('previous {days} days').replace('{days}', String(range))
}

export function rangeLabel(range: StatsRange): string {
  if (range === 'today') return t('Today')
  if (range === 'yesterday') return t('Yesterday')
  return range === 365 ? t('Year') : t('{days} days').replace('{days}', String(range))
}

export function periodText(range: StatsRange | number): string {
  if (range === 'today') return t('today')
  if (range === 'yesterday') return t('yesterday')
  return range === 365 ? t('last year') : t('last {days} days').replace('{days}', String(range))
}
