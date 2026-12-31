// The annotations slice is a plain factory, so this file exercises it with a
// bare ref for the active chat: no Pinia, no router, no component mount.
import { beforeEach, describe, expect, test, vi } from 'vitest'
import { ref } from 'vue'
import { createChatAnnotations, type ChatPinMutator, ChatPinConflict } from './chatAnnotations'
import type { ChatPinState } from '../lib/types'
import { composeAttachmentBlock, type AttachedFile } from '../lib/chatAttachments'

const FILE_REF = `drop_${'a'.repeat(32)}`
const STAGED: AttachedFile[] = [{ ref: FILE_REF, name: 'brief.pdf' }]

let stored: Record<string, string> = {}

beforeEach(() => {
  stored = {}
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => stored[k] ?? null,
    setItem: (k: string, v: string) => { stored[k] = v },
    removeItem: (k: string) => { delete stored[k] },
    clear: () => { stored = {} },
  })
})

function make(
  chatId: string | null = 'c1',
  opts: { chats?: string[]; mutate?: ChatPinMutator } = {},
) {
  const activeChatId = ref<string | null>(chatId)
  const chats = new Set(opts.chats ?? [])
  const mutate = opts.mutate ?? (vi.fn(async (_id: string, path: string, _rev: number) => ({
    path, dismissed_paths: [], revision: 1,
  })) as unknown as ChatPinMutator)
  const notifyPinError = vi.fn()
  const a = createChatAnnotations({
    activeChatId,
    ownerOf: (id) => (chats.has(id) ? 'chat' : 'project'),
    mutateChatPin: mutate,
    notifyPinError,
  })
  return { activeChatId, a, chats, mutate, notifyPinError }
}

function pinState(over: Partial<ChatPinState> = {}): ChatPinState {
  return { path: '', dismissed_paths: [], revision: 0, ...over }
}

test('pinFile reports failure without discarding the acknowledged pin', async () => {
  const { a } = make('c1', {
    chats: ['c1'], mutate: async () => { throw new Error('not found') },
  })
  a.applyChatPinState('c1', pinState({ path: '/old.md', revision: 2 }))
  expect(await a.pinFile('c1', '/missing.md')).toBe(false)
  expect(a.pinnedFileFor('c1')).toBe('/old.md')
})

describe('pending images', () => {
  test('adds, persists and removes by index', () => {
    const { a } = make()
    a.addPendingImageRefs('c1', ['one.png', 'two.png'])
    expect(a.pendingImages.value).toEqual(['one.png', 'two.png'])
    expect(JSON.parse(stored['ciao-pending-images'])).toEqual({ c1: ['one.png', 'two.png'] })
    a.removePendingImage('c1', 0)
    expect(a.pendingImages.value).toEqual(['two.png'])
    a.clearPendingImages()
    expect(a.pendingImages.value).toEqual([])
    expect(stored['ciao-pending-images']).toBe('{}')
  })

  test('an empty add is a no-op', () => {
    const { a } = make()
    a.addPendingImageRefs('c1', [])
    expect(stored['ciao-pending-images']).toBeUndefined()
  })

  test('buckets are per chat and follow the active chat', () => {
    const { activeChatId, a } = make()
    a.addPendingImageRefs('c1', ['a.png'])
    a.addPendingImageRefs('c2', ['b.png'])
    expect(a.pendingImages.value).toEqual(['a.png'])
    activeChatId.value = 'c2'
    expect(a.pendingImages.value).toEqual(['b.png'])
  })

  test('with no active chat there is nothing staged', () => {
    const { a } = make(null)
    expect(a.pendingImages.value).toEqual([])
    a.removePendingImage('', 0)
    a.clearPendingImages()
    expect(stored['ciao-pending-images']).toBeUndefined()
  })
})

