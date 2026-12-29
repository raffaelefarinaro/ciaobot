import { describe, expect, it } from 'vitest'
import {
  collectToolUsage,
  describeToolStep,
  mergeTraceOutputs,
  shortDirname,
  isScratchPath,
  buildTurnParts,
  collectTraceOutputs,
  findFinalAnswerIndex,
  isInterruptedTail,
  formatTokenUsage,
  isProgressCommentary,
  isPermissionActivityLine,
  liveToolStep,
  permissionActivityLine,
  normalizeOutputPath,
  outputActionTag,
  traceSummaryMetaParts,
  artifactOutput,
} from './chatActivity'
import { newSubagentCard } from './subagentCard'
import type { ChatMessage } from './types'
import type { Artifact } from './artifacts'

// Minimal ChatMessage factory for the grouping tests.
const msg = (over: Partial<ChatMessage>): ChatMessage => ({
  role: 'assistant',
  content: '',
  timestamp: '',
  ...over,
})
const text = (content: string, over: Partial<ChatMessage> = {}) =>
  msg({ role: 'assistant', content, ...over })
const activity = (content: string) => msg({ role: 'system', tool_name: '_activity', content })
const thinking = (content: string) => msg({ role: 'system', tool_name: '_thinking', content })
const filecard = (file_path: string) =>
  msg({ role: 'system', tool_name: '_filecard', file_path, content: file_path })

it('shows the agent count before tool calls even when Workflow activity is collapsed', () => {
  const children = ['a', 'b', 'c', 'd'].map(id => msg({
    role: 'system', tool_name: '_subagent', subagent: newSubagentCard(id, `[workflow] Review ${id}`),
  }))
  expect(traceSummaryMetaParts([activity('⚙️ Workflow'), ...children]).map(part => part.text))
    .toEqual(['4 subagents', '1 tool call'])
  expect(traceSummaryMetaParts(children.slice(0, 1))[0].text).toBe('1 subagent')
})

describe('collectTraceOutputs', () => {
  it('returns each file path once in latest-touch order', () => {
    expect(collectTraceOutputs([
      { tool_name: '_activity', content: 'Edit draft.md' },
      { tool_name: '_filecard', file_path: 'draft.md', content: '' },
      { tool_name: '_filecard', file_path: 'draft.md', content: '' },
      { tool_name: '_filecard', file_path: 'brief.md', content: '' },
    ])).toEqual([{ file_path: 'brief.md' }, { file_path: 'draft.md' }])
  })

  it('falls back to file-card content when the path field is absent', () => {
    expect(collectTraceOutputs([
      { tool_name: '_filecard', content: 'notes.md' },
    ])).toEqual([{ file_path: 'notes.md' }])
  })

  it('preserves created/edited action labels for Outputs chips', () => {
    expect(collectTraceOutputs([
      { tool_name: '_filecard', file_path: 'new.csv', content: '', action: 'created' },
      { tool_name: '_filecard', file_path: 'notes.md', content: '', action: 'edited' },
    ])).toEqual([
      { file_path: 'notes.md', action: 'edited' },
      { file_path: 'new.csv', action: 'created' },
    ])
  })

  it('drops implausible bare words that are not file paths', () => {
    expect(collectTraceOutputs([
      { tool_name: '_filecard', file_path: 'There', content: '', action: 'created' },
      { tool_name: '_filecard', file_path: 'guests.csv', content: '', action: 'created' },
    ])).toEqual([{ file_path: 'guests.csv', action: 'created' }])
  })

  it('folds an absolute and a workspace-relative spelling of one file', () => {
    // The reported bug: one file listed twice because two tool calls in the
    // same turn spelled its path differently. Both rows render the basename,
    // so the reader saw two identical entries.
    expect(collectTraceOutputs([
      {
        tool_name: '_filecard',
        file_path: '/Users/me/vault/Workspace/Resume 2026-09.md',
        content: '',
        action: 'created',
      },
      {
        tool_name: '_filecard',
        file_path: 'Workspace/Resume 2026-09.md',
        content: '',
        action: 'edited',
      },
    ])).toEqual([
      { file_path: 'Workspace/Resume 2026-09.md', action: 'created' },
    ])
  })

  it('folds ./, doubled-separator and trailing-slash spellings', () => {
    expect(collectTraceOutputs([
      { tool_name: '_filecard', file_path: 'docs/notes.md', content: '', action: 'written' },
      { tool_name: '_filecard', file_path: './docs/notes.md', content: '', action: 'edited' },
      { tool_name: '_filecard', file_path: 'docs//notes.md', content: '', action: 'edited' },
      { tool_name: '_filecard', file_path: 'docs/./notes.md', content: '', action: 'edited' },
    ])).toEqual([{ file_path: 'docs/./notes.md', action: 'edited' }])
  })

  it('keeps distinct files that only share a basename', () => {
    expect(collectTraceOutputs([
      { tool_name: '_filecard', file_path: 'sales/index.pdf', content: '', action: 'edited' },
      { tool_name: '_filecard', file_path: 'docs/sales/index.pdf', content: '', action: 'edited' },
    ])).toEqual([
      { file_path: 'docs/sales/index.pdf', action: 'edited' },
      { file_path: 'sales/index.pdf', action: 'edited' },
    ])
  })

  it('keeps the strongest action when one file is touched repeatedly', () => {
    // Created-then-edited is still "new" for this turn, and the label must not
    // depend on the order the touches arrive in (live stream vs reload).
    expect(collectTraceOutputs([
      { tool_name: '_filecard', file_path: 'plan.md', content: '', action: 'created' },
      { tool_name: '_filecard', file_path: 'plan.md', content: '', action: 'edited' },
    ])).toEqual([{ file_path: 'plan.md', action: 'created' }])
    expect(collectTraceOutputs([
      { tool_name: '_filecard', file_path: 'plan.md', content: '', action: 'edited' },
      { tool_name: '_filecard', file_path: 'plan.md', content: '', action: 'created' },
    ])).toEqual([{ file_path: 'plan.md', action: 'created' }])
    // A weaker later touch never downgrades the label.
    expect(collectTraceOutputs([
      { tool_name: '_filecard', file_path: 'plan.md', content: '', action: 'edited' },
      { tool_name: '_filecard', file_path: 'plan.md', content: '', action: 'surfaced' },
    ])).toEqual([{ file_path: 'plan.md', action: 'edited' }])
  })
})

