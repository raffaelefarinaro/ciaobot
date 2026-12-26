/* ------------------------------------------------------------------ *
 * The schedule card: a schedule the agent saved with the managed
 * `schedule` tool, shown in the chat. The engine reads the saved schedule
 * off the call's result (`ciao/providers/acp/normalize.py`,
 * `saved_schedule`) and sends it on the `tool_result` frame as `schedule`;
 * history rows carry the same object (`transcript_service._schedule_card`).
 *
 * The card only names the schedule. Its title, cadence, next run and
 * paused state are read live from the schedules list when it renders, so a
 * schedule edited or deleted since shows as it is now. Pure helpers, no
 * Vue imports.
 * ------------------------------------------------------------------ */

import { t } from '../i18n'
import type { Schedule } from './types'

/** The same keys on the wire, in history rows and in the client's message cache. */
export interface ScheduleCardRef {
  id: string
  /** What the call did: created a schedule or updated one. */
  action: 'create' | 'update'
  /** The title the result named; '' when it had none. Shown once the schedule is gone. */
  title: string
}

/** The fields of a `tool_result` frame the card is read from. */
export interface ScheduleResult {
  is_error?: boolean
  parent_tool_use_id?: string
  schedule?: unknown
}

function fromWire(raw: unknown): ScheduleCardRef | null {
  if (!raw || typeof raw !== 'object') return null
  const data = raw as Record<string, unknown>
  if (typeof data.id !== 'string' || !data.id) return null
  if (data.action !== 'create' && data.action !== 'update') return null
  return {
    id: data.id,
    action: data.action,
    title: typeof data.title === 'string' ? data.title.trim() : '',
  }
}

/**
 * The card for a `tool_result` frame, or null. Only a successful, top-level
 * `schedule` create or update that names the saved schedule has one: a
 * preview, a draft, a refusal or an error never carries `schedule`, and an
 * error flag or a subagent's call is refused here too.
 */
export function scheduleCardFromResult(result: ScheduleResult): ScheduleCardRef | null {
  if (result.is_error || result.parent_tool_use_id) return null
  return fromWire(result.schedule)
}

/** The card a history row carries, tolerant of unknown or missing fields. */
export function scheduleCardFromHistory(raw: unknown): ScheduleCardRef | null {
  return fromWire(raw)
}

/**
 * What the card can say about the schedule now:
 * - `loading`: the schedules list has not been read yet (or is being re-read
 *   to confirm a schedule it does not hold);
 * - `unavailable`: the read failed and the list holds no copy of it;
 * - `removed`: a read that settled after the card appeared does not have it;
 * - `active` / `paused`: it exists, running or paused.
 */
export type ScheduleCardState = 'loading' | 'unavailable' | 'removed' | 'active' | 'paused'

export function scheduleCardState(input: {
  schedule: Pick<Schedule, 'enabled'> | undefined
  /** A read of the list that started after the card appeared has settled. */
  confirmed: boolean
  /** The last read failed. */
  failed: boolean
}): ScheduleCardState {
  if (input.schedule) return input.schedule.enabled ? 'active' : 'paused'
  if (!input.confirmed) return 'loading'
  return input.failed ? 'unavailable' : 'removed'
}

/** The card's heading: the live title, else the one the result named, else the prompt's first line. */
export function scheduleCardTitle(card: ScheduleCardRef, schedule: Pick<Schedule, 'title' | 'prompt'> | undefined): string {
  if (schedule?.title) return schedule.title
  if (card.title) return card.title
  const first = (schedule?.prompt || '').split('\n')[0].trim()
  return first || t('Schedule')
}
