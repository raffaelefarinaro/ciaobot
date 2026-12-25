import { t } from '../i18n'

/** An age in days as words: "12 days", "3 months", "2 years". */
export function ageInWords(days: number): string {
  const d = Math.max(0, Math.floor(days))
  if (d < 30) return d === 1 ? t('1 day') : t('{n} days').replace('{n}', String(d))
  if (d < 365) {
    const months = Math.floor(d / 30)
    return months === 1 ? t('1 month') : t('{n} months').replace('{n}', String(months))
  }
  const years = Math.floor(d / 365)
  return years === 1 ? t('1 year') : t('{n} years').replace('{n}', String(years))
}
