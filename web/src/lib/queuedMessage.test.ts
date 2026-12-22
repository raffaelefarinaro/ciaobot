import { describe, expect, it } from 'vitest'
import { composeAttachmentBlock } from './chatAttachments'
import { formatChatComments, formatFileComments } from './commentContext'
import { parseQueuedMessage } from './queuedMessage'

describe('parseQueuedMessage', () => {
  it('keeps plain typed text unchanged', () => {
    expect(parseQueuedMessage('second thing that has to wait')).toEqual({
      text: 'second thing that has to wait', comments: [], attachments: [],
    })
  })

  it('separates chat and file comment blocks from the typed prompt', () => {
    const chat = formatChatComments([{
      messageRole: 'assistant', paragraphIndex: 1, selection: 'the answer is 4', comment: 'is that right?',
    }])
    const file = formatFileComments([{
      path: 'notes/plan.md', selection: 'ship on Friday', comment: 'check the date', lineStart: 12,
    }])
    const parsed = parseQueuedMessage(`${file}\n${chat}\n\nPlease compare these before replying.`)
    expect(parsed.text).toBe('Please compare these before replying.')
    expect(parsed.comments).toEqual([
      { kind: 'file', source: 'notes/plan.md (line 12)', selection: 'ship on Friday', comment: 'check the date' },
      { kind: 'chat', source: 'assistant message, paragraph 2', selection: 'the answer is 4', comment: 'is that right?' },
    ])
    expect(parsed.attachments).toEqual([])
  })

  it('treats an untitled chat comment as a chat comment', () => {
    const comment = formatChatComments([{ selection: 'keep this', comment: 'why?' }])
    expect(parseQueuedMessage(comment).comments).toEqual([
      { kind: 'chat', source: '', selection: 'keep this', comment: 'why?' },
    ])
  })

  it('splits attached files into attachment records, including in-place paths', () => {
    const block = composeAttachmentBlock([
      { ref: 'drop_' + 'a'.repeat(32), name: 'brief.pdf' },
      { ref: 'drop_' + 'b'.repeat(32), name: 'photo.png', inPlace: true, path: '/Users/me/photo.png' },
    ])
    const parsed = parseQueuedMessage(block)
    expect(parsed.text).toBe('')
    expect(parsed.attachments).toEqual([
      { name: 'brief.pdf', ref: 'drop_' + 'a'.repeat(32), path: null },
      { name: 'photo.png', ref: null, path: '/Users/me/photo.png' },
    ])
  })

  it('leaves incomplete or typed markup as visible text', () => {
    expect(parseQueuedMessage('<user-comment-reference>not a block').text).toBe('<user-comment-reference>not a block')
  })
})