describe('artifactOutput', () => {
  it('builds a vault-relative path from the artifact id, not the library folder', () => {
    const item = {
      id: '76fbd09fa0583586bc7d8f6dbf3b465e',
      title: 'SquadraSmart · Weekly analytics',
      // The library API returns folder relative to the workspace root.
      folder: 'personal/memory-vault/Artifacts/active/76fbd09fa0583586bc7d8f6dbf3b465e',
      archived: false,
    } as Artifact
    expect(artifactOutput(item)).toEqual({
      file_path: 'Artifacts/active/76fbd09fa0583586bc7d8f6dbf3b465e/index.html',
      artifactId: item.id,
      title: item.title,
      action: 'created',
    })
    const archived = { ...item, archived: true, folder: 'personal/memory-vault/Artifacts/archived/' + item.id } as Artifact
    expect(artifactOutput(archived).file_path).toBe(`Artifacts/archived/${item.id}/index.html`)
  })
})

describe('isScratchPath', () => {
  it('matches system temp roots only', () => {
    expect(isScratchPath('/private/tmp/kr-v2.md')).toBe(true)
    expect(isScratchPath('/tmp/k.md')).toBe(true)
    expect(isScratchPath('/var/folders/xy/T/out.md')).toBe(true)
    expect(isScratchPath('tmp/notes.md')).toBe(false)
    expect(isScratchPath('/Users/me/tmp/notes.md')).toBe(false)
    expect(isScratchPath('memory-vault/work/MEMORY.md')).toBe(false)
  })
})

describe('normalizeOutputPath', () => {
  it('canonicalises the spellings the backend can emit for one file', () => {
    expect(normalizeOutputPath('  ./docs//notes.md  ')).toBe('docs/notes.md')
    expect(normalizeOutputPath('docs/./notes.md')).toBe('docs/notes.md')
    expect(normalizeOutputPath('docs/notes.md/')).toBe('docs/notes.md')
    expect(normalizeOutputPath('/abs/docs/notes.md')).toBe('/abs/docs/notes.md')
    expect(normalizeOutputPath('')).toBe('')
  })
})

describe('outputActionTag', () => {
  it('maps the action values the backend emits onto short tags', () => {
    expect(outputActionTag('created')).toBe('new')
    expect(outputActionTag('generated')).toBe('new')
    expect(outputActionTag('written')).toBe('edited')
    expect(outputActionTag('edited')).toBe('edited')
    expect(outputActionTag('surfaced')).toBe('shown')
    expect(outputActionTag('touched')).toBe('touched')
  })

  it('falls back rather than inventing a label', () => {
    expect(outputActionTag(undefined)).toBe('touched')
    expect(outputActionTag('')).toBe('touched')
    expect(outputActionTag('renamed')).toBe('renamed')
  })
})

