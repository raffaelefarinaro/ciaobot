import { describe, expect, it } from 'vitest'
import { skillProposal, skillRowSub, skillTitle, waitingSuggestionWords, type SkillProposalItem, type SkillProposalList } from './skillProposals'

const item: SkillProposalItem = {
  path: 'Workspace/Proposals/ask-dates.md', open_path: 'v/Workspace/Proposals/ask-dates.md', withheld: false,
  type: 'skill-edit', target: 'weekly-summary', title: 'Ask for the dates', summary: 's', rationale: 'r',
  proposed_change: 'c', evidence: ['chat-0123abcd', 'People/Mo.md'], created: '2026-11-26', status: 'ready', body: 'b', problems: [],
}

describe('skill proposals', () => {
  it('reads an item as the shared proposal detail does', () => {
    expect(skillProposal(item)).toEqual({
      kind: 'skill-edit', target: 'weekly-summary', title: 'Ask for the dates', summary: 's', rationale: 'r',
      proposedChange: 'c', evidence: ['chat-0123abcd', 'People/Mo.md'], status: 'ready', created: '2026-11-26', body: 'b',
    })
  })

  it('titles and describes a row from what the file carries', () => {
    expect(skillTitle(item)).toBe('Ask for the dates')
    expect(skillTitle({ ...item, title: '' })).toBe('ask-dates.md')
    expect(skillRowSub(item)).toBe('weekly-summary · from 1 chat')
    expect(skillRowSub({ ...item, evidence: [] })).toBe('weekly-summary')
    expect(skillRowSub({ ...item, withheld: true })).toBe('Holds credential-shaped text: not shown')
  })

  it('says how many suggestions are waiting, and never confirms a zero over partial files', () => {
    const list = (waiting: number, over: Partial<SkillProposalList> = {}): SkillProposalList => ({
      workspace: 'personal', found: true, items: [], counts: { waiting }, skipped: 0, truncated: false, ...over,
    })
    expect(waitingSuggestionWords(list(2))).toBe('2 skill suggestions waiting for a decision.')
    expect(waitingSuggestionWords(list(1))).toBe('1 skill suggestion waiting for a decision.')
    expect(waitingSuggestionWords(list(0))).toBe('No skill suggestions waiting.')
    expect(waitingSuggestionWords(list(0, { skipped: 1 })))
      .toBe('No waiting suggestions in the files read; 1 proposal file could not be read.')
    expect(waitingSuggestionWords(list(0, { truncated: true })))
      .toBe('No waiting suggestions in the files read; the list is truncated.')
    expect(waitingSuggestionWords(list(0, { found: false })))
      .toBe('No waiting suggestions found; the proposals folder was not read.')
    expect(waitingSuggestionWords(list(0, { skipped: 2, truncated: true })))
      .toBe('No waiting suggestions in the files read; 2 proposal files could not be read and the list is truncated.')
    expect(waitingSuggestionWords(list(2, { skipped: 1 })))
      .toBe('At least 2 skill suggestions waiting for a decision; 1 proposal file could not be read.')
    expect(waitingSuggestionWords(list(1, { truncated: true })))
      .toBe('At least 1 skill suggestion waiting for a decision; the list is truncated.')
  })
})
