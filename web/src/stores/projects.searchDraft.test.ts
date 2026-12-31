// @vitest-environment jsdom
import { snapshot } from '../test/agUiFixtures'
import { beforeEach, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { readChatDraft, writeChatDraft } from '../lib/chatDrafts'
import { useProjectStore } from './projects'

const { post, get } = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn() }))
vi.mock('../lib/api', () => ({ api: { post, get, patch: vi.fn(), del: vi.fn() } }))
vi.mock('../router', () => ({ router: { push: vi.fn(), currentRoute: { value: { params: {}, path: '/' } } } }))

beforeEach(() => {
  localStorage.clear()
  post.mockReset()
  get.mockReset()
  get.mockImplementation((url: string) => url.includes('/messages')
    ? Promise.resolve({ events: snapshot([]), total: 0 })
    : Promise.resolve({ chat_id: 'partial', project_id: 'p', title: 'Find saved chats', created_at: 'created', session_id: '', archived: false }))
  setActivePinia(createPinia())
})

it('checks draft eligibility before seeding or navigating to a late or mismatched chat', async () => {
  const store = useProjectStore()
  post.mockResolvedValueOnce({ chat_id: 'wrong', project_id: 'other' })
  await expect(store.createChat('p', 'Setup', 'private draft', undefined, {
    requireNew: true, shouldSeed: chat => chat.project_id === 'p',
  })).rejects.toThrow('Could not open the chat draft.')
  expect(readChatDraft('wrong')).toBeFalsy()
  expect(store.activeChatId).not.toBe('wrong')
})

it('keeps the workspace permission mode for Care without drafting', async () => {
  const store = useProjectStore()
  post.mockResolvedValueOnce({ chat_id: 'new', project_id: 'p', mode: 'auto' })
  const chat = await store.createChat('p', 'Care', undefined, undefined, { careKey: 'k', deferOpen: true })
  expect(post).toHaveBeenCalledWith('/api/projects/p/chats', { title: 'Care', care_key: 'k' })
  expect(chat.mode).toBe('auto')
  expect(readChatDraft('new')).toBeFalsy()
})

it('saves a separate draft without navigating when the request is overtaken', async () => {
  const store = useProjectStore()
  store.activeWorkspace = 'work'
  store.projects = [{ project_id: 'p', name: 'General', workspace: 'work' }] as never
  writeChatDraft('existing', 'keep this draft')
  let finish!: (value: unknown) => void
  post.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  let current = true
  const created = store.createChat('p', 'Search chats', 'Search for launch', undefined, { requireNew: true, shouldOpen: () => current })
  current = false
  store.activeWorkspace = 'personal'
  finish({ chat_id: 'new', project_id: 'p', title: 'Search chats' })
  await created
  expect(store.activeWorkspace).toBe('personal')
  expect(store.activeChatId).not.toBe('new')
  expect(readChatDraft('existing')).toBe('keep this draft')
  expect(readChatDraft('new')).toBe('Search for launch')
})

it('does not join another pending creation when a separate draft is required', async () => {
  const store = useProjectStore()
  post.mockImplementationOnce(() => new Promise(() => {}))
  void store.createChat('p')
  await expect(store.createChat('p', 'Search chats', 'draft', undefined, { requireNew: true })).rejects.toThrow()
  expect(post).toHaveBeenCalledTimes(1)
})

it('does not navigate if the user leaves while a navigation guard is pending', async () => {
  const store = useProjectStore()
  store.activeWorkspace = 'work'
  store.projects = [{ project_id: 'p', name: 'General', workspace: 'work' }] as never
  post.mockResolvedValueOnce({ chat_id: 'new', project_id: 'p', title: 'Search chats' })
  let allow!: (value: boolean) => void
  store.registerWorkspaceSwitchGuard(() => new Promise(resolve => { allow = resolve }))
  let current = true
  const created = store.createChat('p', 'Search chats', 'draft', undefined, { requireNew: true, shouldOpen: () => current })
  await vi.waitFor(() => expect(allow).toBeTypeOf('function'))
  current = false
  store.activeWorkspace = 'personal'
  allow(true)
  await created
  expect(store.activeWorkspace).toBe('personal')
  expect(store.activeChatId).not.toBe('new')
  expect(readChatDraft('new')).toBe('draft')
})

it('reports an unsaved seed instead of opening a blank chat when storage fails', async () => {
  const store = useProjectStore()
  post.mockResolvedValueOnce({ chat_id: 'new', project_id: 'p', title: 'Search chats' })
  const failure = vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('storage full') })
  await expect(store.createChat('p', 'Search chats', 'draft', undefined, { requireNew: true })).rejects.toThrow('Could not save the draft')
  expect(store.activeChatId).not.toBe('new')
  failure.mockRestore()
})

