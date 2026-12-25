import { formatLocale, t } from '../i18n'

/**
 * The workspace's automations, sorted the way the Automations pages list them,
 * shared by those pages, the sidebar's Next up and the open automation's title
 * rail so all three walk the same order.
 *
 * The Schedules page lists Ciaobot's own system routines first, then the
 * user's routines (one-offs included) by next run with paused ones last; the
 * Loops page lists the chat-owned loops by next run. Pure helpers, no Vue.
 */
import type { ChatInfo, Schedule } from './types'
import { scheduleClock, oneOffWhen } from './scheduleClock'
import { isOwnedLoop } from './loops'
import { scheduleNeedsAttention } from './automationWorkspace'

export interface AutomationGroups {
  /** Ciaobot's own upkeep (scope 'system'). */
  system: Schedule[]
  /** The user's routines and one-offs. */
  routines: Schedule[]
  /** Chat-owned loops (lib/loops.ts). */
  loops: Schedule[]
}

function nextRunAt(s: Schedule): number {
  const at = Date.parse(s.next_run || '')
  return Number.isFinite(at) ? at : Infinity
}

/**
 * Soonest next run first; an entry with no next run (manual, or a one-off
 * whose time has passed) after the dated ones, and a paused one last, with a
 * paused one that wants a look (its chat was deleted) above the plain paused
 * ones. Ties keep a stable, readable order by title.
 */
export function byNextRun(a: Schedule, b: Schedule): number {
  if (a.enabled !== b.enabled) return a.enabled ? -1 : 1
  if (!a.enabled) {
    const look = Number(scheduleNeedsAttention(b)) - Number(scheduleNeedsAttention(a))
    if (look) return look
  }
  const diff = nextRunAt(a) - nextRunAt(b)
  if (diff && Number.isFinite(diff)) return diff
  if (diff) return Number.isFinite(nextRunAt(a)) ? -1 : 1
  return scheduleTitle(a).localeCompare(scheduleTitle(b))
}

export function groupAutomations(schedules: readonly Schedule[]): AutomationGroups {
  const loops: Schedule[] = []
  const system: Schedule[] = []
  const routines: Schedule[] = []
  for (const s of schedules) {
    if (isOwnedLoop(s)) loops.push(s)
    else if (s.scope === 'system') system.push(s)
    else routines.push(s)
  }
  return { system: system.sort(byNextRun), routines: routines.sort(byNextRun), loops: loops.sort(byNextRun) }
}

/**
 * Page order, top to bottom: the Schedules page (system routines, then the
 * user's) and then the Loops page. The open automation's title rail walks this.
 */
export function automationOrder(schedules: readonly Schedule[]): Schedule[] {
  const g = groupAutomations(schedules)
  return [...g.system, ...g.routines, ...g.loops]
}

/**
 * The sidebar's Next up: the soonest runs that are coming, routines, one-offs
 * and system routines alike. Paused entries have no run coming; loops are left
 * out because they have their own page, which lists each one's next run.
 */
export function nextUpSchedules(schedules: readonly Schedule[], limit = 6): Schedule[] {
  return schedules
    .filter(s => s.enabled && !isOwnedLoop(s) && Number.isFinite(nextRunAt(s)))
    .sort((a, b) => nextRunAt(a) - nextRunAt(b))
    .slice(0, limit)
}

/** A schedule's display name: its title, or the first line of its prompt. */
export function scheduleTitle(s: Pick<Schedule, 'title' | 'prompt'>): string {
  if (s.title) return s.title
  const first = (s.prompt || '').split('\n')[0].trim()
  return first.length > 36 ? first.slice(0, 33) + '...' : first
}

/**
 * The badge in a rail segment's time slot: paused, cadence, or fire time. An
 * interval entry has no time of day, so its cadence goes there instead; a
 * one-off shows its date and time.
 */
export function cadenceBadge(s: Schedule): string {
  if (s.frequency === 'once') return oneOffWhen(s)
  if (!s.enabled) return t('off')
  if (s.frequency === 'interval') return `${s.interval_minutes}m`
  if (s.frequency === 'manual') return '·'
  return scheduleClock(s)
}

/** The distance to an instant in one unit: "in 9h", "7h ago", "now"; '' when unknown. */
export function relativeOffset(iso: string | null | undefined, now: number = Date.now()): string {
  if (!iso) return ''
  const at = Date.parse(iso)
  if (!Number.isFinite(at)) return ''
  const diffMs = at - now
  // Floored to the unit: 23h30m away is "in 23h", never a rounded-up "in 24h".
  const absMin = Math.floor(Math.abs(diffMs) / 60000)
  if (absMin < 1) return t('now')
  const unit = absMin < 60 ? 'minute' : absMin < 1440 ? 'hour' : 'day'
  const amount = Math.floor(absMin / (unit === 'minute' ? 1 : unit === 'hour' ? 60 : 1440))
  if (!formatLocale.value.startsWith('en')) {
    return new Intl.RelativeTimeFormat(formatLocale.value, { style: 'short' }).format(Math.sign(diffMs) * amount, unit)
  }
  const rel = `${amount}${unit[0]}`
  return diffMs < 0 ? `${rel} ago` : `in ${rel}`
}

