import { PROTOCOL_VERSION, contentToText, type EventType as E, type AGUIEvent, type Message, type RunAgentInput, type TokenUsage } from '@ag-ui/core'
import type { ChatMessage, ChatControl, TurnTiming } from './types'
import { localPaint, type PaintSample } from './turnTiming'
import { isSettledHistoryRow, normalizeMessages, squashWhitespace, toChatMessage, toolIcon, turnTiming, type ServerRow } from './chatHistory'
import { isPlausibleFilePath } from './filePaths'
import { activityLines, findFinalAnswerIndex } from './chatActivity'
import {
  SUBAGENT_STEP_LIMIT,
  addSubagentStep,
  isSubagentCallName,
  newSubagentCard,
  rememberSubagentCall,
  settleSubagentCard,
  subagentTitle,
  type SubagentCard,
} from './subagentCard'
import {
  newShellCard,
  rememberShellCall,
  settleShellCard,
  shellTitle,
  type ShellCard,
} from './shellCard'
import { scheduleCardFromResult, type ScheduleCardRef } from './scheduleCard'

export function runInput(threadId: string, { text, ...ciao }: {
  text: string; send_id: string; images?: string[]; mode?: 'queue'; origin?: 'retry'; entry_id?: string; voice?: true
}): RunAgentInput {
  return {
    protocolVersion: PROTOCOL_VERSION,
    threadId, runId: ciao.send_id, state: {}, context: [], tools: [],
    messages: [{ id: ciao.send_id, role: 'user', content: text }],
    forwardedProps: { ciao },
  }
}

type Details = RunResult & {
  buffered?: boolean
  activity_revision?: string
  activity_count?: number
  phase?: ChatMessage['phase']
  send_id?: string
  retryable?: boolean
  workflow_tool_use_id?: string;
  parent_tool_use_id?: string;
  request_id?: string;
  session_id?: string;
  // Set by the backend when the tool mutates a file on disk. The PWA
  // renders this as a standalone inline preview card instead of folding
  // it into the generic _activity row. Path may be workspace-relative
  // or absolute; the viewer enforces file-type and size allowlists.
  file_touch?: { file_path: string; action: string };
  // Populated when one shell command creates/overwrites multiple files.
  file_touches?: Array<{ file_path: string; action: string }>;
  // A shell call (ACP execute kind): its card is keyed by tool_use_id, `tool_input` is the command.
  shell?: boolean;
  shell_background?: boolean;
  tool_name?: string;
  is_error?: boolean;
  detail?: string;
  // A subagent's launch acknowledgement: the subagent keeps running.
  background?: boolean;
  // A subagent's terminal child status (completed, failed, interrupted).
  subagent_status?: string;
  // A shell call's facts; each is sent only when set.
  exit_code?: number;
  output_tail?: string;
  shell_id?: string;
  shell_pid?: number;
  output_path?: string;
  // A schedule a managed `schedule` create or update saved (lib/scheduleCard.ts).
  schedule?: ScheduleCardRef;
  artifact?: { id: string; title: string; action: 'created' | 'edited' };
}
type Call = Details & { toolCallId: string; toolCallName: string; input: string }
export type RunResult = Partial<{ text: string; is_error: boolean; effective_model: string; usage: Record<string, string>; quota?: Record<string, unknown>; session_id: string; stopped?: boolean; fallback_final?: boolean; background_progress?: boolean; warning?: string; sent_at?: string; completed_at?: string; duration_ms?: number; turn_timing?: TurnTiming }>
type SnapshotMessage = Extract<Message, { role: 'assistant' | 'user' | 'system' }> & { ciao?: Partial<ServerRow> }
export type ChatEvent = (Exclude<AGUIEvent, { type: E.CUSTOM | E.MESSAGES_SNAPSHOT }>
  | ({ type: E.CUSTOM; timestamp?: number } & ChatControl)
  | { type: E.MESSAGES_SNAPSHOT; messages: SnapshotMessage[] }) & { ciao?: Details }
export type HistoryPage = {
  events: ChatEvent[]; total: number; offset: number; limit: number; hasMore: boolean; nextOffset: number | null
  send_receipts?: Record<string, { pending?: boolean; turn_index?: number }>
}

export type StreamEntry =
  // `tool_use_ids` / `failed` carry one slot per activity line, kept aligned
  // with `content`'s lines by `_pushToolLine`; a `tool_result` frame for an
  // id sets its slot's `failed` (#1416).
  | { kind: 'tool'; content: string; activityCount?: number; tool_use_ids?: Array<string | undefined>; failed?: boolean[]; workflow_tool_use_id?: string; completedIds?: Set<string> }
  | { kind: 'thinking'; content: string }
  | { kind: 'text'; content: string; phase?: ChatMessage['phase'] }
  | { kind: 'filecard'; content: string; file_path: string; action: string; tool: string; tool_use_id?: string; latestCallDone?: boolean }
  | { kind: 'status'; content: string }
  // One subagent call; its children are in `card.steps`, not in the trace lines.
  // `started_at` is when the live card was created (epoch ms): the running-work elapsed time.
  | { kind: 'subagent'; card: SubagentCard; started_at?: number; workflow_tool_use_id?: string }
  // One shell call; its output tail and state are on the card, not in the trace lines.
  | { kind: 'shell'; card: ShellCard; started_at?: number }
  // A schedule the call saved; the card reads its live state from the schedules list.
  | { kind: 'schedule'; card: ScheduleCardRef }

type ByChat<T> = { value: Record<string, T> }

// This survives a socket replacement. Partial arguments and the current
// replay cursor belong to the individual connection instead.
export class ConversationState {
  readonly completed = new Set<string>()
  readonly children = new Map<string, SubagentCard['state']>()
  active?: string

  absorb(page: ConversationState, older = false) {
    for (const id of page.completed) this.completed.add(id)
    if (this.active && this.completed.has(this.active)) this.active = undefined
    if (!older && page.active && !this.completed.has(page.active)) this.active ??= page.active
    for (const [id, state] of page.children) {
      if (!older || !this.children.has(id)) this.children.set(id, state)
    }
  }