it('does not join a Home creation to an in-flight search draft', async () => {
  const store = useProjectStore()
  store.projects = [{ project_id: 'p', name: 'General', workspace: 'work' }] as never
  let finish!: (value: unknown) => void
  post.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  post.mockResolvedValueOnce({ chat_id: 'home', project_id: 'p', title: 'New Chat' })
  const search = store.createChat('p', 'Find saved chats', 'search draft', undefined, { requireNew: true, shouldOpen: () => false })
  const home = store.createChat('p')
  finish({ chat_id: 'search', project_id: 'p', title: 'Find saved chats' })
  expect((await search).chat_id).toBe('search')
  expect((await home).chat_id).toBe('home')
  expect(post.mock.calls.filter(([url]) => String(url).includes('/projects/p/chats'))).toHaveLength(2)
  expect(readChatDraft('search')).toBe('search draft')
})

it('keeps a guarded Queue draft separate from Search and ordinary creation in the same project', async () => {
  const store = useProjectStore()
  store.projects = [{ project_id: 'p', name: 'General', workspace: 'work' }] as never
  let finish!: (value: unknown) => void
  post.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  post.mockResolvedValueOnce({ chat_id: 'home', project_id: 'p', title: 'New Chat' })
  const queue = store.createChat('p', 'Approve: Change', 'approval draft', undefined, { shouldOpen: () => false })
  await expect(store.createChat('p', 'Find saved chats', 'search draft', undefined, {
    requireNew: true, shouldOpen: () => false,
  })).rejects.toThrow('already opening')
  const home = store.createChat('p')
  finish({ chat_id: 'queue', project_id: 'p', title: 'Approve: Change' })

  expect((await queue).chat_id).toBe('queue')
  expect((await home).chat_id).toBe('home')
  expect(readChatDraft('queue')).toBe('approval draft')
  expect(readChatDraft('home')).toBeFalsy()
  expect(post.mock.calls.filter(([url]) => url === '/api/projects/p/chats')).toHaveLength(2)
})

it('reuses its partial chat after draft storage fails, without another create or send', async () => {
  const store = useProjectStore()
  store.projects = [{ project_id: 'p', name: 'General', workspace: 'work' }] as never
  post.mockResolvedValueOnce({ chat_id: 'partial', project_id: 'p', title: 'Find saved chats', created_at: 'created', session_id: '', archived: false })
  const failure = vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('full') })
  const options = { requireNew: true, shouldOpen: () => false }
  await expect(store.createChat('p', 'Find saved chats', 'search draft', undefined, options)).rejects.toThrow()
  const catalogEntry = store.chats[0]
  const cachedHistory = store.messages.partial
  await expect(store.createChat('p', 'Find saved chats', 'search draft', undefined, options)).rejects.toThrow()
  failure.mockRestore()
  expect((await store.createChat('p', 'Find saved chats', 'search draft', undefined, options)).chat_id).toBe('partial')
  expect(readChatDraft('partial')).toBe('search draft')
  expect(store.chats[0]).toBe(catalogEntry)
  expect(store.messages.partial).toBe(cachedHistory)
  expect(post).toHaveBeenCalledTimes(1)
})

it('never overwrites a draft added to a partial chat before retry', async () => {
  const store = useProjectStore()
  post.mockResolvedValueOnce({ chat_id: 'partial', project_id: 'p', title: 'Find saved chats' })
  const failure = vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('full') })
  const options = { requireNew: true, shouldOpen: () => false }
  await expect(store.createChat('p', 'Find saved chats', 'search draft', undefined, options)).rejects.toThrow()
  failure.mockRestore()
  writeChatDraft('partial', 'someone else’s draft')
  await expect(store.createChat('p', 'Find saved chats', 'search draft', undefined, options)).rejects.toThrow('changed')
  expect(readChatDraft('partial')).toBe('someone else’s draft')
  expect(post).toHaveBeenCalledTimes(1)
})

it.each(['before', 'during'])('refuses attachments staged %s validation on a previously mounted partial chat', async timing => {
  const store = useProjectStore()
  const partial = { chat_id: 'partial', project_id: 'p', title: 'Find saved chats', created_at: 'created', session_id: '', archived: false }
  post.mockResolvedValueOnce(partial)
  const failure = vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('full') })
  const options = { requireNew: true, shouldOpen: () => false }
  await expect(store.createChat('p', partial.title, 'search draft', undefined, options)).rejects.toThrow()
  failure.mockRestore()
  const unmount = store.registerMountedChat('partial')
  unmount()
  let finish!: (value: unknown) => void
  if (timing === 'before') store.addPendingImageRefs('partial', ['existing.png'])
  else get.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const retry = store.createChat('p', partial.title, 'search draft', undefined, options)
  if (timing === 'during') {
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
    store.addPendingImageRefs('partial', ['existing.png'])
    finish(partial)
  }
  await expect(retry).rejects.toThrow('changed')
  expect(store.pendingImagesFor('partial')).toEqual(['existing.png'])
  expect(readChatDraft('partial')).toBe('')
  expect(store.messages.partial).toEqual([])
  expect(post).toHaveBeenCalledTimes(1)
})

