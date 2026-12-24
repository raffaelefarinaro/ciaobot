import { expect, test } from 'vitest'
import { EventType as E } from '@ag-ui/core'
import { historyRows, runInput } from './agUi'
import { formatTokenUsage } from './chatActivity'
import { toolCall } from '../test/agUiFixtures'
import type { ChatEvent } from './agUi'
import { latestContextUsage } from './contextUsage'

test.each([1, 2])('replay respects the authored repeat count (%i) when a link target changes', copies => {
  // A long filename can look like an opaque token in one delta. The saved
  // result was sanitized as a whole Markdown line, with the link intact.
  const before = '**Report ready.** See [chart](images/'
  const after = '.png).\n\nNorth: 17. South: 17.'
  const answer = Array(copies).fill(before + 'sample-north-and-south-regional-population-chart' + after).join('\n\n')
  const chunks = Array.from({ length: copies }, (_, i) => [i ? '\n\n' + before : before, '[redacted]', after]).flat()
  const rows = historyRows([
    { type: E.RUN_STARTED, threadId: 'chat', runId: 'r' },
    ...chunks.map(delta => ({ type: E.TEXT_MESSAGE_CONTENT, messageId: 'm', delta })),
    { type: E.RUN_FINISHED, threadId: 'chat', runId: 'r', result: { text: answer } },
  ] as ChatEvent[])
  expect(rows.map(row => row.content)).toEqual([answer])
})

test('replay retains streamed text when a turn has no answer or ends in a diagnostic', () => {
  const stream = { type: E.TEXT_MESSAGE_CONTENT, messageId: 'm', delta: 'Partial response.' }
  const finish = { type: E.RUN_FINISHED, threadId: 'chat', runId: 'r' }
  const replay = (result: object) => historyRows([stream, { ...finish, result }] as ChatEvent[]).at(-1)?.content
  expect(replay({ text: '' })).toBe('Partial response.')
  expect(replay({ text: 'Stopped.', stopped: true })).toBe('Stopped.\n\nPartial response.')
})

test('only successful artifact saves become file cards on replay', () => {
  const artifact = { id: 'sales', title: 'Regional sales', action: 'edited' }
  const rows = historyRows([
    { type: 'RUN_STARTED', threadId: 'chat', runId: 'run' },
    ...[ { artifact }, { artifact, is_error: true }, { artifact: { ...artifact, id: '../bad' } } ]
      .map((ciao, i) => ({ type: 'TOOL_CALL_RESULT', messageId: `m${i}`, toolCallId: `c${i}`, content: '', ciao })),
    { type: 'RUN_FINISHED', threadId: 'chat', runId: 'run', result: { text: 'Updated' } },
  ] as ChatEvent[])
  expect(rows.filter(row => row.tool_name === '_filecard')).toMatchObject([{
    file_path: 'Artifacts/active/sales/index.html', tool: 'artifact', content: 'Regional sales', action: 'edited',
  }])
})

test('replay folds repeated completion ticks but keeps separate compactions', () => {
  const status = { type: 'CUSTOM', name: 'ciao.status', value: { message: 'Compacted context' } }
  const replay = (ticks: number) => historyRows([
    { type: 'RUN_STARTED', threadId: 'chat', runId: 'compact' },
    ...Array.from({ length: ticks }, () => ({ ...status })),
    { type: 'RUN_FINISHED', threadId: 'chat', runId: 'compact', result: { text: '', usage: { context_pct: '12%' } } },
  ] as ChatEvent[], 1)
  expect(replay(1)).toMatchObject([{ origin: 'compaction', usage: { context_pct: '12%' } }])
  expect(replay(2)).toEqual(replay(1))
  const rows = historyRows([
    { type: 'RUN_STARTED', threadId: 'chat', runId: 'first' },
    status,
    { type: 'RUN_FINISHED', threadId: 'chat', runId: 'first', result: { text: '' } },
    { type: 'RUN_STARTED', threadId: 'chat', runId: 'next' },
    status,
  ] as ChatEvent[], 2)
  expect(rows).toMatchObject([{ origin: 'compaction', i: 0 }, { origin: 'compaction', i: 1 }])
})