describe('formatTokenUsage', () => {
  it('keeps malformed counts out of the formatted HTML', () => {
    expect(formatTokenUsage({ input_tokens: '<b>bad</b>', output_tokens: 42 }))
      .toBe('<span class="token-number">42</span> out')
    expect(formatTokenUsage({ input_tokens: '123oops', output_tokens: Infinity })).toBe('')
  })

  it('spells out input and output token labels with thousands separators and styled spans', () => {
    expect(formatTokenUsage({ input_tokens: '2', output_tokens: '1079' }))
      .toBe('<span class="token-number">2</span> in / <span class="token-number">1,079</span> out')
  })

  it('omits a missing side without hiding the available value', () => {
    expect(formatTokenUsage({ output_tokens: '1079' }))
      .toBe('<span class="token-number">1,079</span> out')
    expect(formatTokenUsage({ input_tokens: '2' }))
      .toBe('<span class="token-number">2</span> in')
  })

  it('handles numbers, zero values, and empty values correctly', () => {
    expect(formatTokenUsage({ input_tokens: 0, output_tokens: 0 }))
      .toBe('<span class="token-number">0</span> in / <span class="token-number">0</span> out')
    expect(formatTokenUsage({ input_tokens: null, output_tokens: undefined }))
      .toBe('')
    expect(formatTokenUsage({ input_tokens: '', output_tokens: '' }))
      .toBe('')
    expect(formatTokenUsage(undefined))
      .toBe('')
  })

  it('leaves the context-window occupancy to the rail meter rather than repeating it', () => {
    // The rail states occupancy as a meter against the window's size. A bare
    // percentage in the footer gave one number two homes, so the footer reports
    // cost only — and a turn whose usage carried nothing but a percentage now
    // says nothing at all rather than a bare "42.3% ctx".
    expect(formatTokenUsage({ input_tokens: '2', output_tokens: '1079', context_pct: '42.3%' }))
      .toBe('<span class="token-number">2</span> in / <span class="token-number">1,079</span> out')
    expect(formatTokenUsage({ context_pct: '8.4%' }))
      .toBe('')
  })
})

describe('isProgressCommentary', () => {
  it('folds Claude progress narration like the screenshot case', () => {
    expect(isProgressCommentary('Now let me make the edits.')).toBe(true)
    expect(isProgressCommentary('Now the script side:')).toBe(true)
    expect(isProgressCommentary('Now the CSS: make the chip body a real button and update the stale comment.')).toBe(true)
    expect(isProgressCommentary('Now let me typecheck and run the tests.')).toBe(true)
    expect(isProgressCommentary("I'll dig into the ciaobot code for each of these.")).toBe(true)
    expect(isProgressCommentary('Let me look at how chat comments work today before giving an opinion.')).toBe(true)
  })

  it('keeps real mid-turn answers, blockers, and answer-shaped openings', () => {
    expect(isProgressCommentary('Done. Option 2 is implemented in ChatPanel.vue.')).toBe(false)
    expect(isProgressCommentary(
      "The classifier is blocking edits to permission-bypass logic (fittingly). I'll continue with the rest.",
    )).toBe(false)
    expect(isProgressCommentary(
      'Both moves are right in the same way: a pending comment is staged input, not a chat-level control.',
    )).toBe(false)
    // Short substantive plan — must stay visible (5c6410f regression guard).
    expect(isProgressCommentary('the plan')).toBe(false)
    // Long enough mid-turn update.
    expect(isProgressCommentary('x'.repeat(200))).toBe(false)
  })
})