describe('pending files', () => {
  test('adds, persists and removes by index', () => {
    const { a } = make()
    a.addPendingFiles('c1', STAGED)
    a.addPendingFiles('c1', [{ ref: `drop_${'b'.repeat(32)}`, name: 'notes.md' }])
    expect(JSON.parse(stored['ciao-pending-files'])).toEqual({
      c1: [STAGED[0], { ref: `drop_${'b'.repeat(32)}`, name: 'notes.md' }],
    })
    a.removePendingFile('c1', 0)
    expect(a.pendingFilesFor('c1')).toHaveLength(1)
    expect(a.pendingFilesFor('c1')[0].name).toBe('notes.md')
  })
})

describe('file comments', () => {
  test('a pending comment is also stored durably per file', () => {
    const { a } = make()
    const id = a.addPendingComment({ path: 'notes.md', selection: 'sel', comment: 'why?' })
    expect(a.pendingComments.value.map(c => c.id)).toEqual([id])
    expect(a.fileCommentsFor('notes.md').map(c => c.id)).toEqual([id])
    expect(a.fileCommentsFor('notes.md')[0].createdAt).toBeTruthy()
    expect(JSON.parse(stored['ciao-file-comments'])['notes.md']).toHaveLength(1)
  })

  test('line range defaults to the start line and anchors default to null', () => {
    const { a } = make()
    a.addPendingComment({ path: 'a.md', selection: 's', comment: 'c', lineStart: 4 })
    const entry = a.pendingComments.value[0]
    expect(entry.lineStart).toBe(4)
    expect(entry.lineEnd).toBe(4)
    expect(entry.artifactSelector).toBeNull()
    expect(entry.artifactWholeElement).toBe(false)
  })

  test('removing drops it from both the durable store and the pending queue', () => {
    const { a } = make()
    const id = a.addPendingComment({ path: 'a.md', selection: 's', comment: 'c' })
    a.removeFileComment('a.md', id)
    expect(a.fileCommentsFor('a.md')).toEqual([])
    expect(a.pendingComments.value).toEqual([])
    expect(JSON.parse(stored['ciao-file-comments'])).toEqual({})
  })

  test('editing updates both copies', () => {
    const { a } = make()
    const id = a.addPendingComment({ path: 'a.md', selection: 's', comment: 'first' })
    a.updateFileComment('a.md', id, 'second', [])
    expect(a.fileCommentsFor('a.md')[0].comment).toBe('second')
    expect(a.pendingComments.value[0].comment).toBe('second')
  })

  test('images sync from the durable copy to the pending one', () => {
    const { a, activeChatId } = make()
    const id = a.addPendingComment({ path: 'a.md', selection: 's', comment: 'c', images: ['img1'] })
    activeChatId.value = 'c2'
    a.updateFileComment('a.md', id, 'c', ['img2', 'img1'])
    expect(a.pendingCommentsFor('c1')[0].images).toEqual(['img2', 'img1'])
    expect(a.pendingComments.value).toEqual([])
    expect(a.fileCommentsFor('a.md')[0].images).toEqual(['img2', 'img1'])
    a.updateFileComment('a.md', id, 'c', [])
    expect(a.fileCommentsFor('a.md')[0].images).toBeUndefined()
    expect(a.pendingCommentsFor('c1')[0].images).toBeUndefined()
  })

  test('unknown paths and ids are ignored', () => {
    const { a } = make()
    a.updateFileComment('nope.md', 'x', 'c', ['i'])
    a.removeFileComment('nope.md', 'x')
    expect(a.pendingComments.value).toEqual([])
  })
})

