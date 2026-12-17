/** Optional "why" for an operator's task decision (#1730). Pure helpers, no Vue. */

/** The server's cap (`MAX_REASON` in `ciao/task_decisions.py`); over-long is a 400. */
export const REASON_MAX = 1000

export function cleanReason(text: string): string {
  return text.trim().slice(0, REASON_MAX)
}