describe('findFinalAnswerIndex', () => {
  it('prefers the last non-progress text over a trailing narration line', () => {
    const buffer = [
      text('Done. Option 2 is implemented with the chip popover.'),
      text('Now update the docs:'),
      activity('Edit README.md'),
    ]
    expect(findFinalAnswerIndex(buffer)).toBe(0)
  })

  it('falls back to the last text when the whole turn is progress narration', () => {
    const buffer = [
      text('Now let me make the edits.'),
      activity('Edit a.vue'),
      text('Now the script side:'),
    ]
    expect(findFinalAnswerIndex(buffer)).toBe(2)
  })


  it('keeps a short progress-shaped reply that closes the turn as the answer', () => {
    const buffer = [
      text('x'.repeat(220)),
      activity('Edit a.vue'),
      text('Good — updated both files.', { timestamp: '2026-01-01T09:50:20Z' }),
    ]
    expect(findFinalAnswerIndex(buffer)).toBe(2)
  })

  it('keeps a stamped non-progress reply followed by bookkeeping', () => {
    // A delivered reply that does not read as progress stays the closing
    // bubble even when a bookkeeping tool runs after it.
    const buffer = [
      text('Working on it.'),
      activity('Edit a.vue'),
      text('Done. The answer is here.', { timestamp: '2026-11-09T13:31:41Z' }),
      activity('Bash'),
    ]
    expect(findFinalAnswerIndex(buffer)).toBe(2)
  })

  it('keeps an earlier completed reply when stamped progress text is followed by bookkeeping', () => {
    // The final rule: stamped progress-shaped text followed by a tool is
    // ongoing narration even when an earlier explicit completion exists, so it
    // stays in Activity and the completed answer closes the turn. This corrects
    // the earlier contract that let "Good — updated both files." win here.
    const buffer = [
      text("I've built it, and you can look at it now.", { phase: 'final_answer' }),
      text('Now let me finish the housekeeping.'),
      activity('$ Bash git status'),
      text('Good — updated both files.', { timestamp: '2026-11-09T13:31:41Z' }),
      activity('TodoWrite'),
    ]
    expect(findFinalAnswerIndex(buffer)).toBe(0)
    expect(buildTurnParts(buffer, 0)).toEqual([
      { kind: 'trace', steps: [buffer[1], buffer[2], buffer[3], buffer[4]] },
    ])
  })

  it('keeps an earlier answer when stamped narration is followed by bookkeeping', () => {
    // The server can stamp trailing progress narration too, so a timestamp
    // alone does not make the last text the answer. Without an earlier
    // explicit completion, a stamped "Now run tests:" followed by tool
    // bookkeeping still belongs in the trace.
    const buffer = [
      text('Done. The answer is here.'),
      text('Now run tests:', { timestamp: '2026-11-09T13:31:41Z' }),
      activity('Bash'),
    ]
    expect(findFinalAnswerIndex(buffer)).toBe(0)
    expect(buildTurnParts(buffer, 0)).toEqual([
      { kind: 'trace', steps: [buffer[1], buffer[2]] },
    ])
  })

  it('keeps an earlier completed answer when stamped colon narration is followed by bookkeeping', () => {
    // A stamped row whose first nonblank line ends with a colon ("Now run
    // tests:") is ongoing narration even when an earlier explicit completion
    // exists: it belongs in Activity, and the completed answer closes the turn.
    const buffer = [
      text('Done. The answer is here.', { phase: 'final_answer' }),
      text('Now run tests:', { timestamp: '2026-11-09T13:31:41Z' }),
      activity('Bash'),
    ]
    expect(findFinalAnswerIndex(buffer)).toBe(0)
    expect(buildTurnParts(buffer, 0)).toEqual([
      { kind: 'trace', steps: [buffer[1], buffer[2]] },
    ])
  })

  it('keeps an earlier completed answer when stamped planning narration is followed by bookkeeping', () => {
    // Planning/action language ("Now let me…") is ongoing narration even
    // without a trailing colon, so it stays in Activity after an earlier
    // explicit completion rather than closing the turn.
    const buffer = [
      text('Done. The answer is here.', { phase: 'final_answer' }),
      text('Now let me typecheck and run the tests.', {
        timestamp: '2026-11-09T13:31:41Z',
      }),
      activity('Bash'),
    ]
    expect(findFinalAnswerIndex(buffer)).toBe(0)
    expect(buildTurnParts(buffer, 0)).toEqual([
      { kind: 'trace', steps: [buffer[1], buffer[2]] },
    ])
  })

  it('keeps an earlier completed answer when stamped "Okay" narration is followed by bookkeeping', () => {
    // Any progress-shaped opener ("Okay, let me…") is ongoing narration after a
    // bookkeeping tool, with no phrase list and no earlier-final exception.
    const buffer = [
      text('Done. The answer is here.', { phase: 'final_answer' }),
      text('Okay, let me typecheck and run the tests.', {
        timestamp: '2026-11-09T13:31:41Z',
      }),
      activity('Bash'),
    ]
    expect(findFinalAnswerIndex(buffer)).toBe(0)
    expect(buildTurnParts(buffer, 0)).toEqual([
      { kind: 'trace', steps: [buffer[1], buffer[2]] },
    ])
  })
})

describe('findFinalAnswerIndex with a reasoning tail', () => {
  it('does not let an unstamped trailing narration steal the answer', () => {
    const buffer = [text('x'.repeat(220)), text('Now the docs:')]
    expect(findFinalAnswerIndex(buffer)).toBe(0)
  })

  it('keeps a short closing reply that is followed only by reasoning', () => {
    const buffer = [
      text('x'.repeat(220)),
      activity('Edit a.vue'),
      text('Good — updated both files.', { timestamp: '2026-01-01T09:50:20Z' }),
      thinking('wrapping up'),
    ]
    expect(findFinalAnswerIndex(buffer)).toBe(2)
  })
})

