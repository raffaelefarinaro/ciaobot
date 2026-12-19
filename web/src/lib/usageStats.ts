import { formatLocale, t } from '../i18n'

// Client and formatters for GET /api/stats (the Usage page and Home's Today rows).
// Every numeric field may be null, so every response goes through normalizeUsageStats.
import { api } from './api'
import { modelDisplayName } from './modelLabels'

import type { StatsRange } from './usageRanges'
export type { StatsRange } from './usageRanges'

export interface UsageCounts {
  chats_opened: number | null
  messages_sent: number | null
  chats_archived: number | null
  tasks_completed: number | null
  projects_worked_on: number | null
  automation_runs: number | null
  tokens: number | null
}

export interface UsageToday {
  chats_opened: number | null
  messages_sent: number | null
  chats_archived: number | null
  projects_worked_on: number | null
  tasks_completed: number | null
  avg_chats_opened_30d: number | null
  avg_messages_sent_30d: number | null
  avg_chats_archived_30d: number | null
  avg_projects_worked_on_30d: number | null
  avg_tasks_completed_30d: number | null
}

export interface UsageDay { date: string; count: number | null }
export interface UsageProject { project_id: string; name: string; messages: number | null }
export interface UsageModel { model: string; turns: number | null }

export interface UsageStats {
  range_days: number
  generated_at: string
  today: UsageToday
  totals: UsageCounts
  previous: UsageCounts
  daily_messages: UsageDay[]
  projects: UsageProject[]
  hours: Array<number | null> // always length 24
  models: UsageModel[]
  managed_note_count: number | null
}

const COUNT_KEYS = ['chats_opened', 'messages_sent', 'chats_archived', 'tasks_completed', 'projects_worked_on', 'automation_runs', 'tokens'] as const
const TODAY_KEYS = ['chats_opened', 'messages_sent', 'chats_archived', 'projects_worked_on', 'tasks_completed', 'avg_chats_opened_30d', 'avg_messages_sent_30d', 'avg_chats_archived_30d', 'avg_projects_worked_on_30d', 'avg_tasks_completed_30d'] as const
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

export const DASH = '—'

function num(v: unknown): number | null { return typeof v === 'number' && Number.isFinite(v) ? v : null }
function obj(v: unknown): Record<string, unknown> { return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {} }
function str(v: unknown): string { return typeof v === 'string' ? v : '' }
function list(v: unknown): unknown[] { return Array.isArray(v) ? v : [] }
function pick<K extends string>(src: unknown, keys: readonly K[]): Record<K, number | null> {
  const o = obj(src)
  return Object.fromEntries(keys.map(k => [k, num(o[k])])) as Record<K, number | null>
}

export function normalizeUsageStats(raw: unknown, range: StatsRange): UsageStats {
  const o = obj(raw)
  const hours = list(o.hours).slice(0, 24).map(num)
  while (hours.length < 24) hours.push(null)
  return {
    range_days: num(o.range_days) ?? (typeof range === 'number' ? range : 1),
    generated_at: str(o.generated_at),
    today: pick(o.today, TODAY_KEYS),
    totals: pick(o.totals, COUNT_KEYS),
    previous: pick(o.previous, COUNT_KEYS),
    managed_note_count: num(obj(o.managed_notes).user),
    daily_messages: list(o.daily_messages).map(obj)
      .filter(d => typeof d.date === 'string' && DATE_RE.test(d.date) && Number.isFinite(Date.parse(d.date)))
      .map(d => ({ date: d.date as string, count: num(d.count) })),
    projects: list(o.projects).map(obj)
      .filter(p => str(p.project_id) || str(p.name))
      .map(p => ({ project_id: str(p.project_id), name: str(p.name) || str(p.project_id), messages: num(p.messages) })),
    hours,
    models: list(o.models).map(obj).filter(m => str(m.model))
      .map(m => ({ model: str(m.model), turns: num(m.turns) })),
  }
}

export async function fetchUsageStats(workspace: string, range: StatsRange): Promise<UsageStats> {
  return normalizeUsageStats(await api.get<unknown>(`/api/stats?workspace=${encodeURIComponent(workspace)}&range=${range}`), range)
}

export function formatCount(v: number | null): string { return v === null ? DASH : Math.round(v).toLocaleString(formatLocale.value) }

/** A daily average: one decimal below 10, so a quiet row reads 0.4 rather than 0. */
export function formatAverage(v: number | null): string {
  if (v === null) return DASH
  return Math.abs(v) < 10 ? (Math.round(v * 10) / 10 || 0).toLocaleString(formatLocale.value) : formatCount(v)
}

export function formatCompact(v: number | null): string {
  if (v === null) return DASH
  if (!formatLocale.value.startsWith('en')) {
    return v.toLocaleString(formatLocale.value, { notation: 'compact', maximumFractionDigits: 1 })
  }
  for (const [size, suffix] of [[1e9, 'B'], [1e6, 'M'], [1e3, 'K']] as const) {
    if (Math.abs(v) >= size) {
      const scaled = v / size
      return `${scaled >= 100 ? Math.round(scaled) : scaled.toFixed(1).replace(/\.0$/, '')}${suffix}`
    }
  }
  return formatCount(v)
}