describe('chat comments', () => {
  test('add, edit, image add/remove and clear', () => {
    const { a } = make()
    const id = a.addPendingChatComment('c1', { selection: 'quoted', comment: 'note' })
    expect(a.pendingChatComments.value).toHaveLength(1)
    a.updatePendingChatComment(id, 'edited', ['i1'])
    expect(a.pendingChatComments.value[0].comment).toBe('edited')
    expect(a.pendingChatComments.value[0].images).toEqual(['i1'])
    a.updatePendingChatComment(id, 'edited', [])
    expect(a.pendingChatComments.value[0].images).toBeUndefined()
    a.removePendingChatComment(id)
    expect(a.pendingChatComments.value).toEqual([])
  })

  test('edits a staged chat comment in a chat that is not active', () => {
    const { a } = make('c1')
    const id = a.addPendingChatComment('c2', { selection: 's', comment: 'c' })
    a.updatePendingChatComment(id, 'edited', ['i.png'])
    expect(a.pendingChatCommentsFor('c2')[0]).toMatchObject({ comment: 'edited', images: ['i.png'] })
    expect(a.pendingChatCommentsFor('c1')).toEqual([])
    a.removePendingChatComment(id)
    expect(a.pendingChatCommentsFor('c2')).toEqual([])
  })

  test('removes a staged image from the chat it names', () => {
    const { a } = make('c1')
    a.addPendingImageRefs('c2', ['x', 'y'])
    a.removePendingImage('c2', 0)
    expect(a.pendingImagesFor('c2')).toEqual(['y'])
    expect(a.pendingImagesFor('c1')).toEqual([])
  })

  test('nothing is staged when no chat is active', () => {
    const { a } = make(null)
    a.addPendingChatComment('', { selection: 's', comment: 'c' })
    expect(a.pendingChatComments.value).toEqual([])
  })
})

describe('pinned files (project-local)', () => {
  test('pin, read back and persist', async () => {
    const { a } = make()
    await a.pinFile('p1', 'docs/a.md')
    expect(a.pinnedFileFor('p1')).toBe('docs/a.md')
    expect(JSON.parse(stored['ciao-pinned-files'])).toEqual({ p1: 'docs/a.md' })
  })

  test('closing a pin records the dismissal for that path only', async () => {
    const { a } = make()
    await a.pinFile('p1', 'docs/a.md')
    await a.unpinFile('p1')
    expect(a.pinnedFileFor('p1')).toBeUndefined()
    expect(a.isAutoPinDismissed('p1', 'docs/a.md')).toBe(true)
    expect(a.isAutoPinDismissed('p1', 'docs/b.md')).toBe(false)
  })

  test('re-pinning the same path clears its dismissal', async () => {
    const { a } = make()
    await a.pinFile('p1', 'docs/a.md')
    await a.unpinFile('p1')
    await a.pinFile('p1', 'docs/a.md')
    expect(a.isAutoPinDismissed('p1', 'docs/a.md')).toBe(false)
    expect(JSON.parse(stored['ciao-dismissed-auto-pins'])).toEqual({})
  })

  test('unpinning nothing records nothing', async () => {
    const { a } = make()
    await a.unpinFile('p1')
    expect(stored['ciao-dismissed-auto-pins']).toBeUndefined()
  })
})