describe('isInterruptedTail', () => {
  it('folds narration cut off by reasoning', () => {
    expect(isInterruptedTail(text('Let me check that.'), [thinking('hmm')])).toBe(true)
  })

  it('keeps a substantive reply followed by a reasoning-only step', () => {
    expect(isInterruptedTail(text('Done. Both files are updated.'), [thinking('wrap up')])).toBe(false)
    expect(isInterruptedTail(text('Now ok.', { phase: 'final_answer' }), [thinking('x')])).toBe(false)
  })

  it('keeps a progress-shaped reply the server stamped as delivered', () => {
    const reply = text('Good — updated both files.', { timestamp: '2026-01-01T09:50:20Z' })
    expect(isInterruptedTail(reply, [thinking('wrap up')])).toBe(false)
  })

  it('does nothing without trailing reasoning', () => {
    expect(isInterruptedTail(text('Let me check that.'), [activity('Read x')])).toBe(false)
  })
})

describe('buildTurnParts', () => {
  it('folds a pre-answer text block into the trace', () => {
    const buffer = [text('the plan'), activity('Read doc.md'), text('logged it')]
    expect(buildTurnParts(buffer, 2)).toEqual([
      { kind: 'trace', steps: [buffer[0], buffer[1]] },
    ])
  })

  it('folds Claude progress narration into Activity and keeps the final answer', () => {
    // Screenshot shape: short "Now…" notes between tool batches, then Done.
    const buffer = [
      text('Now let me make the edits.'), activity('Edit ChatPanel.vue'),
      text('Now the script side:'), filecard('ChatPanel.vue'),
      text('Now let me typecheck and run the tests.'), activity('Bash'),
      text('Done. Option 2 is implemented in ChatPanel.vue.'),
    ]
    const finalIdx = findFinalAnswerIndex(buffer)
    expect(finalIdx).toBe(6)
    expect(buildTurnParts(buffer, finalIdx)).toEqual([
      { kind: 'trace', steps: [buffer[0], buffer[1], buffer[2], buffer[3], buffer[4], buffer[5]] },
    ])
  })

  it('folds substantive mid-turn text into the trace', () => {
    const buffer = [
      text('the plan'), activity('Read doc.md'),
      text('Done. Aligned the backend to the confirmed contract.'),
    ]
    expect(buildTurnParts(buffer, 2)).toEqual([
      { kind: 'trace', steps: [buffer[0], buffer[1]] },
    ])
  })

  it('folds bookkeeping tools run after the final answer into the pre-answer trace', () => {
    const buffer = [text('the plan'), activity('Read doc.md'), text('logged it'), activity('TodoWrite')]
    expect(buildTurnParts(buffer, 2)).toEqual([
      { kind: 'trace', steps: [buffer[0], buffer[1], buffer[3]] },
    ])
  })

  it('keeps the classic single-answer turn as one trace (unchanged behavior)', () => {
    const buffer = [activity('Read'), filecard('a.md'), text('done')]
    expect(buildTurnParts(buffer, 2)).toEqual([
      { kind: 'trace', steps: [buffer[0], buffer[1]] },
    ])
  })

  it('groups everything into traces when the turn produced no answer bubble', () => {
    const buffer = [activity('Read'), thinking('hmm')]
    expect(buildTurnParts(buffer, -1)).toEqual([
      { kind: 'trace', steps: [buffer[0], buffer[1]] },
    ])
  })

  it('folds an earlier text block when two texts end the turn', () => {
    const buffer = [text('t1'), text('t2')]
    expect(buildTurnParts(buffer, 1)).toEqual([
      { kind: 'trace', steps: [buffer[0]] },
    ])
  })

  it('folds a mid-turn blocker into the trace', () => {
    const blocker =
      "The classifier is blocking edits to permission-bypass logic (fittingly). I'll continue with the rest."
    const buffer = [
      text('Now wire it into the provider:'),
      activity('Edit provider.py'),
      text(blocker),
      activity('Edit routes.py'),
      text("All restored. Now the one piece I couldn't apply — I need your call on it:"),
    ]
    const finalIdx = findFinalAnswerIndex(buffer)
    expect(finalIdx).toBe(4)
    expect(buildTurnParts(buffer, finalIdx)).toEqual([
      { kind: 'trace', steps: [buffer[0], buffer[1], buffer[2], buffer[3]] },
    ])
  })

  it('keeps unmarked mid-turn text in Activity', () => {
    const buffer = [
      text('first update that is long enough to once have been a bubble. '.repeat(5)),
      thinking('hmm'), activity('Read a'), text('second'), activity('Edit b'),
      text('Done. Final reply.'),
    ]
    const parts = buildTurnParts(buffer, 5)
    expect(parts.every(p => p.kind === 'trace')).toBe(true)
    const steps = parts.flatMap(p => (p.kind === 'trace' ? p.steps : []))
    expect(steps).not.toContain(buffer[5])
    expect(steps).toHaveLength(5)
  })

  it('preserves an explicit completed reply before continuation work', () => {
    const buffer = [
      text("I've built it, and you can look at it now.", {
        phase: 'final_answer',
        timestamp: '2026-11-09T13:21:00Z',
      }),
      text('Now let me finish the housekeeping.'),
      activity('$ Bash git status'),
      text('Nothing in the code changed since my last message.', {
        timestamp: '2026-11-09T13:31:41Z',
      }),
    ]
    const finalIdx = findFinalAnswerIndex(buffer)
    expect(finalIdx).toBe(3)
    const parts = buildTurnParts(buffer, finalIdx)
    expect(parts).toEqual([
      { kind: 'assistant', msg: buffer[0] },
      { kind: 'trace', steps: [buffer[1], buffer[2]] },
    ])
    const steps = parts.flatMap(p => (p.kind === 'trace' ? p.steps : []))
    expect(steps).not.toContain(buffer[0])
    expect(steps).not.toContain(buffer[3])
  })

  it('preserves consecutive explicit completed boundaries in order', () => {
    const buffer = [
      activity('Read a'), text('A.', { phase: 'final_answer' }),
      activity('Read b'), text('B.', { phase: 'final_answer' }), activity('Read c'),
      text('All done. Final reply.'),
    ]
    expect(buildTurnParts(buffer, 5)).toEqual([
      { kind: 'trace', steps: [buffer[0]] },
      { kind: 'assistant', msg: buffer[1] },
      { kind: 'trace', steps: [buffer[2]] },
      { kind: 'assistant', msg: buffer[3] },
      { kind: 'trace', steps: [buffer[4]] },
    ])
    // Adjacent completions emit adjacent assistant parts, no empty trace.
    const adjacent = [
      text('A.', { phase: 'final_answer' }),
      text('B.', { phase: 'final_answer' }),
      activity('Read c'),
      text('All done. Final reply.'),
    ]
    expect(buildTurnParts(adjacent, 3)).toEqual([
      { kind: 'assistant', msg: adjacent[0] },
      { kind: 'assistant', msg: adjacent[1] },
      { kind: 'trace', steps: [adjacent[2]] },
    ])
  })

  it('keeps unmarked substantive text folded beside an explicit completion', () => {
    const note = 'A substantive mid-turn note. '.repeat(10)
    const blocker = "The classifier is blocking edits. I'll continue with the rest."
    const buffer = [
      text(note), text(blocker), text('A.', { phase: 'final_answer' }),
      thinking('hmm'), activity('Read a'),
      text('Tool-backed note', { tool_name: '_activity', phase: 'final_answer' }),
      text('All done. Final reply.'),
    ]
    const parts = buildTurnParts(buffer, 6)
    expect(parts).toEqual([
      { kind: 'trace', steps: [buffer[0], buffer[1]] },
      { kind: 'assistant', msg: buffer[2] },
      { kind: 'trace', steps: [buffer[3], buffer[4], buffer[5]] },
    ])
  })

  it('keeps all steps in trace without a selected closing answer', () => {
    const buffer = [text('A.', { phase: 'final_answer' }), activity('Read a')]
    expect(buildTurnParts(buffer, -1)).toEqual([
      { kind: 'trace', steps: buffer },
    ])
    expect(buildTurnParts([], -1)).toEqual([])
  })

  it('keeps a timestamped second reply selected after an explicit first completion', () => {
    const buffer = [
      text('A.', { phase: 'final_answer' }),
      text('Good — updated both files.', { timestamp: '2026-11-09T13:31:41Z' }),
    ]
    expect(findFinalAnswerIndex(buffer)).toBe(1)
  })
})

