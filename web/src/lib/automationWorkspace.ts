import type { ChatInfo, ProjectInfo, Schedule, WorkspaceName } from './types'
import { isOwnedLoop } from './loops'

/**
 * The workspace a schedule belongs to.
 *
 * The stored `workspace` field is authoritative, but an interval entry
 * imported from a loop may carry none: loops derived their workspace from the
 * chat they were bound to. Fall back to that derivation so a migrated entry
 * still lands in the right sidebar group instead of disappearing from all of
 * them.
 */
export function workspaceForSchedule(
  schedule: Schedule,
  chats: ChatInfo[],
  projects: ProjectInfo[],
): WorkspaceName | undefined {
  if (schedule.workspace) return schedule.workspace
  if (!schedule.web_chat_id) return undefined
  const chat = chats.find(item => item.chat_id === schedule.web_chat_id)
  const project = chat
    ? projects.find(item => item.project_id === chat.project_id)
    : undefined
  return project?.workspace
}

export function scheduleInWorkspace(
  schedule: Schedule,
  workspace: WorkspaceName,
  chats: ChatInfo[] = [],
  projects: ProjectInfo[] = [],
): boolean {
  return workspaceForSchedule(schedule, chats, projects) === workspace
}

export function actionableRunError(schedule: Schedule): boolean {
  return schedule.last_status === 'error' && !(isOwnedLoop(schedule) && schedule.loop_error_superseded)
}

/** A schedule that failed, was skipped, or lost its chat: the sidebar's
 *  Automations warning and Home's rail both read this one predicate.
 *  `missing-chat` is not gated on `enabled`: the dispatcher disables the
 *  entry at the same moment, and it is the one failure that cannot fix itself. */
export function scheduleNeedsAttention(schedule: Schedule): boolean {
  if (schedule.last_status === 'missing-chat') return true
  return schedule.enabled && (schedule.missed || actionableRunError(schedule))
}

/** The care schedule: bare `system-memory-curation`, or fanned out per workspace as `system-memory-curation@<workspace>`. */
export const CARE_SCHEDULE_BASE = 'system-memory-curation'
export const CARE_SCHEDULE_PREFIX = `${CARE_SCHEDULE_BASE}@`

/** Whether a chat is a Workspace care run's chat (same id rule as the engine's `is_care_schedule_id`). */
export function isCareChat(chat: { schedule_id?: string }): boolean {
  const id = chat.schedule_id ?? ''
  return id === CARE_SCHEDULE_BASE || id.startsWith(CARE_SCHEDULE_PREFIX)
}

/**
 * Whether this schedule is one row of a per-workspace fan-out.
 *
 * A packaged routine marked `per_workspace` is installed once per workspace with
 * a `<base-id>@<workspace>` id, so the separator is what distinguishes "this row
 * owns a workspace" from "this row was pointed at one".
 */
export function isPerWorkspaceRoutine(schedule: Schedule): boolean {
  return schedule.scope === 'system' && schedule.schedule_id.includes('@')
}
