import { describe, expect, it } from 'vitest'
import { formatMailDraft, validateMailDraft } from './mailDraftHandoff'
import { normalizeChatActions } from './chatActions'

const draft = { from_account: 'sender@example.test', to: ['to@example.test'], cc: [], bcc: [],
  subject: 'Hello', body: 'First\r\nSecond', attachments: ['report.txt'] }

describe('mail draft handoff', () => {
  it('copies all current fields as plain text and reminds about files', () => {
    const text = formatMailDraft({ ...draft, to: ['edited@example.test'] })
    expect(text).toContain('To: edited@example.test')
    expect(text).toContain('Cc: \nBcc: ')
    expect(text).toContain('First\nSecond')
    expect(text).toContain('[ ] report.txt')
    expect(text).toContain('Files are not copied')
  })
  it('matches byte bounds and refuses header injection and paths', () => {
    expect(validateMailDraft({ ...draft, body: 'é'.repeat(6000) })).toEqual({})
    expect(validateMailDraft({ ...draft, body: 'é'.repeat(6001) }).body).toBeTruthy()
    expect(validateMailDraft({ ...draft, subject: 'x\r\nBcc: x' }).subject).toBeTruthy()
    expect(validateMailDraft({ ...draft, attachments: ['../secret'] }).attachments).toBeTruthy()
    expect(validateMailDraft({ ...draft, to: ['a@example.test,b@example.test'] }).to).toBeTruthy()
    expect(validateMailDraft({ ...draft, to: Array.from({ length: 20 }, (_, i) => `p${i}@example.test`) })).toEqual({})
    expect(validateMailDraft({ ...draft, to: Array.from({ length: 21 }, (_, i) => `p${i}@example.test`) }).to).toBeTruthy()
    expect(validateMailDraft({ ...draft, subject: 's'.repeat(256) })).toEqual({})
    expect(validateMailDraft({ ...draft, subject: 's'.repeat(257) }).subject).toBeTruthy()
  })
  it('accepts only valid closed draft payloads on the normal action entry', () => {
    const action = { id: 'a', kind: 'mail_draft_handoff', origin: 'agent', state: 'open', params: {}, error: '', created_at: 1, revision: 'r', draft }
    expect(normalizeChatActions([action])).toHaveLength(1)
    expect(normalizeChatActions([{ ...action, draft: { ...draft, to: ['bad'] } }])).toHaveLength(0)
    expect(normalizeChatActions([{ ...action, draft: { ...draft, send: true } }])).toHaveLength(0)
  })
})