describe('collectToolUsage', () => {
  it('reads skills and MCP tools from both providers\' activity lines', () => {
    const usage = collectToolUsage([
      '🧩 Skill ciao-dev-install',
      '🧩 Skill ciao-dev-install',
      '🔌 mcp__claude_ai_scandbox__get_any_app demo',
      '↳ 🔌 mcp__claude_ai_Slack__slack_search_public "launch"',
      '🔧 skill {"name":"docs"}',
      '🔧 scandbox_get_any_app {"name":"x"}',
      '📖 Read src/app.ts',
      '🔧 read src/app.ts',
      '🔧 todowrite []',
    ])
    expect(usage.skills).toEqual([
      { name: 'ciao-dev-install', count: 2 },
      { name: 'docs', count: 1 },
    ])
    // One row per server, with the tools kept for the tooltip; opencode's
    // scandbox_get_any_app folds into the same server as Claude's call.
    expect(usage.mcp).toEqual([
      { name: 'scandbox', count: 2, tools: ['get_any_app'] },
      { name: 'Slack', count: 1, tools: ['slack_search_public'] },
    ])
  })

  it('reads an opencode skill by the id its tool input carries', () => {
    expect(collectToolUsage(['⚙️ skill {"id":"loop-engineering"}']).skills)
      .toEqual([{ name: 'loop-engineering', count: 1 }])
  })

  it('trims the id and counts repeats, including subagent lines', () => {
    const usage = collectToolUsage([
      '⚙️  skill   {"id": "  loop-engineering  "}',
      '↳ ⚙️ skill {"id":"loop-engineering"}',
    ])
    expect(usage.skills).toEqual([{ name: 'loop-engineering', count: 2 }])
  })

  it('keeps the existing name and skill keys ahead of id', () => {
    expect(collectToolUsage(['🔧 skill {"id":"a","skill":"b"}']).skills)
      .toEqual([{ name: 'b', count: 1 }])
    expect(collectToolUsage(['🔧 skill {"id":"a","skill":"b","name":"c"}']).skills)
      .toEqual([{ name: 'c', count: 1 }])
    expect(collectToolUsage(['🧩 Skill ciao-dev-install']).skills)
      .toEqual([{ name: 'ciao-dev-install', count: 1 }])
  })

  it('does not fabricate a skill from a bad id or unrelated tool text', () => {
    const usage = collectToolUsage([
      '⚙️ skill {"id":42}',
      '⚙️ skill {"id":null}',
      '⚙️ skill {"id":{}}',
      '⚙️ skill {"id":""}',
      '⚙️ skill {"id":',
      '📖 read {"id":"loop-engineering"}',
      '⚙️ execute {"id":"loop-engineering"}',
    ])
    expect(usage.skills).toEqual([])
  })
})

