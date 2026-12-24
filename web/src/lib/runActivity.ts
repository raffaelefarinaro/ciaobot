import { api } from './api'
import { historyRows, type ChatEvent } from './agUi'
import { addSubagentStep, SUBAGENT_STEP_LIMIT } from './subagentCard'
import type { ChatMessage } from './types'

export type RunActivity = Map<string, ChatMessage>

export async function readRunActivity(chatId: string, slot: number, revision: string): Promise<RunActivity> {
  const query = new URLSearchParams({ activity_slot: String(slot), revision })
  const page = await api.get<{ events: ChatEvent[]; revision: string }>(
    `/api/chats/${encodeURIComponent(chatId)}/messages?${query}`,
  )
  if (page.revision !== revision) throw new Error('Activity changed')
  const detail: RunActivity = new Map()
  const counts = new Map<string, number>()
  for (const row of historyRows(page.events)) {
    const kind = row.tool_name
    if (!kind || row.workflow_tool_use_id) continue
    const ordinal = counts.get(kind) ?? 0
    detail.set(`${kind}:${row.subagent?.tool_use_id ?? row.shell?.tool_use_id ?? ordinal}`, row)
    counts.set(kind, ordinal + 1)
  }
  return detail
}

export function activityStep(step: ChatMessage, detail: RunActivity): ChatMessage {
  const row = detail.get(`${step.tool_name}:${step.activity?.step}`)
  if (!row) throw new Error('Activity incomplete')
  if (!row.subagent || !step.subagent) return row
  // Later runs and the socket own any steps and state after this run.
  const card = { ...step.subagent, steps: row.subagent.steps.slice() }
  for (const update of step.subagent.steps) addSubagentStep(card, update)
  card.step_count = Math.max(card.step_count, row.subagent.step_count)
  card.steps = card.steps.slice(0, SUBAGENT_STEP_LIMIT)
  return { ...row, subagent: card }
}

// A fork is an independent transcript: never copy placeholders or references
// to the original chat. Read each required run once, without flooding the log.
export async function expandForkActivity(chatId: string, rows: ChatMessage[]) {
  const runs = new Map<string, RunActivity>()
  const expanded: ChatMessage[] = []
  for (const row of rows) {
    if (!row.activity || row.i == null) {
      expanded.push(row)
      continue
    }
    const { revision } = row.activity
    let detail = runs.get(revision)
    if (!detail) {
      detail = await readRunActivity(chatId, row.i, revision)
      runs.set(revision, detail)
    }
    expanded.push(activityStep(row, detail))
  }
  return expanded
}
