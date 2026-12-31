// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { readChatDraft, writeChatDraft } from './chatDrafts'
import { startFileDiscussion } from './fileDiscussion'

const apiGet = vi.hoisted(() => vi.fn())
vi.mock('./api', () => ({ api: { get: apiGet } }))

type StoreArg = Parameters<typeof startFileDiscussion>[0]

/** The slice of the project store the helper actually touches. */
interface FakeProject { project_id: string; name: string; workspace: string; is_auto: boolean }

function makeStore(overrides: Record<string, unknown> = {}) {
  const store = {
    activeWorkspace: 'personal',
    activeChatId: 'chat-before' as string | null,
    chats: [{ chat_id: 'chat-before' }],
    messages: {},
    projects: [
      { project_id: 'p-personal', name: 'General', workspace: 'personal', is_auto: true },
      { project_id: 'p-work', name: 'General', workspace: 'work', is_auto: true },
    ] as FakeProject[],
    fileComments: {} as Record<string, unknown[]>,
    // Mirrors the store's own helper, which the real one resolves through.
    generalProject: (ws: string): FakeProject | null =>
      (store.projects as FakeProject[]).find(
        p => p.workspace === ws && p.is_auto && p.name === 'General',
      ) ?? null,
    switchWorkspace: vi.fn(),
    switchChat: vi.fn(),
    sendMessage: vi.fn(() => true),
    createChat: vi.fn(async () => ({ chat_id: 'c1' })),
    pinFile: vi.fn(async () => true),
    pushErrorToast: vi.fn(),
    ...overrides,
  }
  // The real `switchWorkspace` clears the active chat; `switchChat` puts both
  // the chat and its workspace back. The fakes have to model that, or a
  // restore that only fixes the workspace would still pass.
  store.switchWorkspace.mockImplementation(async (ws: string) => {
    store.activeWorkspace = ws
    store.activeChatId = null
  })
  store.switchChat.mockImplementation(async (chatId: string) => {
    store.activeWorkspace = 'personal'
    store.activeChatId = chatId
  })
  return store
}

/** The fake stands in for the real store, which needs a mounted app. */
function asStore(store: ReturnType<typeof makeStore>): StoreArg {
  return store as unknown as StoreArg
}