/**
 * A next run in words: "in 9h", "now", or "due" once its time has passed (a run
 * the engine has not picked up yet is due, not "63d ago"); '' when unknown.
 */
export function untilNext(iso: string | null | undefined, now: number = Date.now()): string {
  if (iso && Date.parse(iso) <= now - 60000) return t('due')
  return relativeOffset(iso, now)
}

/**
 * Short clock and relative form for rows and rails: "Fri 10:00 · in 10h",
 * "Fri 08:00 · 7h ago". Times are in the browser's local zone, the same as
 * Home's next-run line; the automation's own zone is named once, in the "At"
 * row of its detail.
 */
export function relativeWhen(iso: string | null | undefined, now: number = Date.now()): string {
  const offset = relativeOffset(iso, now)
  if (!offset) return '—'
  const clock = new Date(iso!).toLocaleString(formatLocale.value, { weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false })
  return `${clock} · ${offset}`
}

/**
 * What a row's end column says about the last run, as a shape and a word:
 * a missed slot or a run that went wrong (the alert triangle), a run in
 * progress (the working grid), a clean last run (the done tick), or nothing
 * yet. A missed slot outranks everything: it is the one the owner must act on.
 */
export type LastRunState = 'missed' | 'failed' | 'retrying' | 'working' | 'done' | 'none'

/** A missed slot that was never dispatched, as opposed to one whose run failed. */
export function slotNeverRan(s: Schedule): boolean {
  return s.missed && s.missed_reason !== 'failed'
}

export function bulkStartEligible(s: Schedule): boolean {
  return s.enabled && !isOwnedLoop(s) && slotNeverRan(s) && s.last_status !== 'retrying' && s.last_status !== 'running'
}

export function availableRunChat(s: Schedule, chats: ChatInfo[]): ChatInfo | undefined {
  return s.last_run_chat_id
    ? chats.find(c => c.chat_id === s.last_run_chat_id && !c.archived && c.local !== false)
    : undefined
}

/** A fixed chat can host multiple runs. Only a pending retry is unambiguous there. */
export function recoveryChatId(s: Schedule): string | null {
  if (isOwnedLoop(s) || !s.last_run_chat_id) return null
  if (s.last_status === 'retrying') return s.last_run_chat_id
  if (s.web_chat_id || s.missed_reason === 'not_run') return null
  return s.last_status === 'error' || s.missed_reason === 'failed' ? s.last_run_chat_id : null
}

export function lastRunState(s: Schedule, isStreaming: (chatId: string) => boolean): LastRunState {
  // The app's one "wants a look" predicate (lib/automationWorkspace.ts), the
  // same one behind the Automations alert, its count and the bell: a deleted
  // chat, or an enabled entry that missed a slot or failed. A run that stopped
  // on a question or an approval ('skipped') is not one: its chat carries the
  // needs-you signal itself.
  // A failed slot is also reported as missed, but it ran: date it by its run.
  if (scheduleNeedsAttention(s)) return s.last_status !== 'missing-chat' && slotNeverRan(s) ? 'missed' : 'failed'
  if (s.last_status === 'running'
    || (!!s.last_run_chat_id && isStreaming(s.last_run_chat_id))
    || (s.enabled && !!s.web_chat_id && isStreaming(s.web_chat_id))) return 'working'
  if (s.last_status === 'retrying') return 'retrying'
  // A clean status with no run on record (an imported entry) says nothing yet.
  if (s.last_status === 'ok' && (s.last_dispatched_at || s.last_triggered_on)) return 'done'
  return 'none'
}

/** The word beside the state's glyph ('' where the glyph needs none on screen). */
export function lastRunWord(s: Schedule, state: LastRunState): string {
  if (state === 'retrying') return 'retrying'
  if (state === 'missed') return 'missed'
  if (state === 'failed') {
    if (s.last_status === 'missing-chat') return 'chat deleted'
    return 'failed'
  }
  return ''
}

/** The state in words for assistive tech and the glyph's tooltip. */
export function lastRunLabel(s: Schedule, state: LastRunState): string {
  if (state === 'retrying') return 'Retrying automatically'
  if (state === 'missed') return 'Missed a run'
  if (state === 'failed') {
    if (s.last_status === 'missing-chat') return 'Its chat was deleted, so it is turned off'
    return 'The last run failed'
  }
  if (state === 'working') return 'Running now'
  if (state === 'done') return 'Last run finished'
  return ''
}
