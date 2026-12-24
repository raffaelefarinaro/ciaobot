/** Optional "why" for an operator's task decision (#1730). Pure helpers, no Vue. */
import type { TaskUpdate } from './types'

/** The server's cap (`MAX_REASON` in `ciao/task_decisions.py`); over-long is a 400. */
export const REASON_MAX = 1000

export function cleanReason(text: string): string {
  return text.trim().slice(0, REASON_MAX)
}

export function singleProcedure(updates: readonly Pick<TaskUpdate, 'text'>[]): string {
  let skill = ''
  for (const { text } of updates) {
    for (const line of text.split(/\r\n?|\n/)) {
      const match = /^Procedure: ([a-z][a-z0-9-]{0,38})$/.exec(line)
      if (!match) continue
      if (skill && skill !== match[1]) return ''
      skill = match[1]!
    }
  }
  return skill
}