describe('pinned files (server-owned chats)', () => {
  test('server pin state is applied without a write', () => {
    const { a, mutate } = make('c1', { chats: ['c1'] })
    a.applyChatPinState('c1', pinState({ path: 'docs/a.md', revision: 1 }), { source: 'event' })
    expect(a.pinnedFileFor('c1')).toBe('docs/a.md')
    expect(mutate).not.toHaveBeenCalled()
  })

  test('stale revisions cannot overwrite newer pins', () => {
    const { a } = make('c1', { chats: ['c1'] })
    a.applyChatPinState('c1', pinState({ path: 'docs/new.md', revision: 5 }), { source: 'event' })
    a.applyChatPinState('c1', pinState({ path: 'docs/old.md', revision: 3 }), { source: 'chat-payload' })
    expect(a.pinnedFileFor('c1')).toBe('docs/new.md')
  })

  test('chat storage leftovers are not uploaded', () => {
    // An older build wrote a chat id into the browser-local pin key.
    stored['ciao-pinned-files'] = JSON.stringify({ c1: 'x.md' })
    const { a, mutate } = make('c1', { chats: ['c1'] })
    a.restoreFromStorage()
    // The leftover is never read as chat state…
    expect(a.pinnedFileFor('c1')).toBeUndefined()
    // …and once the chat rows are known it is pruned, not uploaded.
    a.pruneChatPins(['c1'])
    expect(JSON.parse(stored['ciao-pinned-files'])).toEqual({})
    expect(mutate).not.toHaveBeenCalled()
  })

  test('project pins survive chat hydration', async () => {
    const { a } = make('c1', { chats: ['c1'] })
    await a.pinFile('p1', 'docs/project.md')
    a.applyChatPinState('c1', pinState({ path: 'docs/chat.md', revision: 1 }), { source: 'event' })
    expect(a.pinnedFileFor('p1')).toBe('docs/project.md')
    expect(a.pinnedFileFor('c1')).toBe('docs/chat.md')
  })

  test('unpin conflict adopts server truth without retry', async () => {
    const mutate = vi.fn(async () => {
      throw new ChatPinConflict(pinState({ path: 'docs/other.md', dismissed_paths: ['docs/a.md'], revision: 7 }))
    }) as unknown as ChatPinMutator
    const { a, notifyPinError } = make('c1', { chats: ['c1'], mutate })
    a.applyChatPinState('c1', pinState({ path: 'docs/a.md', revision: 4 }), { source: 'event' })
    await a.unpinFile('c1')
    expect(mutate).toHaveBeenCalledTimes(1)
    expect(a.pinnedFileFor('c1')).toBe('docs/other.md')
    // The conflict is surfaced, not silently adopted.
    expect(notifyPinError).toHaveBeenCalledWith('c1', 'Pinned file was changed on another device')
  })

  test('failed pin preserves acknowledged state', async () => {
    const mutate = vi.fn(async () => { throw new Error('offline') }) as unknown as ChatPinMutator
    const { a, notifyPinError } = make('c1', { chats: ['c1'], mutate })
    a.applyChatPinState('c1', pinState({ path: 'docs/a.md', revision: 4 }), { source: 'event' })
    await a.pinFile('c1', 'docs/b.md')
    expect(mutate).toHaveBeenCalledTimes(1)
    expect(a.pinnedFileFor('c1')).toBe('docs/a.md')
    expect(notifyPinError).toHaveBeenCalledWith('c1', 'offline')
  })

  test('pin write captures its chat before selection changes', async () => {
    let release!: (s: ChatPinState) => void
    const mutate = vi.fn(() => new Promise<ChatPinState>(r => { release = r })) as unknown as ChatPinMutator
    const { activeChatId, a } = make('c1', { chats: ['c1'], mutate })
    const pending = a.pinFile('c1', 'docs/a.md')
    // Selection moves while the PATCH is in flight.
    activeChatId.value = 'c2'
    release(pinState({ path: 'docs/a.md', revision: 1 }))
    await pending
    expect(mutate).toHaveBeenCalledWith('c1', 'docs/a.md', 0)
    expect(a.pinnedFileFor('c1')).toBe('docs/a.md')
  })
})