it.each(['active', 'mounted', 'beside'])('refuses a %s partial chat while validation is pending', async state => {
  const store = useProjectStore()
  const partial = { chat_id: 'partial', project_id: 'p', title: 'Find saved chats', created_at: 'created', session_id: '', archived: false }
  post.mockResolvedValueOnce(partial)
  const failure = vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('full') })
  const options = { requireNew: true, shouldOpen: () => false }
  await expect(store.createChat('p', partial.title, 'search draft', undefined, options)).rejects.toThrow()
  failure.mockRestore()
  let finish!: (value: unknown) => void
  get.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const retry = store.createChat('p', partial.title, 'search draft', undefined, options)
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  let unregister = () => {}
  if (state === 'active') store.activeChatId = 'partial'
  if (state === 'beside') store.besideChatId = 'partial'
  if (state === 'mounted') unregister = store.registerMountedChat('partial')
  finish(partial)
  await expect(retry).rejects.toThrow('changed')
  expect(readChatDraft('partial')).toBe('')
  unregister()
})

it.each(['renamed', 'history'])('refuses a partial chat with cross-device %s', async change => {
  const store = useProjectStore()
  const partial = { chat_id: 'partial', project_id: 'p', title: 'Find saved chats', created_at: 'created', session_id: '', archived: false }
  post.mockResolvedValueOnce(partial)
  const failure = vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('full') })
  const options = { requireNew: true, shouldOpen: () => false }
  await expect(store.createChat('p', partial.title, 'search draft', undefined, options)).rejects.toThrow()
  failure.mockRestore()
  let finish!: (value: unknown) => void
  get.mockImplementation((url: string) => url.includes('/messages')
    ? Promise.resolve({ events: snapshot(change === 'history' ? [{ role: 'user', content: 'elsewhere' }] : []), total: change === 'history' ? 1 : 0 })
    : new Promise(resolve => { finish = resolve }))
  const retry = store.createChat('p', partial.title, 'search draft', undefined, options)
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  finish({ ...partial, title: change === 'renamed' ? 'Renamed elsewhere' : partial.title })
  await expect(retry).rejects.toThrow('changed')
  expect(readChatDraft('partial')).toBe('')
  expect(post).toHaveBeenCalledTimes(1)
})

it('fails closed if server history cannot be verified', async () => {
  const store = useProjectStore()
  const partial = { chat_id: 'partial', project_id: 'p', title: 'Find saved chats', created_at: 'created', session_id: '', archived: false }
  post.mockResolvedValueOnce(partial)
  const failure = vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('full') })
  const options = { requireNew: true, shouldOpen: () => false }
  await expect(store.createChat('p', partial.title, 'search draft', undefined, options)).rejects.toThrow()
  failure.mockRestore()
  get.mockImplementation((url: string) => url.includes('/messages') ? Promise.reject(new Error('offline')) : Promise.resolve(partial))
  await expect(store.createChat('p', partial.title, 'search draft', undefined, options)).rejects.toThrow()
  expect(readChatDraft('partial')).toBe('')
  expect(post).toHaveBeenCalledTimes(1)
})

it('rechecks the local catalog and history after the server read', async () => {
  const store = useProjectStore()
  const partial = { chat_id: 'partial', project_id: 'p', title: 'Find saved chats', created_at: 'created', session_id: '', archived: false }
  post.mockResolvedValueOnce(partial)
  const failure = vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('full') })
  const options = { requireNew: true, shouldOpen: () => false }
  await expect(store.createChat('p', partial.title, 'search draft', undefined, options)).rejects.toThrow()
  failure.mockRestore()
  let finish!: (value: unknown) => void
  get.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const retry = store.createChat('p', partial.title, 'search draft', undefined, options)
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  store.chats[0].title = 'Renamed locally'
  store.messages.partial = [{ role: 'user', content: 'Keep this' }] as never
  finish(partial)
  await expect(retry).rejects.toThrow('changed')
  expect(store.chats[0].title).toBe('Renamed locally')
  expect(store.messages.partial[0].content).toBe('Keep this')
})