test('reopening a compacted chat uses only post-compaction occupancy, including a silent result', () => {
  const replay = (usage: Record<string, string>) => latestContextUsage(historyRows([
    { type: 'RUN_STARTED', threadId: 'chat', runId: 'first' },
    { type: 'RUN_FINISHED', threadId: 'chat', runId: 'first', result: { text: 'Done', usage: { context_pct: '83%' } } },
    { type: 'RUN_STARTED', threadId: 'chat', runId: 'compact' },
    { type: 'CUSTOM', name: 'ciao.status', value: { message: 'Compacted context' } },
    ...toolCall('Read', 'guide', 'check'),
    { type: 'RUN_FINISHED', threadId: 'chat', runId: 'compact', result: { text: '', usage } },
  ] as ChatEvent[]))
  expect(replay({})).toMatchObject({ compacted: true, pct: null })
  expect(replay({ context_used: '21000', context_size: '200000' }).pct).toBe(10.5)
})

test('a background report survives replay without promoting the note to a final answer', () => {
  const rows = historyRows([{ type: E.RUN_FINISHED, threadId: 'chat', runId: 'r',
    result: { text: 'Working', effective_model: 'claude-opus-5-6', background_progress: true,
      usage: { context_used: '129120', context_size: '400000' } } }])
  expect(rows[0].phase).toBe('commentary')
  expect(latestContextUsage(rows).pct).toBe(32.3)
  expect(latestContextUsage([...rows, { role: 'assistant', effective_model: 'other', usage: { input_tokens: '5' } }]).pct).toBeNull()
})

test('a whole-turn ACP result keeps intermediate messages in Activity', () => {
  const rows = historyRows([
    { type: 'RUN_STARTED', threadId: 'chat', runId: 'run' },
    { type: 'TEXT_MESSAGE_CONTENT', messageId: 'p', delta: 'Checking the records.' },
    ...toolCall('Read', 'records', 'check'),
    { type: 'TEXT_MESSAGE_CONTENT', messageId: 'q', delta: 'I found the model.' },
    ...toolCall('Read', 'models', 'models'),
    { type: 'REASONING_MESSAGE_CONTENT', messageId: 't', delta: 'Verify.' },
    { type: 'TEXT_MESSAGE_CONTENT', messageId: 'a', delta: 'They use ' },
    { type: 'TEXT_MESSAGE_CONTENT', messageId: 'a', delta: 'iPhones.' },
    { type: 'RUN_FINISHED', threadId: 'chat', runId: 'run',
      result: { text: 'Checking the records.\n\nI found the model.\n\nThey use iPhones.' } },
  ] as ChatEvent[])
  expect(rows.at(-1)).toMatchObject({ content: 'They use iPhones.', phase: 'final_answer' })
  expect(rows.map(row => row.content)).toEqual([
    'Checking the records.', expect.stringContaining('records'), 'I found the model.',
    expect.stringContaining('models'), 'Verify.', 'They use iPhones.',
  ])
})

test('a reasoning pause with a new message ID can continue the same sentence', () => {
  const rows = historyRows([
    { type: 'TEXT_MESSAGE_CONTENT', messageId: 'p', delta: 'The total is ' },
    { type: 'REASONING_MESSAGE_CONTENT', messageId: 'r', delta: 'Calculate.' },
    { type: 'TEXT_MESSAGE_CONTENT', messageId: 'a', delta: '42.' },
    { type: 'RUN_FINISHED', threadId: 'chat', runId: 'run', result: { text: 'The total is 42.' } },
  ] as ChatEvent[])
  expect(rows.map(row => row.content)).toEqual(['Calculate.', 'The total is 42.'])
})

test('trailing bookkeeping does not turn narration into the closing answer', () => {
  const rows = historyRows([
    { type: 'TEXT_MESSAGE_CONTENT', messageId: 'p', delta: 'Fixed the import.' },
    ...toolCall('Read', 'docs', 'docs'),
    { type: 'TEXT_MESSAGE_CONTENT', messageId: 'a', delta: 'Now the docs:' },
    ...toolCall('TodoWrite', '', 'todo'),
    { type: 'RUN_FINISHED', threadId: 'chat', runId: 'run', result: { text: 'Fixed the import.\n\nNow the docs:' } },
  ] as ChatEvent[])
  expect(rows.at(-1)).toMatchObject({ content: 'Fixed the import.', phase: 'final_answer' })
  expect(rows.map(row => row.content)).toContain('Now the docs:')
})

