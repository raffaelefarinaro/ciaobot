// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { composeAttachmentBlock, type AttachedFile } from '../lib/chatAttachments'
import { useProjectStore } from './projects'

const { post, get, del, upload } = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn(), del: vi.fn(), upload: vi.fn() }))
vi.mock('../lib/api', () => ({ api: { post, get, patch: vi.fn(), del } }))
vi.mock('../router', () => ({ router: { push: vi.fn(), currentRoute: { value: { params: {}, path: '/' } } } }))
vi.mock('../lib/chatAttachments', async orig => ({
  ...await orig<typeof import('../lib/chatAttachments')>(),
  postFormWithProgress: upload,
}))

const workspacesResponse = {
  workspaces: [{ name: 'personal', path: '/p' }, { name: 'work', path: '/w' }],
  active: 'personal',
}
const projectsResponse = [
  { project_id: 'general', name: 'General', workspace: 'personal' },
  { project_id: 'work-general', name: 'General', workspace: 'work' },
]

function serveBoot(workspaces: unknown = workspacesResponse) {
  get.mockImplementation((url: string) => {
    if (url === '/api/workspaces') return Promise.resolve(workspaces)
    if (url === '/api/projects') return Promise.resolve(projectsResponse)
    return Promise.reject(new Error(`unexpected GET ${url}`))
  })
}

function ciaoSnapshot(): Record<string, string> {
  const out: Record<string, string> = {}
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i)!
    if (key.startsWith('ciao-')) out[key] = localStorage.getItem(key)!
  }
  return out
}

const png = () => new File(['x'], 'a.png', { type: 'image/png' })

beforeEach(() => {
  localStorage.clear()
  vi.restoreAllMocks()
  for (const spy of [post, get, del, upload]) spy.mockReset()
  setActivePinia(createPinia())
})

it('a quick send leaves every other chat\'s staged attachments and file comments byte-identical', async () => {
  localStorage.setItem('ciao-pending-images', JSON.stringify({ other: ['img-other'] }))
  localStorage.setItem('ciao-pending-files', JSON.stringify({ other: [{ ref: 'f-other', name: 'notes.pdf' }] }))
  localStorage.setItem('ciao-file-comments', JSON.stringify({
    'notes.md': [{ id: 'fc1', file_path: 'notes.md', line: 1, text: 'keep me' }],
  }))
  localStorage.setItem('ciao-pending-comments', JSON.stringify({ other: [{ id: 'pc1', text: 'pending' }] }))
  localStorage.setItem('ciao-pending-chat-comments', JSON.stringify({ other: [{ id: 'pcc1', text: 'on a reply' }] }))
  localStorage.setItem('ciao-active-chat', 'other')
  const before = ciaoSnapshot()

  serveBoot()
  post.mockImplementation((url: string) => url.endsWith('/prompt')
    ? Promise.resolve({ ok: true })
    : Promise.resolve({ chat_id: 'quick-1', project_id: 'general', title: 'New chat', created_at: 'now', session_id: '', archived: false }))
  upload.mockResolvedValue({ status: 200, body: [{ ref: 'img-1', filename: 'a.png' }] })

  const store = useProjectStore()
  await store.bootstrapQuickEntry()
  await store.createChat('general', undefined, undefined, undefined, { deferOpen: true })
  const uploaded = await store.uploadImagesUnstaged('quick-1', [png()])
  await store.submitPrompt('quick-1', 'Hello', { imageRefs: uploaded.refs })

  const after = ciaoSnapshot()
  expect(Object.keys(after).sort()).toEqual(Object.keys(before).sort())
  for (const key of Object.keys(before)) expect(after[key]).toBe(before[key])
  expect(store.pendingImagesFor('quick-1')).toEqual([])
})

describe('submitPrompt', () => {
  it('keeps a slash command inside indented code in the HTTP payload', async () => {
    post.mockResolvedValue({ ok: true })
    await useProjectStore().submitPrompt('c1', '    /release')
    expect(post).toHaveBeenCalledWith('/api/chats/c1/prompt', { prompt: '    /release' })
  })

  it('posts the typed text with the image refs and the attachment block', async () => {
    post.mockResolvedValue({ ok: true })
    const file: AttachedFile = { ref: 'f1', name: 'report.pdf' }
    await useProjectStore().submitPrompt('c1', '  Hello  ', { imageRefs: ['img-1'], files: [file] })
    expect(post).toHaveBeenCalledWith('/api/chats/c1/prompt', {
      prompt: 'Hello\n\n' + composeAttachmentBlock([file]),
      images: ['img-1'],
    })
  })

  it('posts the bare prompt when nothing is attached', async () => {
    post.mockResolvedValue({ ok: true })
    await useProjectStore().submitPrompt('c1', 'Hello')
    expect(post).toHaveBeenCalledTimes(1)
    expect(post.mock.calls[0][1]).toStrictEqual({ prompt: 'Hello' })
  })

  it('refuses a blank message without posting', async () => {
    await expect(useProjectStore().submitPrompt('c1', '   ', { imageRefs: ['img-1'] })).rejects.toThrow()
    expect(post).not.toHaveBeenCalled()
  })
})

