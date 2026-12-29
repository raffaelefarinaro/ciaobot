// Synthetic engine output shared by the store, component and browser suites.
export function snapshot(rows: readonly object[]) {
  return [{
    type: 'MESSAGES_SNAPSHOT',
    messages: rows.map((row, i) => {
      const { role, content, ...ciao } = row as Record<string, unknown>
      if (role === 'system') ciao.role = role
      return { id: `row-${ciao.i ?? i}`, role: role === 'user' ? role : 'assistant', content, ciao }
    }),
  }]
}

let sequence = 0
export function toolCall(toolCallName: string, input = '', toolCallId = `tool-${++sequence}`, ciao = {}) {
  let delta = JSON.stringify(input ? { input } : {})
  try {
    const parsed = JSON.parse(input)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) delta = input
  } catch { /* plain display summary */ }
  return [
    { type: 'TOOL_CALL_START', toolCallName, toolCallId, ciao },
    { type: 'TOOL_CALL_ARGS', toolCallId, delta },
    { type: 'TOOL_CALL_END', toolCallId },
  ]
}

export function sentRun(input: unknown) {
  const { protocolVersion, threadId, runId, messages, forwardedProps } = input as {
    protocolVersion: string
    threadId: string; runId: string; messages: { id: string; role: string; content: string }[]
    forwardedProps: { ciao: {
      send_id: string; images?: string[]; origin?: string; entry_id?: string; mode?: string; voice?: true
      interaction_source?: 'typed' | 'edited'; reply_suggestion_revision?: string; reply_suggestion_index?: number
    } }
  }
  if (protocolVersion !== '1.0' || !threadId || !runId || messages?.length !== 1 || messages[0].id !== runId
    || messages[0].role !== 'user' || forwardedProps?.ciao?.send_id !== runId) {
    throw new Error('Expected one user message with a stable run ID')
  }
  return { text: messages[0].content, ...forwardedProps.ciao }
}
