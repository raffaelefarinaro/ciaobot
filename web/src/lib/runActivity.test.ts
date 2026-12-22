import { afterEach, expect, test, vi } from 'vitest'
import { toolCall } from '../test/agUiFixtures'
import { api } from './api'
import { historyRows, type ChatEvent } from './agUi'
import { activityStep, expandForkActivity, readRunActivity } from './runActivity'

afterEach(() => { vi.restoreAllMocks() })

test.each(['expand', 'fork'])('%s keeps background tools on the earlier card and foreground tools together', async mode => {
  const start = (runId: string, revision?: string) => ({
    type: 'RUN_STARTED', threadId: 'chat', runId, ciao: { activity_revision: revision },
  })
  const end = (runId: string) => ({ type: 'RUN_FINISHED', threadId: 'chat', runId, result: { text: 'Done.' } })
  const launch = toolCall('Agent', 'Inspect', 'bg')
  const background = { type: 'TOOL_CALL_RESULT', toolCallId: 'bg', messageId: 'ack', content: '', ciao: { background: true } }
  const settled = { type: 'SUBAGENT_FINISHED', subagentRunId: 'bg', outcome: { type: 'success' } }
  // The middle run needs the previous card. Replaying it alone puts
  // child.md in tool block zero, displacing main.md after the commentary.
  const events = [
    start('one', 'first'), ...launch, background, end('one'),
    start('two'),
    ...toolCall('Read', 'child.md', 'child', { parent_tool_use_id: 'bg' }),
    { type: 'TEXT_MESSAGE_CONTENT', messageId: 'note', delta: 'Checking.', ciao: { phase: 'commentary' } },
    ...toolCall('Read', 'main.md', 'main'),
    ...toolCall('skill', 'review', 'skill'),
    ...toolCall('Write', '', 'write', { file_touch: { file_path: 'report.md', action: 'created' } }),
    end('two'),
    start('three', 'last'), settled, ...toolCall('Activity', '', 'last', { activity_count: 1 }), end('three'),
  ] as ChatEvent[]
  const full = [
    [start('one'), ...launch, ...toolCall('Read', 'local.md', 'local', { parent_tool_use_id: 'bg' }), background, end('one')],
    undefined,
    [start('three'), settled, ...toolCall('Read', 'last.md', 'last'), end('three')],
  ]
  const rows = historyRows(events, 3)
  const get = vi.spyOn(api, 'get').mockImplementation(async path => {
    const params = new URL(path, 'https://fixture.invalid').searchParams
    return { events: full[Number(params.get('activity_slot'))], revision: params.get('revision') }
  })
  const resolved = mode === 'fork' ? await expandForkActivity('chat', rows) : await Promise.all(rows.map(async row => {
    if (!row.activity) return row
    return activityStep(row, await readRunActivity('chat', row.i!, row.activity.revision))
  }))
  const tools = resolved.filter(row => row.tool_name === '_activity')
  expect(tools.map(row => row.content)).toEqual([expect.stringContaining('main.md'), expect.stringContaining('last.md')])
  expect(tools[0].content).toContain('review')
  expect(tools[0].content).not.toContain('child.md')
  expect(resolved.find(row => row.subagent)?.subagent).toMatchObject({
    state: 'done', steps: [{ tool_use_id: 'local' }, { tool_use_id: 'child' }],
  })
  expect(resolved.filter(row => row.tool_name === '_filecard').map(row => row.file_path)).toEqual(['report.md'])
  expect(get).toHaveBeenCalledTimes(2)
})
