// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { readChatDraft, writeChatDraft } from '../lib/chatDrafts'
import { useProjectStore } from './projects'

const post = vi.hoisted(() => vi.fn())
vi.mock('../lib/api', () => ({ api: { post, get: vi.fn(), patch: vi.fn(), del: vi.fn() } }))
vi.mock('../router', () => ({ router: { push: vi.fn(), currentRoute: { value: { params: {}, path: '/' } } } }))

beforeEach(() => {
  localStorage.clear()
  post.mockReset()
  setActivePinia(createPinia())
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