  settle(rows: ChatMessage[]) {
    for (const { subagent } of rows) {
      if (!subagent) continue
      const state = this.children.get(subagent.tool_use_id)
      if (state) subagent.state = state
    }
  }
}

interface Conversation {
  messages: ByChat<ChatMessage[]>
  streamingText: ByChat<string>
  streamingThinking: ByChat<string>
  streamingTextPhase: ByChat<ChatMessage['phase']>
  streamingTimeline: ByChat<StreamEntry[]>
  deniedToolUseIds: ByChat<string[]>
  liveSubagentActivity: ByChat<string>
  state?: ConversationState
}

// The store supplies reactive buffers; each HTTP page gets isolated buffers.
// Effects that can change the running app are only installed on a live socket.
export function conversationReducer({
  messages, streamingText, streamingThinking, streamingTextPhase, streamingTimeline,
  deniedToolUseIds, liveSubagentActivity, state = new ConversationState(),
}: Conversation, effects?: {
  start(id: string): void
  firstText?(id: string): PaintSample | undefined
  question(id: string, call: Call): boolean
  control(id: string, control: ChatControl): void
  error(id: string, error: Details & { message: string }): void
  changed(): void
  resync(id: string): boolean
  discard(id: string): void
  finish(id: string, result: RunResult, entries: StreamEntry[], text: string, finishedAt: string): void
}) {
  let replayBoundary: ChatMessage | undefined
  function _commitStreamingTextToTimeline(chatId: string) {
    messageStart = 0
    const text = (streamingText.value[chatId] || '').trim()
    const phase = streamingTextPhase.value[chatId]
    if (!text) {
      delete streamingTextPhase.value[chatId]
      return
    }
    if (!streamingTimeline.value[chatId]) streamingTimeline.value[chatId] = []
    streamingTimeline.value[chatId].push({ kind: 'text', content: text, phase })
    streamingText.value[chatId] = ''
    delete streamingTextPhase.value[chatId]
  }

  function _commitStreamingThinkingToTimeline(chatId: string) {
    const text = (streamingThinking.value[chatId] || '').trim()
    if (!text) return
    if (!streamingTimeline.value[chatId]) streamingTimeline.value[chatId] = []
    streamingTimeline.value[chatId].push({ kind: 'thinking', content: text })
    streamingThinking.value[chatId] = ''
  }

  // The open card of a subagent call in this turn's timeline, if there is one.
  // The card of a subagent call: in this turn's timeline, else in an earlier turn's row. A
  // background subagent outlives the turn that launched it, so its later steps and its end
  // arrive in a later stream and still belong to that row's card.
  function _findSubagentCard(chatId: string, toolUseId: string): SubagentCard | undefined {
    for (const entry of streamingTimeline.value[chatId] || []) {
      if (entry.kind === 'subagent' && entry.card.tool_use_id === toolUseId) return entry.card
    }
    const rows = messages.value[chatId] || []
    for (let index = rows.length - 1; index >= 0; index--) {
      if (rows[index].subagent?.tool_use_id === toolUseId) return rows[index].subagent
    }
    return undefined
  }

  // The card of a shell call: in this turn's timeline, else in an earlier turn's row. A
  // background shell can end in a later stream, and that end still belongs to its row's card.
  function _findShellCard(chatId: string, toolUseId: string): ShellCard | undefined {
    for (const entry of streamingTimeline.value[chatId] || []) {
      if (entry.kind === 'shell' && entry.card.tool_use_id === toolUseId) return entry.card
    }
    const rows = messages.value[chatId] || []
    for (let index = rows.length - 1; index >= 0; index--) {
      if (rows[index].shell?.tool_use_id === toolUseId) return rows[index].shell
    }
    return undefined
  }

  function _pushToolLine(chatId: string, line: string, toolUseId?: string, workflowId?: string) {
    if (!streamingTimeline.value[chatId]) streamingTimeline.value[chatId] = []
    const arr = streamingTimeline.value[chatId]
    const last = arr[arr.length - 1]
    // One slot per *rendered* line. The template renders `activityLines(content)`,
    // which trims and drops blanks, so normalise the same way here — a raw
    // split('\n') desyncs the moment a tool input carries a newline (#1416).
    const added = activityLines(line)
    if (!added.length) return
    if (last && last.kind === 'tool' && last.workflow_tool_use_id === workflowId && last.tool_use_ids && last.failed) {
      const owned = activityLines(last.content)
      const ids = last.tool_use_ids
      const flags = last.failed
      const lastOwned = owned[owned.length - 1]
      const lastId = ids[ids.length - 1]
      const toolName = added[0].split(' ')[1]
      // A provider can re-announce one call with a fuller summary, reusing its
      // tool_use_id: replace that call's lines instead of stacking a duplicate.
      // Frames without an id keep the old heuristic (same tool name, longer
      // line replaces) — the permission line is built that way.
      const sameCall = toolUseId !== undefined && lastId === toolUseId
      const grew = toolUseId === undefined
        && lastOwned !== undefined
        && lastOwned.split(' ')[1] === toolName
        && line.trim().length > lastOwned.length
      if (sameCall || grew) {
        let start = ids.length
        if (sameCall) {
          // Drop the whole trailing run owned by this call, not just one line.
          while (start > 0 && ids[start - 1] === toolUseId) start--
        } else {
          start = Math.max(0, start - 1)
        }
        last.content = owned.slice(0, start).concat(added).join('\n')
        last.tool_use_ids = ids.slice(0, start).concat(added.map(() => toolUseId))
        last.failed = flags.slice(0, start).concat(added.map(() => false))
        return
      }
      // A repeated id-less frame — the permission line re-announcing the same
      // request — is the same line, not a new one (the pre-#1416 behaviour).
      // Id-bearing calls are never deduped this way: two identical calls are two
      // calls (#1416 review round 2), and an id-bearing call is never swallowed
      // by an identical id-less line above it (round 3).
      if (toolUseId === undefined && lastId === undefined && added.join('\n') === lastOwned) return
      last.content = last.content + '\n' + added.join('\n')
      last.tool_use_ids = ids.concat(added.map(() => toolUseId))
      last.failed = flags.concat(added.map(() => false))
      return
    }
    arr.push({
      kind: 'tool',
      content: added.join('\n'),
      ...(workflowId && { workflow_tool_use_id: workflowId }),
      tool_use_ids: added.map(() => toolUseId),
      failed: added.map(() => false),
    })
  }

  function _pushStatusLine(chatId: string, text: string) {
    // Compaction (and similar) status ticks arrive repeatedly while a turn
    // works — fold them into one live line in the trace instead of stacking
    // a new bubble per tick.
    if (!streamingTimeline.value[chatId]) streamingTimeline.value[chatId] = []
    const arr = streamingTimeline.value[chatId]
    const last = arr[arr.length - 1]
    if (last && last.kind === 'status') {
      last.content = text
    } else {
      arr.push({ kind: 'status', content: text })
    }
  }

  function _pushFileCard(
    chatId: string,
    payload: { file_path: string; action: string; tool: string; tool_use_id?: string; title?: string },
  ) {
    // Ignore shell false positives ("There") that are not real paths.
    if (!isPlausibleFilePath(payload.file_path)) return
    if (!streamingTimeline.value[chatId]) streamingTimeline.value[chatId] = []
    streamingTimeline.value[chatId].push({
      kind: 'filecard',
      content: payload.title || payload.file_path,
      file_path: payload.file_path,
      action: payload.action,
      tool: payload.tool,
      tool_use_id: payload.tool_use_id,
    })
  }

  // The `file_surface` MCP tool is the engine's durable surface-intent writer:
  // it records the pin server-side, and the browser learns about it through the
  // `chat_pin_changed` event / snapshot, never by re-deriving a pin from replayed
  // `tool_use` touches. Ordinary Write/Edit touches still get an inline card
  // (`_pushFileCard`), but no client-side pin mutation or auto-open remains here.

  function _flushTimeline(chatId: string): StreamEntry[] {
    const entries = streamingTimeline.value[chatId] || []
    streamingTimeline.value[chatId] = []
    delete deniedToolUseIds.value[chatId]
    delete liveSubagentActivity.value[chatId]
    return entries
  }

  function lastWorkflowRow(rows: (StreamEntry | ChatMessage)[], workflowId: string): number {
    for (let index = rows.length - 1; index >= 0; index--) {
      const row = rows[index]
      if ('workflow_tool_use_id' in row && row.workflow_tool_use_id === workflowId) return index
    }
    return -1
  }


  function finish(chatId: string, event: RunResult, timestamp?: number) {
    const msgs = messages.value[chatId] ||= []
    // Final flush before the result event is materialized: lock any
    // trailing thinking/text deltas into the timeline so they render
    // in the correct order.
    _commitStreamingThinkingToTimeline(chatId)
    // A completed/interrupted turn may legitimately end after a
    // commentary item with no final answer. Keep that text in the trace;
    // never promote it into the response bubble via the defensive merge.
    //
    // The one exception is `fallback_final`: the provider already decided
    // this commentary IS the answer (a completed turn that emitted no
    // final_answer at all) and sent it as the result text. Committing it
    // to the trace too would render the same text twice, in Activity and
    // in the response bubble, so leave it for the result to carry.
    if (!event.fallback_final && streamingTextPhase.value[chatId] === 'commentary') {
      _commitStreamingTextToTimeline(chatId)
    }
    // Flush accumulated timeline preserving order: tool runs → _activity
    // system msgs, thinking → _thinking system msgs (rendered in the
    // Reasoning trace, never as the final answer), intermediate text →
    // assistant msgs. Matches how a reload from the server renders.
    const entries = _flushTimeline(chatId)
    // Defensive merge: the SDK's ResultEvent sometimes only captures the
    // first assistant text block in a tool loop, while post-tool text
    // deltas were already streamed into streamingText. Don't let a
    // partial event.text discard the rest.
    let text = (event.text || '').trim()
    const raw = streamingText.value[chatId] || ''
    let st = raw.trim()
    // Reasoning and late tool results also change the message ID, even
    // mid-sentence. Split only if the result confirms the closing block.
    if (messageStart && text && !event.is_error && !event.stopped && !event.fallback_final
      && raw.slice(messageStart).trim() === text) {
      const prefix = raw.slice(0, messageStart).trim()
      if (prefix) entries.push({ kind: 'text', content: prefix, phase: 'commentary' })
      st = text
    }
    messageStart = 0
    // ACP may return the entire turn, including every pre-tool update.
    // Recognize that exact replay before merging. Never split prose on
    // paragraph breaks or guess from the wording of an update.
    const parts = entries.filter(entry => entry.kind === 'text')
    if (parts.length && text && !event.is_error && !event.stopped && !event.fallback_final) {
      const replay = parts.map(entry => entry.content).join('') + st
      if (squashWhitespace(text) === squashWhitespace(replay)) {
        if (st) text = st
        else {
          // A trailing bookkeeping tool has already committed the answer.
          const index = findFinalAnswerIndex(parts.map(part => ({
            role: 'assistant', content: part.content, phase: part.phase, timestamp: '',
          })))
          text = parts[index]?.content.trim() ?? ''
        }
      }
    }
    // Containment is checked whitespace-insensitively: the provider may
    // re-join the same streamed parts with different separators (opencode
    // joins text parts with a blank line, while the deltas were
    // concatenated raw), and that must not read as new content — it would
    // append both copies and render the answer twice.
    if (st && !squashWhitespace(text).includes(squashWhitespace(st))) {
      if (!text || squashWhitespace(st).includes(squashWhitespace(text))) {
        text = st
      } else if (effects || event.is_error || event.stopped) {
        // Live providers can send a partial result; interruptions can add a
        // diagnostic. On successful history replay the saved ACP result and
        // deltas are two views of the same turn, sanitized independently.
        // Keep the completed result when they disagree: appending the deltas
        // can repeat an entire answer over a single changed link target.
        text = text + '\n\n' + st
      }
    }
    const now = timestamp != null ? new Date(timestamp).toISOString() : effects ? new Date().toISOString() : ''
    // Detail is replayed in isolation. Address deferred steps by kind within
    // this run, independent of the surrounding page or late workflow cards.
    const revision = !effects && activityRevision
    const ordinals = { tool: 0, thinking: 0 }
    for (const entry of entries) {
      if (entry.kind === 'tool') {
        msgs.push({
          role: 'system',
          content: entry.content,
          timestamp: now,
          tool_name: '_activity',
          ...(revision && !entry.workflow_tool_use_id && {
            activity: { revision, step: ordinals.tool++, count: entry.activityCount },
          }),
          ...(entry.workflow_tool_use_id && { workflow_tool_use_id: entry.workflow_tool_use_id }),
        })
      } else if (entry.kind === 'filecard') {
        msgs.push({
          role: 'system',
          content: entry.content,
          timestamp: now,
          tool_name: '_filecard',
          file_path: entry.file_path,
          action: entry.action,
          tool: entry.tool,
        })
      } else if (entry.kind === 'thinking') {
        msgs.push({
          role: 'system',
          content: entry.content,
          timestamp: now,
          tool_name: '_thinking',
          ...(revision && { activity: { revision, step: ordinals.thinking++ } }),
        })
      } else if (entry.kind === 'subagent') {
        // The card keeps its bounded steps; step_count stays the full count.
        msgs.push({
          role: 'system',
          content: subagentTitle(entry.card, english => english),
          timestamp: now,
          tool_name: '_subagent',
          ...(revision && !entry.workflow_tool_use_id && {
            activity: { revision, step: entry.card.tool_use_id },
          }),
          ...(entry.workflow_tool_use_id && { workflow_tool_use_id: entry.workflow_tool_use_id }),
          subagent: { ...entry.card, steps: entry.card.steps.slice(0, SUBAGENT_STEP_LIMIT) },
        })
      } else if (entry.kind === 'shell') {
        msgs.push({
          role: 'system',
          content: shellTitle(entry.card),
          timestamp: now,
          tool_name: '_shell',
          ...(revision && { activity: { revision, step: entry.card.tool_use_id } }),
          shell: { ...entry.card },
        })
      } else if (entry.kind === 'schedule') {
        msgs.push({
          role: 'system',
          content: entry.card.title || 'Schedule',
          timestamp: now,
          tool_name: '_schedule',
          schedule: { ...entry.card },
        })
      } else if (entry.kind === 'status') {
        // Transient trace-only line (e.g. compaction ticks) — never
        // persisted as a chat message, live view only.
        continue
      } else {
        // Skip timeline text entries that are already represented in the
        // final merged text so the trace doesn't duplicate the answer bubble.
        const entryText = entry.content.trim()
        if (
          entry.phase !== 'commentary'
          && text
          && entryText
          && text.indexOf(entryText) >= 0
        ) continue
        msgs.push({
          role: 'assistant',
          content: entry.content,
          timestamp: now,
          // A background-progress wake is a note as a whole, as history draws it.
          ...(event.background_progress
            ? { phase: 'commentary' as const, background_progress: true }
            : { phase: entry.phase }),
        })
      }
    }
    const finishedAt = event.completed_at || now
    if (event.background_progress && text.trim() && !event.is_error) {
      // A wake while the agent's background work still runs (a Monitor
      // event, one of several shells ending): a progress note for the
      // Activity trace, not a reply. No footer facts (the turn's own reply
      // keeps them) and no unread badge (nothing here needs the person).
      msgs.push({
        role: 'assistant',
        content: text.trim(),
        timestamp: finishedAt,
        phase: 'commentary',
        background_progress: true,
        contextReport: event.usage,
        effective_model: event.effective_model,
      })
    } else if (text.trim() || event.is_error) {
      msgs.push({
        role: 'assistant',
        content: text.trim(),
        timestamp: finishedAt,
        is_error: event.is_error,
        effective_model: event.effective_model,
        usage: event.usage,
        quota: event.quota,
        duration_ms: event.duration_ms,
        turn_timing: turnTiming(event.turn_timing),
        ...(paint && { [localPaint]: paint }),
        phase: 'final_answer',
      })
    }
    if (replayBoundary && !text.trim() && !event.is_error) {
      replayBoundary.usage = event.usage
      replayBoundary.timestamp = finishedAt
    }
    replayBoundary = undefined
    if (event.warning) {
      msgs.push({
        role: 'system',
        content: event.warning,
        timestamp: finishedAt,
      })
    }

    streamingText.value[chatId] = streamingThinking.value[chatId] = ''
    delete streamingTextPhase.value[chatId]
    effects?.finish(chatId, event, entries, text, finishedAt)
  }

  function activity(chatId: string, details: Details, starts = true) {
    if (details.parent_tool_use_id) liveSubagentActivity.value[chatId] = details.parent_tool_use_id
    else {
      delete liveSubagentActivity.value[chatId]
      if (starts) effects?.start(chatId)
    }
  }

  function tool(chatId: string, event: Call) {
    const msgs = messages.value[chatId] || []
    if (event.workflow_tool_use_id && event.toolCallId && isSubagentCallName(event.toolCallName)) {
      const known = _findSubagentCard(chatId, event.toolCallId)
      if (known) {
        rememberSubagentCall(known, event.input || '')
        return
      }
      const workflowId = event.workflow_tool_use_id
      const card = newSubagentCard(event.toolCallId, event.input || '')
      const live = streamingTimeline.value[chatId] || []
      const last = lastWorkflowRow(live, workflowId)
      if (last >= 0) {
        live.splice(last + 1, 0, { kind: 'subagent', card, started_at: Date.now(), workflow_tool_use_id: workflowId })
        return
      }
      const owner = lastWorkflowRow(msgs, workflowId)
      if (owner >= 0) {
        // A later launch is displayed beside its owner. Allocate a fresh
        // ordinal in that slot; never change the displaced answer's key.
        const slot = msgs[owner].i
        let ordinal = 0
        if (slot != null) {
          for (const row of msgs) {
            if (row.i === slot && row.run_row != null) ordinal = Math.max(ordinal, row.run_row + 1)
          }
        }
        msgs.splice(owner + 1, 0, {
          role: 'system', tool_name: '_subagent', subagent: card, content: subagentTitle(card, english => english),
          timestamp: msgs[owner].timestamp, workflow_tool_use_id: workflowId,
          ...(slot != null && { i: slot, run_row: ordinal }),
        })
      }
      // A replay can arrive before the owning page of history is loaded.
      return
    }
    activity(chatId, event)
    if (event.toolCallName === 'AskUserQuestion' && (!effects || effects.question(chatId, event))) return
    // Only a foreground tool ends a block of the parent's reply. A
    // nested tool can arrive in the middle of a word or Markdown link.
    if (!event.parent_tool_use_id) {
      _commitStreamingThinkingToTimeline(chatId)
      _commitStreamingTextToTimeline(chatId)
    }
    if (!effects && event.activity_count) {
      // Keep one contiguous tool block even when skills or MCP calls
      // separate two collapsed batches. Detail uses the same block ordinal.
      _pushToolLine(chatId, '…', event.toolCallId)
      const last = streamingTimeline.value[chatId].at(-1)
      if (last?.kind === 'tool') last.activityCount = (last.activityCount ?? 0) + event.activity_count - 1
      return
    }

    // A subagent call is one card keyed by its tool_use_id. The events it
    // launches (parent_tool_use_id set) nest under that card, not the trace.
    if (event.toolCallId && !event.parent_tool_use_id && isSubagentCallName(event.toolCallName)) {
      const known = _findSubagentCard(chatId, event.toolCallId)
      if (known) {
        rememberSubagentCall(known, event.input || '')
      } else {
        if (!streamingTimeline.value[chatId]) streamingTimeline.value[chatId] = []
        streamingTimeline.value[chatId].push({
          kind: 'subagent',
          card: newSubagentCard(event.toolCallId, event.input || ''),
          started_at: Date.now(),
        })
      }
      return
    }
    // Workflow input is executable script. Its child Agent calls carry
    // the display labels; the wrapper gets only its name in the trace.
    const workflow = event.toolCallName.toLowerCase() === 'workflow'
    const detail = workflow ? '' : event.input
    const line = `${toolIcon(event.toolCallName)} ${event.toolCallName}${detail ? ` ${detail}` : ''}`
    const parentCard = event.parent_tool_use_id
      ? _findSubagentCard(chatId, event.parent_tool_use_id)
      : undefined
    if (parentCard) {
      const touches = event.file_touches?.length
        ? event.file_touches
        : (event.file_touch?.file_path ? [event.file_touch] : [])
      const files = touches.filter(touch => touch?.file_path)
      if (files.length) {
        for (const touch of files) {
          addSubagentStep(parentCard, {
            kind: 'file',
            file_path: touch.file_path,
            action: touch.action || 'touched',
            tool: event.toolCallName,
            tool_use_id: event.toolCallId,
          })
        }
      } else {
        addSubagentStep(parentCard, {
          kind: 'activity',
          line,
          tool_use_id: event.toolCallId,
        })
      }
      return
    }

    // A shell call is one card keyed by its tool_use_id: its command and background flag now,
    // its state and output tail on the result. Its file cards (below) still show.
    if (event.shell && event.toolCallId && !event.parent_tool_use_id) {
      const known = _findShellCard(chatId, event.toolCallId)
      if (known) {
        rememberShellCall(known, event.input || '', event.shell_background === true)
      } else {
        if (!streamingTimeline.value[chatId]) streamingTimeline.value[chatId] = []
        streamingTimeline.value[chatId].push({
          kind: 'shell',
          card: newShellCard(event.toolCallId, event.input || '', event.shell_background === true),
          started_at: Date.now(),
        })
      }
    }

    // File-mutating tool calls (Write/Edit/MultiEdit/NotebookEdit/Bash
    // creates) get their own inline preview card. Backend tags these with
    // `file_touch` / `file_touches` in chat_broker.event_to_json. Subagent
    // file writes also get a card, with the dispatch label preserved in
    // the `tool` field for context.
    const touches = event.file_touches?.length
      ? event.file_touches
      : (event.file_touch?.file_path ? [event.file_touch] : [])
    if (touches.length) {
      for (const touch of touches) {
        if (!touch?.file_path) continue
        _pushFileCard(chatId, {
          file_path: touch.file_path,
          action: touch.action || 'touched',
          tool: event.toolCallName,
          tool_use_id: event.toolCallId,
        })
      }
      return
    }

    // The shell card carries a shell call, so it gets no activity line.
    if (event.shell && event.toolCallId && !event.parent_tool_use_id) return

    // Tool calls that fire from inside a subagent arrive with
    // parent_tool_use_id set. They nest under the parent's dispatch row as
    // an indented turnstile line (`isSubagentLine` styles it).
    _pushToolLine(chatId, event.parent_tool_use_id ? `↳ ${line}` : line, event.toolCallId || undefined,
      workflow ? event.toolCallId : undefined)
  }

  function settleChild(chatId: string, id: string, result: Details) {
    const card = _findSubagentCard(chatId, id)
    const target = card ?? newSubagentCard(id, '')
    settleSubagentCard(target, result)
    if (target.state !== 'running') state.children.set(id, target.state)
  }

  function toolResult(chatId: string, event: Details & { toolCallId: string }) {
    if (event.workflow_tool_use_id || event.subagent_status || _findSubagentCard(chatId, event.toolCallId)) {
      settleChild(chatId, event.toolCallId, event)
      return
    }
    activity(chatId, event, false)
    const saved = event.artifact
    if (saved && !event.is_error && !event.parent_tool_use_id
      && typeof saved.id === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(saved.id)
      && typeof saved.title === 'string' && ['created', 'edited'].includes(saved.action)) {
      _pushFileCard(chatId, {
        file_path: `Artifacts/active/${saved.id}/index.html`, title: saved.title,
        action: saved.action, tool: 'artifact', tool_use_id: event.toolCallId,
      })
    }
    const latest = streamingTimeline.value[chatId]?.at(-1)
    if (event.toolCallId && latest?.kind === 'filecard' && latest.tool_use_id === event.toolCallId) latest.latestCallDone = true
    // A saved schedule gets its own card after the call's trace line.
    const schedule = scheduleCardFromResult(event)
    if (schedule) {
      if (!streamingTimeline.value[chatId]) streamingTimeline.value[chatId] = []
      streamingTimeline.value[chatId].push({ kind: 'schedule', card: schedule })
    }
    // A shell call's result settles its card: a background launch leaves it running, a
    // foreground result sets its exit state and output tail.
    if (event.toolCallId && !event.parent_tool_use_id) {
      const shell = _findShellCard(chatId, event.toolCallId)
      if (shell) {
        settleShellCard(shell, event)
        return
      }
    }
    // Track results by ID: parallel calls can finish out of order and a
    // provider can replace a completed call's summary with more lines.
    if (!event.toolCallId) return
    const entries = streamingTimeline.value[chatId]
    if (!entries) return
    const wanted = event.toolCallId
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i]
      if (entry.kind !== 'tool' || !entry.tool_use_ids?.includes(wanted)) continue
      ;(entry.completedIds ??= new Set()).add(wanted)
      if (!event.is_error || !entry.failed) return
      const ids = entry.tool_use_ids
      const flags = entry.failed
      for (let at = 0; at < ids.length; at++) {
        if (ids[at] === wanted) flags[at] = true
      }
      return
    }
  }

  function echo(chatId: string, event: Extract<ChatControl, { name: 'ciao.user_echo' }>['value']) {
    const content = (event.text || '').trim()
    if (event.duplicate || (!content && !event.images?.length)) return
    const rows = messages.value[chatId] ||= []
    if (event.turn_index != null) {
      const existing = rows.find(row => row.role === 'user' && row.turn_index === event.turn_index)
      if (existing) {
        if (event.unattended) existing.unattended = true
        if (event.origin) existing.origin = event.origin
        return
      }
      // Only live sends have optimistic copies. A queued send may now
      // precede the previous answer: move that copy to the new turn.
      if (effects) {
        let stranded = false
        for (let i = rows.length - 1; i >= 0; i--) {
          const row = rows[i]
          if (row.role === 'assistant') stranded = true
          if (row.role !== 'user' || row.turn_index != null || row.content !== content) continue
          if (event.send_id && row.send_id && row.send_id !== event.send_id) continue
          if (stranded) {
            rows.splice(i, 1)
            break
          }
          if (event.send_id && row.send_id !== event.send_id) continue
          row.turn_index = event.turn_index
          if (event.unattended) row.unattended = true
          if (event.origin) row.origin = event.origin
          return
        }
      }
    } else if (rows.at(-1)?.role === 'user' && rows.at(-1)?.content === content) return
    rows.push({
      role: 'user', content, timestamp: event.sent_at || (effects ? new Date().toISOString() : ''),
      images: event.images?.length ? event.images : undefined, turn_index: event.turn_index,
      unattended: event.unattended || undefined, origin: event.origin || undefined,
    })
    if (effects) messages.value[chatId] = normalizeMessages(rows)
  }

  // A connection owns its partial arguments. Reconnect starts a fresh reducer.
  const calls = new Map<string, Call>()
  let messageId: string | undefined
  let messageStart = 0
  let currentRun: string | undefined
  let awaitingText = false
  let paint: PaintSample | undefined
  function reset(chatId: string) {
    awaitingText = false
    paint = undefined
    replayBoundary = undefined
    messageId = undefined
    messageStart = 0
    calls.clear()
    _flushTimeline(chatId)
    streamingText.value[chatId] = streamingThinking.value[chatId] = ''
    delete streamingTextPhase.value[chatId]
  }
  let activityRevision: string | undefined
  let previousWasCompaction = false
  function reduce(chatId: string, frame: ChatEvent) {
    // The approval list belongs to the socket, not to a run. The engine sends
    // it once per change, so a completed run's replay must not drop it, and it
    // must not reset the text kept across a reconnect.
    if (frame.type === 'CUSTOM' && frame.name === 'ciao.permission_state') {
      effects?.control(chatId, frame)
      return
    }
    if (frame.type === 'RUN_STARTED') currentRun = frame.runId
    // RUN_ERROR has no runId on the wire. Pair it with RUN_STARTED, except
    // for out-of-band send rejections, which never end the foreground turn.
    const rejection = frame.type === 'RUN_ERROR' && frame.ciao?.send_id
    const terminal = frame.type === 'RUN_FINISHED' || (frame.type === 'RUN_ERROR' && !rejection)
    const runId = frame.type === 'RUN_FINISHED' ? frame.runId : currentRun ?? state.active
    const identified = Boolean(currentRun || state.active || state.completed.size)
    if (terminal && currentRun === runId) currentRun = undefined
    if (runId && state.completed.has(runId) && !rejection) return
    const replay = frame.type === 'RUN_STARTED' && state.active === frame.runId
    if (frame.type === 'RUN_STARTED') state.active = frame.runId
    if (terminal) {
      if (!runId || state.active !== runId) paint = undefined
      awaitingText = false
    }
    if (terminal && runId) {
      state.completed.add(runId)
      if (state.active === runId) state.active = undefined
    }
    const queueRejection = frame.type === 'CUSTOM' && (frame.name === 'ciao.queue_send_error'
      || (frame.name === 'ciao.server_restarting' && frame.value.send_id))
    // The broker replays an unfinished run from its first delta. Preserve
    // the visible buffers until that run actually starts replaying.
    const resync = !rejection && !queueRejection && effects?.resync(chatId)
    if (resync || frame.type === 'RUN_STARTED') reset(chatId)
    // The log retains completion ticks without a compaction ID. Fold only
    // consecutive repeats: intervening work can lead to another compaction.
    const replayCompaction = !effects && frame.type === 'CUSTOM'
      && frame.name === 'ciao.status' && frame.value.message === 'Compacted context'
    if (replayCompaction && previousWasCompaction) return
    previousWasCompaction = replayCompaction
    const details = 'subagentRunId' in frame && frame.subagentRunId
      ? { ...frame.ciao, parent_tool_use_id: frame.subagentRunId }
      : frame.ciao ?? {}
    switch (frame.type) {
      case 'MESSAGES_SNAPSHOT':
        reset(chatId)
        messages.value[chatId] = frame.messages.map(({ role, content, ciao }) => toChatMessage({
          ...ciao, role: ciao?.role ?? role, content: contentToText(content ?? ''),
        }))
        break
      case 'RUN_STARTED':
        awaitingText = !!effects && !!frame.runId && !replay && !resync
        activityRevision = frame.ciao?.activity_revision
        effects?.start(chatId)
        break
      case 'SUBAGENT_STARTED': {
        // The nested dispatch is a step on A. Give B its own card too so
        // B's tools and failure cannot be attributed to A or the main run.
        if (!frame.parentSubagentRunId || _findSubagentCard(chatId, frame.subagentRunId)) break
        const parent = _findSubagentCard(chatId, frame.parentSubagentRunId)
        if (!parent) break
        const step = parent.steps.find(s => s.tool_use_id === frame.parentToolCallId)
        const label = step?.kind === 'activity' ? step.line : frame.name
        ;(streamingTimeline.value[chatId] ||= []).push({
          kind: 'subagent', card: newSubagentCard(frame.subagentRunId, label || ''), started_at: Date.now(),
        })
        break
      }
      case 'SUBAGENT_ERROR':
        settleChild(chatId, frame.subagentRunId, { is_error: true })
        break
      case 'SUBAGENT_FINISHED':
        if (frame.outcome?.type !== 'suspended') settleChild(chatId, frame.subagentRunId, {})
        break
      case 'TEXT_MESSAGE_CONTENT':
        activity(chatId, details)
        // A subagent's words stay out of the parent's reply, as the history
        // renderer keeps them out: a reload must not show what the live view did not.
        if (details.parent_tool_use_id) break
        if (awaitingText && frame.delta.trim()) {
          awaitingText = false
          paint = frame.ciao?.buffered ? undefined : effects?.firstText?.(chatId)
        }
        if (messageId !== frame.messageId) messageStart = streamingText.value[chatId]?.length ?? 0
        messageId = frame.messageId
        // Visible text starts: any pending thinking block has ended, lock it
        // into the timeline so the Reasoning bubble renders it after the turn.
        _commitStreamingThinkingToTimeline(chatId)
        // Some providers start a new agent-message item when moving from progress
        // commentary to the terminal answer. Preserve that boundary instead
        // of concatenating both items into the final response buffer.
        if (
          details.phase
          && streamingText.value[chatId]
          && streamingTextPhase.value[chatId] !== details.phase
        ) {
          _commitStreamingTextToTimeline(chatId)
        }
        if (details.phase) streamingTextPhase.value[chatId] = details.phase
        streamingText.value[chatId] = (streamingText.value[chatId] || '') + frame.delta
        break
      case 'REASONING_MESSAGE_CONTENT':
        activity(chatId, details)
        if (!details.parent_tool_use_id) streamingThinking.value[chatId] = (streamingThinking.value[chatId] || '') + frame.delta
        break
      case 'TOOL_CALL_START':
        calls.set(frame.toolCallId, { ...details, toolCallId: frame.toolCallId, toolCallName: frame.toolCallName, input: '' })
        break
      case 'TOOL_CALL_ARGS':
      case 'TOOL_CALL_END': {
        const call = calls.get(frame.toolCallId)
        if (!call) break
        if (frame.type === 'TOOL_CALL_ARGS') {
          call.input += frame.delta
          let parsed
          try { parsed = JSON.parse(call.input) } catch { break }
          // Only the engine's single-field wrapper is a display summary.
          // Structured arguments (including question forms) stay intact.
          const keys = Object.keys(parsed ?? {})
          if (keys.length === 1 && typeof parsed.input === 'string') call.input = parsed.input
          else if (!keys.length) call.input = ''
        }
        calls.delete(frame.toolCallId)
        tool(chatId, call)
        break
      }
      case 'TOOL_CALL_RESULT':
        toolResult(chatId, { ...details, toolCallId: frame.toolCallId, detail: contentToText(frame.content) })
        break
      case 'RUN_FINISHED':
        calls.clear()
        // Migrated snapshots predate run IDs. Only an isolated terminal
        // against that initial snapshot needs a text-based fallback.
        if (effects && !identified && frame.result?.text) {
          const last = messages.value[chatId]?.filter(row => row.role !== 'system').at(-1)
          if (last?.role === 'assistant' && isSettledHistoryRow(last)
            && squashWhitespace(last.content) === squashWhitespace(frame.result.text)) {
            effects.discard(chatId)
            break
          }
        }
        finish(chatId, { ...frame.result, usage: tokenCounts(frame, frame.result?.usage),
          ...(frame.outcome?.type === 'cancelled' && { stopped: true }) }, frame.timestamp)
        break
      case 'RUN_ERROR':
        if (!details.send_id) calls.clear()
        // A provider failure closes a real turn, including its trace and usage.
        // A rejected send can arrive while another turn is still streaming.
        if (details.is_error && !details.send_id) {
          finish(chatId, { ...details, usage: tokenCounts(frame, details.usage), text: details.text?.trim() || frame.message }, frame.timestamp)
        } else if (effects) effects.error(chatId, { ...details, message: frame.message })
        else if (!details.send_id) {
          reset(chatId)
          ;(messages.value[chatId] ||= []).push({
            role: 'system', timestamp: frame.timestamp == null ? '' : new Date(frame.timestamp).toISOString(),
            content: `Error: ${frame.message}`,
          })
        }
        break
      case 'CUSTOM': {
        if (frame.name === 'ciao.prompt_cancelled') {
          reset(chatId)
          messages.value[chatId] = (messages.value[chatId] || []).filter(row =>
            row.role !== 'user' || row.turn_index !== frame.value.turn_index)
          effects?.changed()
        } else if (replayCompaction) {
          // Live status is handled by the store. Replay needs the boundary
          // even if the agent finished without producing a text reply.
          replayBoundary = {
            role: 'system', origin: 'compaction', content: frame.value.message,
            timestamp: frame.timestamp == null ? '' : new Date(frame.timestamp).toISOString(),
          }
          ;(messages.value[chatId] ||= []).push(replayBoundary)
        } else if (frame.name === 'ciao.handover') {
          (messages.value[chatId] ||= []).push(toChatMessage(frame.value))
          effects?.changed()
        } else if (frame.name === 'ciao.tool_denied') {
          const event = frame.value
          if (event.tool_use_id) {
            const denied = deniedToolUseIds.value[chatId] || []
            if (!denied.includes(event.tool_use_id)) deniedToolUseIds.value[chatId] = [...denied, event.tool_use_id]
          }
          // The call was refused, so it never ran. Drop the file card it already
          // painted: the chip is emitted on request, which made a denied Write
          // look like a created file. Its activity line stays, so the attempt is
          // still visible in the trace.
          const timeline = streamingTimeline.value[chatId]
          if (timeline?.length && event.tool_use_id) {
            streamingTimeline.value[chatId] = timeline.filter(
              e => !(e.kind === 'filecard' && e.tool_use_id === event.tool_use_id),
            )
          }
        } else if (frame.name === 'ciao.user_echo') {
          if (!frame.value.duplicate) effects?.start(chatId)
          effects?.control(chatId, frame)
          echo(chatId, frame.value)
        } else if (frame.name === 'ciao.wake_notice') {
          effects?.start(chatId)
          const content = frame.value.text.trim()
          if (!content) break
          const rows = messages.value[chatId] ||= []
          const origin = frame.value.origin
          let drawn = false
          for (let i = rows.length - 1; i >= 0 && rows[i].role !== 'user'; i--) {
            const row = rows[i]
            if (row.role === 'system' && row.origin === origin && row.content === content) drawn = true
          }
          if (!drawn) rows.push({ role: 'system', content, origin, timestamp: '' })
        } else effects?.control(chatId, frame)
        break
      }
    }
  }
  return { reduce, _commitStreamingTextToTimeline, _pushToolLine, _pushStatusLine, _flushTimeline }
}