test('Claude progress stays separate from the closing answer across message boundaries', () => {
  const rows = historyRows([
    { type: 'RUN_STARTED', threadId: 'chat', runId: 'run' },
    { type: 'TEXT_MESSAGE_START', messageId: 'p', role: 'assistant' },
    { type: 'TEXT_MESSAGE_CONTENT', messageId: 'p', delta: 'I’ll check the records.' },
    { type: 'TEXT_MESSAGE_END', messageId: 'p' },
    { type: 'TEXT_MESSAGE_START', messageId: 'a', role: 'assistant' },
    { type: 'TEXT_MESSAGE_CONTENT', messageId: 'a', delta: 'They use iPhones.' },
    { type: 'TEXT_MESSAGE_END', messageId: 'a' },
    { type: 'RUN_FINISHED', threadId: 'chat', runId: 'run', result: { text: 'They use iPhones.' } },
  ] as ChatEvent[])
  expect(rows.map(row => row.content)).toEqual(['I’ll check the records.', 'They use iPhones.'])
})

test('a nested agent owns its failure and tools, while its parent succeeds', () => {
  const rows = historyRows([
    { type: 'RUN_STARTED', threadId: 'chat', runId: 'r' },
    ...toolCall('Agent', 'research', 'a'),
    { type: 'SUBAGENT_STARTED', subagentRunId: 'a', parentToolCallId: 'a', name: 'Agent' },
    ...toolCall('Agent', 'check', 'b', { parent_tool_use_id: 'a' }),
    { type: 'SUBAGENT_STARTED', subagentRunId: 'b', parentToolCallId: 'b', parentSubagentRunId: 'a', name: 'Agent' },
    ...toolCall('Read', 'notes', 'c', { parent_tool_use_id: 'b' }),
    { type: 'TEXT_MESSAGE_CONTENT', messageId: 'nested', subagentRunId: 'b', delta: 'private' },
    { type: 'SUBAGENT_ERROR', subagentRunId: 'b', message: 'oops' },
    { type: 'TOOL_CALL_RESULT', messageId: 'm', toolCallId: 'b', subagentRunId: 'a', content: 'oops', ciao: { is_error: true, subagent_status: 'failed' } },
    { type: 'SUBAGENT_FINISHED', subagentRunId: 'a', outcome: { type: 'success' } },
    { type: 'TOOL_CALL_RESULT', messageId: 'n', toolCallId: 'a', content: 'done', ciao: { subagent_status: 'completed' } },
    { type: 'RUN_FINISHED', threadId: 'chat', runId: 'r', result: { text: 'ok' } },
  ] as ChatEvent[])
  expect(rows).toMatchObject([
    { subagent: { tool_use_id: 'a', state: 'done', steps: [{ tool_use_id: 'b' }] } },
    { subagent: { tool_use_id: 'b', state: 'failed', steps: [{ tool_use_id: 'c' }] } },
    { content: 'ok' },
  ])
})

test('a late workflow child receives its own identity without renumbering the answer', () => {
  const events = [
    { type: 'RUN_STARTED', threadId: 'chat', runId: 'r' },
    ...toolCall('Workflow', '', 'wf'),
    { type: 'RUN_FINISHED', threadId: 'chat', runId: 'r', result: { text: 'answer' } },
  ] as ChatEvent[]
  const before = historyRows(events, 5)
  const after = historyRows([...events, ...toolCall('Agent', 'late', 'child', { workflow_tool_use_id: 'wf' })] as ChatEvent[], 5)
  expect(after.map(row => [row.i, row.run_row])).toEqual([[4, 0], [4, 2], [4, before[1].run_row]])
})

test('partial provider usage augments standard counts and preserves context', () => {
  const [reply] = historyRows([{ type: E.RUN_FINISHED, threadId: 'chat', runId: 'r',
    usage: [{ inputTokens: 3, outputTokens: 5 }],
    result: { text: 'ok', usage: { output_tokens: '5', context_pct: '19%' } },
  }])
  expect(reply.usage).toMatchObject({ input_tokens: '3', output_tokens: '5', context_pct: '19%' })
  expect(formatTokenUsage(reply.usage)).toBe(formatTokenUsage({ inputTokens: 3, outputTokens: 5 }))
})

test('send uses AG-UI IDs, message content and Ciao options only under forwardedProps', () => {
  expect(runInput('chat', { text: 'hello', send_id: 's', images: ['a'], mode: 'queue', entry_id: 'q' })).toEqual({
    protocolVersion: '1.0', threadId: 'chat', runId: 's', state: {}, tools: [], context: [],
    messages: [{ id: 's', role: 'user', content: 'hello' }],
    forwardedProps: { ciao: { send_id: 's', images: ['a'], mode: 'queue', entry_id: 'q' } },
  })
})