describe('describeToolStep', () => {
  it('turns both providers\' live tool lines into words', () => {
    expect(describeToolStep('$ Bash List vault review candidates to find BPR slide-0 notes'))
      .toBe('List vault review candidates to find BPR slide-0 notes')
    expect(describeToolStep('📖 Read memory-vault/work/projects/brief.md')).toBe('Reading brief.md')
    expect(describeToolStep('🔧 edit src/app.ts')).toBe('Editing app.ts')
    expect(describeToolStep('🧩 Skill pr-review')).toBe('Using the pr-review skill')
    expect(describeToolStep('🔧 skill {"name":"docs"}')).toBe('Using the docs skill')
    expect(describeToolStep('⚙️ skill {"id":"loop-engineering"}')).toBe('Using the loop-engineering skill')
    expect(describeToolStep('⚙️ skill {"id":"  loop-engineering  "}')).toBe('Using the loop-engineering skill')
    expect(describeToolStep('⚙️ skill {"id":42}')).toBe('Using a skill')
    expect(describeToolStep('🔌 mcp__github__get_pull_request #418')).toBe('github · get pull request')
    // Real inputs that doubled a word: the ACP adapter labels a call with its
    // kind when it has no input, so the summary repeats the tool name.
    expect(describeToolStep('⚙️ skill skill')).toBe('Using a skill')
    expect(describeToolStep('⚙️ skill {"name":""}')).toBe('Using a skill')
    expect(describeToolStep('⚙️ skill {"name":"skill"}')).toBe('Using a skill')
    expect(describeToolStep('🤖 subagent subagent')).toBe('Running a subagent')
    expect(describeToolStep('🤖 task task')).toBe('Running a subagent')
    expect(describeToolStep('🔧 bash bash')).toBe('Running a command')
    expect(describeToolStep('🔧 weather weather')).toBe('weather')
    expect(describeToolStep('📝 TodoWrite [...]')).toBe('Updating the plan')
    expect(describeToolStep('🔧 ToolSearch select:mcp__claude_ai_Airtable__list_records_for_table')).toBe('Loading tools')
  })
})

describe('describeToolStep subagents', () => {
  it('names a subagent by its description, or says one is running when empty', () => {
    expect(describeToolStep('🤖 Agent [pr-reviewer] Review PR 418')).toBe('Subagent: [pr-reviewer] Review PR 418')
    expect(describeToolStep('↳ 🤖 Task Summarise the vault')).toBe('Subagent: Summarise the vault')
    expect(describeToolStep('🤖 subagent Reviewer')).toBe('Subagent: Reviewer')
    expect(describeToolStep('🤖 Agent')).toBe('Running a subagent')
    expect(describeToolStep('🤖 Task ')).toBe('Running a subagent')
  })
})

describe('mergeTraceOutputs', () => {
  it('lists a file once across turns, keeping the latest action', () => {
    expect(mergeTraceOutputs([
      [{ file_path: 'work/memory-vault/journal/daily/2026-09-25.md', action: 'written' }],
      [{ file_path: 'work/memory-vault/journal/daily/2026-09-25.md', action: 'edited' }],
      [{ file_path: '/Users/me/ws/work/memory-vault/journal/daily/2026-09-25.md', action: 'created' }],
      [{ file_path: 'docs/other.md', action: 'edited' }],
    ])).toEqual([
      { file_path: 'work/memory-vault/journal/daily/2026-09-25.md', action: 'written' },
      { file_path: 'docs/other.md', action: 'edited' },
    ])
  })
})