// The footer shows run totals. Cache and reasoning counts are breakdowns
// already included in inputTokens and outputTokens respectively.
function tokenCounts({ usage }: { usage?: TokenUsage[] }, provider?: RunResult['usage']) {
  if (!usage?.length && !provider) return
  const totals: Record<string, number> = {}
  for (const entry of usage ?? []) {
    for (const [key, value] of Object.entries(entry)) {
      if (typeof value === 'number') totals[key] = (totals[key] ?? 0) + value
    }
  }
  const merged: Record<string, string> = {}
  for (const [key, value] of Object.entries({ ...totals, ...provider })) {
    const normalized = key.endsWith('Tokens') ? key.replace(/[A-Z]/g, letter => `_${letter.toLowerCase()}`) : key
    if (value != null) merged[normalized] = String(value)
  }
  return merged
}

export function historyRows(events: ChatEvent[], end?: number, state = new ConversationState()): ChatMessage[] {
  const messages = { value: { page: [] as ChatMessage[] } }
  const { reduce } = conversationReducer({
    messages, state, streamingText: { value: {} }, streamingThinking: { value: {} }, streamingTextPhase: { value: {} },
    streamingTimeline: { value: {} }, deniedToolUseIds: { value: {} }, liveSubagentActivity: { value: {} },
  })
  // Snapshot rows already carry absolute indices. The rest of a page consists
  // of whole runs; one run can render several rows and can grow between reads.
  let index = end == null ? undefined : end - runCount(events)
  let first = 0
  let inRun = false
  for (const event of events) {
    if (event.type === 'RUN_STARTED' || (!inRun && event.type !== 'MESSAGES_SNAPSHOT')) {
      if (inRun && index != null) index++
      inRun = true
      first = messages.value.page.length
    }
    const before = messages.value.page.length
    reduce('page', event)
    if (index != null && inRun) {
      for (let row = before; row < messages.value.page.length; row++) {
        if (messages.value.page[row].i != null) continue
        messages.value.page[row].i = index
        messages.value.page[row].run_row = row - first
      }
    }
  }
  return messages.value.page
}

export function readHistory(page: HistoryPage | ChatEvent[]) {
  if (Array.isArray(page)) return historyRows(page)
  return historyWindow(page)
}

export function historyWindow(input: HistoryPage | ChatEvent[]) {
  // Unpaginated responses are the complete event log. Count slots, not
  // rendered rows, and project them through exactly the same window merge.
  let page: HistoryPage
  if (Array.isArray(input)) {
    const total = (input[0]?.type === 'MESSAGES_SNAPSHOT' ? input[0].messages.length : 0) + runCount(input)
    page = { events: input, total, limit: total, offset: 0, hasMore: false, nextOffset: null }
  } else page = input
  const state = new ConversationState()
  const end = page.total - page.offset
  const start = Math.max(0, end - page.limit)
  return { ...page, rows: historyRows(page.events, end, state), state, start, end }
}

function runCount(events: ChatEvent[]) {
  let runs = 0
  for (const frame of events) {
    if (frame.type === 'RUN_STARTED' || (!runs && frame.type !== 'MESSAGES_SNAPSHOT')) runs++
  }
  return runs
}