export function formatDelta(current: number | null, previous: number | null): string | null {
  if (current === null || previous === null || previous === 0) return null
  const pct = Math.round(((current - previous) / previous) * 100)
  return formatPercent(pct || 0, true) // never "-0%"
}

export function formatPercent(percent: number, signed = false): string {
  return (percent / 100).toLocaleString(formatLocale.value, {
    style: 'percent', signDisplay: signed ? 'exceptZero' : 'auto',
  })
}

export type HeatLevel = 0 | 1 | 2 | 3 | 4
export interface HeatCell { date: string | null; count: number | null; level: HeatLevel }
export interface ModelShare { model: string; label: string; turns: number | null; percent: number }

// Reuse the formatter across all 364 cells. The API sends calendar days,
// so the user's time zone must never shift the date back one day.
let calendar: { locale: string; day: Intl.DateTimeFormat; month: Intl.DateTimeFormat } | undefined
function dateFormats() {
  const locale = formatLocale.value
  if (calendar?.locale !== locale) {
    const english = locale.startsWith('en')
    calendar = {
      locale,
      day: new Intl.DateTimeFormat(english ? 'en-GB' : locale, {
        weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC',
      }),
      month: new Intl.DateTimeFormat(english ? 'en-US' : locale, { month: 'short', timeZone: 'UTC' }),
    }
  }
  return calendar
}

export function heatLevel(count: number | null, max: number): HeatLevel {
  if (count === null || count <= 0 || max <= 0) return 0
  return Math.min(4, Math.max(1, Math.ceil((count / max) * 4))) as HeatLevel
}

export function weekdayIndex(date: string): number {
  const [y, m, d] = date.split('-').map(Number)
  return (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7
}

export function formatDay(date: string): string {
  const formats = dateFormats()
  const label = formats.day.format(Date.parse(date))
  return formats.locale.startsWith('en') ? label.replace(',', '').replace('Sept', 'Sep') : label
}

export function heatmapCells(days: UsageDay[]): HeatCell[] {
  if (!days.length) return []
  const max = Math.max(0, ...days.map(d => d.count ?? 0))
  const pad: HeatCell[] = Array.from({ length: weekdayIndex(days[0].date) }, () => ({ date: null, count: null, level: 0 }))
  return [...pad, ...days.map(d => ({ date: d.date, count: d.count, level: heatLevel(d.count, max) }))]
}

export interface HeatMonth { column: number; label: string }

/** Month names over the heatmap: one at each week column where a new month starts (1-based columns). */
export function heatmapMonths(cells: HeatCell[]): HeatMonth[] {
  const months: HeatMonth[] = []
  let previous = -1
  for (let start = 0; start < cells.length; start += 7) {
    const first = cells.slice(start, start + 7).find(c => c.date)
    if (!first?.date) continue
    const month = Number(first.date.slice(5, 7)) - 1
    if (month !== previous) months.push({ column: start / 7 + 1, label: dateFormats().month.format(Date.parse(first.date)) })
    previous = month
  }
  // A partial first month too close to the next label would collide with it.
  if (months.length > 1 && months[1]!.column - months[0]!.column < 3) months.shift()
  return months
}

export function heatCellLabel(cell: HeatCell): string {
  if (!cell.date) return ''
  const what = cell.count === null ? t('no data') : messageCount(cell.count)
  return `${formatDay(cell.date)}: ${what}`
}

export function messageCount(count: number | null): string {
  const singular = count === 1 || (count === 0 && formatLocale.value.startsWith('fr'))
  return (singular ? t('{count} message') : t('{count} messages')).replace('{count}', formatCount(count))
}

export function barPercent(value: number | null, max: number): string {
  if (value === null || max <= 0) return '0%'
  return `${Math.round((Math.max(0, value) / max) * 1000) / 10}%`
}

export function busiestHour(hours: Array<number | null>): number | null {
  let best: number | null = null
  hours.forEach((v, h) => { if (v !== null && v > 0 && (best === null || v > (hours[best] ?? 0))) best = h })
  return best
}

export function topProjects(projects: UsageProject[], limit = 8): UsageProject[] {
  return [...projects].sort((a, b) => (b.messages ?? -1) - (a.messages ?? -1)).slice(0, limit)
}

export function modelShares(models: UsageModel[]): ModelShare[] {
  const total = models.reduce((sum, m) => sum + Math.max(0, m.turns ?? 0), 0)
  return [...models].sort((a, b) => (b.turns ?? 0) - (a.turns ?? 0)).map(m => ({
    model: m.model, label: modelDisplayName(m.model) || m.model, turns: m.turns,
    percent: total > 0 ? Math.round((Math.max(0, m.turns ?? 0) / total) * 100) : 0,
  }))
}
