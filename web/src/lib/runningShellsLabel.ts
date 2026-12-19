import { t } from '@/i18n'

/** A chat row's words for its running background shells. */
export function runningShellsLabel(count: number): string {
  return count === 1 ? t('1 shell running') : t('{n} shells running').replace('{n}', String(count))
}
