// @vitest-environment jsdom

import { describe, expect, it } from 'vitest'
import {
  appliesUnattended, approveEffect, discussSeed, foundDate, kindLabel,
  reasonParts, ruleChange, unsureChatCount, unsureHeading, unsureMore, unsureSources, vaultFile, type UnsureItem,
} from './unsureList'

function item(over: Partial<UnsureItem> = {}): UnsureItem {
  return {
    id: 'a'.repeat(16), checked: false, kind: '', qualifier: '', title: 'Mo works at Acme now?',
    text: 'Mo works at Acme now? He said so once.', reason: 'only one chat says it',
    source: 'chat-7', date: '2026-11-20', destination: '', destination_ok: false, section: '', proposal: '',
    raw: '- [ ] Mo works at Acme now? He said so once. — unsure because only one chat says it; source: chat-7; 2026-11-20',
    malformed: false, ...over,
  }
}

describe('unsureList', () => {
  it('separates a leading vault path from the headline without linking outside the vault', () => {
    const list = 'memory-vault/work/Workspace/Unsure.md'
    const question = 'Should we keep the old brief as history?'
    for (const prefix of ['projects/old/SDK Prep.md', '[SDK Prep](../projects/old/SDK%20Prep.md)']) {
      expect(unsureHeading(`${prefix}: ${question}`, list)).toEqual({
        title: question, path: 'projects/old/SDK Prep.md',
      })
    }
    expect(unsureHeading(`../Other.md: ${question}`, list)).toEqual({ title: `../Other.md: ${question}`, path: '' })
  })

  it('names every kind with a short plain tag', () => {
    expect(kindLabel('')).toBe('fact')
    expect(kindLabel('observation')).toBe('pattern')
    expect(kindLabel('drop')).toBe('trim')
    expect(kindLabel('restore')).toBe('restore')
    expect(kindLabel('repo')).toBe('repo')
    expect(kindLabel('rule')).toBe('rule')
    expect(kindLabel('category')).toBe('category')
    expect(kindLabel('projects')).toBe('project notes')
  })

  it('approves sorting project notes on the page, without a line to write', () => {
    const question = item({ kind: 'projects' })
    expect(appliesUnattended(question)).toBe(true)
    expect(approveEffect(question)).toMatchObject({ chat: false, blocked: false, line: '', where: '' })
    expect(appliesUnattended(item({ kind: 'projects', malformed: true }))).toBe(false)
  })

  it('leaves categories, repository facts, rule flips and malformed lines to a chat', () => {
    for (const kind of ['', 'observation', 'drop', 'restore'] as const) {
      expect(appliesUnattended(item({ kind, proposal: 'A line', destination: 'profile', destination_ok: true, qualifier: 'memory' }))).toBe(true)
    }
    for (const kind of ['category', 'repo', 'rule'] as const) {
      expect(appliesUnattended(item({ kind }))).toBe(false)
    }
    expect(appliesUnattended(item({ malformed: true }))).toBe(false)
  })

  it('seeds a chat with the full line, without its tick box, and its source', () => {
    const seed = discussSeed(item(), 'memory-vault/work/Workspace/Unsure.md')
    expect(seed).toContain('`memory-vault/work/Workspace/Unsure.md`')
    expect(seed).toContain('> Mo works at Acme now? He said so once. — unsure because only one chat says it; source: chat-7; 2026-11-20')
    expect(seed).not.toContain('[ ]')
    expect(seed).toContain('It came from chat-7.')
  })

  it('reads where an item came from: chat ids, vault notes and plain words, and an observation\'s chats', () => {
    expect(unsureSources(item({ source: 'chat-30605c3a and chat-7e11530b' }))).toEqual([
      { kind: 'chat', id: 'chat-30605c3a' }, { kind: 'chat', id: 'chat-7e11530b' },
    ])
    expect(unsureSources(item({ source: 'People/Sam Rivera.md, care run' }))).toEqual([
      { kind: 'note', path: 'People/Sam Rivera.md' }, { kind: 'text', label: 'care run' },
    ])
    // A path that climbs out or is absolute is only words.
    expect(unsureSources(item({ source: '../secret.md' }))).toEqual([{ kind: 'text', label: '../secret.md' }])
    const seen = item({
      kind: 'observation', source: 'chat-5e6f7a8b',
      text: 'You prefer short updates. — seen in: chat-1a2b3c4d, chat-5e6f7a8b',
    })
    expect(unsureSources(seen).map(s => (s as { id: string }).id)).toEqual(['chat-5e6f7a8b', 'chat-1a2b3c4d'])
    expect(unsureChatCount(seen)).toBe(2)
  })

  it('keeps the words after the first sentence without what the pane shows elsewhere', () => {
    expect(unsureMore(item())).toBe('He said so once.')
    expect(unsureMore(item({ text: 'Mo works at Acme now? He said. "Mo works at Acme."', proposal: 'Mo works at Acme.' }))).toBe('He said.')
    expect(unsureMore(item({ kind: 'observation', title: 'You prefer short updates.', text: 'You prefer short updates. — seen in: chat-1a2b3c4d' }))).toBe('')
    const rule = item({ kind: 'rule', title: 'Re-check every 45 days?', text: 'Re-check every 45 days? 30 -> 45' })
    expect(unsureMore(rule)).toBe('')
    expect(ruleChange(rule)).toEqual({ from: '30', to: '45' })
    expect(ruleChange(item())).toBeNull()
  })

  it('turns a Markdown link in the reason into its text and the vault note it points at', () => {
    const list = 'memory-vault/work/Workspace/Unsure.md'
    expect(reasonParts('the [Northwind note](../projects/Northwind.md#audio) disagrees', list)).toEqual([
      { text: 'the ' }, { text: 'Northwind note', path: 'memory-vault/work/projects/Northwind.md' }, { text: ' disagrees' },
    ])
    // A link out of the vault, to the web or to something not Markdown keeps only its words.
    expect(reasonParts('[x](../../../etc/passwd.md)', list)).toEqual([{ text: 'x' }])
    expect(reasonParts('[x](https://example.com/a.md)', list)).toEqual([{ text: 'x' }])
    expect(reasonParts('plain', list)).toEqual([{ text: 'plain' }])
    expect(vaultFile(list, 'People/Mo.md')).toBe('memory-vault/work/People/Mo.md')
    expect(vaultFile(list, '../Mo.md')).toBe('')
    expect(vaultFile(list, '/etc/Mo.md')).toBe('')
  })

  it('writes the found date short, with the year only when it is not this one', () => {
    const now = new Date(2026, 10, 28)
    expect(foundDate('2026-11-27', now)).toBe('Nov 27')
    expect(foundDate('2025-01-03', now)).toBe('Jan 3, 2025')
    expect(foundDate('soon', now)).toBe('')
  })

  it('says what approving does from the line itself, and never invents a line or a destination', () => {
    const plain = approveEffect(item())
    expect(plain).toMatchObject({ chat: true, line: '', where: '' })
    expect(plain.how).toContain('does not specify a complete change')
    const full = approveEffect(item({ proposal: 'Mo works at Acme.', destination: 'People/Mo.md', destination_ok: true }))
    expect(full).toMatchObject({ chat: false, line: 'Mo works at Acme.', lineRole: 'write', where: 'People/Mo.md', whereIsNote: true })
    expect(full.how).toBe('The next Workspace care run writes it there and takes the line off this list.')
    expect(approveEffect(item({ proposal: 'x', destination: 'profile', destination_ok: true }))).toMatchObject({ where: 'profile', whereIsNote: false, blocked: false })
    // A destination the engine refused is shown as blocked and never as a note to open.
    for (const destination of ['../../.ssh/authorized_keys', 'Workspace/Care-Report.md', 'automations/x/PROMPT.md']) {
      const refused = approveEffect(item({ destination, destination_ok: false, proposal: 'x' }))
      expect(refused).toMatchObject({ blocked: true, whereIsNote: false, where: destination })
      expect(approveEffect(item({ kind: 'observation', destination, destination_ok: false })).blocked).toBe(true)
    }
    const drop = approveEffect(item({ kind: 'drop', qualifier: 'memory', proposal: 'Rotate on Fridays' }))
    expect(drop).toMatchObject({ lineRole: 'remove', where: 'memory', line: 'Rotate on Fridays' })
    expect(drop.how).toContain('Workspace/Memory-Consolidations.md')
    expect(approveEffect(item({ kind: 'restore', qualifier: 'profile', proposal: 'x' })).lineRole).toBe('restore')
    expect(approveEffect(item({ kind: 'observation' })).chat).toBe(true)
    for (const kind of ['category', 'repo', 'rule'] as const) expect(approveEffect(item({ kind })).chat).toBe(true)
    expect(approveEffect(item({ malformed: true })).chat).toBe(true)
  })
})