describe('Code mode outputs', () => {
  it('retains deliverables outside the checkout and discards scratch paths', () => {
    const paths = [
      '/projects/repo/docs/readme.md', '/tree/public/logo.png', 'src/app.ts', '/tmp/test.pdf',
      'projects/repo/docs/overview.md', '/other/checkout/main.py',
      'Workspace/chart.html', '/repo-other/data.csv', 'Sales/report.pdf', 'Budget.xlsx', 'cover.png',
    ]
    const cards = paths.map(content => ({ tool_name: '_filecard', content, action: 'written' }))
    expect(collectTraceOutputs(cards, ['/projects/repo', '/tree']).map(f => f.file_path))
      .toEqual(paths.slice(6).reverse())
    expect(collectTraceOutputs(cards).map(f => f.file_path)).not.toContain('src/app.ts')
  })

  it('keeps vault documents and explicit file handoffs, even for unusual types', () => {
    const card = (content: string, tool = 'Write') => ({
      tool_name: '_filecard', content, tool, action: tool === 'Write' ? 'created' : 'surfaced',
    })
    const files = collectTraceOutputs([
      card('README.md'), card('docs/guide.md'), card('/home/me/reports/summary.md'),
      card('/home/me/memory-vault/projects/plan.md'), card('memory-vault/People/Ada.md'),
      card('Workspace/export.json', 'mcp__ciaobot__file_surface'), card('demo.py', 'file_surface'),
      card('/tmp/test.pdf', 'file_surface'), card('old.pdf', 'preview'),
    ], ['/repo'])
    expect(files.map(file => file.file_path)).toEqual([
      'demo.py', 'Workspace/export.json', 'memory-vault/People/Ada.md',
      '/home/me/memory-vault/projects/plan.md', '/home/me/reports/summary.md',
    ])
  })

  it('uses explicit deliverable links only to fill missing cards', () => {
    expect(collectTraceOutputs([
      { tool_name: '_filecard', action: 'created', content: 'Workspace/plan.pdf' },
    ], ['/src/app'], [
      './Workspace/plan.pdf', 'app/docs/shot.png', 'src/main.ts', 'docs/readme.md', 'Workspace/chart.png',
    ])).toEqual([
      { file_path: 'Workspace/plan.pdf', action: 'created' },
      { file_path: 'Workspace/chart.png', action: 'surfaced' },
    ])
  })

  it('moves a repeat to the front without merging distinct same-name files', () => {
    const paths = ['London/report.pdf', 'report.pdf', '/Paris/report.pdf', './London//report.pdf']
    expect(collectTraceOutputs(paths.map(content => ({ tool_name: '_filecard', content })))
      .map(f => f.file_path)).toEqual(paths.slice(1).reverse())
  })
})

describe('shortDirname', () => {
  it('keeps the last two folders', () => {
    expect(shortDirname('work/memory-vault/projects/active/q4/plan.md')).toBe('…/active/q4')
    expect(shortDirname('docs/plan.md')).toBe('docs')
    expect(shortDirname('plan.md')).toBe('')
  })
})


describe('liveToolStep (#1618)', () => {
  const perm = permissionActivityLine('shell', 'Approve use of shell?')
  const lines = ['\u{1F527} shell ls', perm]
  const ids = ['c1', undefined]

  it('shows an open permission request as the step', () => {
    expect(liveToolStep(lines, ids, new Set([perm]), new Set()).label).toBe('Permission: shell - Approve use of shell?')
  })

  it('after an answer, names the call that asked', () => {
    expect(liveToolStep(lines, ids, new Set(), new Set()).label).toBe('shell ls')
  })

  it('after a denial, names nothing', () => {
    expect(liveToolStep(lines, ids, new Set(), new Set(['c1'])).label).toBe('')
  })

  it('an answered permission line with nothing before it names nothing', () => {
    expect(liveToolStep([perm], [undefined], new Set(), new Set()).label).toBe('')
  })

  it('a shared line stays open while another request with the same text is pending', () => {
    // Two requests with identical text fold into one line; one answered, one still pending.
    expect(liveToolStep([perm], [undefined], new Set([perm]), new Set()).label).toBe('Permission: shell - Approve use of shell?')
  })

  it('a denial of an earlier call does not hide a running later call', () => {
    expect(liveToolStep(['\u{1F527} shell ls'], ['c1'], new Set(), new Set(['c1'])).label).toBe('shell ls')
  })

  it('recognises permission lines', () => {
    expect(isPermissionActivityLine(perm)).toBe(true)
    expect(isPermissionActivityLine('\u{1F527} shell ls')).toBe(false)
  })
})