describe('restoreFromStorage', () => {
  test('reads every key back', () => {
    stored['ciao-file-comments'] = JSON.stringify({ 'a.md': [{ id: '1', path: 'a.md', selection: 's', comment: 'c', createdAt: 'T' }] })
    stored['ciao-pinned-files'] = JSON.stringify({ c1: 'a.md' })
    stored['ciao-dismissed-auto-pins'] = JSON.stringify({ c1: ['b.md'] })
    stored['ciao-pending-images'] = JSON.stringify({ c1: ['i.png'] })
    stored['ciao-pending-comments'] = JSON.stringify({ c1: [{ id: '1', path: 'a.md', selection: 's', comment: 'c' }] })
    stored['ciao-pending-chat-comments'] = JSON.stringify({ c1: [{ id: '2', selection: 's', comment: 'c' }] })
    const { a } = make()
    a.restoreFromStorage()
    expect(a.fileCommentsFor('a.md')).toHaveLength(1)
    expect(a.pinnedFileFor('c1')).toBe('a.md')
    expect(a.isAutoPinDismissed('c1', 'b.md')).toBe(true)
    expect(a.pendingImages.value).toEqual(['i.png'])
    expect(a.pendingComments.value).toHaveLength(1)
    expect(a.pendingChatComments.value).toHaveLength(1)
  })

  test('restores ciao-pending-files', () => {
    stored['ciao-pending-files'] = JSON.stringify({ c1: STAGED })
    const { a } = make()
    a.restoreFromStorage()
    expect(a.pendingFilesFor('c1')).toEqual(STAGED)
  })

  test('a legacy chat-wide dismissal map is dropped rather than translated', () => {
    stored['ciao-dismissed-auto-pins'] = JSON.stringify({ c1: true, c2: ['x.md'] })
    const { a } = make()
    a.restoreFromStorage()
    expect(a.isAutoPinDismissed('c1', 'anything')).toBe(false)
    expect(a.isAutoPinDismissed('c2', 'x.md')).toBe(true)
  })

  test('a legacy flat pending array folds onto the active chat', () => {
    stored['ciao-pending-images'] = JSON.stringify(['legacy.png'])
    const { a } = make()
    a.restoreFromStorage()
    expect(a.pendingImages.value).toEqual(['legacy.png'])
  })

  test('throws on malformed JSON so the caller can abort the rest of its restore', () => {
    stored['ciao-file-comments'] = '{not json'
    const { a } = make()
    expect(() => a.restoreFromStorage()).toThrow()
  })
})