describe('discardEmptyChat', () => {
  it('asks the server to delete only an empty chat and writes nothing', async () => {
    const store = useProjectStore()
    const seed = () => { store.chats = [{ chat_id: 'c1', project_id: 'general', title: 'New chat' }] as never }
    seed()
    const setItem = vi.spyOn(localStorage, 'setItem')

    del.mockResolvedValueOnce({ deleted: true })
    await store.discardEmptyChat('c1')
    expect(del).toHaveBeenCalledWith('/api/chats/c1?only_if_empty=1')
    expect(store.chats.some(c => c.chat_id === 'c1')).toBe(false)

    seed()
    del.mockResolvedValueOnce({ deleted: false })
    await store.discardEmptyChat('c1')
    expect(store.chats.some(c => c.chat_id === 'c1')).toBe(true)

    del.mockRejectedValueOnce(new Error('offline'))
    await expect(store.discardEmptyChat('c1')).resolves.toBeUndefined()
    expect(setItem).not.toHaveBeenCalled()
  })
})

describe('image uploads', () => {
  it('uploadImagesUnstaged reports the HTTP status of a refused upload', async () => {
    upload.mockResolvedValue({ status: 401, body: {} })
    await expect(useProjectStore().uploadImagesUnstaged('c1', [png()])).rejects.toMatchObject({ status: 401 })
  })

  it('uploadImagesUnstaged stages nothing and raises no toast', async () => {
    const store = useProjectStore()
    upload.mockResolvedValue({ status: 200, body: [{ ref: 'img-1', filename: 'a.png' }] })
    const result = await store.uploadImagesUnstaged('c1', [png()])
    expect(result.refs).toEqual(['img-1'])
    expect(store.pendingImagesFor('c1')).toEqual([])

    upload.mockResolvedValue({ status: 200, body: [{ filename: 'big.png', error: 'too large' }] })
    await store.uploadImagesUnstaged('c1', [png()])
    expect(store.toasts).toEqual([])

    upload.mockResolvedValue({ status: 200, body: [{ ref: 'img-2', filename: 'a.png' }, { filename: 'big.png', error: 'too large' }] })
    store.stageImageUpload('c1', await store.uploadImagesUnstaged('c1', [png()]))
    expect(store.pendingImagesFor('c1')).toEqual(['img-2'])
    expect(store.toasts).toHaveLength(1)
  })
})

describe('bootstrapQuickEntry', () => {
  it('reads workspaces and projects without touching chats or the saved chat', async () => {
    localStorage.setItem('ciao-active-chat', 'old')
    localStorage.setItem('ciao-active-workspace', 'work')
    serveBoot()
    const store = useProjectStore()
    await store.bootstrapQuickEntry()
    expect(get.mock.calls.map(call => call[0]).sort()).toEqual(['/api/projects', '/api/workspaces'])
    expect(store.projects).toEqual(projectsResponse)
    expect(store.activeWorkspace).toBe('work')
    expect(localStorage.getItem('ciao-active-chat')).toBe('old')
    expect(store.bootstrapped).toBe(false)
  })

  it('settles a vanished saved workspace when the registry is unreadable', async () => {
    localStorage.setItem('ciao-active-workspace', 'gone')
    serveBoot({ workspaces: 'not-a-list', active: 'work' })
    const store = useProjectStore()
    await store.bootstrapQuickEntry()
    expect(store.workspaceRegistryStatus).toBe('error')
    expect(store.activeWorkspace).toBe('work')
  })
})

describe('unread sync', () => {
  it('posts no sync-unread map to the service worker from the quick entry page', async () => {
    const postMessage = vi.fn()
    Object.defineProperty(navigator, 'serviceWorker', {
      value: {
        controller: { postMessage },
        ready: Promise.resolve(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
      configurable: true,
    })
    window.history.pushState({}, '', '/quick')
    try {
      const store = useProjectStore()
      store.projects = [{ project_id: 'p1', name: 'General', workspace: 'personal' }] as never
      store.chats = [{
        chat_id: 'c1', project_id: 'p1', title: 'Unread', archived: false, local: true,
        last_activity_at: '2026-08-24T10:00:00Z', last_read_at: '2026-08-24T09:00:00Z',
      }] as never
      await nextTick()
      await Promise.resolve()
      await Promise.resolve()
      const types = postMessage.mock.calls.map(([message]) => (message as { type?: string }).type)
      expect(types).not.toContain('sync-unread')
    } finally {
      window.history.pushState({}, '', '/')
      Reflect.deleteProperty(navigator, 'serviceWorker')
    }
  })
})