describe('startFileDiscussion', () => {
  beforeEach(() => {
    localStorage.clear()
    apiGet.mockReset()
    // The engine's answer: the viewer path anchored at the install root.
    apiGet.mockImplementation(async (url: string) => ({
      path: `/install/${decodeURIComponent(url.split('path=')[1])}`,
    }))
  })

  it('pins the absolute identity of a subfolder-vault path, not the viewer path', async () => {
    const store = makeStore()
    const viewerPath = 'work/memory-vault/Workspace/Care-Report.md'
    await startFileDiscussion(asStore(store), { path: viewerPath, seed: 'hello' })

    expect(apiGet).toHaveBeenCalledWith(`/api/workspace-file-path?path=${encodeURIComponent(viewerPath)}`)
    expect(store.pinFile).toHaveBeenCalledWith('c1', `/install/${viewerPath}`)
  })

  it('sends just the care question, without drafting or sending staged comments', async () => {
    const store = makeStore({ fileComments: { 'note.md': [{ text: 'private' }] } })
    await startFileDiscussion(asStore(store), { path: 'note.md', seed: 'recommend?', careKey: 'k' })
    expect(store.createChat).toHaveBeenCalledWith('p-personal', 'Discuss note.md', undefined, undefined,
      { careKey: 'k', deferOpen: true, shouldOpen: undefined })
    expect(store.pinFile).toHaveBeenCalledWith('c1', '/install/note.md')
    expect(store.activeChatId).toBe('c1')
    expect(readChatDraft('c1')).toBe('')
    expect(store.sendMessage).toHaveBeenCalledExactlyOnceWith('c1', 'recommend?', {
      composed: 'recommend?', fileComments: [], chatComments: [],
    })
  })

  it('does not send or repin when another tab won the care discussion', async () => {
    const store = makeStore({ createChat: vi.fn().mockRejectedValue(new Error('Already open')) })
    await startFileDiscussion(asStore(store), { path: 'note.md', seed: 'recommend?', careKey: 'k' })
    expect(store.activeChatId).toBe('chat-before')
    expect(readChatDraft('c1')).toBe('')
    expect(store.pinFile).not.toHaveBeenCalled()
    expect(store.sendMessage).not.toHaveBeenCalled()
  })

  it('does not send if the chat switch was declined', async () => {
    const store = makeStore()
    store.switchChat.mockResolvedValueOnce(undefined)
    await startFileDiscussion(asStore(store), { path: 'note.md', seed: 'recommend?', careKey: 'k' })
    expect(store.sendMessage).not.toHaveBeenCalled()
    expect(readChatDraft('c1')).toBe('recommend?')
  })

  it.each(['pin', 'navigation', 'send'])('keeps an editable care question after %s failure', async failure => {
    const store = makeStore()
    if (failure === 'pin') store.pinFile.mockResolvedValueOnce(false)
    if (failure === 'navigation') store.switchChat.mockRejectedValueOnce(new Error('refused'))
    if (failure === 'send') store.sendMessage.mockReturnValueOnce(false)
    await startFileDiscussion(asStore(store), { path: 'note.md', seed: 'recommend?', careKey: 'k' })
    expect(store.sendMessage).toHaveBeenCalledTimes(failure === 'send' ? 1 : 0)
    expect(readChatDraft('c1')).toBe('recommend?')
  })

  it('keeps a draft someone else wrote before navigation failed', async () => {
    const store = makeStore()
    store.switchChat.mockImplementationOnce(async () => { writeChatDraft('c1', 'my question') })
    await startFileDiscussion(asStore(store), { path: 'note.md', seed: 'recommend?', careKey: 'k' })
    expect(readChatDraft('c1')).toBe('my question')
  })

  it('sends the proposal alone only after the guarded route commits', async () => {
    const store = makeStore({ fileComments: { 'note.md': [{ text: 'private' }] } })
    const navigate = vi.fn(async () => {
      expect(store.pinFile).toHaveBeenCalledOnce()
      expect(store.sendMessage).not.toHaveBeenCalled()
      store.activeChatId = 'c1'
      return true
    })
    await startFileDiscussion(asStore(store), { path: 'note.md', seed: 'approve', sendNow: navigate })
    expect(navigate).toHaveBeenCalledWith('c1')
    expect(store.sendMessage).toHaveBeenCalledExactlyOnceWith('c1', 'approve', {
      composed: 'approve', fileComments: [], chatComments: [],
    })
    expect(readChatDraft('c1')).toBe('')
  })

  it('keeps a proposal unsent if the route refuses navigation', async () => {
    const store = makeStore()
    await startFileDiscussion(asStore(store), { path: 'note.md', seed: 'approve', sendNow: async () => false })
    expect(store.sendMessage).not.toHaveBeenCalled()
    expect(readChatDraft('c1')).toBe('approve')
  })

  it('sends a new finding once without seeding the composer', async () => {
    const store = makeStore()
    await startFileDiscussion(asStore(store), { path: 'Unsure.md', seed: 'settle', unsureItemId: 'finding', sendNow: true })
    expect(store.sendMessage).toHaveBeenCalledOnce()
    expect(readChatDraft('c1')).toBe('')
  })

  it('opens an already linked discussion without replacing its pin or resending', async () => {
    const store = makeStore({ createChat: vi.fn().mockResolvedValue({ chat_id: 'existing', discussion_reused: true }) })
    const stillCurrent = () => true
    await startFileDiscussion(asStore(store), { path: 'work/Unsure.md', seed: 'draft', unsureItemId: 'finding', stillCurrent, sendNow: true })
    expect(store.sendMessage).not.toHaveBeenCalled()
    expect(store.createChat).toHaveBeenCalledWith('p-personal', 'Discuss Unsure.md', undefined, undefined,
      { unsureItemId: 'finding', deferOpen: true, shouldOpen: stillCurrent })
    expect(store.pinFile).not.toHaveBeenCalled()
    expect(store.switchChat).toHaveBeenCalledWith('existing', { shouldOpen: stillCurrent })
  })

  it('prepares the draft and pin without opening a deferred chat', async () => {
    const store = makeStore()
    const stillCurrent = () => true
    const chat = await startFileDiscussion(asStore(store), {
      path: 'work/note.md', seed: 'draft', stillCurrent, deferOpen: true,
    })
    expect(chat).toEqual({ chat_id: 'c1' })
    expect(store.createChat).toHaveBeenCalledWith('p-personal', 'Discuss note.md', 'draft', undefined,
      { shouldOpen: stillCurrent, deferOpen: true })
    expect(store.pinFile).toHaveBeenCalledWith('c1', '/install/work/note.md')
    expect(store.switchChat).not.toHaveBeenCalled()
  })

  it('opens the chat without resolving or pinning a file the pin cannot hold', async () => {
    const store = makeStore()
    const chat = await startFileDiscussion(asStore(store), { path: 'work/Reports/q3.pdf', seed: 'hello' })

    expect(chat).toEqual({ chat_id: 'c1' })
    expect(apiGet).not.toHaveBeenCalled()
    expect(store.createChat).toHaveBeenCalled()
    expect(store.pinFile).not.toHaveBeenCalled()
  })

  it('toasts and creates nothing when the file cannot be resolved', async () => {
    apiGet.mockRejectedValue(new Error('not found'))
    const store = makeStore()
    const chat = await startFileDiscussion(asStore(store), { path: 'work/gone.md', seed: 'hello', workspace: 'work' })

    expect(chat).toBeNull()
    expect(store.switchWorkspace).not.toHaveBeenCalled()
    expect(store.createChat).not.toHaveBeenCalled()
    expect(store.pinFile).not.toHaveBeenCalled()
    expect(store.pushErrorToast).toHaveBeenCalledWith('Could not start discussion', 'not found')
  })

  it('does not switch or create a chat if the initiating workspace changes during file resolution', async () => {
    let finish!: (value: { path: string }) => void
    apiGet.mockReturnValue(new Promise(resolve => { finish = resolve }))
    const store = makeStore()
    let current = true
    const opening = startFileDiscussion(asStore(store), { path: 'work/n.md', seed: 'hello', workspace: 'work', stillCurrent: () => current })
    current = false
    finish({ path: '/install/work/n.md' })
    expect(await opening).toBeNull()
    expect(store.switchWorkspace).not.toHaveBeenCalled()
    expect(store.createChat).not.toHaveBeenCalled()
  })

  it('creates the chat in the active workspace General and pins the file', async () => {
    const store = makeStore()
    const chat = await startFileDiscussion(asStore(store), {
      path: 'memory-vault/People/Mo.md',
      seed: 'hello',
    })

    expect(chat).toEqual({ chat_id: 'c1' })
    expect(store.switchWorkspace).not.toHaveBeenCalled()
    expect(store.createChat).toHaveBeenCalledWith('p-personal', 'Discuss Mo.md', 'hello')
    expect(store.pinFile).toHaveBeenCalledWith('c1', '/install/memory-vault/People/Mo.md')
  })

  it('switches to the named workspace first, so the note is read against its own vault', async () => {
    const store = makeStore()
    await startFileDiscussion(asStore(store), { path: 'w/n.md', seed: 'hello', workspace: 'work' })

    expect(store.switchWorkspace).toHaveBeenCalledWith('work')
    expect(store.createChat).toHaveBeenCalledWith('p-work', 'Discuss n.md', 'hello')
  })

  it('appends comments left on the file to the opening message', async () => {
    const store = makeStore()
    store.fileComments = { 'a/b.md': [{ comment: 'why this line?', selection: 'the line' }] }
    await startFileDiscussion(asStore(store), { path: 'a/b.md', seed: 'hello' })

    const [, , seed] = store.createChat.mock.calls[0] as unknown as [string, string, string]
    expect(seed.startsWith('hello')).toBe(true)
    expect(seed).toContain('why this line?')
  })

  it('reports a missing General project by name instead of creating a chat', async () => {
    const store = makeStore({ projects: [] })
    const chat = await startFileDiscussion(asStore(store), { path: 'a/b.md', seed: 'hello' })

    expect(chat).toBeNull()
    expect(store.createChat).not.toHaveBeenCalled()
    expect(store.pushErrorToast).toHaveBeenCalledWith(
      'Cannot start chat',
      'No General project found in the personal workspace.',
    )
    expect(apiGet).not.toHaveBeenCalled()
  })

  it('stays in the current workspace when the target has no General project', async () => {
    const store = makeStore({
      projects: [{ project_id: 'p-personal', name: 'General', workspace: 'personal', is_auto: true }],
    })
    const chat = await startFileDiscussion(asStore(store), {
      path: 'a/b.md',
      seed: 'hello',
      workspace: 'work',
    })

    expect(chat).toBeNull()
    expect(store.switchWorkspace).not.toHaveBeenCalled()
    expect(store.activeWorkspace).toBe('personal')
  })

  it('puts the chat the user was in back when the cross-workspace creation fails', async () => {
    // Reversing the workspace alone is not a restore: the switch out
    // disconnected and cleared the active chat, so the user would be left on
    // the home screen having lost the conversation they were in.
    const store = makeStore({
      createChat: vi.fn(async () => { throw new Error('offline') }),
    })
    const chat = await startFileDiscussion(asStore(store), {
      path: 'w/n.md',
      seed: 'hello',
      workspace: 'work',
    })

    expect(chat).toBeNull()
    expect(store.switchChat).toHaveBeenCalledWith('chat-before')
    expect(store.activeWorkspace).toBe('personal')
    expect(store.activeChatId).toBe('chat-before')
  })

  it('falls back to the workspace when there was no chat to return to', async () => {
    const store = makeStore({
      activeChatId: null,
      chats: [],
      createChat: vi.fn(async () => { throw new Error('offline') }),
    })
    const chat = await startFileDiscussion(asStore(store), {
      path: 'w/n.md',
      seed: 'hello',
      workspace: 'work',
    })

    expect(chat).toBeNull()
    expect(store.switchChat).not.toHaveBeenCalled()
    expect(store.switchWorkspace.mock.calls.map(c => c[0])).toEqual(['work', 'personal'])
    expect(store.activeWorkspace).toBe('personal')
  })

  it('reports a failed workspace switch instead of rejecting', async () => {
    // The switch used to sit outside the guard, so a rejection escaped the
    // documented "the chat, or null and a toast" contract. None of the three
    // callers guards the call, so the click ended in an unhandled rejection
    // with nothing on screen.
    const store = makeStore()
    store.switchWorkspace.mockRejectedValue(new Error('router unavailable'))

    const chat = await startFileDiscussion(asStore(store), {
      path: 'w/n.md',
      seed: 'hello',
      workspace: 'work',
    })

    expect(chat).toBeNull()
    expect(store.createChat).not.toHaveBeenCalled()
    expect(store.pinFile).not.toHaveBeenCalled()
    expect(store.pushErrorToast).toHaveBeenCalledWith(
      'Could not start discussion',
      'router unavailable',
    )
  })

  it('falls back to the workspace when the previous chat was archived mid-flight', async () => {
    // Mirrors `chatExistsInList`: switching back onto an archived chat would
    // leave the active chat pointing at it.
    const store = makeStore({
      chats: [{ chat_id: 'chat-before', archived: true }],
      createChat: vi.fn(async () => { throw new Error('offline') }),
    })

    const chat = await startFileDiscussion(asStore(store), {
      path: 'w/n.md',
      seed: 'hello',
      workspace: 'work',
    })

    expect(chat).toBeNull()
    expect(store.switchChat).not.toHaveBeenCalled()
    expect(store.switchWorkspace.mock.calls.map(c => c[0])).toEqual(['work', 'personal'])
    expect(store.activeWorkspace).toBe('personal')
  })

  it('surfaces a failed creation as a toast and pins nothing', async () => {
    const store = makeStore({
      createChat: vi.fn(async () => { throw new Error('offline') }),
    })
    const chat = await startFileDiscussion(asStore(store), { path: 'a/b.md', seed: 'hello' })

    expect(chat).toBeNull()
    expect(store.pinFile).not.toHaveBeenCalled()
    expect(store.pushErrorToast).toHaveBeenCalledWith('Could not start discussion', 'offline')
  })
})