test('the footer sums SDK usage entries without counting cached or reasoning tokens twice', () => {
  const [reply] = historyRows([{
    type: E.RUN_FINISHED, threadId: 'chat', runId: 's', result: { text: 'done' },
    usage: [
      { model: 'a', inputTokens: 12, outputTokens: 5, cachedInputTokens: 3, reasoningTokens: 2 },
      { model: 'b', inputTokens: 4, outputTokens: 0 },
    ],
  }])
  expect(formatTokenUsage(reply.usage)).toBe(formatTokenUsage({ input_tokens: 16, output_tokens: 5 }))
})

test('replays snapshots, reasoning, fragmented tool arguments, and final text in order', () => {
  const rows = historyRows([
    { type: E.MESSAGES_SNAPSHOT, messages: [{ id: 'u', role: 'user', content: 'hi', ciao: { i: 4, turn_index: 2 } }] },
    { type: E.REASONING_MESSAGE_CONTENT, messageId: 'r', delta: 'plan' },
    { type: E.TOOL_CALL_START, toolCallId: 't', toolCallName: 'Read' },
    { type: E.TOOL_CALL_ARGS, toolCallId: 't', delta: '{"input":"a' },
    { type: E.TOOL_CALL_ARGS, toolCallId: 't', delta: '.md"}' },
    { type: E.TOOL_CALL_END, toolCallId: 't' },
    { type: E.TEXT_MESSAGE_CONTENT, messageId: 'a', delta: 'done' },
    { type: E.RUN_FINISHED, threadId: 'chat', runId: 's', result: { text: 'done', effective_model: 'model' } },
  ])
  expect(rows).toMatchObject([
    { role: 'user', content: 'hi', i: 4, turn_index: 2 },
    { tool_name: '_thinking', content: 'plan' },
    { tool_name: '_activity', content: expect.stringContaining('Read a.md') },
    { role: 'assistant', content: 'done', effective_model: 'model' },
  ])
})

test('snapshot metadata restores notices, timestamps and settled background progress', () => {
  expect(historyRows([{ type: E.MESSAGES_SNAPSHOT, messages: [
    { id: 'n', role: 'assistant', content: 'wake', ciao: { role: 'system', timestamp: 'T' } },
    { id: 'a', role: 'assistant', content: 'progress', ciao: { phase: 'commentary', background_progress: true } },
  ] }])).toMatchObject([
    { role: 'system', content: 'wake', timestamp: 'T' },
    { role: 'assistant', phase: 'commentary', background_progress: true },
  ])
})

test('a partial failed run cannot leak text into the following answer', () => {
  const rows = historyRows([
    { type: E.RUN_STARTED, threadId: 't', runId: 'one' },
    { type: E.TEXT_MESSAGE_CONTENT, messageId: 'a', delta: 'incomplete' },
    { type: E.RUN_ERROR, message: 'Failed' },
    { type: E.RUN_STARTED, threadId: 't', runId: 'two' },
    { type: E.TEXT_MESSAGE_CONTENT, messageId: 'b', delta: 'private', subagentRunId: 'child' },
    { type: E.TEXT_MESSAGE_CONTENT, messageId: 'c', delta: 'answer' },
    { type: E.RUN_FINISHED, threadId: 't', runId: 'two', timestamp: 1000 },
  ], 5)
  expect(rows).toMatchObject([
    { i: 3, content: 'Error: Failed' },
    { i: 4, content: 'answer', timestamp: '1970-01-01T00:00:01.000Z' },
  ])
})

test('a handover between the snapshot and the first run preserves the context card and index', () => {
  const marker = { role: 'system' as const, origin: 'handover' as const, content: 'Handed over.', timestamp: 'T', sent_context: 'pack' }
  expect(historyRows([
    { type: E.MESSAGES_SNAPSHOT, messages: [{ id: 'u', role: 'user', content: 'hi', ciao: { i: 0 } }] },
    { type: E.CUSTOM, name: 'ciao.handover', value: marker },
    { type: E.RUN_STARTED, threadId: 't', runId: 'new' },
    { type: E.RUN_ERROR, message: 'Unavailable', ciao: { is_error: true, text: ' ' } },
  ], 3)).toMatchObject([
    { i: 0, content: 'hi' }, { ...marker, i: 1 },
    { i: 2, role: 'assistant', content: 'Unavailable', is_error: true },
  ])
})
