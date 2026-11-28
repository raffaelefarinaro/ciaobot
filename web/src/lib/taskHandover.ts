/**
 * The first message of a delegated chat, read back as what was handed over.
 *
 * `ciao/task_attempts.py::build_prompt` writes that message for the agent: an
 * instruction, the record's fields (`Title:`, `Status:`, `Task id:` …), then the
 * task's description fenced between `<task-board-task>` tags. Shown verbatim it
 * reads as a wall of machine framing, so the transcript draws it as a card —
 * the title and the description — and keeps the raw prompt one disclosure away.
 *
 * The instructions the user typed into the delegation sheet ride in the same
 * message, quoted between their own tags after the description. They are what the
 * user is looking for in the card, so they are read out too. The engine escapes
 * both fence tokens inside user text (`_neutralize`), so the first instructions
 * open tag after the description's close is the real one and the first close tag
 * after it ends it. They always come before the standing task rules, which are
 * the user's own `Task-Rules.md` quoted under `<task-rules>`; that fence escapes
 * only its own `<task-rules>` token, so an instructions fence written inside the
 * rules is still guidance, not the user's hand-over.
 *
 * Parsed defensively: a message without both task fences is not one the engine
 * built, and the caller renders it as an ordinary message. A missing or broken
 * instructions fence only means no instructions are drawn; the raw prompt still
 * carries whatever the message held.
 */

export const TASK_FENCE_OPEN = '<task-board-task>'
export const TASK_FENCE_CLOSE = '</task-board-task>'
export const INSTRUCTIONS_FENCE_OPEN = '<delegation-instructions>'
export const INSTRUCTIONS_FENCE_CLOSE = '</delegation-instructions>'
export const TASK_RULES_FENCE_OPEN = '<task-rules>'

export interface TaskHandover {
  /** The `Title:` line, or `''` when the header has none. */
  title: string
  /** The Markdown between the fences, trimmed. */
  description: string
  /** The user's hand-over instructions between their fence, trimmed; `''` when there are none. */
  instructions: string
}

/**
 * Where the standing task-rules section starts after `from`, or `-1`.
 *
 * The section is the first `<task-rules>` line after the description that is not
 * inside a progress note. Those notes are quoted evidence and may spell any other
 * tag, while the engine escapes only their own `<task-progress>` token, so a
 * quoted rules line is not the boundary that follows the instructions.
 */
function taskRulesStart(content: string, from: number): number {
  let inProgress = false
  let offset = 0
  for (const line of content.split('\n')) {
    if (offset >= from) {
      if (line === '<task-progress>') inProgress = true
      else if (line === '</task-progress>') inProgress = false
      else if (!inProgress && line === TASK_RULES_FENCE_OPEN) return offset
    }
    offset += line.length + 1
  }
  return -1
}

/**
 * The instructions fence after `from`, which only counts when each tag stands on
 * its own line, as the engine writes it, and only before the standing task rules
 * (which follow the instructions, so a fence inside them is a quoted example). A
 * tag in the middle of a line is prose.
 */
function readInstructions(content: string, from: number): string {
  const open = content.indexOf(`\n${INSTRUCTIONS_FENCE_OPEN}\n`, from)
  if (open < 0) return ''
  const rules = taskRulesStart(content, from)
  if (rules >= 0 && open > rules) return ''
  const start = open + INSTRUCTIONS_FENCE_OPEN.length + 2
  const closeAt = content.indexOf(`\n${INSTRUCTIONS_FENCE_CLOSE}`, start - 1)
  if (closeAt < 0) return ''
  const after = content.charAt(closeAt + INSTRUCTIONS_FENCE_CLOSE.length + 1)
  if (after !== '' && after !== '\n') return ''
  return content.slice(start, closeAt + 1).trim()
}

export function parseTaskHandover(content: string | null | undefined): TaskHandover | null {
  if (!content) return null
  // Both task tags stand on their own line, as the engine writes them, so a
  // `Title:` that mentions the tag cannot shift where the description starts.
  const text = `\n${content}`
  const openTag = `\n${TASK_FENCE_OPEN}\n`
  const open = text.indexOf(openTag)
  if (open < 0) return null
  const bodyStart = open + openTag.length
  const closeTag = `\n${TASK_FENCE_CLOSE}`
  // The empty-description case has its close tag right after the open line's newline.
  const close = text.indexOf(closeTag, bodyStart - 1)
  if (close < 0) return null
  const description = text.slice(bodyStart, Math.max(close, bodyStart)).trim()
  // Only the header above the fence names the record; a `Title:` line inside
  // the description is the user's prose.
  const titleLine = text
    .slice(0, open)
    .split('\n')
    .find((line) => line.startsWith('Title: '))
  const title = titleLine ? titleLine.slice('Title: '.length).trim() : ''
  return {
    title,
    description,
    instructions: readInstructions(text, close + closeTag.length),
  }
}
