/** List data shared by the app-wide task badges and the board editor.
 * Keep board layout, filtering and detail parsing off Home and chat. */
import type { Task, TaskAttemptOutcome, TaskAttemptState, TaskInvalidRow, TaskRow, TaskStatus } from './types'

/** The board's four fixed columns, in board order. */
export const TASK_COLUMNS: ReadonlyArray<{ status: TaskStatus; label: string }> = [
  { status: 'backlog', label: 'To do' },
  { status: 'in_progress', label: 'In progress' },
  { status: 'in_review', label: 'In review' },
  { status: 'done', label: 'Done' },
]

const TASK_STATUSES: ReadonlyArray<TaskStatus> = TASK_COLUMNS.map((c) => c.status)

/**
 * Whether a list row is one of the "this file is not a task" entries.
 *
 * A structural check rather than `code in row`: the server decides this by not
 * being able to read the file, so the fields that make a row a task are exactly
 * the ones a refusal does not carry.
 */
export function isTaskInvalidRow(row: TaskRow | null | undefined): row is TaskInvalidRow {
  return Boolean(row) && typeof (row as TaskInvalidRow).code === 'string'
}

export function asString(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function asStatus(value: unknown): TaskStatus {
  return TASK_STATUSES.includes(value as TaskStatus) ? (value as TaskStatus) : 'backlog'
}

/**
 * The attempt states, as `ciao/task_attempts.py::ATTEMPT_STATES` defines them.
 *
 * Listed rather than inferred from what is live, because the two are different
 * questions: `needs_you` and `ready_for_review` are live states a card draws
 * differently, and a build that has never heard of a state must read it as "this
 * task is not running" rather than as a state with no label.
 */
const TASK_ATTEMPT_STATES: ReadonlyArray<TaskAttemptState> = [
  'running',
  'needs_you',
  'failed',
  'interrupted',
  'ready_for_review',
  'stopped',
]

/**
 * Whether an attempt state means a turn is still in flight.
 *
 * The server sends `live_attempt_id` alongside the state rather than expecting the
 * client to re-derive this, but the pane needs the same question for the states it
 * offers gestures on, and duplicating the vocabulary in one place beats deriving it
 * twice from a different list.
 */
export function isLiveAttemptState(state: string): boolean {
  return state === 'running' || state === 'needs_you' || state === 'ready_for_review'
}

export function asOutcome(value: unknown): TaskAttemptOutcome | '' {
  return value === 'done' || value === 'blocked' || value === 'needs_input' ? value : ''
}

export function asAttemptState(value: unknown): TaskAttemptState | '' {
  return TASK_ATTEMPT_STATES.includes(value as TaskAttemptState)
    ? (value as TaskAttemptState)
    : ''
}

/**
 * One readable task, every field defaulted.
 *
 * The single reader both the list and a detail read go through, so a drifting
 * field set is fixed once. `status` a build does not know becomes `backlog`
 * rather than a fifth column; `revision` is read as the hex string it is,
 * because rounding it into a number would send back a revision the server never
 * issued.
 */
export function taskFrom(raw: Partial<Task> | null | undefined): Task {
  const row = raw ?? {}
  return {
    id: asString(row.id),
    title: asString(row.title),
    status: asStatus(row.status),
    project_id: asString(row.project_id),
    due: asString(row.due),
    assignee: row.assignee === 'agent' ? 'agent' : 'user',
    chat_id: asString(row.chat_id),
    attempt_id: asString(row.attempt_id),
    linked_chats: Array.isArray(row.linked_chats)
      ? row.linked_chats.filter((id): id is string => typeof id === 'string' && id !== '')
      : [],
    created_at: asString(row.created_at),
    updated_at: asString(row.updated_at),
    revision: asString(row.revision),
    relative_path: asString(row.relative_path),
    // A payload with no attempt fields — a row from a build predating delegation,
    // or a record the service answered without them — reads as "not delegated",
    // which is the honest reading of a field that was never set.
    attempt_state: asAttemptState(row.attempt_state),
    attempt_outcome: asOutcome(row.attempt_outcome),
    attempt_summary: asString(row.attempt_summary),
    attempt_detail: asString(row.attempt_detail),
    attempt_unreported: row.attempt_unreported === true,
    live_attempt_id: asString(row.live_attempt_id),
    chat_archived: row.chat_archived === true,
    completed_at: row.completed_at ? asString(row.completed_at) : null,
    has_resolution: row.has_resolution === true,
  }
}

/**
 * The rows a `GET` answered with, every field defaulted.
 *
 * This is the one place a payload's field set can drift, so each value is read
 * defensively and a missing list is an empty board rather than a throw. A file
 * the server could not read as a task stays a row of its own.
 */
export function taskRowsFrom(json: unknown): TaskRow[] {
  const rows = (json as { tasks?: unknown } | null | undefined)?.tasks
  if (!Array.isArray(rows)) return []
  const out: TaskRow[] = []
  for (const raw of rows) {
    const row = (raw ?? {}) as Partial<Task> & Partial<TaskInvalidRow>
    if (isTaskInvalidRow(row as TaskRow)) {
      out.push({
        id: asString(row.id),
        path: asString(row.path),
        code: asString(row.code),
        message: asString(row.message),
      })
      continue
    }
    out.push(taskFrom(row))
  }
  return out
}

/** The readable tasks in a row list, in the order the server sent them. */
export function readableTasks(rows: TaskRow[]): Task[] {
  return rows.filter((row): row is Task => !isTaskInvalidRow(row))
}
