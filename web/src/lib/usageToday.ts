// Shared with Usage. Home only needs the Today rows, so keep the charts and
// historical breakdowns in the Usage page's lazy chunk.
import { formatLocale, t } from '../i18n'
import { api } from './api'
import type { StatsRange } from './usageRanges'

const TODAY_KEYS = [
  'chats_opened', 'messages_sent', 'chats_archived', 'projects_worked_on', 'tasks_completed', 'tasks_created', 'tokens',
  'avg_chats_opened_30d', 'avg_messages_sent_30d', 'avg_chats_archived_30d',
  'avg_projects_worked_on_30d', 'avg_tasks_completed_30d', 'avg_tasks_created_30d', 'avg_tokens_30d',
] as const

export type UsageToday = Record<typeof TODAY_KEYS[number], number | null>
export const DASH = '—'

export function usagePayload(workspace: string, range: StatsRange) {
  return api.get<unknown>(`/api/stats?workspace=${encodeURIComponent(workspace)}&range=${range}`)
}

export function num(v: unknown): number | null { return typeof v === 'number' && Number.isFinite(v) ? v : null }
export function obj(v: unknown): Record<string, unknown> { return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {} }
export function pickCounts<K extends string>(src: unknown, keys: readonly K[]): Record<K, number | null> {
  const o = obj(src)
  return Object.fromEntries(keys.map(k => [k, num(o[k])])) as Record<K, number | null>
}

export function normalizeToday(raw: unknown): UsageToday {
  return pickCounts(obj(raw).today, TODAY_KEYS)
}

export function formatCount(v: number | null): string { return v === null ? DASH : Math.round(v).toLocaleString(formatLocale.value) }

export function formatCompact(v: number | null): string {
  return v === null ? DASH : v.toLocaleString(formatLocale.value, { notation: 'compact', maximumFractionDigits: 1 })
}

export function averageLabel(v: number): string {
  return t('30-day average: {average}').replace('{average}', v.toLocaleString(formatLocale.value))
}