describe('prepare and consume', () => {
  test.each([
    ['    /release', '    /release'],
    ['\t/release', '\t/release'],
    ['\n    /release\n\n/review', '    /release\n\n/review'],
    ['  /release  ', '/release'],
    [' \t  ', ''],
  ])('preserves Markdown code indentation when preparing %j', (input, expected) => {
    expect(make().a.prepareMessage('c1', input).composed).toBe(expected)
  })

  test('reference blocks lead, the typed prompt follows', () => {
    const { a } = make()
    a.addPendingComment({ path: 'a.md', selection: 'quoted', comment: 'why?' })
    a.addPendingChatComment('c1', { selection: 'said', comment: 'expand' })
    const prepared = a.prepareMessage('c1', '  do it  ')
    expect(prepared.composed.endsWith('do it')).toBe(true)
    expect(prepared.composed.indexOf('quoted')).toBeLessThan(prepared.composed.indexOf('do it'))
    expect(prepared.fileComments).toHaveLength(1)
    expect(prepared.chatComments).toHaveLength(1)
  })

  test('staged files follow the typed prompt as an attachment block', () => {
    const { a } = make()
    a.addPendingFiles('c1', STAGED)
    expect(a.prepareMessage('c1', 'go').composed).toBe('go\n\n' + composeAttachmentBlock(STAGED))
  })

  test('consuming clears staged files', () => {
    const { a } = make()
    a.addPendingFiles('c1', STAGED)
    a.consumePreparedAttachments('c1', a.prepareMessage('c1', 'go'))
    expect(a.pendingFilesFor('c1')).toEqual([])
  })

  test('with nothing staged the composed text is just the prompt', () => {
    const { a } = make()
    expect(a.prepareMessage('c1', 'hello')).toEqual({
      composed: 'hello', imageRefs: undefined, fileComments: [], chatComments: [],
    })
  })

  test('image refs are the union of staged images and comment images', () => {
    const { a } = make()
    a.addPendingImageRefs('c1', ['shot.png'])
    a.addPendingComment({ path: 'a.md', selection: 's', comment: 'c', images: ['shot.png'] })
    a.addPendingChatComment('c1', { selection: 's', comment: 'c', images: ['other.png'] })
    expect(a.prepareMessage('c1', 'go').imageRefs?.sort()).toEqual(['other.png', 'shot.png'])
  })

  test('maps edited filenames to the sent refs after legacy images without staging loose copies', () => {
    const { a } = make()
    a.addPendingImageRefs('c1', ['loose'])
    const file = a.addPendingComment({
      path: 'a.html', artifactSelector: '#title', selection: 'title',
      comment: '[image: shot.png]', images: ['legacy', 'old'],
    })
    a.updateFileComment('a.html', file, '[image: shot (2).png] before [image: shot.png] literal [image: fake.png]',
      ['legacy', 'new', 'old'], ['', 'shot (2).png', 'shot.png'])
    const chat = a.addPendingChatComment('c1', { selection: 'reply', comment: 'note' })
    a.updatePendingChatComment(chat, 'see [image: screen.png] literal [image: fake.png]', ['chat-ref'], ['screen.png'])
    expect(a.pendingImagesFor('c1')).toEqual(['loose'])
    const restored = make().a
    restored.restoreFromStorage()
    expect(restored.fileCommentsFor('a.html')[0]?.imageNames).toEqual(['', 'shot (2).png', 'shot.png'])
    const message = restored.prepareMessage('c1', '')
    expect(message.imageRefs).toEqual(['loose', 'legacy', 'new', 'old', 'chat-ref'])
    expect(message.composed).toContain('Attachment [Image 2]: legacy')
    expect(message.composed).toContain('Attachment [Image 3] (shot (2).png): new')
    expect(message.composed).toContain('Attachment [Image 4] (shot.png): old')
    expect(message.composed).toContain('Attachment [Image 5] (screen.png): chat-ref')
    restored.consumePreparedAttachments('c1', message)
    expect(restored.prepareMessage('c1', '').imageRefs).toBeUndefined()
  })

  test('consuming clears the buckets and the sent durable comments', () => {
    const { a } = make()
    a.addPendingImageRefs('c1', ['shot.png'])
    a.addPendingComment({ path: 'a.md', selection: 's', comment: 'c' })
    a.addPendingChatComment('c1', { selection: 's', comment: 'c' })
    const prepared = a.prepareMessage('c1', 'go')
    a.consumePreparedAttachments('c1', prepared)
    expect(a.pendingImages.value).toEqual([])
    expect(a.pendingComments.value).toEqual([])
    expect(a.pendingChatComments.value).toEqual([])
    expect(a.fileCommentsFor('a.md')).toEqual([])
  })

  test('an unsent comment on the same file survives the send of another', () => {
    const { a } = make()
    a.addPendingComment({ path: 'a.md', selection: 's1', comment: 'c1' })
    const prepared = a.prepareMessage('c1', 'go')
    const kept = a.addPendingComment({ path: 'a.md', selection: 's2', comment: 'c2' })
    a.consumePreparedAttachments('c1', prepared)
    expect(a.fileCommentsFor('a.md').map(c => c.id)).toEqual([kept])
  })
})

describe('hasStagedAttachments', () => {
  test('true for any of the three buckets, false when all are empty', () => {
    const { a } = make()
    expect(a.hasStagedAttachments('c1')).toBe(false)
    a.addPendingImageRefs('c1', ['i.png'])
    expect(a.hasStagedAttachments('c1')).toBe(true)
    a.clearPendingImages()
    expect(a.hasStagedAttachments('c1')).toBe(false)
    a.addPendingComment({ path: 'a.md', selection: 's', comment: 'c' })
    expect(a.hasStagedAttachments('c1')).toBe(true)
    a.clearPendingComments()
    a.addPendingChatComment('c1', { selection: 's', comment: 'c' })
    expect(a.hasStagedAttachments('c1')).toBe(true)
    a.clearPendingChatComments()
    expect(a.hasStagedAttachments('c1')).toBe(false)
  })

  test('true for staged files', () => {
    const { a } = make()
    a.addPendingFiles('c1', STAGED)
    expect(a.hasStagedAttachments('c1')).toBe(true)
  })

  test("another chat's staged material does not count", () => {
    const { a } = make()
    a.addPendingImageRefs('c2', ['i.png'])
    expect(a.hasStagedAttachments('c1')).toBe(false)
    expect(a.hasStagedAttachments('c2')).toBe(true)
  })
})
