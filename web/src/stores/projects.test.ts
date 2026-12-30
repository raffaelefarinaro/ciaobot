// @vitest-environment jsdom

import { toolCall, snapshot, sentRun } from '../test/agUiFixtures'
import { afterEach, beforeEach, describe, expect, it, test, vi, type Mock } from 'vitest'
import { createPinia as newPinia, getActivePinia, setActivePinia } from 'pinia'
import { continueStalledChat } from '../lib/continueStalledChat'
import type { ProjectInfo, ChatInfo, ChatAction, ChatMessage } from '../lib/types'
import { toChatMessage, type ServerRow } from '../lib/chatHistory'
import {
  shouldReconnectActiveChatOnStreamingStarted,
  chatWsReconnectDelayMs,
  setListIndex,
  useProjectStore,
} from './projects'
import { useTaskSignalsStore } from './taskSignals'
import { nextTick, watch } from 'vue'
import { composerRunningWork } from '../lib/composerRunningWork'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

describe('workspace registry evidence', () => {
  it('retains legacy rename handling for a missing registry in a successful response', async () => {
    const store = useProjectStore()
    store.workspaces = [{ name: 'personal' }] as typeof store.workspaces
    const read = deferred<unknown>()
    apiGet.mockReturnValueOnce(read.promise)
    const response = { renamed: { from: 'personal', to: 'renamed' }, active: 'renamed', provider_options: [{ value: 'custom', label: 'Custom' }] }
    apiPatch.mockResolvedValueOnce(response)
    expect(await store.updateWorkspace('personal', { name: 'renamed' })).toBe(response)
    expect(store.workspaces).toEqual([])
    expect(store.activeWorkspace).toBe('renamed')
    expect(store.workspaceProviderOptions).toEqual(response.provider_options)
    expect(store.workspaceRegistryStatus).toBe('loading')
    read.resolve({})
    await vi.waitFor(() => expect(store.workspaceRegistryStatus).toBe('error'))
    expect(store.activeWorkspace).toBe('renamed')
  })

  it('keeps legacy fetchWorkspaces updates on a missing list without certifying it', async () => {
    const store = useProjectStore()
    store.workspaces = [{ name: 'personal' }] as typeof store.workspaces
    const response = { active: 'work', provider_options: [{ value: 'custom', label: 'Custom' }] }
    apiGet.mockResolvedValueOnce(response)
    expect(await store.fetchWorkspaces()).toBe(response)
    expect(store.workspaces).toEqual([])
    expect(store.activeWorkspace).toBe('work')
    expect(store.workspaceProviderOptions).toEqual(response.provider_options)
    expect(store.workspaceRegistryStatus).toBe('error')
  })

  it.each(['create', 'archive', 'restore', 'reorder'] as const)(
    'retains legacy empty-list handling for successful %s with missing workspaces',
    async operation => {
      const store = useProjectStore()
      store.workspaces = [{ name: 'personal' }] as typeof store.workspaces
      const read = deferred<unknown>()
      apiGet.mockReturnValueOnce(read.promise)
      const response = { active: 'work', provider_options: [{ value: 'custom', label: 'Custom' }] }
      apiPost.mockResolvedValueOnce(response)
      const result = operation === 'create' ? await store.createWorkspace({ name: 'new' })
        : operation === 'archive' ? await store.archiveWorkspace('personal')
          : operation === 'restore' ? await store.restoreArchivedWorkspace('id')
            : await store.reorderWorkspaces(['personal'])
      expect(result).toBe(response)
      expect(store.workspaces).toEqual([])
      if (operation !== 'reorder') expect(store.workspaceProviderOptions).toEqual(response.provider_options)
      if (operation === 'archive') expect(store.activeWorkspace).toBe('work')
      read.resolve({})
      await vi.waitFor(() => expect(store.workspaceRegistryStatus).toBe('error'))
    },
  )

  it('follows a concurrent rename even when a newer mutation invalidated its list', async () => {
    const store = useProjectStore()
    apiGet.mockResolvedValueOnce({ workspaces: [{ name: 'personal' }, { name: 'work' }] })
    await store.fetchWorkspaces()
    const rename = deferred<unknown>()
    const create = deferred<unknown>()
    const read = deferred<unknown>()
    apiPatch.mockReturnValueOnce(rename.promise)
    apiPost.mockReturnValueOnce(create.promise)
    apiGet.mockReturnValueOnce(read.promise)
    const renameAction = store.updateWorkspace('personal', { name: 'renamed' })
    const createAction = store.createWorkspace({ name: 'new' })
    rename.resolve({ workspaces: [{ name: 'renamed' }, { name: 'work' }], renamed: { from: 'personal', to: 'renamed' } })
    await renameAction
    expect(store.activeWorkspace).toBe('renamed')
    create.resolve({ workspaces: [{ name: 'renamed' }, { name: 'work' }, { name: 'new' }] })
    await createAction
    read.resolve({ workspaces: [{ name: 'work' }, { name: 'renamed' }, { name: 'new' }], active: 'work' })
    await vi.waitFor(() => expect(store.workspaceRegistryStatus).toBe('ready'))
    expect(store.activeWorkspace).toBe('renamed')
    expect(localStorage.getItem('ciao-active-workspace')).toBe('renamed')
  })

  it('does not follow a stale rename after the selection changes away and back', async () => {
    const store = useProjectStore()
    const rename = deferred<unknown>()
    const create = deferred<unknown>()
    const read = deferred<unknown>()
    apiPatch.mockReturnValueOnce(rename.promise)
    apiPost.mockReturnValueOnce(create.promise)
    apiGet.mockReturnValueOnce(read.promise)
    const renameAction = store.updateWorkspace('personal', { name: 'renamed' })
    const createAction = store.createWorkspace({ name: 'new' })
    store.activeWorkspace = 'work'
    store.activeWorkspace = 'personal'
    rename.resolve({ workspaces: [{ name: 'renamed' }], renamed: { from: 'personal', to: 'renamed' } })
    await renameAction
    expect(store.activeWorkspace).toBe('personal')
    create.resolve({ workspaces: [{ name: 'personal' }] })
    await createAction
    read.resolve({ workspaces: [{ name: 'personal' }] })
    await vi.waitFor(() => expect(store.workspaceRegistryStatus).toBe('ready'))
    expect(store.activeWorkspace).toBe('personal')
  })

  it('keeps the restored selection until bootstrap projects establish fallback options', async () => {
    localStorage.setItem('ciao-active-workspace', 'custom')
    const store = useProjectStore()
    const projects = deferred<unknown>()
    apiGet.mockImplementation((path: string) => {
      if (path === '/api/workspaces') return Promise.resolve({ workspaces: [], active: 'personal' })
      if (path === '/api/projects') return projects.promise
      return Promise.resolve([])
    })
    const bootstrap = store.fetchAll()
    await vi.waitFor(() => expect(store.workspaceRegistryStatus).toBe('ready'))
    expect(store.activeWorkspace).toBe('custom')
    projects.resolve([{ project_id: 'custom-project', name: 'General', workspace: 'custom', context: '', created_at: '', order: 0, vault_folder: '' }])
    await bootstrap
    expect(store.activeWorkspace).toBe('custom')
  })

  it('applies bootstrap project fallback after a malformed workspace success without certifying it', async () => {
    localStorage.setItem('ciao-active-workspace', 'old')
    const store = useProjectStore()
    const projects = deferred<unknown>()
    apiGet.mockImplementation((path: string) => {
      if (path === '/api/workspaces') return Promise.resolve({ active: 'work' })
      if (path === '/api/projects') return projects.promise
      return Promise.resolve([])
    })
    const bootstrap = store.fetchAll()
    await vi.waitFor(() => expect(store.workspaceRegistryStatus).toBe('error'))
    expect(store.activeWorkspace).toBe('old')
    projects.resolve([{ project_id: 'work-project', name: 'General', workspace: 'work', context: '', created_at: '', order: 0, vault_folder: '' }])
    await bootstrap
    expect(store.activeWorkspace).toBe('work')
    expect(store.workspaceRegistryStatus).toBe('error')
    expect(store.workspaceRegistryError).toBeTruthy()
  })

  it('does not apply an obsolete malformed bootstrap fallback after a newer registry read', async () => {
    localStorage.setItem('ciao-active-workspace', 'old')
    const store = useProjectStore()
    const projects = deferred<unknown>()
    let workspaceReads = 0
    apiGet.mockImplementation((path: string) => {
      if (path === '/api/workspaces') {
        workspaceReads++
        return Promise.resolve(workspaceReads === 1 ? { active: 'work' } : { workspaces: [{ name: 'new' }], active: 'new' })
      }
      if (path === '/api/projects') return projects.promise
      return Promise.resolve([])
    })
    const bootstrap = store.fetchAll()
    await vi.waitFor(() => expect(store.workspaceRegistryStatus).toBe('error'))
    await store.fetchWorkspaces()
    expect(store.activeWorkspace).toBe('new')
    projects.resolve([{ project_id: 'work-project', name: 'General', workspace: 'work', context: '', created_at: '', order: 0, vault_folder: '' }])
    await bootstrap
    expect(store.activeWorkspace).toBe('new')
    expect(store.workspaceRegistryStatus).toBe('ready')
    expect(store.workspaces.map(w => w.name)).toEqual(['new'])
  })

  it('does not apply an older optimistic reorder after a loading watcher starts a newer reorder', async () => {
    const store = useProjectStore()
    apiGet.mockResolvedValueOnce({ workspaces: [{ name: 'personal' }, { name: 'work' }] })
    await store.fetchWorkspaces()
    const first = deferred<unknown>()
    const second = deferred<unknown>()
    const read = deferred<unknown>()
    apiPost.mockReturnValueOnce(second.promise).mockReturnValueOnce(first.promise)
    apiGet.mockReturnValueOnce(read.promise)
    let newer: Promise<unknown> | undefined
    const stop = watch(() => store.workspaceRegistryStatus, status => {
      if (status === 'loading' && !newer) newer = store.reorderWorkspaces(['personal', 'work'])
    }, { flush: 'sync' })
    const older = store.reorderWorkspaces(['work', 'personal'])
    stop()
    expect(store.workspaces.map(w => w.name)).toEqual(['personal', 'work'])
    second.resolve({ workspaces: [{ name: 'personal' }, { name: 'work' }] })
    await newer
    first.resolve({ workspaces: [{ name: 'work' }, { name: 'personal' }] })
    await older
    read.resolve({ workspaces: [{ name: 'personal' }, { name: 'work' }] })
    await vi.waitFor(() => expect(store.workspaceRegistryStatus).toBe('ready'))
  })

  it('distinguishes fabricated options from a validated empty registry', async () => {
    const store = useProjectStore()
    expect(store.workspaceOptions.length).toBeGreaterThan(0)
    expect(store.workspaceRegistryStatus).toBe('loading')
    apiGet.mockResolvedValueOnce({ workspaces: [] })
    await store.fetchWorkspaces()
    expect(store.workspaceRegistryStatus).toBe('ready')
    expect(store.workspaces).toEqual([])
  })

  it.each([undefined, null, {}, [{ name: '' }], [{ name: 'a' }, { name: 'a' }]])(
    'does not certify malformed registry %j',
    async workspaces => {
      const store = useProjectStore()
      apiGet.mockResolvedValueOnce({ workspaces })
      await store.fetchWorkspaces()
      expect(store.workspaceRegistryStatus).toBe('error')
      expect(store.workspaceRegistryError).toBeTruthy()
    },
  )

  it('waits for every concurrent mutation and a fresh read before certifying', async () => {
    const store = useProjectStore()
    let finishFirst!: (value: unknown) => void
    let finishSecond!: (value: unknown) => void
    let finishRead!: (value: unknown) => void
    apiPost.mockReturnValueOnce(new Promise(resolve => { finishFirst = resolve }))
    apiPost.mockReturnValueOnce(new Promise(resolve => { finishSecond = resolve }))
    apiGet.mockReturnValueOnce(new Promise(resolve => { finishRead = resolve }))
    const first = store.createWorkspace({ name: 'a' })
    const second = store.createWorkspace({ name: 'b' })
    finishSecond({ workspaces: [{ name: 'b' }] })
    await second
    expect(store.workspaceRegistryStatus).toBe('loading')
    expect(apiGet).not.toHaveBeenCalled()
    finishFirst({ workspaces: [{ name: 'a' }] })
    await first
    expect(store.workspaceRegistryStatus).toBe('loading')
    expect(apiGet).toHaveBeenCalledWith('/api/workspaces')
    finishRead({ workspaces: [{ name: 'a' }, { name: 'b' }] })
    await vi.waitFor(() => expect(store.workspaceRegistryStatus).toBe('ready'))
    expect(store.workspaces.map(w => w.name)).toEqual(['a', 'b'])
  })

  it.each([
    [['a', 'b'], ['a', 'b']],
    [['a', 'b'], ['b', 'a']],
    [['b', 'a'], ['a', 'b']],
    [['b', 'a'], ['b', 'a']],
  ] as const)(
    'certifies server commit order %j only after response order %j and a fresh GET',
    async (commits, responses) => {
      const store = useProjectStore()
      const requests = { a: deferred<unknown>(), b: deferred<unknown>() }
      const finalRead = deferred<unknown>()
      let server = ['personal']
      const snapshots: Record<string, { workspaces: { name: string }[] }> = {}
      apiPost.mockImplementation((_path: string, payload: { name: 'a' | 'b' }) => requests[payload.name].promise)
      apiGet.mockImplementation((path: string) => {
        expect(path).toBe('/api/workspaces')
        expect(server).toEqual(['personal', ...commits])
        return finalRead.promise
      })
      const operations = {
        a: store.createWorkspace({ name: 'a' }),
        b: store.createWorkspace({ name: 'b' }),
      }
      for (const name of commits) {
        server = [...server, name]
        snapshots[name] = { workspaces: server.map(name => ({ name })) }
      }
      requests[responses[0]].resolve(snapshots[responses[0]])
      expect(await operations[responses[0]]).toBe(snapshots[responses[0]])
      expect(store.workspaceRegistryStatus).toBe('loading')
      expect(apiGet).not.toHaveBeenCalled()
      requests[responses[1]].resolve(snapshots[responses[1]])
      expect(await operations[responses[1]]).toBe(snapshots[responses[1]])
      expect(store.workspaceRegistryStatus).toBe('loading')
      expect(apiGet).toHaveBeenCalledTimes(1)
      finalRead.resolve({ workspaces: server.map(name => ({ name })) })
      await vi.waitFor(() => expect(store.workspaceRegistryStatus).toBe('ready'))
      expect(store.workspaces.map(w => w.name)).toEqual(server)
    },
  )

  it('ignores an older read after a newer read fails, then recovers', async () => {
    const store = useProjectStore()
    let finishOld!: (value: unknown) => void
    apiGet.mockReturnValueOnce(new Promise(resolve => { finishOld = resolve }))
    apiGet.mockRejectedValueOnce(new Error('private details'))
    const old = store.fetchWorkspaces()
    await expect(store.fetchWorkspaces()).rejects.toThrow('private details')
    expect(store.workspaceRegistryStatus).toBe('error')
    expect(store.workspaceRegistryError).not.toContain('private details')
    finishOld({ workspaces: [{ name: 'stale' }] })
    await old
    expect(store.workspaceRegistryStatus).toBe('error')
    expect(store.workspaces).toEqual([])
    apiGet.mockResolvedValueOnce({ workspaces: [{ name: 'personal' }] })
    await store.fetchWorkspaces()
    expect(store.workspaceRegistryStatus).toBe('ready')
    expect(store.workspaceRegistryError).toBe('')
  })

  it('ignores an older failure after a newer read succeeds', async () => {
    const store = useProjectStore()
    let rejectOld!: (error: Error) => void
    apiGet.mockReturnValueOnce(new Promise((_resolve, reject) => { rejectOld = reject }))
    apiGet.mockResolvedValueOnce({ workspaces: [{ name: 'personal' }] })
    const old = store.fetchWorkspaces()
    await store.fetchWorkspaces()
    rejectOld(new Error('old failure'))
    await expect(old).rejects.toThrow('old failure')
    expect(store.workspaceRegistryStatus).toBe('ready')
    expect(store.workspaceRegistryError).toBe('')
    expect(store.workspaces.map(w => w.name)).toEqual(['personal'])
  })

  it('keeps a good registry ready when an invalid reorder is rejected locally', async () => {
    const store = useProjectStore()
    apiGet.mockResolvedValueOnce({ workspaces: [{ name: 'personal' }, { name: 'work' }] })
    await store.fetchWorkspaces()
    expect(await store.reorderWorkspaces(['personal', 'personal'])).toBeNull()
    expect(apiPost).not.toHaveBeenCalled()
    expect(store.workspaceRegistryStatus).toBe('ready')
  })

  it('reports a failed post-mutation reread until a later read recovers', async () => {
    const store = useProjectStore()
    apiPost.mockResolvedValueOnce({ workspaces: [{ name: 'personal' }] })
    apiGet.mockRejectedValueOnce(new Error('private network detail'))
    await store.createWorkspace({ name: 'new' })
    await vi.waitFor(() => expect(store.workspaceRegistryStatus).toBe('error'))
    expect(store.workspaceRegistryError).not.toContain('private network detail')
    apiGet.mockResolvedValueOnce({ workspaces: [{ name: 'personal' }, { name: 'new' }] })
    await store.fetchWorkspaces()
    expect(store.workspaceRegistryStatus).toBe('ready')
  })

  it('invalidates a post-settlement read when another mutation begins', async () => {
    const store = useProjectStore()
    let finishOld!: (value: unknown) => void
    let finishNew!: (value: unknown) => void
    apiPost.mockResolvedValue({ workspaces: [{ name: 'personal' }] })
    apiGet.mockReturnValueOnce(new Promise(resolve => { finishOld = resolve }))
    apiGet.mockReturnValueOnce(new Promise(resolve => { finishNew = resolve }))
    await store.createWorkspace({ name: 'a' })
    await store.createWorkspace({ name: 'b' })
    finishOld({ workspaces: [{ name: 'old' }] })
    await Promise.resolve()
    expect(store.workspaceRegistryStatus).toBe('loading')
    finishNew({ workspaces: [{ name: 'new' }] })
    await vi.waitFor(() => expect(store.workspaceRegistryStatus).toBe('ready'))
    expect(store.workspaces.map(w => w.name)).toEqual(['new'])
  })

  it('coalesces reads requested during a mutation into its post-settlement read', async () => {
    const store = useProjectStore()
    let finishMutation!: (value: unknown) => void
    apiPost.mockReturnValueOnce(new Promise(resolve => { finishMutation = resolve }))
    apiGet.mockResolvedValueOnce({ workspaces: [{ name: 'personal' }] })
    const mutation = store.createWorkspace({ name: 'new' })
    const first = store.fetchWorkspaces()
    const second = store.fetchWorkspaces()
    expect(apiGet).not.toHaveBeenCalled()
    finishMutation({ workspaces: [{ name: 'personal' }] })
    await mutation
    await Promise.all([first, second])
    expect(apiGet).toHaveBeenCalledTimes(1)
    expect(store.workspaceRegistryStatus).toBe('ready')
  })

  it('records registry success independently of a failed bootstrap project request', async () => {
    const store = useProjectStore()
    let finishRegistry!: (value: unknown) => void
    apiGet.mockImplementation((path: string) => {
      if (path === '/api/workspaces') return new Promise(resolve => { finishRegistry = resolve })
      if (path === '/api/projects') return Promise.reject(new Error('projects failed'))
      return Promise.resolve([])
    })
    await expect(store.fetchAll()).rejects.toThrow('projects failed')
    expect(store.workspaceRegistryStatus).toBe('loading')
    finishRegistry({ workspaces: [{ name: 'personal' }] })
    await vi.waitFor(() => expect(store.workspaceRegistryStatus).toBe('ready'))
    expect(store.chatsHealth.status).toBe('unavailable')
  })

  it.each(['/api/projects', '/api/chats?active_only=1'])(
    'publishes a delayed workspace success after bootstrap %s fails',
    async failedPath => {
      const store = useProjectStore()
      const workspace = deferred<unknown>()
      const unrelated = deferred<unknown>()
      const unhandled = vi.fn()
      window.addEventListener('unhandledrejection', unhandled)
      apiGet.mockImplementation((path: string) => {
        if (path === '/api/workspaces') return workspace.promise
        if (path === failedPath) return unrelated.promise
        return Promise.resolve([])
      })
      const bootstrap = store.fetchAll()
      await vi.waitFor(() => expect(apiGet).toHaveBeenCalledWith(failedPath))
      unrelated.reject(new Error('unrelated failure'))
      await expect(bootstrap).rejects.toThrow('unrelated failure')
      expect(store.workspaceRegistryStatus).toBe('loading')
      workspace.resolve({ workspaces: [{ name: 'personal' }] })
      await vi.waitFor(() => expect(store.workspaceRegistryStatus).toBe('ready'))
      expect(store.workspaces.map(w => w.name)).toEqual(['personal'])
      expect(store.chatsHealth.status).toBe('unavailable')
      expect(unhandled).not.toHaveBeenCalled()
      window.removeEventListener('unhandledrejection', unhandled)
    },
  )

  it.each(['/api/projects', '/api/chats?active_only=1'])(
    'publishes workspace success while bootstrap %s is still pending',
    async delayedPath => {
      const store = useProjectStore()
      const unrelated = deferred<unknown>()
      apiGet.mockImplementation((path: string) => {
        if (path === '/api/workspaces') return Promise.resolve({ workspaces: [{ name: 'personal' }] })
        if (path === delayedPath) return unrelated.promise
        return Promise.resolve([])
      })
      const bootstrap = store.fetchAll()
      await vi.waitFor(() => expect(store.workspaceRegistryStatus).toBe('ready'))
      expect(store.activeWorkspace).toBe('personal')
      unrelated.reject(new Error('later failure'))
      await expect(bootstrap).rejects.toThrow('later failure')
      expect(store.workspaceRegistryStatus).toBe('ready')
      expect(store.chatsHealth.status).toBe('unavailable')
    },
  )

  it('keeps workspace readiness independent of a failed refresh projects request', async () => {
    const store = useProjectStore()
    const workspace = deferred<unknown>()
    apiGet.mockImplementation((path: string) => {
      if (path === '/api/workspaces') return workspace.promise
      if (path === '/api/projects') return Promise.reject(new Error('projects unavailable'))
      return Promise.resolve([])
    })
    await expect(store.refreshWorkspaceRegistry()).rejects.toThrow('projects unavailable')
    expect(store.workspaceRegistryStatus).toBe('loading')
    expect(store.workspaceRegistryRevision).toBe(0)
    workspace.resolve({ workspaces: [{ name: 'personal' }] })
    await vi.waitFor(() => expect(store.workspaceRegistryStatus).toBe('ready'))
    expect(store.workspaceRegistryRevision).toBe(0)
    expect(store.workspaceRegistryError).toBe('')
  })

  it.each(['/api/projects', '/api/chats?active_only=1'])(
    'handles a late workspace rejection after bootstrap %s fails first',
    async failedPath => {
      const store = useProjectStore()
      const workspace = deferred<unknown>()
      const unhandled = vi.fn()
      window.addEventListener('unhandledrejection', unhandled)
      apiGet.mockImplementation((path: string) => {
        if (path === '/api/workspaces') return workspace.promise
        if (path === failedPath) return Promise.reject(new Error('unrelated failure'))
        return Promise.resolve([])
      })
      await expect(store.fetchAll()).rejects.toThrow('unrelated failure')
      workspace.reject(new Error('private workspace error'))
      await vi.waitFor(() => expect(store.workspaceRegistryStatus).toBe('error'))
      expect(store.workspaceRegistryError).not.toContain('private workspace error')
      expect(store.chatsHealth.status).toBe('unavailable')
      expect(unhandled).not.toHaveBeenCalled()
      window.removeEventListener('unhandledrejection', unhandled)
    },
  )

  it.each(['/api/projects', '/api/chats?active_only=1'])(
    'records a workspace failure while unrelated bootstrap %s succeeds later',
    async delayedPath => {
      const store = useProjectStore()
      const workspace = deferred<unknown>()
      const unrelated = deferred<unknown>()
      apiGet.mockImplementation((path: string) => {
        if (path === '/api/workspaces') return workspace.promise
        if (path === delayedPath) return unrelated.promise
        return Promise.resolve([])
      })
      const bootstrap = store.fetchAll()
      await vi.waitFor(() => expect(apiGet).toHaveBeenCalledWith(delayedPath))
      workspace.reject(new Error('workspace failure'))
      await expect(bootstrap).rejects.toThrow('workspace failure')
      expect(store.workspaceRegistryStatus).toBe('error')
      expect(store.chatsHealth.status).toBe('unavailable')
      unrelated.resolve([])
      await Promise.resolve()
      expect(store.workspaceRegistryStatus).toBe('error')
    },
  )

  it('rereads after an ambiguous mutation failure and preserves its rejection', async () => {
    const store = useProjectStore()
    let finishRead!: (value: unknown) => void
    apiPost.mockRejectedValueOnce(new Error('mutation failed'))
    apiGet.mockReturnValueOnce(new Promise(resolve => { finishRead = resolve }))
    await expect(store.createWorkspace({ name: 'new' })).rejects.toThrow('mutation failed')
    expect(store.workspaceRegistryStatus).toBe('loading')
    finishRead({ workspaces: [{ name: 'new' }] })
    await vi.waitFor(() => expect(store.workspaceRegistryStatus).toBe('ready'))
    expect(store.workspaces.map(w => w.name)).toEqual(['new'])
  })

  it.each(['create', 'update', 'archive', 'restore', 'reorder'] as const)(
    'rereads after a malformed %s response without changing its return value',
    async operation => {
      const store = useProjectStore()
      apiGet.mockResolvedValueOnce({ workspaces: [{ name: 'personal' }] })
      await store.fetchWorkspaces()
      let finishRead!: (value: unknown) => void
      apiGet.mockReturnValueOnce(new Promise(resolve => { finishRead = resolve }))
      const response = { workspaces: null }
      apiPost.mockResolvedValueOnce(response)
      apiPatch.mockResolvedValueOnce(response)
      const result = operation === 'create' ? await store.createWorkspace({ name: 'new' })
        : operation === 'update' ? await store.updateWorkspace('personal', {})
          : operation === 'archive' ? await store.archiveWorkspace('personal')
            : operation === 'restore' ? await store.restoreArchivedWorkspace('id')
              : await store.reorderWorkspaces(['personal'])
      expect(result).toBe(response)
      expect(store.workspaceRegistryStatus).toBe('loading')
      finishRead({ workspaces: [{ name: 'personal' }] })
      await vi.waitFor(() => expect(store.workspaceRegistryStatus).toBe('ready'))
    },
  )

  it.each(['rename', 'archive'] as const)(
    'fences an older GET across a successful %s and publishes the reconciled selection',
    async operation => {
      const store = useProjectStore()
      apiGet.mockResolvedValueOnce({ workspaces: [{ name: 'personal' }, { name: 'work' }] })
      await store.fetchWorkspaces()
      const old = deferred<unknown>()
      const fresh = deferred<unknown>()
      apiGet.mockReturnValueOnce(old.promise)
      apiGet.mockReturnValueOnce(fresh.promise)
      const oldRead = store.fetchWorkspaces()
      const response = operation === 'rename'
        ? { workspaces: [{ name: 'renamed' }, { name: 'work' }], renamed: { from: 'personal', to: 'renamed' } }
        : { workspaces: [{ name: 'work' }], active: 'work', archived: { path: '/archive' } }
      if (operation === 'rename') apiPatch.mockResolvedValueOnce(response)
      else apiPost.mockResolvedValueOnce(response)
      const result = operation === 'rename'
        ? await store.updateWorkspace('personal', { name: 'renamed' })
        : await store.archiveWorkspace('personal')
      expect(result).toBe(response)
      const active = operation === 'rename' ? 'renamed' : 'work'
      expect(store.activeWorkspace).toBe(active)
      expect(store.workspaceRegistryStatus).toBe('loading')
      old.resolve({ workspaces: [{ name: 'personal' }], active: 'personal' })
      await oldRead
      expect(store.activeWorkspace).toBe(active)
      expect(store.workspaceRegistryStatus).toBe('loading')
      const ready: Array<[string, string[]]> = []
      const stop = watch(() => store.workspaceRegistryStatus, status => {
        if (status === 'ready') ready.push([store.activeWorkspace, store.workspaces.map(w => w.name)])
      }, { flush: 'sync' })
      fresh.resolve(response)
      await vi.waitFor(() => expect(store.workspaceRegistryStatus).toBe('ready'))
      expect(ready).toEqual([[active, response.workspaces.map(w => w.name)]])
      stop()
    },
  )

  it.each(['create', 'update', 'archive', 'restore', 'reorder'] as const)(
    'keeps a failed %s non-authoritative until its post-settlement GET',
    async operation => {
      const store = useProjectStore()
      apiGet.mockResolvedValueOnce({ workspaces: [{ name: 'personal' }] })
      await store.fetchWorkspaces()
      const fresh = deferred<unknown>()
      apiGet.mockReturnValueOnce(fresh.promise)
      apiPost.mockRejectedValueOnce(new Error('ambiguous failure'))
      apiPatch.mockRejectedValueOnce(new Error('ambiguous failure'))
      const result = operation === 'create' ? store.createWorkspace({ name: 'new' })
        : operation === 'update' ? store.updateWorkspace('personal', {})
          : operation === 'archive' ? store.archiveWorkspace('personal')
            : operation === 'restore' ? store.restoreArchivedWorkspace('id')
              : store.reorderWorkspaces(['personal'])
      await expect(result).rejects.toThrow('ambiguous failure')
      expect(store.workspaceRegistryStatus).toBe('loading')
      fresh.resolve({ workspaces: [{ name: 'committed' }] })
      await vi.waitFor(() => expect(store.workspaceRegistryStatus).toBe('ready'))
      expect(store.workspaces.map(w => w.name)).toEqual(['committed'])
    },
  )

  it.each(['create', 'update', 'archive', 'restore', 'reorder'] as const)(
    'returns a successful %s response without certifying it',
    async operation => {
      const store = useProjectStore()
      apiGet.mockResolvedValueOnce({ workspaces: [{ name: 'personal' }] })
      await store.fetchWorkspaces()
      const fresh = deferred<unknown>()
      apiGet.mockReturnValueOnce(fresh.promise)
      const response = { workspaces: [{ name: 'personal' }, { name: 'response-only' }] }
      apiPost.mockResolvedValueOnce(response)
      apiPatch.mockResolvedValueOnce(response)
      const result = operation === 'create' ? await store.createWorkspace({ name: 'new' })
        : operation === 'update' ? await store.updateWorkspace('personal', {})
          : operation === 'archive' ? await store.archiveWorkspace('personal')
            : operation === 'restore' ? await store.restoreArchivedWorkspace('id')
              : await store.reorderWorkspaces(['personal'])
      expect(result).toBe(response)
      expect(store.workspaceRegistryStatus).toBe('loading')
      fresh.resolve({ workspaces: [{ name: 'final' }] })
      await vi.waitFor(() => expect(store.workspaceRegistryStatus).toBe('ready'))
      expect(store.workspaces.map(w => w.name)).toEqual(['final'])
    },
  )

  it('publishes ready only after reconciling the active name', async () => {
    const store = useProjectStore()
    store.activeWorkspace = 'outdated'
    const ready: Array<[string, string[]]> = []
    const stop = watch(() => store.workspaceRegistryStatus, status => {
      if (status === 'ready') ready.push([store.activeWorkspace, store.workspaces.map(w => w.name)])
    }, { flush: 'sync' })
    apiGet.mockResolvedValueOnce({ workspaces: [{ name: 'personal' }], active: 'personal' })
    await store.fetchWorkspaces()
    expect(ready).toEqual([['personal', ['personal']]])
    stop()
  })

  it('does not adjust selection if a synchronous subscriber starts a newer mutation', async () => {
    const store = useProjectStore()
    store.activeWorkspace = 'personal'
    let finishMutation!: (value: unknown) => void
    apiPost.mockReturnValueOnce(new Promise(resolve => { finishMutation = resolve }))
    let mutation: Promise<unknown> | undefined
    const stop = watch(() => store.workspaces, () => {
      if (!mutation) mutation = store.createWorkspace({ name: 'new' })
    }, { flush: 'sync' })
    apiGet.mockResolvedValueOnce({ workspaces: [{ name: 'old' }], active: 'old' })
    await store.fetchWorkspaces()
    expect(store.activeWorkspace).toBe('personal')
    stop()
    apiGet.mockResolvedValueOnce({ workspaces: [{ name: 'personal' }] })
    finishMutation({ workspaces: [{ name: 'personal' }] })
    await mutation
  })

  it('does not roll an old failed reorder back over a newer mutation', async () => {
    const store = useProjectStore()
    apiGet.mockResolvedValueOnce({ workspaces: [{ name: 'personal' }, { name: 'work' }] })
    await store.fetchWorkspaces()
    let rejectReorder!: (error: Error) => void
    apiPost.mockReturnValueOnce(new Promise((_resolve, reject) => { rejectReorder = reject }))
    apiPost.mockResolvedValueOnce({ workspaces: [{ name: 'personal' }, { name: 'work' }, { name: 'new' }] })
    const reorder = store.reorderWorkspaces(['work', 'personal'])
    await store.createWorkspace({ name: 'new' })
    expect(store.workspaces.map(w => w.name)).toEqual(['personal', 'work', 'new'])
    apiGet.mockResolvedValueOnce({ workspaces: [{ name: 'personal' }, { name: 'work' }, { name: 'new' }] })
    rejectReorder(new Error('failed'))
    await expect(reorder).rejects.toThrow('failed')
    expect(store.workspaces.map(w => w.name)).toEqual(['personal', 'work', 'new'])
    await vi.waitFor(() => expect(store.workspaceRegistryStatus).toBe('ready'))
  })

  it('fences a mutation started synchronously by a loading subscriber', async () => {
    const store = useProjectStore()
    apiGet.mockResolvedValueOnce({ workspaces: [{ name: 'personal' }] })
    await store.fetchWorkspaces()
    let finishFirst!: (value: unknown) => void
    let finishSecond!: (value: unknown) => void
    apiPost.mockReturnValueOnce(new Promise(resolve => { finishSecond = resolve }))
    apiPost.mockReturnValueOnce(new Promise(resolve => { finishFirst = resolve }))
    let second: Promise<unknown> | undefined
    const stop = watch(() => store.workspaceRegistryStatus, status => {
      if (status === 'loading' && !second) second = store.createWorkspace({ name: 'second' })
    }, { flush: 'sync' })
    const first = store.createWorkspace({ name: 'first' })
    stop()
    finishSecond({ workspaces: [{ name: 'second' }] })
    await second
    finishFirst({ workspaces: [{ name: 'stale' }] })
    let finishRead!: (value: unknown) => void
    apiGet.mockReturnValueOnce(new Promise(resolve => { finishRead = resolve }))
    await first
    expect(store.workspaces.map(w => w.name)).not.toContain('stale')
    finishRead({ workspaces: [{ name: 'final' }] })
    await vi.waitFor(() => expect(store.workspaceRegistryStatus).toBe('ready'))
  })
})

describe('continue recovery transport', () => {
  it('persists a server-issued receipt before submitting recovery', async () => {
    const store = useProjectStore()
    apiPost.mockImplementation(async (_path: string, body: { action: string; request_id?: string }) => {
      if (body.action === 'issue_recovery_request') return { request_id: 'server-id', expires: Date.now() / 1000 + 900 }
      expect(body.request_id).toBe('server-id')
      expect(localStorage.getItem('ciao-unknown-recovery:chat-a:server-id')).toBe('1')
      return { request_id: 'server-id', status: 'completed', result: { http_status: 200 } }
    })
    apiGet.mockResolvedValue({ chat_id: 'chat-a' })
    await store.continueRecovery('chat-a', 'failure', false)
  })

  it('does not dispatch with an already expired receipt', async () => {
    const store = useProjectStore()
    apiPost.mockResolvedValueOnce({ request_id: 'expired', expires: Date.now() / 1000 - 1 })
    await expect(store.continueRecovery('chat-a', 'failure', false)).rejects.toThrow('expired')
    expect(apiPost).toHaveBeenCalledTimes(1)
    expect(localStorage.getItem('ciao-unknown-recovery:chat-a:expired')).toBeNull()
  })

  it('does not dispatch if the issued receipt cannot be persisted', async () => {
    const store = useProjectStore()
    issueReceipt()
    vi.mocked(localStorage.setItem).mockImplementationOnce(() => { throw new Error('storage full') })
    await expect(store.continueRecovery('chat-a', 'failure', false)).rejects.toThrow('safety state cannot be saved')
    expect(apiPost).toHaveBeenCalledTimes(1)
  })

  it('holds the cross-tab lock while a receipt is being issued', async () => {
    const first = useProjectStore()
    setActivePinia(createPinia())
    const second = useProjectStore()
    let rejectIssue!: (error: Error) => void
    apiPost.mockReturnValueOnce(new Promise((_resolve, reject) => { rejectIssue = reject }))
    const pending = first.continueRecovery('chat-a', 'failure', false)
    await vi.waitFor(() => expect(apiPost).toHaveBeenCalledTimes(1))
    await expect(second.continueRecovery('chat-a', 'failure', false)).rejects.toThrow('in progress')
    await expect(second.acknowledgeRecoveryReconciled('chat-a')).rejects.toThrow('in progress')
    rejectIssue(new Error('issue failed'))
    await expect(pending).rejects.toThrow('issue failed')
    expect(apiPost).toHaveBeenCalledTimes(1)
  })

  it('fails closed when issuing a receipt is at capacity', async () => {
    const store = useProjectStore()
    apiPost.mockRejectedValueOnce(Object.assign(new Error('journal full'), { status: 503 }))
    await expect(store.continueRecovery('chat-a', 'failure', false)).rejects.toThrow('journal full')
    expect(apiPost).toHaveBeenCalledTimes(1)
    expect(store.unknownRecoveryOutcomes['chat-a']).toBeUndefined()
  })

  it('retains a marker if its expired receipt cannot be reconciled', async () => {
    const store = useProjectStore()
    localStorage.setItem('ciao-unknown-recovery:chat-a:expired', '1')
    apiPost.mockRejectedValueOnce(Object.assign(new Error('receipt expired'), { status: 409 }))
    await expect(store.acknowledgeRecoveryReconciled('chat-a')).rejects.toThrow('receipt expired')
    expect(localStorage.getItem('ciao-unknown-recovery:chat-a:expired')).toBe('1')
  })
  it('requires an empty slot and refreshes a competing schedule after a literal set conflict', async () => {
    const store = useProjectStore()
    store.chats = [{ chat_id: 'literal-chat', retry: null } as ChatInfo]
    apiPost.mockRejectedValueOnce(Object.assign(new Error('slot occupied'), { status: 409 }))
    apiGet.mockResolvedValueOnce({ chat_id: 'literal-chat', retry: { status: 'pending', mode: 'literal', schedule_id: 'other' } })
    await expect(store.setChatRetry('literal-chat', 'task', ['image'])).rejects.toThrow('slot occupied')
    expect(apiPost).toHaveBeenCalledExactlyOnceWith('/api/chats/literal-chat/retry', {
      action: 'set', prompt: 'task', images: ['image'], require_empty: true,
    })
    expect(store.chats[0].retry?.schedule_id).toBe('other')
  })
  it.each([['try_now', 'tryChatRetryNow'], ['stop', 'stopChatRetry']] as const)(
    'refreshes a replacement after a guarded literal %s conflict without reissuing it',
    async (action, method) => {
      const store = useProjectStore()
      const retry = { status: 'pending', mode: 'literal', schedule_id: 'old', next_at: '', last_error: '', attempts: 0, interval_seconds: 3600 } as const
      store.chats = [{ chat_id: 'literal-chat', retry } as ChatInfo]
      apiPost.mockRejectedValueOnce(Object.assign(new Error('changed'), { status: 409 }))
      apiGet.mockResolvedValueOnce({ chat_id: 'literal-chat', retry: { ...retry, schedule_id: 'new' } })
      await expect(store[method]('literal-chat', 'old')).rejects.toThrow('changed')
      expect(apiPost).toHaveBeenCalledExactlyOnceWith('/api/chats/literal-chat/retry', { action, schedule_id: 'old' })
      expect(store.chats[0].retry?.schedule_id).toBe('new')
    },
  )

  it('never submits a literal action without a schedule identity', async () => {
    const store = useProjectStore()
    await expect(store.stopChatRetry('literal-chat', '')).rejects.toThrow('identity')
    await expect(store.tryChatRetryNow('literal-chat', '')).rejects.toThrow('identity')
    expect(apiPost).not.toHaveBeenCalled()
  })

  it('tombstones the exact abandoned request before clearing its marker, blocking delayed delivery', async () => {
    const first = useProjectStore()
    let delayed: Record<string, string> = {}
    const journal = new Map<string, 'cancelled' | 'in_progress'>()
    let actionStarted = false
    const deliver = (body: Record<string, string>) => {
      if (journal.has(body.request_id)) return { status: 409 }
      journal.set(body.request_id, 'in_progress')
      actionStarted = true
      return { status: 200 }
    }
    apiPost.mockImplementation(async (_path: string, body: Record<string, string>) => {
      if (body.action === 'issue_recovery_request') return { request_id: 'issued-id', expires: Date.now() / 1000 + 900 }
      if (body.action === 'continue_recovery') {
        delayed = body
        throw new Error('tab died before delivery')
      }
      if (body.action === 'recovery_request_status') {
        expect(body.request_id).toBe(delayed.request_id)
        if (!journal.has(body.request_id)) journal.set(body.request_id, 'cancelled')
        return { request_id: body.request_id, status: 'cancelled' }
      }
      if (body.action === 'recovery_status') return { status: 'stopped', recovery_state: '' }
      throw new Error('unexpected action')
    })
    await expect(first.continueRecovery('chat-a', 'failure-a', false)).rejects.toThrow('tab died')
    expect(delayed.request_id).toBeTruthy()
    setActivePinia(createPinia())
    const reloaded = useProjectStore()
    await reloaded.acknowledgeRecoveryReconciled('chat-a')
    expect(journal.get(delayed.request_id)).toBe('cancelled')
    expect(reloaded.unknownRecoveryOutcomes['chat-a']).toBeUndefined()
    expect(deliver(delayed)).toEqual({ status: 409 })
    expect(actionStarted).toBe(false)
  })

  it.each(['in_progress', 'unknown'])('keeps the marker when the request status is %s', async status => {
    const store = useProjectStore()
    localStorage.setItem('ciao-unknown-recovery:chat-a:request-a', '1')
    apiPost.mockResolvedValueOnce({ request_id: 'request-a', status })
    await expect(store.acknowledgeRecoveryReconciled('chat-a')).rejects.toThrow(/in progress|unknown/)
    expect(localStorage.getItem('ciao-unknown-recovery:chat-a:request-a')).toBe('1')
    expect(apiPost).toHaveBeenCalledTimes(1)
  })

  it('retains the marker and surfaces a journal capacity error during reconciliation', async () => {
    const store = useProjectStore()
    localStorage.setItem('ciao-unknown-recovery:chat-a:request-a', '1')
    apiPost.mockRejectedValueOnce(Object.assign(new Error('journal unavailable'), { status: 503 }))
    await expect(store.acknowledgeRecoveryReconciled('chat-a')).rejects.toThrow('journal unavailable')
    expect(localStorage.getItem('ciao-unknown-recovery:chat-a:request-a')).toBe('1')
    expect(apiPost).toHaveBeenCalledExactlyOnceWith('/api/chats/chat-a/retry', { action: 'recovery_request_status', request_id: 'request-a' })
  })

  it('retains the marker and surfaces a journal capacity error during submission', async () => {
    const store = useProjectStore()
    issueReceipt()
    apiPost.mockRejectedValueOnce(Object.assign(new Error('journal unavailable'), { status: 503, payload: { status: 'unknown' } }))
    await expect(store.continueRecovery('chat-a', 'failure-a', false)).rejects.toThrow('journal unavailable')
    expect(store.unknownRecoveryOutcomes['chat-a']).toBe(true)
    expect(Object.keys(localStorageData).some(key => key.startsWith('ciao-unknown-recovery:chat-a:'))).toBe(true)
  })

  it('sends the captured failure identity and unique request IDs for recovery', async () => {
    const store = useProjectStore()
    let issued = 0
    apiPost.mockImplementation(async (_path: string, body: { action: string; request_id: string }) => body.action === 'issue_recovery_request'
      ? { request_id: `issued-${++issued}`, expires: Date.now() / 1000 + 900 }
      : { request_id: body.request_id, status: 'completed', result: { http_status: 200 } })
    apiGet.mockResolvedValue({ chat_id: 'recovery-chat' })
    await store.continueRecovery('recovery-chat', 'failure-1', false)
    await store.continueRecovery('recovery-chat', 'failure-1', true)
    expect(apiPost).toHaveBeenNthCalledWith(2, '/api/chats/recovery-chat/retry', {
      action: 'continue_recovery', failure_id: 'failure-1', request_id: expect.any(String),
    })
    expect(apiPost).toHaveBeenNthCalledWith(4, '/api/chats/recovery-chat/retry', {
      action: 'continue_recovery_now', failure_id: 'failure-1', request_id: expect.any(String),
    })
    expect(apiPost.mock.calls[1][1].request_id).not.toBe(apiPost.mock.calls[3][1].request_id)
  })

  it('propagates conflicts without stopping or retrying literally', async () => {
    const store = useProjectStore()
    issueReceipt()
    apiPost.mockRejectedValueOnce(new Error('conflict'))
    await expect(store.continueRecovery('recovery-chat', 'stale', true)).rejects.toThrow('conflict')
    expect(apiPost).toHaveBeenCalledTimes(2)
  })

  it('blocks further opt-ins after an unknown outcome and checks disk status only on request', async () => {
    const store = useProjectStore()
    issueReceipt()
    apiPost.mockRejectedValueOnce(Object.assign(new Error('outcome unknown'), {
      payload: { code: 'recovery_outcome_unknown' },
    }))
    await expect(store.continueRecovery('recovery-chat', 'failure-1', false)).rejects.toThrow()
    await expect(store.continueRecovery('recovery-chat', 'failure-1', true)).rejects.toThrow('outcome is unknown')
    expect(apiPost).toHaveBeenCalledTimes(2)
    apiPost.mockResolvedValueOnce({ status: 'pending', mode: 'continue_recovery', recovery_state: 'prepared' })
    expect(await store.checkRecoveryStatus('recovery-chat')).toMatchObject({ recovery_state: 'prepared' })
    expect(apiPost).toHaveBeenLastCalledWith('/api/chats/recovery-chat/retry', { action: 'recovery_status' })
    await expect(store.continueRecovery('recovery-chat', 'failure-1', true)).rejects.toThrow('outcome is unknown')
    setActivePinia(createPinia())
    const reloaded = useProjectStore()
    expect(reloaded.unknownRecoveryOutcomes['recovery-chat']).toBe(true)
    await expect(reloaded.continueRecovery('recovery-chat', 'failure-1', false)).rejects.toThrow('outcome is unknown')
  })

  it('preserves overlapping unknown outcomes from independent stores', async () => {
    const first = useProjectStore()
    setActivePinia(createPinia())
    const second = useProjectStore()
    let finish!: (value: unknown) => void
    apiPost.mockImplementation(async (path: string, body: { action: string }) => {
      if (body.action === 'issue_recovery_request') return { request_id: path.includes('chat-a') ? 'issued-a' : 'issued-b', expires: Date.now() / 1000 + 900 }
      if (path.includes('chat-a')) return new Promise(resolve => { finish = resolve })
      throw new Error('network lost')
    })
    const pending = first.continueRecovery('chat-a', 'failure-a', false)
    await expect(second.continueRecovery('chat-b', 'failure-b', false)).rejects.toThrow()
    const requestId = 'issued-a'
    apiGet.mockResolvedValueOnce({ chat_id: 'chat-a' })
    finish({ request_id: requestId, status: 'completed', result: { http_status: 200 } })
    await pending
    setActivePinia(createPinia())
    const reloaded = useProjectStore()
    expect(reloaded.unknownRecoveryOutcomes['chat-b']).toBe(true)
    await expect(reloaded.continueRecovery('chat-b', 'failure-b', false)).rejects.toThrow('outcome is unknown')
  })

  it('cannot reconcile while another store has a request in flight', async () => {
    const first = useProjectStore()
    setActivePinia(createPinia())
    const second = useProjectStore()
    let fail!: (reason: Error) => void
    issueReceipt()
    apiPost.mockReturnValueOnce(new Promise((_resolve, reject) => { fail = reject }))
    const pending = first.continueRecovery('chat-a', 'failure-a', false)
    await vi.waitFor(() => expect(apiPost).toHaveBeenCalledTimes(2))
    await expect(second.acknowledgeRecoveryReconciled('chat-a')).rejects.toThrow(/in progress/i)
    expect(apiPost).toHaveBeenCalledTimes(2)
    expect(Object.keys(localStorageData).some(key => key.startsWith('ciao-unknown-recovery:chat-a:'))).toBe(true)
    fail(new Error('network lost'))
    await expect(pending).rejects.toThrow('network lost')
    expect(Object.keys(localStorageData).some(key => key.startsWith('ciao-unknown-recovery:chat-a:'))).toBe(true)
    apiPost.mockImplementationOnce(async (_path: string, body: { request_id: string }) => ({ request_id: body.request_id, status: 'cancelled' }))
    apiPost.mockResolvedValueOnce({ status: 'stopped', mode: 'literal', recovery_state: '' })
    await second.acknowledgeRecoveryReconciled('chat-a')
    expect(Object.keys(localStorageData).some(key => key.startsWith('ciao-unknown-recovery:chat-a:'))).toBe(false)
  })

  it('fails closed when cross-tab locks are unavailable', async () => {
    Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined })
    const store = useProjectStore()
    await expect(store.continueRecovery('chat-a', 'failure-a', false)).rejects.toThrow(/coordination/)
    await expect(store.acknowledgeRecoveryReconciled('chat-a')).rejects.toThrow(/coordination/)
    expect(apiPost).not.toHaveBeenCalled()
  })

  it('refreshes a conflicting pending retry without stopping it', async () => {
    const store = useProjectStore()
    issueReceipt()
    store.chats = [{ chat_id: 'recovery-chat', failure_id: 'failure-1' } as ChatInfo]
    apiPost.mockRejectedValueOnce(Object.assign(new Error('conflict'), { status: 409 }))
    apiGet.mockResolvedValueOnce({ chat_id: 'recovery-chat', failure_id: 'failure-1', retry: { status: 'pending', mode: 'literal' } })
    await expect(store.continueRecovery('recovery-chat', 'failure-1', false)).rejects.toThrow('conflict')
    expect(store.chats[0].retry).toMatchObject({ status: 'pending', mode: 'literal' })
    expect(apiPost).toHaveBeenCalledTimes(2)
  })

  it('does not overwrite a newer retry event with an older conflict refresh', async () => {
    const store = useProjectStore()
    issueReceipt()
    store.chats = [{ chat_id: 'recovery-chat', failure_id: 'failure-1' } as ChatInfo]
    let resolve!: (value: unknown) => void
    apiPost.mockRejectedValueOnce(Object.assign(new Error('conflict'), { status: 409 }))
    apiGet.mockReturnValueOnce(new Promise(r => { resolve = r }))
    const request = store.continueRecovery('recovery-chat', 'failure-1', false)
    await vi.waitFor(() => expect(apiGet).toHaveBeenCalled())
    store.chats[0].retry = { status: 'pending', mode: 'literal', attempts: 2, last_error: '', next_at: '', interval_seconds: 3600 }
    resolve({ chat_id: 'recovery-chat', failure_id: 'failure-1', retry: { status: 'pending', mode: 'continue_recovery' } })
    await expect(request).rejects.toThrow('conflict')
    expect(store.chats[0].retry?.mode).toBe('literal')
  })

  it('clears an unknown outcome only after an explicit reconciliation and a safe disk status', async () => {
    const store = useProjectStore()
    store.unknownRecoveryOutcomes['recovery-chat'] = true
    apiPost.mockResolvedValueOnce({ status: 'pending', mode: 'continue_recovery', recovery_state: 'prepared' })
    await expect(store.acknowledgeRecoveryReconciled('recovery-chat')).rejects.toThrow('still pending')
    expect(store.unknownRecoveryOutcomes['recovery-chat']).toBe(true)
    apiPost.mockResolvedValueOnce({ status: 'stopped', mode: 'literal', recovery_state: '' })
    await store.acknowledgeRecoveryReconciled('recovery-chat')
    expect(store.unknownRecoveryOutcomes['recovery-chat']).toBeUndefined()
    expect(Object.keys(localStorageData).filter(key => key.startsWith('ciao-unknown-recovery:'))).toEqual([])
  })

  it('stops only the observed recovery id and leaves a refused schedule intact', async () => {
    const store = useProjectStore()
    store.chats = [{ chat_id: 'recovery-chat', retry: { status: 'pending', mode: 'continue_recovery' } } as ChatInfo]
    apiPost.mockRejectedValueOnce(Object.assign(new Error('changed or in flight'), { status: 409 }))
    await expect(store.stopRecovery('recovery-chat', 'observed-id')).rejects.toThrow('changed or in flight')
    expect(apiPost).toHaveBeenCalledWith('/api/chats/recovery-chat/retry', { action: 'stop_recovery', recovery_id: 'observed-id' })
    expect(store.chats[0].retry?.status).toBe('pending')
  })

  it('records an in-flight attempt before sending and keeps an ambiguous 409 blocked', async () => {
    const store = useProjectStore()
    issueReceipt()
    apiPost.mockImplementationOnce(async () => {
      expect(Object.keys(localStorageData).some(key => key.startsWith('ciao-unknown-recovery:recovery-chat:'))).toBe(true)
      throw Object.assign(new Error('recovery not started'), { status: 409, payload: { error: 'recovery not started' } })
    })
    apiGet.mockRejectedValueOnce(new Error('unavailable'))
    await expect(store.continueRecovery('recovery-chat', 'failure-1', true)).rejects.toThrow('recovery not started')
    expect(store.unknownRecoveryOutcomes['recovery-chat']).toBe(true)
  })
})

const apiGet = vi.hoisted(() => vi.fn())
const apiPost = vi.hoisted(() => vi.fn())
function issueReceipt(id = 'issued-id') {
  apiPost.mockResolvedValueOnce({ request_id: id, expires: Date.now() / 1000 + 900 })
}
const apiPatch = vi.hoisted(() => vi.fn())
const apiDel = vi.hoisted(() => vi.fn())
const reloadWhenServerReady = vi.hoisted(() =>
  // Signature mirrors the real one so a caller can be checked for the signal
  // it hands over.
  vi.fn((_timeoutMs?: number, _signal?: AbortSignal) => Promise.resolve())
)

vi.mock('../lib/api', () => ({
  api: {
    get: apiGet,
    post: apiPost,
    patch: apiPatch,
    del: apiDel,
  },
}))

vi.mock('../lib/serverRestart', async () => {
  const actual = await vi.importActual<typeof import('../lib/serverRestart')>('../lib/serverRestart')
  return {
    ...actual,
    reloadWhenServerReady,
  }
})

const routerPush = vi.hoisted(() => vi.fn())
vi.mock('../router', () => ({
  router: {
    push: routerPush,
    currentRoute: {
      value: {
        params: {},
        path: '/',
      }
    }
  }
}))

class FakeWebSocket {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSING = 2
  static CLOSED = 3

  readyState = FakeWebSocket.OPEN
  onmessage: ((event: { data: string }) => void) | null = null
  onclose: ((event: CloseEvent) => void) | null = null
  onerror: (() => void) | null = null

  // The store distinguishes a socket that completed its handshake from one
  // rejected during it (auth 403 / origin reject), and only fast-reconnects
  // the former. This fake connects instantly, so fire onopen as soon as the
  // store attaches its handler; otherwise every simulated drop looks like a
  // failed handshake and takes the slow backoff path.
  #onopen: (() => void) | null = null
  get onopen() { return this.#onopen }
  set onopen(fn: (() => void) | null) {
    this.#onopen = fn
    fn?.()
  }

  constructor(public url: string) {
    fakeSockets.push(this)
  }

  send = vi.fn()

  // `code` is the close code the server sent: 4001/4400 (no session) and 4003
  // (origin refused) are refusals the store must not re-dial.
  close(code?: number) {
    this.readyState = FakeWebSocket.CLOSED
    this.onclose?.({ code } as CloseEvent)
  }
}

let fakeSockets: FakeWebSocket[] = []
let localStorageData: Record<string, string> = {}

// Pinia does not dispose the instance it replaces, so without this every store
// a test creates stays alive for the rest of the file — including the intervals
// and listeners it registered, which then fire on the real clock and add
// requests to tests that are counting them under fake timers.
//
// Tracking every pinia rather than asking for the active one: a test that swaps
// the pinia mid-run (see "persists the dismissal across store recreation") left
// its first store attached to an instance nothing could reach afterwards, so
// disposing only the survivor let exactly the store under test leak.
type DisposablePinia = { _s: Map<string, { $dispose: () => void }> }
const piniasCreated: DisposablePinia[] = []

function createPinia(): ReturnType<typeof newPinia> {
  const pinia = newPinia()
  piniasCreated.push(pinia as unknown as DisposablePinia)
  return pinia
}

afterEach(() => {
  for (const pinia of piniasCreated.splice(0)) {
    pinia._s.forEach((store) => store.$dispose())
  }
})

beforeEach(() => {
  setActivePinia(createPinia())
  sessionStorage.clear()
  fakeSockets = []
  localStorageData = {}
  apiGet.mockReset()
  apiPost.mockReset()
  apiPatch.mockReset()
  apiDel.mockReset()
  reloadWhenServerReady.mockClear()
  const storage = {
    get length() { return Object.keys(localStorageData).length },
    key: vi.fn((index: number) => Object.keys(localStorageData)[index] ?? null),
    getItem: vi.fn((key: string) => localStorageData[key] ?? null),
    setItem: vi.fn((key: string, value: string) => { localStorageData[key] = value }),
    removeItem: vi.fn((key: string) => { delete localStorageData[key] }),
    clear: vi.fn(() => { localStorageData = {} }),
  }
  vi.stubGlobal('localStorage', storage)
  const held = new Set<string>()
  Object.defineProperty(navigator, 'locks', { configurable: true, value: {
    request: async (name: string, _options: unknown, callback: (lock: object | null) => Promise<unknown>) => {
      if (held.has(name)) return callback(null)
      held.add(name)
      try { return await callback({ name }) } finally { held.delete(name) }
    },
  } })
  Object.defineProperty(window, 'localStorage', { value: storage, configurable: true })
  Object.defineProperty(document, 'hasFocus', {
    value: vi.fn(() => true),
    configurable: true,
  })
  vi.stubGlobal('WebSocket', FakeWebSocket)
})

describe('chat mutation ordering', () => {
  function fullChat(chatId: string, fields: Partial<ChatInfo> = {}): ChatInfo {
    return {
      chat_id: chatId,
      project_id: 'project',
      title: 'Chat',
      model: 'sonnet',
      provider: 'claude',
      mode: 'normal',
      session_id: 'session',
      created_at: '2026-11-14T00:00:00Z',
      archived: false,
      ...fields,
    }
  }

  function deferred<T>() {
    let resolve!: (value: T) => void
    let reject!: (error: Error) => void
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
    return { promise, resolve, reject }
  }

  it.each([
    ['mode first', { mode: 'plan' }, { thinking_level: 'high' }],
    ['thinking first', { thinking_level: 'high' }, { mode: 'bypass' }],
  ] as const)('serializes mode and thinking updates for the same chat (%s)', async (_name, firstUpdate, secondUpdate) => {
    const store = useProjectStore()
    store.chats = [{ chat_id: 'same' } as ChatInfo]
    const firstResponse = deferred<ChatInfo>()
    const firstMode = 'mode' in firstUpdate ? firstUpdate.mode : undefined
    const secondMode = 'mode' in secondUpdate ? secondUpdate.mode : undefined
    const firstThinking = 'thinking_level' in firstUpdate ? firstUpdate.thinking_level : undefined
    const secondThinking = 'thinking_level' in secondUpdate ? secondUpdate.thinking_level : undefined
    const laterMode = secondMode || firstMode || 'normal'
    const laterThinking = secondThinking || firstThinking || 'medium'
    apiPatch.mockImplementationOnce(() => firstResponse.promise).mockResolvedValueOnce(fullChat('same', {
      mode: laterMode, thinking_level: laterThinking,
    }))
    const first = store.updateChat('same', firstUpdate)
    const second = store.updateChat('same', secondUpdate)
    await vi.waitFor(() => expect(apiPatch).toHaveBeenCalledTimes(1))
    expect(apiPatch).toHaveBeenNthCalledWith(1, '/api/chats/same', firstUpdate)
    firstResponse.resolve(fullChat('same', {
      mode: firstMode || 'normal',
      thinking_level: firstThinking || 'medium',
    }))
    await vi.waitFor(() => expect(apiPatch).toHaveBeenCalledTimes(2))
    expect(apiPatch).toHaveBeenNthCalledWith(2, '/api/chats/same', secondUpdate)
    await Promise.all([first, second])
    expect(store.chats.find(chat => chat.chat_id === 'same')).toMatchObject({
      mode: laterMode, thinking_level: laterThinking, provider: 'claude', model: 'sonnet',
    })
  })

  it('updates different chats independently', async () => {
    const store = useProjectStore()
    store.chats = [{ chat_id: 'chat-a' } as ChatInfo, { chat_id: 'chat-b' } as ChatInfo]
    const held = deferred<ChatInfo>()
    apiPatch.mockImplementationOnce(() => held.promise).mockResolvedValueOnce(fullChat('chat-b', { mode: 'plan' }))
    const a = store.updateChat('chat-a', { mode: 'normal' })
    await vi.waitFor(() => expect(apiPatch).toHaveBeenCalledTimes(1))
    const b = store.updateChat('chat-b', { mode: 'plan' })
    await vi.waitFor(() => expect(apiPatch).toHaveBeenCalledTimes(2))
    await b
    expect(store.chats.find(chat => chat.chat_id === 'chat-b')?.mode).toBe('plan')
    held.resolve(fullChat('chat-a', { mode: 'normal' }))
    await a
  })

  it('continues queued updates after a rejected update', async () => {
    const store = useProjectStore()
    store.chats = [{ chat_id: 'failure' } as ChatInfo]
    const held = deferred<ChatInfo>()
    apiPatch.mockImplementationOnce(() => held.promise).mockResolvedValueOnce(fullChat('failure', { mode: 'plan' }))
    const failed = store.updateChat('failure', { mode: 'normal' })
    const queued = store.updateChat('failure', { mode: 'plan' })
    await vi.waitFor(() => expect(apiPatch).toHaveBeenCalledTimes(1))
    held.reject(new Error('first update failed'))
    await expect(failed).rejects.toThrow('first update failed')
    await expect(queued).resolves.toBeUndefined()
    expect(apiPatch).toHaveBeenCalledTimes(2)
    expect(store.chats.find(chat => chat.chat_id === 'failure')?.mode).toBe('plan')
  })

  it('clears mode pending after success or failure and continues the queue', async () => {
    const store = useProjectStore()
    const firstResponse = deferred<ChatInfo>()
    const secondResponse = deferred<ChatInfo>()
    apiPatch.mockImplementationOnce(() => firstResponse.promise).mockImplementationOnce(() => secondResponse.promise)
    const failed = store.updateChat('pending', { mode: 'normal' })
    const queued = store.updateChat('pending', { mode: 'plan' })
    expect(store.pendingChatModeWrites.pending).toBe(2)
    await vi.waitFor(() => expect(apiPatch).toHaveBeenCalledTimes(1))
    firstResponse.reject(new Error('mode write failed'))
    await expect(failed).rejects.toThrow('mode write failed')
    expect(store.pendingChatModeWrites.pending).toBe(1)
    secondResponse.resolve({
      ...fullChat('pending', { mode: 'plan' }),
    })
    await queued
    expect(store.pendingChatModeWrites.pending).toBeUndefined()

    apiPatch.mockResolvedValueOnce(fullChat('pending', { mode: 'bypass' }))
    const success = store.updateChat('pending', { mode: 'bypass' })
    expect(store.pendingChatModeWrites.pending).toBe(1)
    await success
    expect(store.pendingChatModeWrites.pending).toBeUndefined()
  })

  it('counts multiple queued mode writes but not thinking writes', async () => {
    const store = useProjectStore()
    const thinkingResponse = deferred<ChatInfo>()
    apiPatch.mockImplementationOnce(() => thinkingResponse.promise)
    const thinkingOnly = store.updateChat('other', { thinking_level: 'high' })
    expect(store.pendingChatModeWrites.other).toBeUndefined()
    await vi.waitFor(() => expect(apiPatch).toHaveBeenCalledTimes(1))
    thinkingResponse.resolve({ chat_id: 'other', thinking_level: 'high' } as ChatInfo)
    await thinkingOnly

    apiPatch.mockReset()
    const held = deferred<ChatInfo>()
    const secondResponse = deferred<ChatInfo>()
    apiPatch.mockImplementationOnce(() => held.promise)
      .mockImplementationOnce(() => secondResponse.promise)
      .mockResolvedValueOnce(fullChat('count', { mode: 'auto' }))
      .mockResolvedValueOnce(fullChat('count', { mode: 'bypass' }))
    const first = store.updateChat('count', { mode: 'normal' })
    expect(store.pendingChatModeWrites.count).toBe(1)
    const second = store.updateChat('count', { mode: 'plan' })
    expect(store.pendingChatModeWrites.count).toBe(2)
    const third = store.updateChat('count', { mode: 'auto' })
    expect(store.pendingChatModeWrites.count).toBe(3)
    const thinking = store.updateChat('count', { thinking_level: 'high' })
    expect(store.pendingChatModeWrites.count).toBe(3)
    await vi.waitFor(() => expect(apiPatch).toHaveBeenCalledTimes(1))
    held.reject(new Error('first failed'))
    await expect(first).rejects.toThrow('first failed')
    expect(store.pendingChatModeWrites.count).toBe(2)
    secondResponse.resolve(fullChat('count', { mode: 'plan' }))
    await Promise.all([second, third, thinking])
    expect(store.pendingChatModeWrites.count).toBeUndefined()
    expect(apiPatch).toHaveBeenCalledTimes(4)
  })

  it.each(['post-first', 'patch-first'] as const)(
    'serializes handover and mode in both orders without stale chat replacement (%s)',
    async order => {
      const store = useProjectStore()
      const patch = deferred<ChatInfo>()
      const post = deferred<ChatInfo>()
      apiGet.mockResolvedValue([])
      apiPatch.mockImplementationOnce(() => patch.promise)
      apiPost.mockImplementationOnce(() => post.promise)
      let handover!: Promise<ChatInfo>
      let update!: Promise<void>
      if (order === 'post-first') {
        handover = store.handoverChat('combined', { provider: 'claude', model: 'sonnet' })
        await vi.waitFor(() => expect(apiPost).toHaveBeenCalledTimes(1))
        update = store.updateChat('combined', { mode: 'plan' })
        expect(apiPatch).not.toHaveBeenCalled()
        post.resolve(fullChat('combined', { provider: 'claude', model: 'sonnet', mode: 'normal' }))
        await vi.waitFor(() => expect(apiPatch).toHaveBeenCalledTimes(1))
        patch.resolve(fullChat('combined', { provider: 'claude', model: 'sonnet', mode: 'plan' }))
      } else {
        update = store.updateChat('combined', { mode: 'plan' })
        await vi.waitFor(() => expect(apiPatch).toHaveBeenCalledTimes(1))
        handover = store.handoverChat('combined', { provider: 'claude', model: 'sonnet' })
        expect(apiPost).not.toHaveBeenCalled()
        patch.resolve(fullChat('combined', { provider: 'opencode', model: 'old', mode: 'plan' }))
        await vi.waitFor(() => expect(apiPost).toHaveBeenCalledTimes(1))
        post.resolve(fullChat('combined', { provider: 'claude', model: 'sonnet', mode: 'plan' }))
      }
      await update
      await expect(handover).resolves.toMatchObject({ provider: 'claude', model: 'sonnet' })
      expect(store.chats.find(chat => chat.chat_id === 'combined')).toMatchObject({
        provider: 'claude', model: 'sonnet', mode: 'plan',
      })
    },
  )

  it('handover holds the queue through history load and reconnect', async () => {
    const store = useProjectStore()
    store.activeChatId = 'viewed'
    store.connectWs('viewed')
    const oldSocket = fakeSockets.at(-1)!
    const history = deferred<ChatMessage[]>()
    apiPost.mockResolvedValueOnce({ chat_id: 'viewed', provider: 'claude', model: 'sonnet' })
    apiGet.mockImplementationOnce(() => history.promise)
    const order: string[] = []
    apiPatch.mockImplementationOnce(() => {
      order.push('patch')
      return Promise.resolve({ chat_id: 'viewed', mode: 'plan' })
    })
    class ObservedWebSocket extends FakeWebSocket {
      constructor(url: string) {
        super(url)
        order.push('replacement socket')
      }
    }
    vi.stubGlobal('WebSocket', ObservedWebSocket)
    const handover = store.handoverChat('viewed', { provider: 'claude', model: 'sonnet' })
    await vi.waitFor(() => expect(apiGet).toHaveBeenCalledWith('/api/chats/viewed/messages?limit=50&activity=summary'))
    const update = store.updateChat('viewed', { mode: 'plan' })
    expect(apiPatch).not.toHaveBeenCalled()
    expect(oldSocket.readyState).toBe(FakeWebSocket.OPEN)
    expect(fakeSockets).toHaveLength(1)
    history.resolve([])
    await handover
    expect(oldSocket.readyState).toBe(FakeWebSocket.CLOSED)
    expect(fakeSockets).toHaveLength(2)
    await vi.waitFor(() => expect(apiPatch).toHaveBeenCalledTimes(1))
    expect(order.indexOf('replacement socket')).toBeGreaterThanOrEqual(0)
    expect(order.indexOf('replacement socket')).toBeLessThan(order.indexOf('patch'))
    await update
  })

  it('handover sends only the target and leaves the history to the engine', async () => {
    const store = useProjectStore()
    apiPost.mockResolvedValueOnce({ chat_id: 'server-history', provider: 'claude', model: 'sonnet' })
    apiGet.mockResolvedValue([])
    store.messages['server-history'] = [{ role: 'user', content: 'tail of a paged window', timestamp: '' }]
    await store.handoverChat('server-history', { provider: 'claude', model: 'sonnet' })
    expect(apiPost).toHaveBeenCalledWith('/api/chats/server-history/handover', {
      provider: 'claude', model: 'sonnet',
    })
  })

  it('releases the queue after a post-response handover failure', async () => {
    const store = useProjectStore()
    store.activeChatId = 'ws-failure'
    store.connectWs('ws-failure')
    const initialSocket = fakeSockets[0]
    apiPost.mockResolvedValueOnce({ chat_id: 'ws-failure', provider: 'claude', model: 'sonnet' })
    apiGet.mockResolvedValueOnce([])
    apiPatch.mockResolvedValueOnce({ chat_id: 'ws-failure', mode: 'plan' })
    class ThrowingWebSocket {
      constructor() { throw new Error('replacement socket failed') }
    }
    vi.stubGlobal('WebSocket', ThrowingWebSocket)
    const handover = store.handoverChat('ws-failure', { provider: 'claude', model: 'sonnet' })
    const update = store.updateChat('ws-failure', { mode: 'plan' })
    await expect(handover).rejects.toThrow('replacement socket failed')
    await expect(update).resolves.toBeUndefined()
    expect(initialSocket.readyState).toBe(FakeWebSocket.CLOSED)
    expect(apiPost).toHaveBeenCalledTimes(1)
    expect(apiPatch).toHaveBeenCalledTimes(1)
  })

  it('staged thinking after handover does not deadlock', async () => {
    const store = useProjectStore()
    apiGet.mockResolvedValue([])
    apiPost.mockResolvedValueOnce({ chat_id: 'thinking', provider: 'claude', model: 'sonnet' })
    apiPatch.mockResolvedValueOnce({ chat_id: 'thinking', thinking_level: 'high' })
    await store.handoverChat('thinking', { provider: 'claude', model: 'sonnet' })
    await expect(store.updateChat('thinking', { thinking_level: 'high' })).resolves.toBeUndefined()
    expect(apiPatch).toHaveBeenCalledWith('/api/chats/thinking', { thinking_level: 'high' })

    apiPost.mockRejectedValueOnce(new Error('handover rejected'))
    apiPatch.mockResolvedValueOnce({ chat_id: 'thinking', mode: 'bypass' })
    const rejected = store.handoverChat('thinking', { provider: 'claude', model: 'sonnet' })
    const mode = store.updateChat('thinking', { mode: 'bypass' })
    await expect(rejected).rejects.toThrow('handover rejected')
    await expect(mode).resolves.toBeUndefined()
    expect(store.chats.find(chat => chat.chat_id === 'thinking')?.mode).toBe('bypass')
  })
})

describe('chat websocket URL containment', () => {
  test('keeps a plain chat id verbatim', () => {
    const store = useProjectStore()
    store.activeChatId = 'c-plain'
    store.connectWs('c-plain')
    expect(fakeSockets[0].url).toBe('ws://localhost:3000/ws/chat/c-plain')
  })

  test('pins a hostile chat id into one encoded path segment', () => {
    // The id flows from server state; encoding it keeps `../`, `?` or `#`
    // inside it from rewriting the WebSocket path or authority.
    const store = useProjectStore()
    store.activeChatId = 'c-hostile'
    store.connectWs('../../evil?x=1#y')
    expect(fakeSockets[0].url).toBe('ws://localhost:3000/ws/chat/..%2F..%2Fevil%3Fx%3D1%23y')
  })
})

describe('setListIndex guard', () => {
  test('writes an in-range index', () => {
    const list = [{ n: 1 }, { n: 2 }]
    setListIndex(list, 1, { n: 9 })
    expect(list.map(x => x.n)).toEqual([1, 9])
    setListIndex(list, '0', { n: 8 }) // string index from stored data still lands
    expect(list.map(x => x.n)).toEqual([8, 9])
  })

  test('skips out-of-range and negative indices instead of extending the list', () => {
    const list = [{ n: 1 }]
    setListIndex(list, -1, { n: -1 })
    setListIndex(list, 1.5, { n: 2 })
    setListIndex(list, 5, { n: 3 })
    expect(list).toEqual([{ n: 1 }])
    expect(Object.keys(list)).toEqual(['0'])
  })

  test('never assigns prototype-hazardous keys onto the array', () => {
    const list: Array<{ n?: number; polluted?: boolean }> = [{ n: 1 }]
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      setListIndex(list, key as unknown as number, { polluted: true })
    }
    expect(list).toEqual([{ n: 1 }])
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    expect((list as unknown as Record<string, unknown>).polluted).toBeUndefined()
  })
})

describe('pending comment updates', () => {
  test('updates text and images on a chat comment', () => {
    const store = useProjectStore()
    const chatId = 'chat-guarded-chat-comments'
    store.activeChatId = chatId
    const id = store.addPendingChatComment(store.activeChatId!, { messageId: 'msg-123', selection: 'quote', comment: 'note' })

    store.updatePendingChatComment(id, 'edited', ['a.png'])
    expect(store.pendingChatComments[0].comment).toBe('edited')

    expect(store.pendingChatComments[0].images).toEqual(['a.png'])

    store.updatePendingChatComment(id, 'edited', [])
    expect(store.pendingChatComments[0].images).toBeUndefined()
  })

  test('syncs file comment image changes into pending comments', () => {
    const store = useProjectStore()
    store.activeChatId = 'chat-guarded-file-comments'
    const id = store.addPendingComment({ path: 'notes/a.md', selection: 'sel', comment: 'note' })
    expect(store.fileComments['notes/a.md']?.map(c => c.id)).toContain(id)

    store.updateFileComment('notes/a.md', id, 'note', ['a.png'])
    expect(store.pendingComments.find(c => c.id === id)?.images).toEqual(['a.png'])
    expect(store.fileComments['notes/a.md']?.find(c => c.id === id)?.images).toEqual(['a.png'])

    store.updateFileComment('notes/a.md', id, 'note', [])
    expect(store.pendingComments.find(c => c.id === id)?.images).toBeUndefined()
    expect(store.fileComments['notes/a.md']?.find(c => c.id === id)?.images).toBeUndefined()
  })
})

describe('a push handed over by the service worker', () => {
  function front(visible = true, focused = true) {
    Object.defineProperty(document, 'visibilityState', { value: visible ? 'visible' : 'hidden', configurable: true })
    Object.defineProperty(document, 'hasFocus', { value: vi.fn(() => focused), configurable: true })
  }
  const push = { event_id: 'approval-1', kind: 'approval', chat_id: 'chat-other', title: 'Ciaobot needs approval', body: 'Bash: ls' }
  beforeEach(() => {
    const store = useProjectStore()
    store.projects = [{ project_id: 'project-a', workspace: store.activeWorkspace }] as ProjectInfo[]
    store.chats = [{ chat_id: push.chat_id, project_id: 'project-a' }] as ChatInfo[]
  })

  test('leaves system delivery enabled when a stale agent count hides a final push', async () => {
    front()
    const store = useProjectStore()
    store.runningAgents = { [push.chat_id]: 1 }
    const deliver = () => new Promise<boolean>(resolve => {
      const event = new MessageEvent('ciaobot-present-notification', {
        data: { ...push, kind: 'result', event_id: 'result-1', deadline: Date.now() + 5000 },
      })
      Object.defineProperty(event, 'ports', { value: [{ postMessage: ({ shown }: { shown: boolean }) => resolve(shown), close() {} }] })
      window.dispatchEvent(event)
    })
    expect(await deliver()).toBe(false)
    store.runningAgents = {}
    expect(await deliver()).toBe(true)
    expect(store.chatUnread(push.chat_id)).toBe(1)
  })

  test('declines when the toast stack cannot show the chat', () => {
    front()
    const store = useProjectStore()
    store.activeWorkspace = 'another-workspace'
    expect(store.presentForegroundPush(push)).toBe(false)
    expect(store.presentForegroundPush({ ...push, chat_id: 'unknown' })).toBe(false)
    expect(store.toasts).toEqual([])
  })

  test('toasts once for an event nothing on screen announced, then stays quiet for its re-sends', () => {
    front()
    const store = useProjectStore()
    store.activeChatId = 'chat-here'

    expect(store.presentForegroundPush(push)).toBe(true)
    expect(store.toasts.map(t => [t.chat_id, t.title, t.body])).toEqual([['chat-other', 'Ciaobot needs approval', 'Bash: ls']])

    expect(store.presentForegroundPush(push)).toBe(true)
    expect(store.toasts).toHaveLength(1)
    store.dismissToast(store.toasts[0].id)
    expect(store.presentForegroundPush(push)).toBe(true)
    expect(store.toasts.map(toast => toast.body)).toEqual([push.body])
  })

  test('announces a distinct question after an approval in the same background chat', () => {
    front()
    const store = useProjectStore()
    store.activeChatId = 'chat-here'
    expect(store.presentForegroundPush(push)).toBe(true)
    const question = { ...push, event_id: 'question-1', kind: 'question', title: 'Ciaobot has a question', body: 'Which branch?' }
    expect(store.presentForegroundPush(question)).toBe(true)
    expect(store.toasts.map(toast => toast.body)).toEqual([push.body, question.body])
  })

  test('needs no toast for the chat on screen', () => {
    front()
    const store = useProjectStore()
    store.activeChatId = 'chat-other'

    expect(store.presentForegroundPush(push)).toBe(true)
    expect(store.toasts).toEqual([])
  })

  test('declines when the page is hidden or unfocused, so the notification is shown', () => {
    const store = useProjectStore()
    front(false, true)
    expect(store.presentForegroundPush(push)).toBe(false)
    front(true, false)
    expect(store.presentForegroundPush(push)).toBe(false)
    expect(store.toasts).toEqual([])
  })
})

describe('native window focus reporting', () => {
  test('requires both document visibility and key-window focus', () => {
    let focused = true
    Object.defineProperty(document, 'visibilityState', {
      value: 'visible',
      configurable: true,
    })
    Object.defineProperty(document, 'hasFocus', {
      value: vi.fn(() => focused),
      configurable: true,
    })
    const store = useProjectStore()
    store.activeChatId = 'chat-focus'
    store.connectWs('chat-focus')
    const socket = fakeSockets[0]

    focused = false
    window.dispatchEvent(new Event('blur'))
    focused = true
    window.dispatchEvent(new Event('focus'))

    const payloads = socket.send.mock.calls.map(([raw]) => JSON.parse(raw))
    expect(payloads.at(-2)).toEqual({ type: 'focus', focused: false })
    expect(payloads.at(-1)).toEqual({ type: 'focus', focused: true })
  })
})

describe('resume from background reconnects a dead awareness socket', () => {
  test('reconnects when the events socket is closed but not nulled out', async () => {
    // A long sleep/background period can flip a WebSocket to CLOSED without
    // ever invoking its onclose handler (JS execution was frozen), leaving
    // eventsSocket pointing at a dead object. Without the fix, resuming from
    // that state left the app with no live awareness channel — a chat whose
    // turn actually finished while backgrounded kept showing "in progress"
    // until the user took some unrelated action that forced a plain HTTP
    // refresh (e.g. clicking Stop).
    apiGet.mockResolvedValue([])
    const store = useProjectStore()
    store.connectEventsWs()
    const deadSocket = fakeSockets[fakeSockets.length - 1]
    // Simulate the frozen-tab case: readyState flips without onclose firing.
    deadSocket.readyState = FakeWebSocket.CLOSED
    const countBefore = fakeSockets.length

    Object.defineProperty(document, 'visibilityState', {
      value: 'visible',
      configurable: true,
    })
    document.dispatchEvent(new Event('visibilitychange'))
    await Promise.resolve()

    // A dead, non-open socket left in place must never be mistaken for live:
    // something has to have opened a fresh replacement.
    expect(fakeSockets.length).toBeGreaterThan(countBefore)
    expect(deadSocket.readyState).toBe(FakeWebSocket.CLOSED)
    expect(fakeSockets.slice(countBefore).some(s => s !== deadSocket)).toBe(true)
  })

  test.each([false, true])(
    'resumes with the engine turn state before slow history or socket close (active: %s)',
    async (active) => {
      const chatId = 'c-resume'
      const chat: ChatInfo = {
        chat_id: chatId, project_id: 'p1', title: 'OpenCode chat', provider: 'opencode',
        model: '', mode: '', session_id: '', created_at: '', archived: false,
      }
      const history = deferred<ServerRow[]>()
      apiGet.mockImplementation((path: string) =>
        path.startsWith(`/api/chats/${chatId}/messages?`) ? history.promise : Promise.resolve([chat]),
      )
      const store = useProjectStore()
      store.chats = [chat]
      store.activeChatId = chatId
      store.messages[chatId] = [
        { role: 'assistant', content: 'Completed reply', timestamp: '2026-12-07T20:24:00Z' },
      ]
      store.streaming[chatId] = true
      store.connectEventsWs()
      const staleSocket = fakeSockets.at(-1)!
      staleSocket.onmessage?.({ data: JSON.stringify({
        type: 'snapshot', active_streams: [{ chat_id: chatId, project_id: 'p1' }], chat_pins: {},
      }) })

      // WebKit can retain an OPEN socket but delay its close callback.
      vi.spyOn(staleSocket, 'close').mockImplementation(() => {
        staleSocket.readyState = FakeWebSocket.CLOSING
      })
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })
      document.dispatchEvent(new Event('visibilitychange'))
      await Promise.resolve()

      const replacement = fakeSockets.filter(s => s.url.endsWith('/ws/events')).at(-1)!
      expect(replacement).not.toBe(staleSocket)
      expect(staleSocket.close).toHaveBeenCalled()
      staleSocket.onclose?.(new CloseEvent('close'))
      replacement.onmessage?.({ data: JSON.stringify({
        type: 'snapshot',
        active_streams: active ? [{ chat_id: chatId, project_id: 'p1', background: true }] : [],
        chat_pins: {},
      }) })

      expect(store.isChatStreaming(chatId)).toBe(active)
      expect(store.messages[chatId].map(message => message.content)).toEqual(['Completed reply'])
      history.resolve([])
    },
  )
})

describe('reconnectNow', () => {
  // The engine coming back is news: both sockets can be sitting in a 2s-64s
  // backoff, or the per-chat one can have given up for good after five failed
  // handshakes. Waiting that out after the curtain lifts reads as a dead app.
  test('closes an open events socket and reconnects the active chat at once', async () => {
    apiGet.mockResolvedValue([])
    const store = useProjectStore()
    const chatId = 'c-recover'
    store.activeChatId = chatId
    store.connectWs(chatId)
    store.connectEventsWs()
    const eventsSocket = fakeSockets[fakeSockets.length - 1]
    expect(eventsSocket.url).toContain('/ws/events')
    expect(eventsSocket.readyState).toBe(FakeWebSocket.OPEN)
    const countBefore = fakeSockets.length

    vi.useFakeTimers()
    try {
      store.reconnectNow()
      // Replace the old socket without waiting for its close callback.
      expect(eventsSocket.readyState).toBe(FakeWebSocket.CLOSED)
      // The chat is re-attached immediately too, so events missed during the
      // outage are replayed instead of waiting for the next user action.
      expect(fakeSockets.filter((s) => s.url.includes(chatId)).length).toBe(2)
      await vi.advanceTimersByTimeAsync(60)
    } finally {
      vi.useRealTimers()
    }

    expect(fakeSockets.length).toBeGreaterThan(countBefore)
    expect(fakeSockets.some((s) => s.url.includes('/ws/events') && s !== eventsSocket)).toBe(true)
  })

  test('opens the events socket immediately when there is none left', () => {
    apiGet.mockResolvedValue([])
    const store = useProjectStore()
    const countBefore = fakeSockets.length

    store.reconnectNow()

    // No timer to advance: a recovery nudge that waits for one is the 64s wait
    // this exists to avoid.
    expect(fakeSockets.length).toBe(countBefore + 1)
    expect(fakeSockets[fakeSockets.length - 1].url).toContain('/ws/events')
  })

  // The engine monitor needs to tell "the engine is gone" from "the path is
  // slow". A frame the engine pushed on the awareness socket settles it: a
  // slow HTTP probe against a socket that just delivered one is the path.
  test('reports the engine alive only while the awareness socket keeps talking', () => {
    apiGet.mockResolvedValue([])
    const store = useProjectStore()

    // Nothing has arrived yet: an empty socket is not proof of life.
    expect(store.engineSeenAliveWithin()).toBe(false)

    store.connectEventsWs()
    const eventsSocket = fakeSockets[fakeSockets.length - 1]
    expect(eventsSocket.url).toContain('/ws/events')
    // The handshake completed, so the engine is up.
    expect(store.engineSeenAliveWithin()).toBe(true)

    // A frame refreshes it; a window that has passed does not.
    eventsSocket.onmessage?.({ data: JSON.stringify({ type: 'keepalive' }) })
    expect(store.engineSeenAliveWithin()).toBe(true)
    expect(store.engineSeenAliveWithin(0)).toBe(false)
  })
})

describe('streaming started reconnect guard', () => {
  test('does not reconnect when the active chat socket is already open', () => {
    expect(shouldReconnectActiveChatOnStreamingStarted({ readyState: 1 })).toBe(false)
  })

  test('does not reconnect while the active chat socket is still connecting', () => {
    expect(shouldReconnectActiveChatOnStreamingStarted({ readyState: 0 })).toBe(false)
  })

  test('reconnects only when no usable active chat socket exists', () => {
    expect(shouldReconnectActiveChatOnStreamingStarted(undefined)).toBe(true)
    expect(shouldReconnectActiveChatOnStreamingStarted({ readyState: 2 })).toBe(true)
    expect(shouldReconnectActiveChatOnStreamingStarted({ readyState: 3 })).toBe(true)
  })
})

describe('per-chat WS auto-reconnect', () => {
  test('reconnect delay starts near-immediate then backs off', () => {
    expect(chatWsReconnectDelayMs(1)).toBe(50)
    expect(chatWsReconnectDelayMs(2)).toBe(100)
    expect(chatWsReconnectDelayMs(3)).toBe(200)
    expect(chatWsReconnectDelayMs(10)).toBe(2000)
  })

  test('reconnects the active chat after an unexpected drop', async () => {
    apiGet.mockResolvedValue([])
    const store = useProjectStore()
    const chatId = 'c-drop'
    store.activeChatId = chatId
    store.connectWs(chatId)
    expect(fakeSockets.length).toBe(1)

    vi.useFakeTimers()
    try {
      fakeSockets[0].close() // simulate an unexpected server-side close
      expect(fakeSockets.length).toBe(1) // reconnect is scheduled, not immediate
      await vi.advanceTimersByTimeAsync(60) // first retry ~50ms
    } finally {
      vi.useRealTimers()
    }

    expect(fakeSockets.length).toBe(2) // fresh socket opened (resync + reconnect)
  })

  test('keeps the live Activity timeline frozen across an unexpected drop', async () => {
    apiGet.mockResolvedValue([])
    const store = useProjectStore()
    const chatId = 'c-freeze'
    store.activeChatId = chatId
    store.connectWs(chatId)
    toolCall('Read', '{}').forEach(part => fakeSockets[0].onmessage?.({
      data: JSON.stringify(part),
    }))
    fakeSockets[0].onmessage?.({
      data: JSON.stringify({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: 'partial answer' }),
    })
    expect(store.streaming[chatId]).toBe(true)
    expect(store.currentStreamingText).toBe('partial answer')
    expect(store.currentTimeline.some(e => e.kind === 'tool' && e.content.includes('Read'))).toBe(true)

    vi.useFakeTimers()
    try {
      fakeSockets[0].close()
      // Still frozen while reconnect is pending — no blank Activity flash.
      expect(store.streaming[chatId]).toBe(true)
      expect(store.currentStreamingText).toBe('partial answer')
      expect(store.currentTimeline.some(e => e.kind === 'tool' && e.content.includes('Read'))).toBe(true)
      await vi.advanceTimersByTimeAsync(60)
    } finally {
      vi.useRealTimers()
    }

    expect(fakeSockets.length).toBe(2)
    // First real frame after reconnect clears the frozen buffer, then applies
    // the replayed event (avoids duplicating the pre-drop timeline).
    toolCall('Bash', '{}').forEach(part => fakeSockets[1].onmessage?.({
      data: JSON.stringify(part),
    }))
    expect(store.streaming[chatId]).toBe(true)
    expect(store.currentStreamingText).toBe('')
    expect(store.currentTimeline.some(e => e.kind === 'tool' && e.content.includes('Bash'))).toBe(true)
    expect(store.currentTimeline.some(e => e.kind === 'tool' && e.content.includes('Read'))).toBe(false)
  })

  test('a live whole-turn result keeps Claude updates out of the answer and preserves recovery metadata', () => {
    const store = useProjectStore()
    const id = 'claude-reply'
    store.connectWs(id)
    const send = (event: Record<string, unknown>) => fakeSockets[0].onmessage?.({ data: JSON.stringify(event) })
    send({ type: 'RUN_STARTED', threadId: id, runId: 'run' })
    send({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'p', delta: 'Checking.' })
    toolCall('Read', 'notes.md', 'read').forEach(send)
    send({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'a', delta: 'They use iPhones.' })
    send({ type: 'RUN_FINISHED', threadId: id, runId: 'run', result: {
      text: 'Checking.\n\nThey use iPhones.', warning: 'Connection closed.', duration_ms: 4200,
    } })
    expect(store.messages[id]).toMatchObject([
      { role: 'assistant', content: 'Checking.' },
      { tool_name: '_activity' },
      { phase: 'final_answer', content: 'They use iPhones.', duration_ms: 4200 },
      { role: 'system', content: 'Connection closed.' },
    ])
  })

  test('live narration includes main commentary and answers, excluding thought and child deltas', () => {
    const store = useProjectStore()
    const id = 'live-voice'
    store.connectWs(id)
    const send = (event: Record<string, unknown>) => fakeSockets[0].onmessage?.({ data: JSON.stringify(event) })
    send({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: 'Progress.', ciao: { phase: 'commentary' } })
    expect(store.streamingTextFor(id)).toBe('Progress.')
    expect(store.isCommentaryFor(id)).toBe(true)
    send({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: 'Answer.', ciao: { phase: 'final_answer' } })
    send({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: 'Other.', ciao: { parent_tool_use_id: 'child' } })
    expect(store.streamingTextFor(id)).toBe('Answer.')
    expect(store.isCommentaryFor(id)).toBe(false)
    toolCall('Read', '{}').forEach(part => send(part))
    send({ type: 'REASONING_MESSAGE_CONTENT', messageId: 'm', delta: 'Thinking.' })
    expect(store.streamingTextFor(id)).toBe('')
    send({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: 'Untagged.' })
    expect(store.streamingTextFor(id)).toBe('Untagged.')
  })

  test('a child tool between parent deltas cannot split the reply into Activity and a dangling suffix', () => {
    const store = useProjectStore()
    const id = 'interleaved'
    store.activeChatId = id
    store.connectWs(id)
    const send = (event: Record<string, unknown>) => fakeSockets[0].onmessage?.({ data: JSON.stringify(event) })
    toolCall('Agent', 'Inspect', 'a').forEach(part => send(part))
    send({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: 'Read the notes (section 2' })
    toolCall('Read', 'notes', 'child', { parent_tool_use_id: 'a' }).forEach(part => send(part))
    send({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: '), then reply.' })
    expect(store.streamingTextFor(id)).toBe('Read the notes (section 2), then reply.')
    send({ type: 'RUN_FINISHED', threadId: 'chat', runId: 'run', result: { text: '), then reply.' } })
    expect(store.messagesFor(id).filter(m => m.role === 'assistant').map(m => m.content))
      .toEqual(['Read the notes (section 2), then reply.'])
  })

  test('a subagent call is one card: its launch keeps it running and its children nest under it', () => {
    const store = useProjectStore()
    const chatId = 'c-subagent-card'
    store.activeChatId = chatId
    store.connectWs(chatId)
    const socket = fakeSockets[0]
    const send = (event: Record<string, unknown>) => socket.onmessage?.({ data: JSON.stringify(event) })

    send({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: 'Launching. ' })
    toolCall('subagent', '[general] Sleep 5 then reply done', 'sa1').forEach(part => send(part))
    // A re-announce of the call is the same card, not a second one.
    toolCall('subagent', '[general] Sleep 5 then reply done', 'sa1').forEach(part => send(part))
    send({ type: 'TOOL_CALL_RESULT', messageId: 'r', toolCallId: 'sa1', content: '', ciao: { background: true } })
    toolCall('shell', 'sleep 5', 'k1', { parent_tool_use_id: 'sa1' }).forEach(part => send(part))
    send({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: 'child words', ciao: { parent_tool_use_id: 'sa1' } })

    const cards = store.currentTimeline.filter(e => e.kind === 'subagent')
    expect(cards).toHaveLength(1)
    const [entry] = cards
    if (entry.kind !== 'subagent') throw new Error('Expected a subagent card')
    expect(entry.card).toMatchObject({ state: 'running', agent_type: 'general', step_count: 1 })
    expect(entry.card.description).toBe('Sleep 5 then reply done')
    expect(entry.card.steps).toEqual([{ kind: 'activity', line: '⚙️ shell sleep 5', tool_use_id: 'k1' }])
    expect(store.currentTimeline.some(e => e.kind === 'tool' && e.content.includes('shell'))).toBe(false)
    expect(store.currentTimeline.map(e => e.kind)).toEqual(['text', 'subagent'])
    // The child's words never reach the parent's streaming reply.
    expect(store.streamingTextFor(chatId)).toBe('')
    expect(composerRunningWork(store, chatId).agents).toMatchObject([
      { tool_use_id: 'sa1', label: 'Sleep 5 then reply done', detail: 'general' },
    ])
    store.runningAgents = { [chatId]: 2 }
    expect(composerRunningWork(store, chatId).agents.map(row => row.tool_use_id)).toEqual(['sa1', 'live-agent-0'])

    send({ type: 'TOOL_CALL_RESULT', messageId: 'r', toolCallId: 'sa1', content: '', ciao: { subagent_status: 'completed' } })
    expect(entry.card.state).toBe('done')

    send({ type: 'RUN_FINISHED', threadId: 'chat', runId: 'run', result: { text: 'Launching. The subagent replied done.' } })
    const row = store.messagesFor(chatId).find(m => m.tool_name === '_subagent')
    expect(row?.content).toBe('Subagent: Sleep 5 then reply done')
    expect(row?.subagent).toMatchObject({ tool_use_id: 'sa1', state: 'done', step_count: 1 })
    expect(row?.subagent?.steps).toHaveLength(1)
  })

  test('Workflow shows its four agents once, without exposing script input or counting the wrapper', () => {
    const store = useProjectStore()
    const chatId = 'c-workflow'
    store.activeChatId = chatId
    store.connectWs(chatId)
    const send = (event: Record<string, unknown>) => fakeSockets[0].onmessage?.({ data: JSON.stringify(event) })
    toolCall('Workflow', 'parallel(privateScript)', 'wf').forEach(part => send(part))
    expect(store.currentTimeline).toMatchObject([{ kind: 'tool', content: '⚙️ Workflow' }])
    send({ type: 'TOOL_CALL_RESULT', messageId: 'r', toolCallId: 'wf', content: '', ciao: { background: true } })
    for (const id of ['a', 'b', 'c', 'd', 'b']) {
      toolCall('Agent', `[workflow] Review ${id}`, id, { workflow_tool_use_id: 'wf' }).forEach(part => send(part))
    }
    expect(composerRunningWork(store, chatId).agents.map(row => row.label))
      .toEqual(['Review a', 'Review b', 'Review c', 'Review d'])
    send({ type: 'TOOL_CALL_RESULT', messageId: 'r', toolCallId: 'c', content: '', ciao: { subagent_status: 'failed' } })
    send({ type: 'RUN_FINISHED', threadId: 'chat', runId: 'run', result: { text: 'Started the reviews.' } })
    for (const id of ['d', 'a', 'b']) {
      send({ type: 'TOOL_CALL_RESULT', messageId: 'r', toolCallId: id, content: '', ciao: { subagent_status: 'completed' } })
    }
    const rows = store.messagesFor(chatId)
    expect(rows.flatMap(row => row.subagent ? [row.subagent.state] : [])).toEqual(['done', 'done', 'failed', 'done'])
    expect(JSON.stringify(rows)).not.toContain('privateScript')
  })

  test('late Workflow launches stay with the original turn and never restart its spinner', () => {
    const store = useProjectStore()
    const chatId = 'c-late-workflow'
    store.activeChatId = chatId
    store.connectWs(chatId)
    const send = (event: Record<string, unknown>) => fakeSockets[0].onmessage?.({ data: JSON.stringify(event) })
    toolCall('Workflow', '', 'wf').forEach(part => send(part))
    toolCall('Agent', '', 'early', { workflow_tool_use_id: 'wf' }).forEach(part => send(part))
    send({ type: 'RUN_FINISHED', threadId: 'chat', runId: 'run', result: { text: 'Started.' } })
    const launch = (id: string) => toolCall('Agent', `[workflow] ${id}`, id, { workflow_tool_use_id: 'wf' }).forEach(part => send(part))
    launch('first')
    expect(store.isChatStreaming(chatId)).toBe(false)
    send({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: 'Next answer' })
    toolCall('Agent', '', 'unrelated', { workflow_tool_use_id: 'older' }).forEach(part => send(part))
    launch('second')
    launch('first')
    send({ type: 'TOOL_CALL_RESULT', messageId: 'r', toolCallId: 'first', content: '', ciao: { workflow_tool_use_id: 'wf', subagent_status: 'completed' } })
    expect(store.streamingTextFor(chatId)).toBe('Next answer')
    expect(store.currentTimeline).toHaveLength(0)
    expect(store.messagesFor(chatId).map(m => m.subagent?.tool_use_id || m.content))
      .toEqual(['⚙️ Workflow', 'early', 'first', 'second', 'Started.'])
    expect(store.messagesFor(chatId)[2].subagent?.state).toBe('done')
  })

  test('a new Workflow batch joins hydrated history after reconnect', () => {
    const store = useProjectStore()
    const chatId = 'c-hydrated-workflow'
    store.activeChatId = chatId
    store.connectWs(chatId)
    store.messages[chatId] = [
      toChatMessage({ role: 'system', tool_name: '_activity', content: '⚙️ Workflow', workflow_tool_use_id: 'w1' }),
      toChatMessage({
        role: 'system', tool_name: '_subagent', content: 'Subagent: First', workflow_tool_use_id: 'w1',
        subagent: { tool_use_id: 'workflow:w1:a1', description: 'First', state: 'done' },
      }),
      toChatMessage({ role: 'assistant', content: 'Started.' }),
    ]
    toolCall('Agent', '[Workflow] Second', 'workflow:w1:a2', { workflow_tool_use_id: 'w1' }).forEach(part => fakeSockets[0].onmessage?.({ data: JSON.stringify(part) }))
    expect(store.messagesFor(chatId).map(m => m.content))
      .toEqual(['⚙️ Workflow', 'Subagent: First', 'Subagent: Second', 'Started.'])
    expect(store.isChatStreaming(chatId)).toBe(false)
  })

  test('a background subagent that outlives its turn settles its card in the earlier row', () => {
    const store = useProjectStore()
    const chatId = 'c-subagent-outlives-turn'
    store.activeChatId = chatId
    store.connectWs(chatId)
    const socket = fakeSockets[0]
    const send = (event: Record<string, unknown>) => socket.onmessage?.({ data: JSON.stringify(event) })

    toolCall('Agent', '[general-purpose] Sleep probe', 'toolu_bg').forEach(part => send(part))
    send({ type: 'RUN_FINISHED', threadId: 'chat', runId: 'run', result: { text: 'launched' } })
    const row = store.messagesFor(chatId).find(m => m.subagent?.tool_use_id === 'toolu_bg')
    expect(row?.subagent?.state).toBe('running')

    // The child's later step and its end arrive after the turn: they land on that row's card.
    toolCall('Bash', 'sleep 20', 'k2', { parent_tool_use_id: 'toolu_bg' }).forEach(part => send(part))
    send({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: 'child output', ciao: { parent_tool_use_id: 'toolu_bg' } })
    expect(store.streaming[chatId]).toBeFalsy()
    send({ type: 'TOOL_CALL_RESULT', messageId: 'r', toolCallId: 'toolu_bg', content: '', ciao: { subagent_status: 'completed' } })
    expect(row?.subagent).toMatchObject({ state: 'done', step_count: 1 })
    expect(store.currentTimeline.some(e => e.kind === 'tool' && e.content.includes('sleep 20'))).toBe(false)
  })

  test('a shell call is one card: a background launch stays running, a foreground failure settles it', () => {
    const store = useProjectStore()
    const chatId = 'c-shell-card'
    store.activeChatId = chatId
    store.connectWs(chatId)
    const socket = fakeSockets[0]
    const send = (event: Record<string, unknown>) => socket.onmessage?.({ data: JSON.stringify(event) })

    toolCall('shell', '', 'sh1', { shell: true }).forEach(part => send(part))
    toolCall('shell', 'ping 127.0.0.1', 'sh1', { shell: true, shell_background: true }).forEach(part => send(part))
    // A re-announce of the call is the same card, not a second one.
    toolCall('shell', 'ping 127.0.0.1', 'sh1', { shell: true, shell_background: true }).forEach(part => send(part))
    send({ type: 'TOOL_CALL_RESULT', messageId: 'r', toolCallId: 'sh1', content: '', ciao: { tool_name: 'shell', background: true, shell_id: 'sh_1' } })

    const [first] = store.currentTimeline.filter(e => e.kind === 'shell')
    if (first?.kind !== 'shell') throw new Error('Expected a shell card')
    expect(store.currentTimeline.filter(e => e.kind === 'shell')).toHaveLength(1)
    expect(first.card).toMatchObject({ command: 'ping 127.0.0.1', background: true, state: 'running' })
    // A shell call has no activity line of its own.
    expect(store.currentTimeline.some(e => e.kind === 'tool')).toBe(false)

    toolCall('shell', 'make', 'sh2', { shell: true }).forEach(part => send(part))
    send({ type: 'TOOL_CALL_RESULT', messageId: 'r', toolCallId: 'sh2', content: '', ciao: { tool_name: 'shell', exit_code: 2, output_tail: 'boom' } })
    const second = store.currentTimeline.find(e => e.kind === 'shell' && e.card.tool_use_id === 'sh2')
    if (second?.kind !== 'shell') throw new Error('Expected a shell card')
    expect(second.card).toMatchObject({ state: 'failed', exit_code: 2, output_tail: 'boom' })

    send({ type: 'RUN_FINISHED', threadId: 'chat', runId: 'run', result: { text: 'Pinged and built.' } })
    const rows = store.messagesFor(chatId).filter(m => m.tool_name === '_shell')
    expect(rows.map(m => m.shell?.state)).toEqual(['running', 'failed'])
    expect(rows[0]?.shell).toMatchObject({ tool_use_id: 'sh1', background: true, command: 'ping 127.0.0.1' })

    // It ends during a later reply: the earlier row's card settles, so it is not counted as running.
    send({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm2', delta: 'Still going.' })
    send({ type: 'TOOL_CALL_RESULT', messageId: 'r', toolCallId: 'sh1', content: '', ciao: {} })
    expect(store.messagesFor(chatId).find(m => m.shell?.tool_use_id === 'sh1')?.shell?.state).toBe('done')
    expect(store.currentTimeline.some(e => e.kind === 'shell')).toBe(false)
  })

  test('a background-progress wake result is a note, not a reply; the result after it is a reply', () => {
    const store = useProjectStore()
    const chatId = 'c-monitor-wake'
    store.activeChatId = chatId
    store.messages = {
      [chatId]: [
        { role: 'user', content: 'Replay both SDKs', timestamp: '2026-12-10T10:00:00Z', turn_index: 0 },
        { role: 'assistant', content: 'Started the replay.', timestamp: '2026-12-10T10:00:30Z', phase: 'final_answer' },
      ],
    }
    store.unread = {}
    store.connectWs(chatId)
    const socket = fakeSockets[0]
    const send = (event: Record<string, unknown>) => socket.onmessage?.({ data: JSON.stringify(event) })

    send({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: 'Second 8.7.2 run done. 3 runs left.' })
    send({ type: 'RUN_FINISHED', threadId: 'chat', runId: 'run', result: { text: 'Second 8.7.2 run done. 3 runs left.', duration_ms: 49000, usage: { output_tokens: '12' }, background_progress: true } })
    let rows = store.messagesFor(chatId)
    expect(rows.at(-1)).toMatchObject({ role: 'assistant', phase: 'commentary', background_progress: true })
    // No footer facts on the note: the turn's own reply keeps them.
    expect(rows.at(-1)?.duration_ms).toBeUndefined()
    expect(rows.at(-1)?.usage).toBeUndefined()
    expect(rows.filter(m => m.role === 'assistant' && m.phase === 'final_answer').map(m => m.content)).toEqual(['Started the replay.'])

    // A reconnect replays the same frame: still one note.
    send({ type: 'RUN_FINISHED', threadId: 'chat', runId: 'run', result: { text: 'Second 8.7.2 run done. 3 runs left.', background_progress: true } })
    rows = store.messagesFor(chatId)
    expect(rows.filter(m => m.background_progress)).toHaveLength(1)

    send({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: 'All six replays finished.' })
    send({ type: 'RUN_FINISHED', threadId: 'chat', runId: 'last-wake', result: { text: 'All six replays finished.' } })
    rows = store.messagesFor(chatId)
    expect(rows.at(-1)).toMatchObject({ role: 'assistant', content: 'All six replays finished.', phase: 'final_answer' })
  })

  test('a result warning keeps its answer and draws a system notice after it', () => {
    const store = useProjectStore()
    const chatId = 'c-result-warning'
    store.activeChatId = chatId
    store.connectWs(chatId)
    const socket = fakeSockets[0]
    const send = (event: Record<string, unknown>) => socket.onmessage?.({ data: JSON.stringify(event) })

    send({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: 'The complete answer.' })
    send({ type: 'RUN_FINISHED', threadId: 'chat', runId: 'run', result: { text: 'The complete answer.', warning: 'Warning: the agent reported an error after the answer had finished streaming. The answer is kept.' } })
    const rows = store.messagesFor(chatId)
    expect(rows.at(-2)).toMatchObject({ role: 'assistant', content: 'The complete answer.', phase: 'final_answer' })
    expect(rows.at(-2)?.is_error).toBeUndefined()
    expect(rows.at(-1)).toMatchObject({
      role: 'system',
      content: 'Warning: the agent reported an error after the answer had finished streaming. The answer is kept.',
    })
  })

  test('a saved schedule becomes one card after its call; an error or a subagent result does not', () => {
    const store = useProjectStore()
    const chatId = 'c-schedule-card'
    store.activeChatId = chatId
    store.connectWs(chatId)
    const socket = fakeSockets[0]
    const send = (event: Record<string, unknown>) => socket.onmessage?.({ data: JSON.stringify(event) })

    toolCall('mcp__ciaobot__schedule', 'create', 's1').forEach(part => send(part))
    send({ type: 'TOOL_CALL_RESULT', messageId: 'r', toolCallId: 's1', content: '', ciao: { tool_name: '', schedule: { id: 'sch_1', action: 'create', title: 'Digest' } } })
    send({ type: 'TOOL_CALL_RESULT', messageId: 'r', toolCallId: 's2', content: '', ciao: { tool_name: '', is_error: true, schedule: { id: 'sch_2', action: 'create', title: '' } } })
    send({ type: 'TOOL_CALL_RESULT', messageId: 'r', toolCallId: 's3', content: '', ciao: { tool_name: '', parent_tool_use_id: 'p', schedule: { id: 'sch_3', action: 'update', title: '' } } })
    send({ type: 'TOOL_CALL_RESULT', messageId: 'r', toolCallId: 's4', content: '', ciao: { tool_name: '' } })
    expect(store.currentTimeline.map(e => e.kind)).toEqual(['tool', 'schedule'])

    send({ type: 'RUN_FINISHED', threadId: 'chat', runId: 'run', result: { text: 'Scheduled.' } })
    const rows = store.messagesFor(chatId).filter(m => m.tool_name === '_schedule')
    expect(rows.map(m => m.schedule)).toEqual([{ id: 'sch_1', action: 'create', title: 'Digest' }])
    expect(rows[0]?.content).toBe('Digest')
  })

  test('a subagent card keeps only its launch result when the child is still running', () => {
    const store = useProjectStore()
    const chatId = 'c-subagent-running'
    store.activeChatId = chatId
    store.connectWs(chatId)
    const socket = fakeSockets[0]
    const send = (event: Record<string, unknown>) => socket.onmessage?.({ data: JSON.stringify(event) })

    toolCall('Agent', '[general] Long job', 'sa2').forEach(part => send(part))
    send({ type: 'TOOL_CALL_RESULT', messageId: 'r', toolCallId: 'sa2', content: '', ciao: { background: true } })
    send({ type: 'RUN_FINISHED', threadId: 'chat', runId: 'run', result: { text: '' } })

    const row = store.messagesFor(chatId).find(m => m.tool_name === '_subagent')
    expect(row?.subagent?.state).toBe('running')
  })

  test('a tool call and its result keep one line and mark a failed call', () => {
    const store = useProjectStore()
    const chatId = 'c-tool-results'
    store.activeChatId = chatId
    store.connectWs(chatId)
    const socket = fakeSockets[0]
    const send = (event: Record<string, unknown>) => socket.onmessage?.({ data: JSON.stringify(event) })

    toolCall('shell', 'exit 1', 'c1').forEach(part => send(part))
    send({ type: 'TOOL_CALL_RESULT', messageId: 'r', toolCallId: 'c1', content: '', ciao: { tool_name: 'shell', is_error: true } })
    let tool = store.currentTimeline.find(e => e.kind === 'tool')
    expect(tool?.kind).toBe('tool')
    if (!tool || tool.kind !== 'tool') throw new Error('Expected tool activity')
    expect(tool.content.split('\n')).toHaveLength(1)
    expect(tool.content).toContain('shell exit 1')
    expect(tool.tool_use_ids).toEqual(['c1'])
    expect(tool.failed).toEqual([true])

    toolCall('shell', '', 'c2').forEach(part => send(part))
    send({ type: 'TOOL_CALL_RESULT', messageId: 'r', toolCallId: 'c2', content: '' })
    tool = store.currentTimeline.find(e => e.kind === 'tool')
    expect(tool?.kind).toBe('tool')
    if (!tool || tool.kind !== 'tool') throw new Error('Expected tool activity')
    expect(tool.content.split('\n')).toHaveLength(2)
    expect(tool.tool_use_ids).toEqual(['c1', 'c2'])
    expect(tool.failed).toEqual([true, false])
  })

  test('a tool_result for an unknown call adds no line', () => {
    const store = useProjectStore()
    const chatId = 'c-unknown-tool-result'
    store.activeChatId = chatId
    store.connectWs(chatId)
    const socket = fakeSockets[0]
    const send = (event: Record<string, unknown>) => socket.onmessage?.({ data: JSON.stringify(event) })

    toolCall('shell', 'exit 1', 'c1').forEach(part => send(part))
    const before = JSON.stringify(store.currentTimeline)
    send({ type: 'TOOL_CALL_RESULT', messageId: 'r', toolCallId: 'ghost', content: '', ciao: { is_error: true } })
    expect(JSON.stringify(store.currentTimeline)).toBe(before)
  })

  test('a later call of the same tool keeps the earlier call\'s failure mark', () => {
    const store = useProjectStore()
    const chatId = 'c-tool-same-name'
    store.activeChatId = chatId
    store.connectWs(chatId)
    const socket = fakeSockets[0]
    const send = (event: Record<string, unknown>) => socket.onmessage?.({ data: JSON.stringify(event) })

    toolCall('shell', 'exit 1', 'c1').forEach(part => send(part))
    send({ type: 'TOOL_CALL_RESULT', messageId: 'r', toolCallId: 'c1', content: '', ciao: { is_error: true } })
    toolCall('shell', 'echo a-much-longer-command', 'c2').forEach(part => send(part))

    const tool = store.currentTimeline.find(e => e.kind === 'tool')
    expect(tool?.kind).toBe('tool')
    if (!tool || tool.kind !== 'tool') throw new Error('Expected tool activity')
    expect(tool.content.split('\n')).toHaveLength(2)
    expect(tool.content).toContain('exit 1')
    expect(tool.tool_use_ids).toEqual(['c1', 'c2'])
    expect(tool.failed).toEqual([true, false])
  })

  test('two identical calls keep separate lines', () => {
    const store = useProjectStore()
    const chatId = 'c-tool-identical-calls'
    store.activeChatId = chatId
    store.connectWs(chatId)
    const socket = fakeSockets[0]
    const send = (event: Record<string, unknown>) => socket.onmessage?.({ data: JSON.stringify(event) })

    toolCall('shell', 'ls', 'c1').forEach(part => send(part))
    toolCall('shell', 'ls', 'c2').forEach(part => send(part))

    const tool = store.currentTimeline.find(e => e.kind === 'tool')
    expect(tool?.kind).toBe('tool')
    if (!tool || tool.kind !== 'tool') throw new Error('Expected tool activity')
    expect(tool.content.split('\n')).toHaveLength(2)
    expect(tool.tool_use_ids).toEqual(['c1', 'c2'])
    expect(tool.failed).toEqual([false, false])
  })

  test('a multiline tool input gets one slot per rendered line', () => {
    const store = useProjectStore()
    const chatId = 'c-tool-multiline'
    store.activeChatId = chatId
    store.connectWs(chatId)
    const socket = fakeSockets[0]
    const send = (event: Record<string, unknown>) => socket.onmessage?.({ data: JSON.stringify(event) })

    toolCall('bash', 'printf x\nexit 1', 'c1').forEach(part => send(part))
    let tool = store.currentTimeline.find(e => e.kind === 'tool')
    expect(tool?.kind).toBe('tool')
    if (!tool || tool.kind !== 'tool') throw new Error('Expected tool activity')
    expect(tool.content.split('\n')).toHaveLength(2)
    expect(tool.tool_use_ids).toEqual(['c1', 'c1'])
    expect(tool.failed).toEqual([false, false])

    toolCall('bash', 'echo done', 'c2').forEach(part => send(part))
    send({ type: 'TOOL_CALL_RESULT', messageId: 'r', toolCallId: 'c2', content: '', ciao: { is_error: true } })
    tool = store.currentTimeline.find(e => e.kind === 'tool')
    expect(tool?.kind).toBe('tool')
    if (!tool || tool.kind !== 'tool') throw new Error('Expected tool activity')
    expect(tool.content.split('\n')).toHaveLength(3)
    expect(tool.tool_use_ids).toEqual(['c1', 'c1', 'c2'])
    expect(tool.failed).toEqual([false, false, true])
  })

  test('a re-announced call replaces its lines and resets the mark', () => {
    const store = useProjectStore()
    const chatId = 'c-tool-reannounced'
    store.activeChatId = chatId
    store.connectWs(chatId)
    const socket = fakeSockets[0]
    const send = (event: Record<string, unknown>) => socket.onmessage?.({ data: JSON.stringify(event) })

    toolCall('shell', 'exit 1', 'c1').forEach(part => send(part))
    send({ type: 'TOOL_CALL_RESULT', messageId: 'r', toolCallId: 'c1', content: '', ciao: { is_error: true } })
    toolCall('shell', 'exit 1 --verbose', 'c1').forEach(part => send(part))

    const tool = store.currentTimeline.find(e => e.kind === 'tool')
    expect(tool?.kind).toBe('tool')
    if (!tool || tool.kind !== 'tool') throw new Error('Expected tool activity')
    expect(tool.content.split('\n')).toHaveLength(1)
    expect(tool.tool_use_ids).toEqual(['c1'])
    expect(tool.failed).toEqual([false])
  })

  test('an identical permission line is not duplicated', () => {
    const store = useProjectStore()
    const chatId = 'c-permission-line-dedupe'
    store.activeChatId = chatId
    store.connectWs(chatId)
    const socket = fakeSockets[0]
    const send = (event: Record<string, unknown>) => socket.onmessage?.({ data: JSON.stringify(event) })

    send({ type: 'CUSTOM', name: 'ciao.permission_request', value: { request_id: 'r1', tool_name: 'Bash', message: 'approval required' } })
    send({ type: 'CUSTOM', name: 'ciao.permission_request', value: { request_id: 'r2', tool_name: 'Bash', message: 'approval required' } })
    let tool = store.currentTimeline.find(e => e.kind === 'tool')
    expect(tool?.kind).toBe('tool')
    if (!tool || tool.kind !== 'tool') throw new Error('Expected tool activity')
    expect(tool.content.split('\n')).toHaveLength(1)
    expect(tool.tool_use_ids).toEqual([undefined])
    expect(tool.failed).toEqual([false])

    send({ type: 'CUSTOM', name: 'ciao.permission_request', value: { request_id: 'r3', tool_name: 'Bash', message: 'short' } })
    tool = store.currentTimeline.find(e => e.kind === 'tool')
    expect(tool?.kind).toBe('tool')
    if (!tool || tool.kind !== 'tool') throw new Error('Expected tool activity')
    expect(tool.content.split('\n')).toHaveLength(2)

    send({ type: 'CUSTOM', name: 'ciao.permission_request', value: { request_id: 'r4', tool_name: 'Bash', message: 'a much longer approval required message' } })
    tool = store.currentTimeline.find(e => e.kind === 'tool')
    expect(tool?.kind).toBe('tool')
    if (!tool || tool.kind !== 'tool') throw new Error('Expected tool activity')
    expect(tool.content.split('\n')).toHaveLength(2)
    expect(tool.content).toContain('a much longer approval required message')
    expect(tool.tool_use_ids).toEqual([undefined, undefined])
    expect(tool.failed).toEqual([false, false])
  })

  test('records denied tool ids for the live label and clears them with the turn', () => {
    const store = useProjectStore()
    const chatId = 'c-denied-ids'
    store.activeChatId = chatId
    store.connectWs(chatId)
    const socket = fakeSockets[0]
    const send = (event: Record<string, unknown>) => socket.onmessage?.({ data: JSON.stringify(event) })

    send({ type: 'CUSTOM', name: 'ciao.tool_denied', value: { tool_use_id: 'c1' } })
    send({ type: 'CUSTOM', name: 'ciao.tool_denied', value: { tool_use_id: 'c1' } })
    expect(store.currentDeniedToolUseIds).toEqual(['c1'])

    send({ type: 'RUN_FINISHED', threadId: 'chat', runId: 'run', result: { result: 'done' } })
    expect(store.currentDeniedToolUseIds).toEqual([])
  })

  test('an id-bearing call is not swallowed by an identical id-less line', () => {
    const store = useProjectStore()
    const chatId = 'c-id-bearing-after-idless'
    store.activeChatId = chatId
    store.connectWs(chatId)
    const socket = fakeSockets[0]
    const send = (event: Record<string, unknown>) => socket.onmessage?.({ data: JSON.stringify(event) })

    toolCall('shell', 'ls', '').forEach(part => send(part))
    toolCall('shell', 'ls', 'c2').forEach(part => send(part))
    let tool = store.currentTimeline.find(e => e.kind === 'tool')
    expect(tool?.kind).toBe('tool')
    if (!tool || tool.kind !== 'tool') throw new Error('Expected tool activity')
    expect(tool.content.split('\n')).toHaveLength(2)
    expect(tool.tool_use_ids).toEqual([undefined, 'c2'])
    expect(tool.failed).toEqual([false, false])

    send({ type: 'TOOL_CALL_RESULT', messageId: 'r', toolCallId: 'c2', content: '', ciao: { is_error: true } })
    tool = store.currentTimeline.find(e => e.kind === 'tool')
    expect(tool?.kind).toBe('tool')
    if (!tool || tool.kind !== 'tool') throw new Error('Expected tool activity')
    expect(tool.failed).toEqual([false, true])
  })

  test('does not reconnect after an intentional disconnect', async () => {
    apiGet.mockResolvedValue([])
    const store = useProjectStore()
    const chatId = 'c-intentional'
    store.activeChatId = chatId
    store.connectWs(chatId)

    vi.useFakeTimers()
    try {
      store.disconnectWs(chatId) // e.g. switching chats
      await vi.advanceTimersByTimeAsync(2000)
    } finally {
      vi.useRealTimers()
    }

    expect(fakeSockets.length).toBe(1) // no auto-reconnect
  })

  test('does not reconnect a chat the user is not viewing', async () => {
    apiGet.mockResolvedValue([])
    const store = useProjectStore()
    store.activeChatId = 'other'
    store.connectWs('c-background')

    vi.useFakeTimers()
    try {
      fakeSockets[0].close()
      await vi.advanceTimersByTimeAsync(2000)
    } finally {
      vi.useRealTimers()
    }

    expect(fakeSockets.length).toBe(1) // background chat's socket stays closed
  })

  test.each([4001, 4400, 4003])('does not re-dial a socket the server refused (%i)', async (code) => {
    // A refused handshake answers the same way forever, so retrying it spins
    // against an answer that cannot change. The login flow owns the way back in.
    apiGet.mockResolvedValue([])
    const store = useProjectStore()
    const chatId = `c-refused-${code}`
    store.activeChatId = chatId
    store.connectWs(chatId)

    vi.useFakeTimers()
    try {
      fakeSockets[0].close(code)
      await vi.advanceTimersByTimeAsync(64000)
    } finally {
      vi.useRealTimers()
    }

    expect(fakeSockets.length).toBe(1)
  })

  test('does not re-dial the awareness socket the server refused', async () => {
    apiGet.mockResolvedValue([])
    const store = useProjectStore()
    store.connectEventsWs()
    expect(fakeSockets.length).toBe(1)

    vi.useFakeTimers()
    try {
      fakeSockets[0].close(4001)
      await vi.advanceTimersByTimeAsync(64000)
    } finally {
      vi.useRealTimers()
    }

    expect(fakeSockets.length).toBe(1)
  })
})

describe('unacknowledged send recovery', () => {
  test('restored image review blocks ordinary, prepared and HTTP sends before consuming attachments', async () => {
    const chatId = 'needs-review'
    localStorage.setItem('ciao-chat-drafts', JSON.stringify({ [chatId]: { text: 'Check', reviewImages: true } }))
    const store = useProjectStore()
    store.activeChatId = chatId
    store.connectWs(chatId)
    store.addPendingImageRefs(chatId, ['kept.png'])
    expect(store.sendMessage(chatId, 'Check')).toBe(false)
    expect(store.sendMessage(chatId, 'Check', { composed: 'Check', imageRefs: ['kept.png'], fileComments: [], chatComments: [] })).toBe(false)
    await expect(store.submitPrompt(chatId, 'Check')).rejects.toThrow('Review')
    expect(sentMessageFrames()).toEqual([])
    expect(store.pendingImagesFor(chatId)).toEqual(['kept.png'])
  })
  // Regression harness for the "page refreshed and removed my message"
  // bug: a send handed to a WS that dies before the server reads it used
  // to be lost silently, and the reconnect's history reload wiped the
  // optimistic bubble.

  function sentMessageFrames(): string[] {
    return fakeSockets
      .flatMap(s => (s.send as Mock).mock.calls.map((c: unknown[]) => String(c[0])))
      .filter(raw => JSON.parse(raw).runId)
  }

  test('voice corrections accompany only the intended sends and stay out of local history', () => {
    const store = useProjectStore()
    const chatId = 'voice-hints'
    store.activeChatId = chatId
    store.connectWs(chatId)
    const hints = [{ heard: 'Moonbin', intended: 'Moonbeam' }]
    store.sendMessage(chatId, 'Ask Moonbeam', undefined, undefined, [
      ...hints, { heard: 'person@example.com', intended: 'Moonbeam' }, { heard: 'secret1234', intended: 'Moonbeam' },
      ...Array.from({ length: 10 }, () => ({ heard: 'Hospital', intended: 'Moonbeam' })),
    ])
    store.sendMessage(chatId, 'Check Moonbeam', undefined, undefined, hints)
    store.sendMessage(chatId, 'Later')
    const frames = sentMessageFrames().map(raw => sentRun(JSON.parse(raw)))
    expect(frames[0]).toMatchObject({ text: 'Ask Moonbeam', voice_corrections: hints })
    expect(frames[1]).toMatchObject({ text: 'Check Moonbeam', mode: 'queue', voice_corrections: hints })
    expect(frames[2]).not.toHaveProperty('voice_corrections')
    expect(JSON.stringify(localStorageData)).not.toContain('Moonbin')
    expect(sessionStorage.getItem('ciao-unconfirmed-messages') ?? '').not.toContain('Moonbin')
  })

  test('sends the visible slash command as an ordinary message with its selection only once', () => {
    const store = useProjectStore()
    const id = 'choices'
    store.activeChatId = id
    store.connectWs(id)
    const selection = { reply_suggestion_revision: 'rev2', reply_suggestion_index: 0 }
    store.sendMessage(id, '/review', undefined, undefined, undefined, false, selection)
    store.sendMessage(id, 'Typed')
    const frames = sentMessageFrames().map(raw => sentRun(JSON.parse(raw)))
    expect(frames[0]).toMatchObject({ text: '/review', ...selection })
    expect(frames[1]).not.toHaveProperty('reply_suggestion_index')
    expect(frames[1]).not.toHaveProperty('reply_suggestion_revision')
  })

  test('keeps explicit composer sources off attachments, generated messages and persisted sends', () => {
    const store = useProjectStore()
    const id = 'sources'
    store.activeChatId = id
    store.connectWs(id)
    store.sendMessage(id, 'Hello', undefined, undefined, undefined, false, 'typed')
    store.sendMessage(id, 'Edited', undefined, undefined, undefined, false, 'edited')
    store.sendMessage(id, 'Generated')
    store.addPendingImageRefs(id, ['photo.png'])
    store.sendMessage(id, 'Photo', undefined, undefined, undefined, false, 'typed')
    const frames = sentMessageFrames().map(raw => sentRun(JSON.parse(raw)))
    expect(frames.map(frame => frame.interaction_source)).toEqual(['typed', 'edited', undefined, undefined])
    expect(JSON.stringify(localStorageData)).not.toContain('interaction_source')
    expect(sessionStorage.getItem('ciao-unconfirmed-messages') ?? '').not.toContain('interaction_source')
  })

  test('marks messages sent by voice mode, sent or queued', () => {
    const store = useProjectStore()
    const chatId = 'spoken'
    store.activeChatId = chatId
    store.connectWs(chatId)
    store.sendMessage(chatId, 'Check the calendar', undefined, undefined, [], true)
    store.sendMessage(chatId, 'And tomorrow', undefined, undefined, [], true)
    store.sendMessage(chatId, 'Typed')
    const frames = sentMessageFrames().map(raw => sentRun(JSON.parse(raw)))
    expect(frames.map(frame => frame.voice)).toEqual([true, true, undefined])
  })

  test.each(['sending', 'finished'] as const)('Home reconnect without a stream start event: %s', status => {
    apiGet.mockResolvedValue([])
    const store = useProjectStore()
    const id = 'away'
    store.activeChatId = id
    store.connectWs(id)
    store.sendMessage(id, 'Check')
    const { send_id } = sentRun(JSON.parse(sentMessageFrames()[0]))
    if (status === 'finished') {
      fakeSockets.at(-1)?.onmessage?.({ data: JSON.stringify({
        type: 'CUSTOM', name: 'ciao.user_echo', value: { text: 'Check', send_id, turn_index: 0 },
      }) })
      store.clearActiveChatView()
    } else {
      // Navigation has changed the selection but the send is still on the wire.
      store.activeChatId = null
    }
    expect(store.isChatStreaming(id)).toBe(true)
    store.connectEventsWs()
    fakeSockets.at(-1)?.onmessage?.({ data: JSON.stringify({ type: 'snapshot', active_streams: [], chat_pins: {} }) })
    expect(store.isChatStreaming(id)).toBe(status === 'sending')
  })

  test('tracks a send until the server echoes it', () => {
    const store = useProjectStore()
    const chatId = 'chat-unacked'
    store.activeChatId = chatId
    store.connectWs(chatId)

    store.sendMessage(chatId, 'hold my place')
    expect(JSON.parse(localStorageData['ciao-unacked-sends'])[chatId]?.text).toBe('hold my place')

    // Server proof of receipt: the broker-replayed user_echo.
    const ws = fakeSockets[fakeSockets.length - 1]
    ws.onmessage?.({ data: JSON.stringify({ type: 'CUSTOM', name: 'ciao.user_echo', value: { text: 'hold my place', send_id: sentRun(JSON.parse(sentMessageFrames()[0])).send_id } }) })
    expect(JSON.parse(localStorageData['ciao-unacked-sends'] || '{}')[chatId]).toBeUndefined()
  })

  test.each(['missing', 'admitted', 'pending'] as const)(
    'ordinary same-text send reconciles by its own receipt (%s), never by a previous image',
    async status => {
      const store = useProjectStore()
      const chatId = 'repeat-with-new-image'
      store.activeChatId = chatId
      store.connectWs(chatId)
      const text = 'Review this image.'
      store.sendMessage(chatId, text, { composed: text, imageRefs: ['second.png'], fileComments: [], chatComments: [] })
      const { send_id } = sentRun(JSON.parse(sentMessageFrames()[0]))
      const requests: string[][] = []
      apiGet.mockImplementation(async (path: string) => {
        if (!path.includes('/messages?')) return []
        const ids = new URL(path, 'https://test.invalid').searchParams.getAll('send_id')
        requests.push(ids)
        return {
          events: snapshot([{ role: 'user', content: text, images: ['first.png'], i: 0, turn_index: 0 }]),
          total: 1, offset: 0, limit: 50, hasMore: false, nextOffset: null,
          send_receipts: status === 'missing' ? {} : { [send_id]: status === 'pending' ? { pending: true } : { turn_index: 1 } },
        }
      })
      // The normal history poll runs before the socket drops, while this is
      // still the newest ordinary send rather than a released queue frame.
      await store.loadMessages(chatId)
      expect(requests[0]).toContain(send_id)
      vi.useFakeTimers()
      try {
        fakeSockets[0].close()
        await vi.advanceTimersByTimeAsync(2000)
        expect(store.unsentFor(chatId)).toEqual(status === 'missing'
          ? [{ send_id, text, images: ['second.png'] }]
          : [])
        store.retryUnsent(chatId, send_id)
        expect(sentMessageFrames()).toHaveLength(1)
      } finally {
        vi.useRealTimers()
      }
    },
  )

  test('two disconnects with unavailable history keep one dismissible draft and no optimistic duplicate', async () => {
    const store = useProjectStore()
    const chatId = 'chat-unacked-twice'
    store.activeChatId = chatId
    apiGet.mockRejectedValue(new Error('history unavailable'))
    apiPost.mockResolvedValue({})
    store.connectWs(chatId)
    store.sendMessage(chatId, 'twice unlucky')
    const original = sentRun(JSON.parse(sentMessageFrames()[0]))
    vi.useFakeTimers()
    try {
      for (let i = 0; i < 2; i++) {
        fakeSockets.at(-1)!.close()
        await vi.advanceTimersByTimeAsync(2000)
      }
      expect(store.unsentFor(chatId)).toEqual([original])
      expect(store.messages[chatId]).toEqual([])
      expect(store.isChatStreaming(chatId)).toBe(false)
      store.retryUnsent(chatId, original.send_id)
      expect(sentMessageFrames()).toHaveLength(1)
      store.dismissUnsent(chatId, original.send_id)
      expect(store.unsentFor(chatId)).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })

  test('a pre-ID send survives reload as an uncertain draft, never a fresh submission', () => {
    localStorageData['ciao-unacked-sends'] = JSON.stringify({
      'chat-after-reload': { text: 'survived the refresh', at: Date.now(), attempts: 0 },
    })
    const store = useProjectStore()
    store.restoreState()
    const chatId = 'chat-after-reload'
    store.connectWs(chatId)
    const drafts = store.unsentFor(chatId)
    expect(drafts).toHaveLength(1)
    expect(drafts[0].text).toBe('survived the refresh')
    store.retryUnsent(chatId, drafts[0].send_id)
    expect(sentMessageFrames()).toEqual([])
  })

  test('matches an acknowledgement by send id first, not by text', () => {
    // The send id names the send exactly. A user_echo that carries the same
    // text but a DIFFERENT id belongs to another logical send (the user
    // deliberately sent the same words again), so it must not clear the
    // tracking of the first one: that one is still unproven, and dropping it
    // would leave a lost send with no recovery.
    const store = useProjectStore()
    const chatId = 'chat-unacked-id-match'
    store.activeChatId = chatId
    apiGet.mockResolvedValue([])
    apiPost.mockResolvedValue({})
    store.connectWs(chatId)

    store.sendMessage(chatId, 'same words')
    const sendId = sentRun(JSON.parse(sentMessageFrames()[0])).send_id
    expect(sendId).toBeTruthy()
    expect(JSON.parse(localStorageData['ciao-unacked-sends'])[chatId]?.id).toBe(sendId)

    // Another send's echo, with the same text and another id: not our proof.
    fakeSockets[0].onmessage?.({
      data: JSON.stringify({ type: 'CUSTOM', name: 'ciao.user_echo', value: { text: 'same words', send_id: 's-other' } }),
    })
    expect(JSON.parse(localStorageData['ciao-unacked-sends'] || '{}')[chatId]).toBeDefined()

    // The echo that names OUR id is the proof.
    fakeSockets[0].onmessage?.({
      data: JSON.stringify({ type: 'CUSTOM', name: 'ciao.user_echo', value: { text: 'same words', send_id: sendId } }),
    })
    expect(JSON.parse(localStorageData['ciao-unacked-sends'] || '{}')[chatId]).toBeUndefined()
  })
})

describe('duplicate send suppression', () => {
  test('a duplicate echo clears the tracking, the streaming state and reloads once', async () => {
    // The engine owns the send id already (a recovery resend of a delivered
    // message). It answers with a duplicate echo instead of starting a second
    // turn: the client settles, and one background reload brings the
    // authoritative transcript back.
    const store = useProjectStore()
    const chatId = 'chat-duplicate-echo'
    store.activeChatId = chatId
    apiGet.mockImplementation((path: string) => {
      if (path.includes('/messages')) {
        return Promise.resolve({
          events: snapshot([
            { role: 'user', content: 'already there', sent_at: '2026-10-20T12:20:40Z', turn_index: 0 },
          ]),
          total: 1, offset: 0, limit: 50, hasMore: false, nextOffset: null,
        })
      }
      return Promise.resolve([])
    })
    apiPost.mockResolvedValue({})
    store.connectWs(chatId)

    store.sendMessage(chatId, 'already there')
    const sendId = JSON.parse(
      fakeSockets[0].send.mock.calls.map((c: unknown[]) => String(c[0]))
        .find(raw => JSON.parse(raw).runId) as string,
    ).forwardedProps.ciao.send_id
    expect(sendId).toBeTruthy()
    // The optimistic bubble carries the id: it is the client's own copy.
    const optimistic = (store.messages[chatId] || []).find(m => m.role === 'user')
    expect(optimistic?.send_id).toBe(sendId)

    apiGet.mockClear()
    store.streaming[chatId] = true
    fakeSockets[0].onmessage?.({
      data: JSON.stringify({ type: 'CUSTOM', name: 'ciao.user_echo', value: { text: 'already there', send_id: sendId, duplicate: true, turn_index: 0 } }),
    })
    await nextTick()

    // The tracking is cleared, the streaming state is settled, and exactly one
    // background reload ran.
    expect(JSON.parse(localStorageData['ciao-unacked-sends'] || '{}')[chatId]).toBeUndefined()
    expect(store.streaming[chatId]).toBe(false)
    const reloads = apiGet.mock.calls.filter((c: unknown[]) => String(c[0]).includes('/messages'))
    expect(reloads).toHaveLength(1)
    // Nothing new was rendered: the turn is already on screen.
    const userMsgs = (store.messages[chatId] || []).filter(m => m.role === 'user')
    expect(userMsgs).toHaveLength(1)
  })

  test('a duplicate echo for the running turn does not clear its live stream', async () => {
    // The engine answered a recovery resend of the turn that is still
    // running: the echo is a repeat, but this turn owns the live buffer.
    // Clearing it blanked the live text, the trace and the spinner until the
    // next delta or a history reload came in (#1716).
    const store = useProjectStore()
    const chatId = 'chat-duplicate-echo-running'
    store.activeChatId = chatId
    apiGet.mockImplementation((path: string) => {
      if (path.includes('/messages')) {
        return Promise.resolve({
          events: snapshot([
            { role: 'user', content: 'run it', sent_at: '2026-10-20T12:20:40Z', turn_index: 4 },
          ]),
          total: 1, offset: 0, limit: 50, hasMore: false, nextOffset: null,
        })
      }
      return Promise.resolve([])
    })
    apiPost.mockResolvedValue({})
    store.connectWs(chatId)

    // The turn that is running: its user bubble carries the server's turn
    // index, and the live stream is buffering the answer.
    store.messages[chatId] = [
      { role: 'user', content: 'run it', timestamp: '2026-10-20T12:20:40Z', turn_index: 4 },
    ]
    store.streaming[chatId] = true
    toolCall('Bash', 'ls').forEach(part => fakeSockets[0].onmessage?.({
      data: JSON.stringify(part),
    }))
    fakeSockets[0].onmessage?.({
      data: JSON.stringify({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: 'partial answer' }),
    })
    expect(store.currentTimeline).toHaveLength(1)

    apiGet.mockClear()

    fakeSockets[0].onmessage?.({
      data: JSON.stringify({ type: 'CUSTOM', name: 'ciao.user_echo', value: { text: 'run it', send_id: 's-running', duplicate: true, turn_index: 4 } }),
    })
    await nextTick()

    // The repeat echo leaves the live turn alone: the text, the trace and the
    // spinner all survive it, and no history reload runs.
    expect(store.streaming[chatId]).toBe(true)
    expect(store.streamingText[chatId]).toBe('partial answer')
    expect(store.currentTimeline).toHaveLength(1)
    const reloads = apiGet.mock.calls.filter((c: unknown[]) => String(c[0]).includes('/messages'))
    expect(reloads).toHaveLength(0)
  })

  test('a duplicate echo naming a finished last turn still settles the client', async () => {
    // The repeat names the transcript's last turn, but that turn is over: no
    // live buffer is running, so the client settles — no streaming state, and
    // one background reload of the authoritative transcript. The echo must not
    // put the spinner back on a finished turn.
    const store = useProjectStore()
    const chatId = 'chat-duplicate-echo-finished'
    store.activeChatId = chatId
    apiGet.mockImplementation((path: string) => {
      if (path.includes('/messages')) {
        return Promise.resolve({
          events: snapshot([
            { role: 'user', content: 'finished turn', sent_at: '2026-10-20T12:20:40Z', turn_index: 4 },
          ]),
          total: 1, offset: 0, limit: 50, hasMore: false, nextOffset: null,
        })
      }
      return Promise.resolve([])
    })
    apiPost.mockResolvedValue({})
    store.connectWs(chatId)

    store.messages[chatId] = [
      { role: 'user', content: 'finished turn', timestamp: '2026-10-20T12:20:40Z', turn_index: 4 },
    ]
    // Nothing is streaming: the turn this echo repeats is long over.
    store.streaming[chatId] = false

    apiGet.mockClear()

    fakeSockets[0].onmessage?.({
      data: JSON.stringify({ type: 'CUSTOM', name: 'ciao.user_echo', value: { text: 'finished turn', send_id: 's-finished', duplicate: true, turn_index: 4 } }),
    })
    await nextTick()

    expect(store.streaming[chatId]).toBe(false)
    const reloads = apiGet.mock.calls.filter((c: unknown[]) => String(c[0]).includes('/messages'))
    await vi.waitFor(() => expect(reloads).toHaveLength(1))
    await new Promise((r) => setTimeout(r, 0))
    // Nothing new was rendered: the turn is already on screen.
    const userMsgs = (store.messages[chatId] || []).filter(m => m.role === 'user' && m.turn_index === 4)
    expect(userMsgs).toHaveLength(1)
  })
})

describe('deferred message sends', () => {
  test('does not attach a deferred message image to a later send', () => {
    const store = useProjectStore()
    const chatId = 'chat-deferred-attachment'
    store.activeChatId = chatId
    store.pendingImages = ['original-image.png']

    // With no socket yet, the first send is deferred while connectWs opens one.
    store.sendMessage(chatId, 'first message')
    store.sendMessage(chatId, 'continue')

    const sent = (fakeSockets[0].send as Mock).mock.calls
      .map(([raw]) => JSON.parse(String(raw)))
      .filter(payload => payload.runId).map(sentRun).find(payload => payload.text === 'continue')

    expect(sent).toMatchObject({ text: 'continue' })
    expect(sent).not.toHaveProperty('images')
  })

  // Previously this asserted the opposite (false, no bubble). That contract was
  // the bug: for the whole retry window the user had no evidence the message
  // was accepted, so they pressed send again and again.
  test('accepts the send and renders it immediately when the WS is down', () => {
    const store = useProjectStore()
    const chatId = 'chat-no-socket'
    store.activeChatId = chatId
    // No connectWs — socket is absent.

    const result = store.sendMessage(chatId, 'lost prompt')

    expect(result).toBe(true)
    const msgs = store.messages[chatId] || []
    expect(msgs).toHaveLength(1)
    expect(msgs[0]).toMatchObject({ role: 'user', content: 'lost prompt' })
    // No turn_index: the user_echo handler treats a user bubble without one as
    // an un-reconciled optimistic bubble and upgrades it in place.
    expect(msgs[0].turn_index).toBeUndefined()
  })

  test('fires onSent only when the message actually goes out', async () => {
    const store = useProjectStore()
    const chatId = 'chat-onsent'
    store.activeChatId = chatId
    store.connectWs(chatId)

    let onSentFired = false
    const result = store.sendMessage(chatId, 'hello', undefined, () => { onSentFired = true })

    expect(result).toBe(true)
    expect(onSentFired).toBe(true)
  })

  // Also inverted deliberately. A deferred send now renders a bubble, so the
  // composer must clear: leaving the text sitting there next to its own bubble
  // is what made users press send again.
  test('fires onSent when the send is deferred so the composer clears', () => {
    const store = useProjectStore()
    const chatId = 'chat-onsent-deferred'
    store.activeChatId = chatId
    // No connectWs — socket is absent.

    let onSentFired = false
    store.sendMessage(chatId, 'deferred prompt', undefined, () => { onSentFired = true })

    expect(onSentFired).toBe(true)
  })

  test('surfaces a system error bubble after exhausting deferred retries', async () => {
    const store = useProjectStore()
    const chatId = 'chat-deferred-exhausted'
    store.activeChatId = chatId
    // A WebSocket that never leaves CONNECTING: connectWs creates it, but the
    // readyState check in sendMessage always defers since onopen never fires.
    class StuckWebSocket {
      static CONNECTING = 0
      static OPEN = 1
      static CLOSING = 2
      static CLOSED = 3
      readyState = StuckWebSocket.CONNECTING
      onopen: (() => void) | null = null
      onmessage: ((e: { data: string }) => void) | null = null
      onclose: (() => void) | null = null
      onerror: (() => void) | null = null
      send = vi.fn()
      close() { this.readyState = StuckWebSocket.CLOSED; this.onclose?.() }
      constructor(public url: string) {}
    }
    vi.stubGlobal('WebSocket', StuckWebSocket)

    vi.useFakeTimers()
    try {
      // Accepted immediately (the bubble is on screen), then abandoned.
      const result = store.sendMessage(chatId, 'doomed prompt')
      expect(result).toBe(true)
      // Advance past all 20 retry attempts (20 * 500ms = 10s).
      await vi.advanceTimersByTimeAsync(11000)

      const msgs = store.messages[chatId] || []
      expect(msgs.some(m => m.role === 'system' && m.content.includes('Could not send'))).toBe(true)
      expect(store.streaming[chatId]).toBe(false)
      expect(store.isChatStreaming(chatId)).toBe(false)
      // The user's own message survives next to the error so ChatPanel's retry
      // has a user turn to resend, and it is no longer marked pending — the
      // pending state must not outlive the retry chain.
      const bubble = msgs.find(m => m.role === 'user' && m.content === 'doomed prompt')
      expect(bubble).toBeDefined()
      expect((bubble as { pendingSend?: true }).pendingSend).toBeUndefined()
    } finally {
      vi.useRealTimers()
      vi.stubGlobal('WebSocket', FakeWebSocket)
    }
  })
})

// ── The reported bug ──────────────────────────────────────────────────
// "I sent the message, nothing happens so I try to send again, and after a
// while I see many times the same message queued."
//
// A send made while the chat socket is down waits on a 500ms retry chain.
// It used to render nothing at all for that whole window, so the user had no
// evidence the message was accepted, pressed send again, and each press
// started an independent chain. When the socket opened they all fired; a turn
// was running by then, so every one took the queue branch.
describe('deferred send visibility and re-send de-duplication', () => {
  // A socket that stays CONNECTING until the test opens it, so the deferred
  // window can be driven deterministically.
  let lateSockets: LateWebSocket[] = []
  class LateWebSocket {
    static CONNECTING = 0
    static OPEN = 1
    static CLOSING = 2
    static CLOSED = 3
    readyState = LateWebSocket.CONNECTING
    onopen: (() => void) | null = null
    onmessage: ((e: { data: string }) => void) | null = null
    onclose: (() => void) | null = null
    onerror: (() => void) | null = null
    send = vi.fn()
    close() { this.readyState = LateWebSocket.CLOSED; this.onclose?.() }
    constructor(public url: string) { lateSockets.push(this) }
    open() { this.readyState = LateWebSocket.OPEN; this.onopen?.() }
  }

  beforeEach(() => {
    lateSockets = []
    vi.stubGlobal('WebSocket', LateWebSocket)
    vi.useFakeTimers()
  })

  function messageFrames(socket: LateWebSocket) {
    return (socket.send as Mock).mock.calls
      .map(([raw]) => JSON.parse(String(raw)) as Record<string, unknown>)
      .filter(p => p.runId).map(sentRun)
  }

  function userBubbles(store: ReturnType<typeof useProjectStore>, chatId: string, text: string) {
    return (store.messages[chatId] || []).filter(m => m.role === 'user' && m.content === text)
  }

  test('an indented slash example and a command stay distinct on reconnect', async () => {
    try {
      const store = useProjectStore()
      const id = 'chat-deferred-code'
      store.activeChatId = id
      store.sendMessage(id, '    /release')
      store.sendMessage(id, '/release')
      lateSockets[0].open()
      await vi.advanceTimersByTimeAsync(3000)
      expect(messageFrames(lateSockets[0]).map(frame => frame.text)).toEqual(['    /release', '/release'])
    } finally {
      vi.useRealTimers()
      vi.stubGlobal('WebSocket', FakeWebSocket)
    }
  })

  test('three presses while the socket is down send the message exactly once', async () => {
    try {
      const store = useProjectStore()
      const chatId = 'chat-resend-storm'
      store.activeChatId = chatId

      // Press 1: socket is absent, so the send defers — but it is accepted and
      // visible immediately, which is the whole point.
      expect(store.sendMessage(chatId, 'ship it')).toBe(true)
      expect(userBubbles(store, chatId, 'ship it')).toHaveLength(1)

      // "nothing happens so I try to send again" — twice more.
      expect(store.sendMessage(chatId, 'ship it')).toBe(true)
      expect(store.sendMessage(chatId, 'ship it')).toBe(true)
      // Collapsed into the send already waiting: still one copy on screen and
      // one retry chain, not three.
      expect(userBubbles(store, chatId, 'ship it')).toHaveLength(1)

      // The socket finally opens and every pending chain gets its chance.
      expect(lateSockets).toHaveLength(1)
      const socket = lateSockets[0]
      socket.open()
      await vi.advanceTimersByTimeAsync(3000)

      const frames = messageFrames(socket)
      expect(frames).toHaveLength(1)
      expect(frames[0]).toMatchObject({ text: 'ship it' })
      // Nothing stacked up in the queue, and the optimistic bubble was promoted
      // in place rather than duplicated.
      expect(store.queuedMessages[chatId] || []).toHaveLength(0)
      expect(userBubbles(store, chatId, 'ship it')).toHaveLength(1)
    } finally {
      vi.useRealTimers()
      vi.stubGlobal('WebSocket', FakeWebSocket)
    }
  })

  test('a genuinely different message deferred alongside one is not dropped', async () => {
    try {
      const store = useProjectStore()
      const chatId = 'chat-two-deferred'
      store.activeChatId = chatId

      store.sendMessage(chatId, 'first thought')
      store.sendMessage(chatId, 'second thought')
      expect(userBubbles(store, chatId, 'first thought')).toHaveLength(1)
      expect(userBubbles(store, chatId, 'second thought')).toHaveLength(1)

      const socket = lateSockets[0]
      socket.open()
      await vi.advanceTimersByTimeAsync(3000)

      // De-duplication keys on the payload, so both distinct messages go out:
      // the first starts the turn, the second queues behind it.
      const texts = messageFrames(socket).map(p => p.text)
      expect(texts).toContain('first thought')
      expect(texts).toContain('second thought')
      expect(texts).toHaveLength(2)
    } finally {
      vi.useRealTimers()
      vi.stubGlobal('WebSocket', FakeWebSocket)
    }
  })

  test('the server echo reconciles the pending bubble instead of duplicating it', async () => {
    try {
      const store = useProjectStore()
      const chatId = 'chat-deferred-echo'
      store.activeChatId = chatId

      store.sendMessage(chatId, 'echo me')
      const socket = lateSockets[0]
      socket.open()
      await vi.advanceTimersByTimeAsync(3000)
      expect(messageFrames(socket)).toHaveLength(1)

      // The broker echoes the turn back with its server-assigned index.
      socket.onmessage?.({
        data: JSON.stringify({ type: 'CUSTOM', name: 'ciao.user_echo', value: { text: 'echo me', turn_index: 0 } }),
      })

      const bubbles = userBubbles(store, chatId, 'echo me')
      expect(bubbles).toHaveLength(1)
      expect(bubbles[0].turn_index).toBe(0)
    } finally {
      vi.useRealTimers()
      vi.stubGlobal('WebSocket', FakeWebSocket)
    }
  })

  test('a promoted deferred send keeps one bubble when its echo arrives', async () => {
    try {
      const store = useProjectStore()
      const chatId = 'chat-deferred-echo-send-id'
      store.activeChatId = chatId

      // The socket is down, so the send is deferred and rendered as a pending
      // bubble. It carries no send id yet: none was minted.
      store.sendMessage(chatId, 'one turn only')
      expect(userBubbles(store, chatId, 'one turn only')).toHaveLength(1)

      const socket = lateSockets[0]
      socket.open()
      await vi.advanceTimersByTimeAsync(3000)

      // The promotion put the send on the wire under a minted send id.
      const frames = messageFrames(socket)
      expect(frames).toHaveLength(1)
      const sendId = frames[0].send_id as string
      expect(sendId).toBeTruthy()

      // The broker echoes the turn back with its server-assigned index and the
      // send id the frame carried. The echo reconciliation matches bubbles by
      // send id, so a promoted bubble that never learned the id cannot be
      // recognised and the echo pushes a second copy of the same turn.
      socket.onmessage?.({
        data: JSON.stringify({ type: 'CUSTOM', name: 'ciao.user_echo', value: { text: 'one turn only', turn_index: 0, send_id: sendId } }),
      })

      const bubbles = userBubbles(store, chatId, 'one turn only')
      expect(bubbles).toHaveLength(1)
      expect(bubbles[0].turn_index).toBe(0)
      expect(bubbles[0].send_id).toBe(sendId)
    } finally {
      vi.useRealTimers()
      vi.stubGlobal('WebSocket', FakeWebSocket)
    }
  })

  test('a promoted deferred send without a rendered bubble still pushes one', async () => {
    try {
      const store = useProjectStore()
      const chatId = 'chat-deferred-wiped-bubble'
      store.activeChatId = chatId

      store.sendMessage(chatId, 'wiped pending')
      expect(userBubbles(store, chatId, 'wiped pending')).toHaveLength(1)

      // A history reload lands while the retry chain is still waiting and
      // wipes the optimistic bubble.
      store.messages[chatId] = []

      const socket = lateSockets[0]
      socket.open()
      await vi.advanceTimersByTimeAsync(3000)

      const frames = messageFrames(socket)
      expect(frames).toHaveLength(1)
      const sendId = frames[0].send_id as string
      expect(sendId).toBeTruthy()

      // The promotion had no bubble to promote, so it pushed one instead —
      // carrying the send id, so the echo settles it rather than adding a
      // second copy.
      const bubbles = userBubbles(store, chatId, 'wiped pending')
      expect(bubbles).toHaveLength(1)
      expect(bubbles[0].send_id).toBe(sendId)

      socket.onmessage?.({
        data: JSON.stringify({ type: 'CUSTOM', name: 'ciao.user_echo', value: { text: 'wiped pending', turn_index: 0, send_id: sendId } }),
      })

      const settled = userBubbles(store, chatId, 'wiped pending')
      expect(settled).toHaveLength(1)
      expect(settled[0].turn_index).toBe(0)
      expect(settled[0].send_id).toBe(sendId)
    } finally {
      vi.useRealTimers()
      vi.stubGlobal('WebSocket', FakeWebSocket)
    }
  })

  test('a deferred send that lands mid-turn becomes one queue entry, not a bubble plus a chip', async () => {
    try {
      const store = useProjectStore()
      const chatId = 'chat-deferred-queues'
      store.activeChatId = chatId

      store.sendMessage(chatId, 'follow up')
      expect(userBubbles(store, chatId, 'follow up')).toHaveLength(1)

      // A turn is running by the time the socket comes back.
      store.projectStreaming[chatId] = true
      const socket = lateSockets[0]
      socket.open()
      await vi.advanceTimersByTimeAsync(3000)

      const frames = messageFrames(socket)
      expect(frames).toHaveLength(1)
      expect(frames[0]).toMatchObject({ mode: 'queue', text: 'follow up' })
      // Exactly one representation of the message: the queue entry. The
      // optimistic bubble is handed over, not left behind alongside it.
      expect(store.queuedMessages[chatId] || []).toHaveLength(1)
      expect(store.queuedMessages[chatId][0].text).toBe('follow up')
      expect(userBubbles(store, chatId, 'follow up')).toHaveLength(0)
    } finally {
      vi.useRealTimers()
      vi.stubGlobal('WebSocket', FakeWebSocket)
    }
  })

  test('shows Working immediately while a deferred first message waits for its socket', async () => {
    try {
      const store = useProjectStore()
      const chatId = 'chat-deferred-starting'
      store.activeChatId = chatId

      store.sendMessage(chatId, 'first message')

      // Home has already opened the chat and rendered the user bubble. The
      // turn must look started before the socket opens, not after its retry.
      expect(store.isChatStreaming(chatId)).toBe(true)
      expect(store.chatIsWorking(chatId)).toBe(true)
      expect(userBubbles(store, chatId, 'first message')).toHaveLength(1)
      const socket = lateSockets[0]
      socket.open()
      await vi.advanceTimersByTimeAsync(600)

      const frames = messageFrames(socket)
      expect(frames).toHaveLength(1)
      expect(frames[0].send_id).toBeTruthy()
      expect(store.isChatStreaming(chatId)).toBe(true)
      expect(store.streamStartedAtFor(chatId)).toBeGreaterThan(0)
      expect(userBubbles(store, chatId, 'first message')).toHaveLength(1)
    } finally {
      vi.useRealTimers()
      vi.stubGlobal('WebSocket', FakeWebSocket)
    }
  })

  test('Stop leaves separately deferred messages intact', async () => {
    try {
      const store = useProjectStore()
      const chatId = 'chat-deferred-follow-up'
      store.activeChatId = chatId
      store.sendMessage(chatId, 'cancel me')
      store.sendMessage(chatId, 'keep this')
      store.stopChat(chatId)
      const socket = lateSockets[0]
      socket.open()
      await vi.advanceTimersByTimeAsync(600)
      expect(messageFrames(socket).map(frame => frame.text)).toEqual(['keep this'])
      expect(userBubbles(store, chatId, 'keep this')).toHaveLength(1)
    } finally {
      vi.useRealTimers()
      vi.stubGlobal('WebSocket', FakeWebSocket)
    }
  })

  test('Stop cancels a deferred send before its retry reaches the socket', async () => {
    try {
      const store = useProjectStore()
      const chatId = 'chat-deferred-stop'
      store.activeChatId = chatId
      store.sendMessage(chatId, 'cancel me')
      expect(store.isChatStreaming(chatId)).toBe(true)
      expect(userBubbles(store, chatId, 'cancel me')).toHaveLength(1)

      store.stopChat(chatId)
      expect(store.isChatStreaming(chatId)).toBe(false)
      expect(store.chatIsWorking(chatId)).toBe(false)
      expect(store.streamStartedAtFor(chatId)).toBe(0)
      expect(userBubbles(store, chatId, 'cancel me')).toHaveLength(0)

      const socket = lateSockets[0]
      socket.open()
      await vi.advanceTimersByTimeAsync(3000)
      expect(messageFrames(socket)).toHaveLength(0)
      expect(store.isChatStreaming(chatId)).toBe(false)
    } finally {
      vi.useRealTimers()
      vi.stubGlobal('WebSocket', FakeWebSocket)
    }
  })

  test('a re-send carrying a new image is not collapsed into the pending one', async () => {
    try {
      const store = useProjectStore()
      const chatId = 'chat-deferred-images'
      store.activeChatId = chatId

      store.pendingImages = ['shot-a.png']
      store.sendMessage(chatId, 'look at this')
      store.pendingImages = ['shot-b.png']
      store.sendMessage(chatId, 'look at this')

      const socket = lateSockets[0]
      socket.open()
      await vi.advanceTimersByTimeAsync(3000)

      // Same text but a different attachment is a different message; collapsing
      // it would silently lose the second image.
      const frames = messageFrames(socket)
      expect(frames).toHaveLength(2)
      expect(frames.map(p => p.images)).toEqual(
        expect.arrayContaining([['shot-a.png'], ['shot-b.png']]),
      )
      // The first send starts the turn and keeps its own bubble; the second
      // queues behind it. Pending bubbles are matched on the whole payload, so
      // two same-text sends cannot promote each other's bubble and leave the
      // surviving one showing the wrong attachment.
      const bubbles = userBubbles(store, chatId, 'look at this')
      expect(bubbles).toHaveLength(1)
      expect(bubbles[0].images).toEqual(['shot-a.png'])
      expect(store.queuedMessages[chatId] || []).toHaveLength(1)
      expect(store.queuedMessages[chatId][0].images).toEqual(['shot-b.png'])
    } finally {
      vi.useRealTimers()
      vi.stubGlobal('WebSocket', FakeWebSocket)
    }
  })
})

describe('stopped turns', () => {
  test('clears the spinner when the reply never lands and the server is idle', async () => {
    // A stopped turn can leave the transcript ending on the user's own row.
    // reconcileAfterResult used to run out its retry budget and simply give
    // up, so the composer kept spinning over a turn the server had already
    // finished -- until the next send replaced it, which is how the user
    // first noticed the turn had in fact stopped.
    vi.useFakeTimers()
    try {
      const store = useProjectStore()
      const chatId = 'c-stopped'
      store.activeChatId = chatId
      store.streaming[chatId] = true
      store.messages[chatId] = [{ role: 'user', content: 'do the thing', timestamp: '' }]
      apiGet.mockImplementation(async (url: string) => {
        if (url.includes('/messages')) {
          return snapshot([{ role: 'user', content: 'do the thing', timestamp: '' }])
        }
        return []
      })

      store.connectEventsWs()
      const events = fakeSockets[fakeSockets.length - 1]
      events.onmessage?.({
        data: JSON.stringify({
          type: 'chat_streaming_done',
          chat_id: chatId,
          project_id: 'p1',
          is_error: false,
        }),
      })

      // Past the whole retry ladder (0/300/700/1500/3000/5000ms).
      await vi.advanceTimersByTimeAsync(12000)
      expect(store.streaming[chatId]).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  // A finished turn whose reply the history fetches did not show inside the
  // retry ladder (a fetch that failed while a resumed phone was still waking
  // its network, a slow read): the spinner comes down, but the client keeps
  // looking instead of leaving the user's own bubble last until they reload.
  function finishTurn(store: ReturnType<typeof useProjectStore>, chatId: string) {
    store.connectEventsWs()
    fakeSockets[fakeSockets.length - 1].onmessage?.({
      data: JSON.stringify({ type: 'chat_streaming_done', chat_id: chatId, project_id: 'p1', is_error: false }),
    })
  }
  const ASK = { role: 'user' as const, content: 'fix the migration', timestamp: '' }
  const ANSWER = { role: 'assistant' as const, content: 'The grants are already correct.', timestamp: '2026-10-27T00:38:52Z' }

  test('keeps looking for a reply the retry ladder missed', async () => {
    vi.useFakeTimers()
    try {
      const store = useProjectStore()
      const chatId = 'c-late-reply'
      store.activeChatId = chatId
      store.streaming[chatId] = true
      store.messages[chatId] = [{ ...ASK }]
      let calls = 0
      apiGet.mockImplementation(async (url: string) => {
        if (!url.includes('/messages')) return []
        calls += 1
        return calls <= 7 ? snapshot([ASK]) : snapshot([ASK, ANSWER])
      })

      finishTurn(store, chatId)
      await vi.advanceTimersByTimeAsync(12000)
      expect(store.streaming[chatId]).toBe(false)
      expect(store.messages[chatId]?.at(-1)?.content).toBe(ASK.content)

      await vi.advanceTimersByTimeAsync(30000)
      expect(store.messages[chatId]?.at(-1)?.content).toBe(ANSWER.content)
    } finally {
      vi.useRealTimers()
    }
  })

  test('a history fetch that fails is retried, not read as no reply', async () => {
    vi.useFakeTimers()
    try {
      const store = useProjectStore()
      const chatId = 'c-offline-wake'
      store.activeChatId = chatId
      store.streaming[chatId] = true
      store.messages[chatId] = [{ ...ASK }]
      let calls = 0
      apiGet.mockImplementation(async (url: string) => {
        if (!url.includes('/messages')) return []
        calls += 1
        if (calls <= 6) throw new TypeError('Load failed')
        return snapshot([ASK, ANSWER])
      })

      finishTurn(store, chatId)
      await vi.advanceTimersByTimeAsync(40000)
      expect(store.messages[chatId]?.at(-1)?.content).toBe(ANSWER.content)
    } finally {
      vi.useRealTimers()
    }
  })

  test('stops looking once the user leaves the chat', async () => {
    vi.useFakeTimers()
    try {
      const store = useProjectStore()
      const chatId = 'c-left'
      store.activeChatId = chatId
      store.streaming[chatId] = true
      store.messages[chatId] = [{ ...ASK }]
      let calls = 0
      apiGet.mockImplementation(async (url: string) => {
        if (!url.includes('/messages')) return []
        calls += 1
        return snapshot([ASK])
      })

      finishTurn(store, chatId)
      await vi.advanceTimersByTimeAsync(12000)
      store.activeChatId = 'c-elsewhere'
      const before = calls
      await vi.advanceTimersByTimeAsync(180000)
      expect(calls).toBe(before)
    } finally {
      vi.useRealTimers()
    }
  })

  test('gives up after about two minutes when the turn really has no reply', async () => {
    vi.useFakeTimers()
    try {
      const store = useProjectStore()
      const chatId = 'c-no-reply'
      store.activeChatId = chatId
      store.streaming[chatId] = true
      store.messages[chatId] = [{ ...ASK }]
      let calls = 0
      apiGet.mockImplementation(async (url: string) => {
        if (!url.includes('/messages')) return []
        calls += 1
        return snapshot([ASK])
      })

      finishTurn(store, chatId)
      await vi.advanceTimersByTimeAsync(180000)
      const settled = calls
      await vi.advanceTimersByTimeAsync(600000)
      expect(calls).toBe(settled)
    } finally {
      vi.useRealTimers()
    }
  })

  test('coming back online refetches a chat still waiting on its reply', async () => {
    const store = useProjectStore()
    const chatId = 'c-online'
    store.activeChatId = chatId
    store.messages[chatId] = [{ ...ASK }]
    apiGet.mockImplementation(async (url: string) => (url.includes('/messages') ? snapshot([ASK, ANSWER]) : []))

    window.dispatchEvent(new Event('online'))
    await vi.waitFor(() => expect(store.messages[chatId]?.at(-1)?.content).toBe(ANSWER.content))
  })

  test('keeps the spinner while the server still reports the chat streaming', async () => {
    // The backstop must not fire on a slow turn: the server is the authority
    // on whether work is still running.
    vi.useFakeTimers()
    try {
      const store = useProjectStore()
      const chatId = 'c-slow'
      store.activeChatId = chatId
      store.streaming[chatId] = true
      store.projectStreaming[chatId] = true
      store.messages[chatId] = [{ role: 'user', content: 'still working', timestamp: '' }]
      apiGet.mockImplementation(async (url: string) => {
        if (url.includes('/messages')) {
          return snapshot([{ role: 'user', content: 'still working', timestamp: '' }])
        }
        return []
      })

      store.connectEventsWs()
      const events = fakeSockets[fakeSockets.length - 1]
      events.onmessage?.({
        data: JSON.stringify({
          type: 'chat_result_ready',
          chat_id: chatId,
          project_id: 'p1',
          title: 't',
          snippet: '',
        }),
      })

      await vi.advanceTimersByTimeAsync(12000)
      expect(store.streaming[chatId]).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })
})

// #630: the session file is written as the turn runs, so the first /messages
// response after a turn ends can still be holding only trace rows — provider
// commentary, thinking, activity, a file card. Those rows are what the client
// renders from live events, not the turn's answer. Settling on one of them
// stopped the post-result retries before the final answer was persisted, and
// the reply stayed blank until opening Activity forced a refetch.
describe('trace-only history tails', () => {
  const USER = { role: 'user', content: 'summarise the offer', sent_at: '2026-09-27T09:00:00Z', turn_index: 0 }
  const COMMENTARY = { role: 'assistant', content: 'Now let me pull the four points together.', phase: 'commentary', sent_at: '' }
  const FINAL = { role: 'assistant', content: 'Four points: ops, 100k, Nov 1, VP Operations.', phase: 'final_answer', sent_at: '2026-09-27T09:00:12Z' }

  // Answers the /messages endpoint with `payloads` in order, repeating the last
  // one once they run out, and counts the calls that reached the history path.
  function historyEndpoint(payloads: unknown[]) {
    let calls = 0
    apiGet.mockImplementation((path: string) => {
      if (!path.includes('/messages')) return Promise.resolve([])
      const payload = payloads[Math.min(calls, payloads.length - 1)]
      calls += 1
      return Promise.resolve(Array.isArray(payload) ? snapshot(payload) : payload)
    })
    return () => calls
  }

  function streamingDone(store: ReturnType<typeof useProjectStore>, chatId: string) {
    store.connectEventsWs()
    const events = fakeSockets[fakeSockets.length - 1]
    events.onmessage?.({
      data: JSON.stringify({
        type: 'chat_streaming_done',
        chat_id: chatId,
        project_id: 'p1',
        is_error: false,
      }),
    })
  }

  test('an empty result keeps the live update until history can replace it', async () => {
    vi.useFakeTimers()
    try {
      const store = useProjectStore()
      const chatId = 'c-empty-result'
      store.activeChatId = chatId
      store.messages[chatId] = [{ role: 'user', content: USER.content, timestamp: USER.sent_at, turn_index: 0 }]
      store.connectWs(chatId)
      const send = (event: object) => fakeSockets[0].onmessage?.({ data: JSON.stringify(event) })
      historyEndpoint([[USER, COMMENTARY], [USER, COMMENTARY, FINAL]])
      send({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: COMMENTARY.content, ciao: { phase: 'commentary' } })
      send({ type: 'RUN_FINISHED', threadId: 'chat', runId: 'run', result: { text: '', is_error: false } })
      await vi.advanceTimersByTimeAsync(0)
      expect(store.isStreaming).toBe(true)
      expect(store.timelineFor(chatId)).toContainEqual({ kind: 'text', phase: 'commentary', content: COMMENTARY.content })
      await vi.advanceTimersByTimeAsync(300)
      expect(store.isStreaming).toBe(false)
      expect(store.messagesFor(chatId).at(-1)?.content).toBe(FINAL.content)
    } finally {
      vi.useRealTimers()
    }
  })

  for (const shape of ['flat', 'envelope']) {
    test(`live text survives result before done and a lagging history read (${shape})`, async () => {
      vi.useFakeTimers()
      try {
        const store = useProjectStore()
        const chatId = 'c-live-result'
        store.activeChatId = chatId
        store.projectStreaming[chatId] = true
        store.messages[chatId] = [{ role: 'user', content: USER.content, timestamp: USER.sent_at, turn_index: 0 }]
        store.connectWs(chatId)
        const send = (event: object) => fakeSockets[0].onmessage?.({ data: JSON.stringify(event) })
        const page = (rows: object[]) => shape === 'flat' ? rows : {
          events: snapshot(rows.map((row, i) => ({ ...row, i }))), total: rows.length, limit: 50, hasMore: false,
        }
        historyEndpoint([page([USER]), page([USER, COMMENTARY, FINAL])])
        send({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: FINAL.content, ciao: { phase: 'final_answer' } })
        send({ type: 'RUN_FINISHED', threadId: 'chat', runId: 'run', result: { text: FINAL.content, is_error: false } })
        expect(store.currentStreamingText).toBe(FINAL.content)
        streamingDone(store, chatId)
        await vi.advanceTimersByTimeAsync(0)
        expect(store.isStreaming).toBe(false)
        expect(store.currentStreamingText).toBe('')
        expect(store.messagesFor(chatId).at(-1)?.content).toBe(FINAL.content)
        await vi.advanceTimersByTimeAsync(300)
        expect(store.messagesFor(chatId).map(m => m.content)).toEqual([USER.content, COMMENTARY.content, FINAL.content])
      } finally {
        vi.useRealTimers()
      }
    })
  }

  test('an unstamped history reply cannot blank the preview before broker done', async () => {
    vi.useFakeTimers()
    try {
      const store = useProjectStore()
      const chatId = 'c-early-history'
      store.activeChatId = chatId
      store.projectStreaming[chatId] = true
      store.messages[chatId] = [{ role: 'user', content: USER.content, timestamp: USER.sent_at, turn_index: 0 }]
      store.connectWs(chatId)
      historyEndpoint([[USER, { ...FINAL, sent_at: '' }]])
      fakeSockets[0].onmessage?.({ data: JSON.stringify({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: FINAL.content }) })
      fakeSockets[0].onmessage?.({ data: JSON.stringify({ type: 'RUN_FINISHED', threadId: 'chat', runId: 'run', result: { text: FINAL.content } }) })
      await vi.advanceTimersByTimeAsync(0)
      expect(store.currentStreamingText).toBe(FINAL.content)
      streamingDone(store, chatId)
      expect(store.messagesFor(chatId).at(-1)?.content).toBe(FINAL.content)
      expect(store.isStreaming).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  test('a new queued turn does not inherit the previous result’s retained trace', () => {
    const store = useProjectStore()
    const chatId = 'c-next-echo'
    store.activeChatId = chatId
    store.connectWs(chatId)
    const send = (event: object) => fakeSockets[0].onmessage?.({ data: JSON.stringify(event) })
    historyEndpoint([[USER]])
    send({ type: 'CUSTOM', name: 'ciao.user_echo', value: { text: USER.content, turn_index: 0 } })
    send({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: COMMENTARY.content, ciao: { phase: 'commentary' } })
    send({ type: 'RUN_FINISHED', threadId: 'chat', runId: 'run', result: { text: '' } })
    send({ type: 'CUSTOM', name: 'ciao.user_echo', value: { text: 'And the next one?', turn_index: 1 } })
    expect(store.timelineFor(chatId)).toEqual([])
    expect(store.isStreaming).toBe(true)
  })

  test.each([{ stopped: true }, { is_error: true }])('an empty terminal result %o ends Working immediately', flags => {
    const store = useProjectStore()
    const chatId = 'c-terminal'
    store.activeChatId = chatId
    store.messages[chatId] = [{ role: 'user', content: USER.content, timestamp: USER.sent_at, turn_index: 0 }]
    store.connectWs(chatId)
    historyEndpoint([[USER]])
    fakeSockets[0].onmessage?.({ data: JSON.stringify({ type: 'REASONING_MESSAGE_CONTENT', messageId: 'm', delta: 'checking' }) })
    fakeSockets[0].onmessage?.({ data: JSON.stringify({ type: 'RUN_FINISHED', threadId: 'chat', runId: 'run', result: { text: '', ...flags } }) })
    expect(store.isStreaming).toBe(false)
  })

  test('retries commentary-only history until the final answer arrives', async () => {
    // The reported symptom: the turn finished, but the first history response
    // held the turn's commentary only. Any non-error assistant row used to
    // count as the answer, so the reconcile stopped after one fetch and the
    // bubble never appeared.
    vi.useFakeTimers()
    try {
      const store = useProjectStore()
      const chatId = 'c-commentary-tail'
      store.activeChatId = chatId
      store.streaming[chatId] = true
      store.messages[chatId] = [
        { role: 'user', content: USER.content, timestamp: USER.sent_at, turn_index: 0 },
      ]
      const calls = historyEndpoint([
        [USER, COMMENTARY],
        [USER, COMMENTARY, FINAL],
      ])

      streamingDone(store, chatId)
      await vi.advanceTimersByTimeAsync(12000)

      expect(calls()).toBeGreaterThan(1)
      expect(store.messages[chatId].at(-1)?.content).toBe(FINAL.content)
      expect(store.streaming[chatId]).toBe(false)
      // The commentary stays a trace step; it is never promoted to the answer.
      expect(store.messages[chatId].filter(m => m.content === COMMENTARY.content)).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  const TRACE_TAILS = [
    { tool_name: '_thinking', content: 'planning the summary' },
    { tool_name: '_activity', content: 'Read offer.md' },
    { tool_name: '_filecard', content: 'offer.md', file_path: 'notes/offer.md' },
  ] as const

  for (const trace of TRACE_TAILS) {
    for (const shape of ['flat', 'envelope'] as const) {
      test(`retries ${trace.tool_name} history until the final answer arrives (${shape})`, async () => {
        vi.useFakeTimers()
        try {
          const store = useProjectStore()
          const chatId = `c-trace-${trace.tool_name}-${shape}`
          store.activeChatId = chatId
          store.streaming[chatId] = true
          store.messages[chatId] = [
            { role: 'user', content: USER.content, timestamp: USER.sent_at, turn_index: 0 },
            { role: 'system', content: trace.content, timestamp: '', tool_name: trace.tool_name, file_path: 'file_path' in trace ? trace.file_path : undefined },
          ]
          const rows = (n: number) => {
            const base = [USER, { role: 'system', ...trace }, ...(n > 1 ? [FINAL] : [])]
            return shape === 'flat'
              ? base
              : { events: snapshot(base.map((r, i) => ({ ...r, i }))), total: base.length, offset: 0, limit: 50, hasMore: false, nextOffset: null }
          }
          const calls = historyEndpoint([rows(1), rows(2)])

          streamingDone(store, chatId)
          await vi.advanceTimersByTimeAsync(12000)

          expect(calls()).toBeGreaterThan(1)
          expect(store.messages[chatId].at(-1)?.content).toBe(FINAL.content)
          expect(store.streaming[chatId]).toBe(false)
          // The trace row keeps rendering in Activity alongside the answer.
          expect(store.messages[chatId].filter(m => m.tool_name === trace.tool_name)).toHaveLength(1)
        } finally {
          vi.useRealTimers()
        }
      })
    }
  }

  test('streaming done reconciles a commentary tail even when the local spinner is false', async () => {
    // The result frame already cleared `streaming`, so `chat_streaming_done`
    // skipped reconciliation entirely on a commentary tail. Nothing refetched
    // history until the user opened Activity.
    vi.useFakeTimers()
    try {
      const store = useProjectStore()
      const chatId = 'c-done-commentary'
      store.activeChatId = chatId
      store.messages[chatId] = [
        { role: 'user', content: USER.content, timestamp: USER.sent_at, turn_index: 0 },
        { role: 'assistant', content: COMMENTARY.content, timestamp: '', phase: 'commentary' },
      ]
      const calls = historyEndpoint([[USER, COMMENTARY, FINAL]])

      streamingDone(store, chatId)
      await vi.advanceTimersByTimeAsync(12000)

      expect(calls()).toBeGreaterThan(0)
      expect(store.messages[chatId].at(-1)?.content).toBe(FINAL.content)
    } finally {
      vi.useRealTimers()
    }
  })

  test('opening an idle chat shows its text at once and still picks up a late final answer', async () => {
    // The open path keeps looking for a reply that has not landed yet, a trace
    // tail included, but the text it already has must not wait for that: a turn
    // that ended without a reply held the loading card for over five seconds.
    vi.useFakeTimers()
    try {
      const store = useProjectStore()
      const chatId = 'c-open-commentary'
      store.activeChatId = chatId
      store.messages[chatId] = [
        { role: 'user', content: USER.content, timestamp: USER.sent_at, turn_index: 0 },
      ]
      const calls = historyEndpoint([
        [USER, COMMENTARY],
        [USER, COMMENTARY, FINAL],
      ])

      const opening = store.loadMessages(chatId, { waitForSettledReply: true })
      expect(store.messageHistoryLoading).toBe(true)
      await vi.advanceTimersByTimeAsync(0)
      expect(calls()).toBe(1)
      expect(store.messageHistoryLoading).toBe(false)
      expect(store.messagesFor(chatId).map(row => row.content)).toEqual([USER.content, COMMENTARY.content])
      await vi.advanceTimersByTimeAsync(12000)
      await opening

      expect(calls()).toBeGreaterThan(1)
      expect(store.messages[chatId].at(-1)?.content).toBe(FINAL.content)
      expect(store.messageHistoryLoading).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  test('an older /messages response does not overwrite a newer one', async () => {
    // A poll issued before the answer persisted can resolve after the fetch that
    // already carries it. Adopting the smaller, older window dropped the answer.
    const store = useProjectStore()
    const chatId = 'c-out-of-order'
    store.activeChatId = chatId
    let releaseStale: (value: unknown) => void = () => {}
    const stale = new Promise(resolve => { releaseStale = resolve })
    let calls = 0
    apiGet.mockImplementation((path: string) => {
      if (!path.includes('/messages')) return Promise.resolve([])
      calls += 1
      return calls === 1 ? stale : Promise.resolve(snapshot([USER, FINAL]))
    })

    const older = store.loadMessages(chatId, { background: true })
    await store.loadMessages(chatId, { background: true })
    expect(store.messages[chatId].at(-1)?.content).toBe(FINAL.content)

    releaseStale(snapshot([USER]))
    await older
    expect(store.messages[chatId].at(-1)?.content).toBe(FINAL.content)
  })

  test('older result reconciliation does not clear a newer turn', async () => {
    // A new turn can start while the previous turn's reconcile is awaiting
    // /messages. Clearing on its stale "settled" read wiped the live turn's
    // streaming buffers, so its answer never rendered.
    vi.useFakeTimers()
    try {
      const store = useProjectStore()
      const chatId = 'c-newer-turn'
      store.activeChatId = chatId
      store.streaming[chatId] = true
      store.messages[chatId] = [
        { role: 'user', content: USER.content, timestamp: USER.sent_at, turn_index: 0 },
      ]
      // The socket is already up, so the new turn's start does not churn it.
      store.connectWs(chatId)
      let releaseFirst: (value: unknown) => void = () => {}
      const firstResponse = new Promise(resolve => { releaseFirst = resolve })
      let calls = 0
      apiGet.mockImplementation((path: string) => {
        if (!path.includes('/messages')) return Promise.resolve([])
        calls += 1
        return calls === 1 ? firstResponse : Promise.resolve(snapshot([USER, FINAL]))
      })

      store.connectEventsWs()
      const events = fakeSockets[fakeSockets.length - 1]
      // The previous turn's result frame starts the reconcile, which is now
      // blocked on the first /messages call.
      events.onmessage?.({
        data: JSON.stringify({
          type: 'chat_result_ready',
          chat_id: chatId,
          project_id: 'p1',
          title: 't',
          snippet: '',
        }),
      })
      expect(calls).toBe(1)

      // A new turn starts and streams while that request is still in flight.
      events.onmessage?.({
        data: JSON.stringify({
          type: 'chat_streaming_started',
          chat_id: chatId,
          project_id: 'p1',
        }),
      })
      store.streaming[chatId] = true
      store.streamingText[chatId] = 'partial text of the new turn'

      // The old turn's history finally resolves: settled, and now stale.
      releaseFirst(snapshot([USER, { role: 'assistant', content: 'answer of the older turn', sent_at: '2026-09-27T09:00:12Z' }]))
      await vi.advanceTimersByTimeAsync(12000)

      // The live turn keeps its own streaming state.
      expect(store.projectStreaming[chatId]).toBe(true)
      expect(store.streaming[chatId]).toBe(true)
      expect(store.streamingText[chatId]).toBe('partial text of the new turn')
    } finally {
      vi.useRealTimers()
    }
  })

  for (const shape of ['flat', 'envelope'] as const) {
    test(`timestamped commentary does not count as a settled mid-stream answer (${shape})`, async () => {
      // The orchestration layer stamps `sent_at` on rows it considers
      // turn-final, and mid-stream refreshes use that stamp to decide whether
      // the server has really finished. A stamped commentary row is still
      // narration: letting it through pulled the trace into the transcript
      // while the real answer was still being written.
      const store = useProjectStore()
      const chatId = `c-midstream-${shape}`
      store.messages[chatId] = [
        { role: 'user', content: USER.content, timestamp: '', turn_index: 0 },
      ]
      store.projectStreaming[chatId] = true
      const rows = [USER, { ...COMMENTARY, sent_at: '2026-09-27T09:00:05Z' }]
      apiGet.mockResolvedValue(
        shape === 'flat'
          ? snapshot(rows)
          : { events: snapshot(rows.map((r, i) => ({ ...r, i }))), total: rows.length, offset: 0, limit: 50, hasMore: false, nextOffset: null },
      )

      await store.loadMessages(chatId)

      expect(store.messages[chatId].map(m => m.content)).toEqual([USER.content])
    })
  }
})

describe('result frames and unread state', () => {
  test('an intermediate turn never persists an unread flag while children run', () => {
    const store = useProjectStore()
    const chatId = 'c-progress'
    store.messages[chatId] = []
    store.connectEventsWs()
    store.connectWs(chatId)
    const [events, chat] = fakeSockets
    events.onmessage?.({ data: JSON.stringify({
      type: 'snapshot', active_streams: [], chat_pins: {}, running_agents: { [chatId]: 1 },
      running_shells: { [chatId]: 1 },
    }) })
    chat.onmessage?.({ data: JSON.stringify({
      type: 'RUN_FINISHED', threadId: chatId, runId: 'run', result: { text: 'One check left.' },
    }) })
    expect(store.unread[chatId]).toBeUndefined()
    apiGet.mockResolvedValue([])
    const result = { type: 'chat_result_ready', chat_id: chatId, project_id: 'p1' }
    events.onmessage?.({ data: JSON.stringify({ ...result, snippet: 'One check left.' }) })
    expect(store.unread[chatId]).toBeUndefined()
    events.onmessage?.({ data: JSON.stringify({ type: 'chat_result_pending', chat_id: chatId, pending: true }) })
    events.onmessage?.({ data: JSON.stringify({ type: 'chat_agents', chat_id: chatId, running_agents: 0 }) })
    expect(store.chatUnread(chatId)).toBe(0)
    events.onmessage?.({ data: JSON.stringify({ ...result, snippet: 'Checks passed.' }) })
    expect(store.chatUnread(chatId)).toBe(0)
    events.onmessage?.({ data: JSON.stringify({ type: 'chat_result_pending', chat_id: chatId, pending: false }) })
    expect(store.chatUnread(chatId)).toBe(1)
    expect(store.lastResultSnippet[chatId]).toBe('Checks passed.')
  })

  test('a stopped turn renders its partial text without badging the chat', () => {
    // Every connected client gets this frame, so a backgrounded tab or a second
    // device would otherwise show an unread marker for the half sentence the
    // user just cancelled.
    const store = useProjectStore()
    const chatId = 'c-stopped-unread'
    store.activeChatId = 'some-other-chat'
    store.messages[chatId] = []
    store.connectWs(chatId)

    fakeSockets[0].onmessage?.({
      data: JSON.stringify({ type: 'RUN_FINISHED', threadId: 'chat', runId: 'run', result: { text: 'Let me check the', is_error: false, stopped: true, effective_model: 'opus', usage: {}, session_id: 's1' } }),
    })

    expect(store.messages[chatId].at(-1)?.content).toBe('Let me check the')
    expect(store.unread[chatId]).toBeUndefined()
  })

  test('an ordinary result still badges a chat the user is not watching', () => {
    const store = useProjectStore()
    const chatId = 'c-normal-unread'
    store.activeChatId = 'some-other-chat'
    store.messages[chatId] = []
    store.connectWs(chatId)

    fakeSockets[0].onmessage?.({
      data: JSON.stringify({ type: 'RUN_FINISHED', threadId: 'chat', runId: 'run', result: { text: 'Here is the answer.', is_error: false, effective_model: 'opus', usage: {}, session_id: 's1' } }),
    })

    expect(store.unread[chatId]).toBe(1)
  })

  it('retains normalized stopped partial reply without an error or unread badge', () => {
    // A clean provider-level Stop arrives as a normalized frame: stopped=true,
    // is_error=false, and the partial text the user watched stream. The client
    // must keep that text, finish streaming, and not paint an error or an
    // unread marker for the half sentence the user cancelled.
    const store = useProjectStore()
    const chatId = 'c-stopped-normalized'
    store.activeChatId = 'some-other-chat'
    store.streaming[chatId] = true
    store.messages[chatId] = [{ role: 'user', content: 'do the thing', timestamp: '' }]
    store.connectWs(chatId)

    fakeSockets[0].onmessage?.({
      data: JSON.stringify({ type: 'RUN_FINISHED', threadId: 'chat', runId: 'run', result: { text: 'Let me check the', is_error: false, stopped: true, effective_model: 'opus', usage: {}, session_id: 's1' } }),
    })

    const last = store.messages[chatId].at(-1)
    expect(last?.content).toBe('Let me check the')
    expect(last?.is_error).toBeFalsy()
    expect(store.streaming[chatId]).toBe(false)
    expect(store.unread[chatId]).toBeUndefined()
  })

  test('a replayed result does not append a second final answer', () => {
    // The broker replays the whole event buffer to every new subscriber, so a
    // reconnect receives the terminal `result` of a turn the reload already
    // hydrated from /messages. Rendering it again showed the reply twice,
    // both copies carrying the same footer.
    const store = useProjectStore()
    const chatId = 'c-replayed-result'
    store.activeChatId = 'some-other-chat'
    store.messages[chatId] = [
      { role: 'user', content: 'summarise the offer', timestamp: '2026-10-20T12:20:40Z', turn_index: 0 },
      {
        role: 'assistant',
        content: 'Here is the summary.',
        timestamp: '2026-10-20T12:21:14Z',
        duration_ms: 179000,
        phase: 'final_answer',
      },
    ]
    store.connectWs(chatId)

    fakeSockets[0].onmessage?.({
      data: JSON.stringify({ type: 'RUN_FINISHED', threadId: 'chat', runId: 'run', result: { text: 'Here is the summary.', is_error: false, effective_model: 'opus', usage: {}, session_id: 's1', duration_ms: 179000 } }),
    })

    const answers = store.messages[chatId].filter(
      m => m.role === 'assistant' && m.phase === 'final_answer',
    )
    expect(answers).toHaveLength(1)
    expect(store.streaming[chatId]).toBe(false)
  })

  test('a result replayed after a cold hydrate renders no second answer', async () => {
    // The reported case: a page reload hydrated the finished turn from
    // /messages, and the broker's replay of the terminal result added a
    // second copy of the same answer, footer included. A hydrated answer
    // carries no `phase`, so the dedup cannot rely on it.
    const store = useProjectStore()
    const chatId = 'c-replayed-cold'
    apiGet.mockResolvedValue({
      events: snapshot([
        { i: 0, role: 'user', content: 'summarise the offer', sent_at: '2026-10-20T12:20:40Z', turn_index: 0 },
        { i: 1, role: 'assistant', content: 'Here is the summary.', sent_at: '2026-10-20T12:21:14Z', duration_ms: 179000 },
      ]),
      total: 2, offset: 0, limit: 50, hasMore: false, nextOffset: null,
    })
    store.connectWs(chatId)
    await store.loadMessages(chatId)

    fakeSockets[0].onmessage?.({
      data: JSON.stringify({ type: 'RUN_FINISHED', threadId: 'chat', runId: 'run', result: { text: 'Here is the summary.', is_error: false, effective_model: 'opus', usage: {}, session_id: 's1', duration_ms: 179000 } }),
    })

    const answers = store.messages[chatId].filter(m => m.role === 'assistant')
    expect(answers).toHaveLength(1)
    expect(answers[0].content).toBe('Here is the summary.')
    expect(store.streaming[chatId]).toBe(false)
  })
})

describe('ephemeral status events', () => {
  test('does not render Claude requesting status as a system message', () => {
    apiGet.mockResolvedValue([])
    const store = useProjectStore()
    const chatId = 'c-requesting'
    store.activeChatId = chatId
    store.messages[chatId] = [
      { role: 'user', content: 'hi', timestamp: '' },
    ]
    store.connectWs(chatId)

    fakeSockets[0].onmessage?.({
      data: JSON.stringify({ type: 'CUSTOM', name: 'ciao.status', value: { message: 'requesting' } }),
    })
    fakeSockets[0].onmessage?.({
      data: JSON.stringify({ type: 'CUSTOM', name: 'ciao.status', value: { message: 'requesting' } }),
    })
    fakeSockets[0].onmessage?.({
      data: JSON.stringify({ type: 'CUSTOM', name: 'ciao.status', value: { message: 'retrying on sonnet' } }),
    })

    const msgsFinal = store.messages[chatId] || []
    expect(msgsFinal.some(m => m.role === 'system' && m.content === 'requesting')).toBe(false)
    expect(msgsFinal.some(m => m.role === 'system' && m.content === 'retrying on sonnet')).toBe(true)
  })

  test('does not render allowed or allowed_warning rate limit status as a system message', () => {
    apiGet.mockResolvedValue([])
    const store = useProjectStore()
    const chatId = 'c-ratelimit'
    store.activeChatId = chatId
    store.messages[chatId] = [
      { role: 'user', content: 'hi', timestamp: '' },
    ]
    store.connectWs(chatId)

    fakeSockets[0].onmessage?.({
      data: JSON.stringify({ type: 'CUSTOM', name: 'ciao.status', value: { message: 'Rate limit: allowed (five_hour)' } }),
    })
    fakeSockets[0].onmessage?.({
      data: JSON.stringify({ type: 'CUSTOM', name: 'ciao.status', value: { message: 'Rate limit: allowed_warning (five_hour) 90.0% used' } }),
    })
    fakeSockets[0].onmessage?.({
      data: JSON.stringify({ type: 'CUSTOM', name: 'ciao.status', value: { message: 'Rate limit: rejected (five_hour)' } }),
    })

    const msgs = store.messages[chatId] || []
    expect(msgs.some(m => m.role === 'system' && m.content.includes('Rate limit: allowed (five_hour)'))).toBe(false)
    expect(msgs.some(m => m.role === 'system' && m.content.includes('Rate limit: allowed_warning'))).toBe(false)
    expect(msgs.some(m => m.role === 'system' && m.content.includes('Rate limit: rejected'))).toBe(false)
  })

  test('folds repeated compacting status ticks into one live trace line, not stacked system bubbles', () => {
    // Regression: each "compacting" tick from the CLI used to push its own
    // top-level system bubble (3 identical "compacting" bubbles stacked
    // above the live Thinking trace instead of one line inside it).
    apiGet.mockResolvedValue([])
    const store = useProjectStore()
    const chatId = 'c-compacting'
    store.activeChatId = chatId
    store.messages[chatId] = [
      { role: 'user', content: 'hi', timestamp: '' },
    ]
    store.connectWs(chatId)

    fakeSockets[0].onmessage?.({
      data: JSON.stringify({ type: 'CUSTOM', name: 'ciao.status', value: { message: 'compacting' } }),
    })
    fakeSockets[0].onmessage?.({
      data: JSON.stringify({ type: 'CUSTOM', name: 'ciao.status', value: { message: 'compacting' } }),
    })
    fakeSockets[0].onmessage?.({
      data: JSON.stringify({ type: 'CUSTOM', name: 'ciao.status', value: { message: 'compacting' } }),
    })

    const msgs = store.messages[chatId] || []
    expect(msgs.some(m => m.content === 'compacting')).toBe(false)

    const statusEntries = store.currentTimeline.filter(e => e.kind === 'status')
    expect(statusEntries.length).toBe(1)
    expect(statusEntries[0].content).toBe('compacting')
  })

  test('tracks live compaction per chat from the status stream, settling on the compacted status', () => {
    apiGet.mockResolvedValue([])
    const store = useProjectStore()
    const chatId = 'c-compact-state'
    store.activeChatId = chatId
    store.messages[chatId] = [{ role: 'user', content: 'hi', timestamp: '' }]
    store.connectWs(chatId)

    fakeSockets[0].onmessage?.({
      data: JSON.stringify({ type: 'CUSTOM', name: 'ciao.status', value: { message: 'compacting' } }),
    })
    expect(store.compactState[chatId]).toEqual({ running: true })

    fakeSockets[0].onmessage?.({
      data: JSON.stringify({ type: 'CUSTOM', name: 'ciao.status', value: { message: 'Compacted context' } }),
    })
    expect(store.compactState[chatId]).toEqual({ running: false })
    // The figure before the compaction no longer holds until the turn reports a new one.
    expect(store.contextReports[chatId]?.usage).toBeNull()
    // Dated after every held message, so a browser clock behind the server cannot order it first.
    expect(Date.parse(store.contextReports[chatId]!.at)).toBeGreaterThanOrEqual(Date.now() - 1000)
  })

  test('dates the compaction placeholder after a reply stamped ahead of the browser clock', () => {
    apiGet.mockResolvedValue([])
    const store = useProjectStore()
    const chatId = 'c-compact-skew'
    store.activeChatId = chatId
    const future = new Date(Date.now() + 3_600_000).toISOString()
    store.messages[chatId] = [{ role: 'assistant', content: 'a', timestamp: future, usage: { context_pct: '40%' } }]
    store.connectWs(chatId)
    fakeSockets[0].onmessage?.({ data: JSON.stringify({ type: 'CUSTOM', name: 'ciao.status', value: { message: 'Compacted context' } }) })
    expect(Date.parse(store.contextReports[chatId]!.at)).toBeGreaterThan(Date.parse(future))
  })

  test('keeps the usage of a compaction turn that leaves no reply as the live context report', () => {
    apiGet.mockResolvedValue([])
    const store = useProjectStore()
    const chatId = 'c-compact-usage'
    store.activeChatId = chatId
    store.messages[chatId] = [{ role: 'user', content: 'hi', timestamp: '' }]
    store.connectWs(chatId)

    // The engine's frames for a Claude /compact over ACP: progress, completion, then the result with the new usage.
    for (const message of ['Compacting context', 'Compacted context']) {
      fakeSockets[0].onmessage?.({ data: JSON.stringify({ type: 'CUSTOM', name: 'ciao.status', value: { message } }) })
    }
    const usage = { input_tokens: '0', output_tokens: '0', context_used: '10714', context_size: '1000000', context_pct: '1.1%' }
    fakeSockets[0].onmessage?.({
      data: JSON.stringify({ type: 'RUN_FINISHED', threadId: 'chat', runId: 'run', result: { text: '', is_error: false, usage, session_id: 's1', completed_at: '2026-11-28T10:05:00Z' } }),
    })
    expect(store.contextReports[chatId]).toEqual({ usage, at: '2026-11-28T10:05:00Z' })
    expect((store.messages[chatId] || []).some(m => m.role === 'assistant')).toBe(false)
  })

  test('settles a compaction still marked running when the turn result arrives', () => {
    apiGet.mockResolvedValue([])
    const store = useProjectStore()
    const chatId = 'c-compact-result'
    store.activeChatId = chatId
    store.messages[chatId] = [{ role: 'user', content: 'hi', timestamp: '' }]
    store.connectWs(chatId)

    fakeSockets[0].onmessage?.({
      data: JSON.stringify({ type: 'CUSTOM', name: 'ciao.status', value: { message: 'compacting' } }),
    })
    fakeSockets[0].onmessage?.({
      data: JSON.stringify({ type: 'RUN_FINISHED', threadId: 'chat', runId: 'run', result: { text: '', is_error: false, stopped: false, usage: {}, session_id: 's1' } }),
    })
    expect(store.compactState[chatId]?.running).toBe(false)
  })
})

describe('subagent trace lines', () => {
  test('renders a subagent tool call as a card whose child lines nest under it', () => {
    const store = useProjectStore()
    const chatId = 'c-subagent-line'
    store.activeChatId = chatId
    store.connectWs(chatId)
    const send = (event: Record<string, unknown>) => fakeSockets[0].onmessage?.({ data: JSON.stringify(event) })

    toolCall('Agent', '[general] Explore the repo', 'p1').forEach(part => send(part))
    toolCall('Read', 'a.py', 'c1', { parent_tool_use_id: 'p1' }).forEach(part => send(part))

    expect(store.currentTimeline.some(e => e.kind === 'tool')).toBe(false)
    const card = store.currentTimeline.find(e => e.kind === 'subagent')
    if (!card || card.kind !== 'subagent') throw new Error('Expected a subagent card')
    expect(card.card.description).toBe('Explore the repo')
    expect(card.card.agent_type).toBe('general')
    expect(card.card.steps).toHaveLength(1)
    expect(card.card.steps[0]).toMatchObject({ kind: 'activity', tool_use_id: 'c1' })
    expect(card.card.steps[0]).toMatchObject({ line: expect.stringMatching(/Read a\.py$/) })
  })
})

describe('subagent thinking deltas', () => {
  test('drops subagent thinking: do not leak a subagent thinking delta into the parent turn trace or messages', () => {
    // Regression: thinking deltas fired from inside a Task subagent arrive
    // with parent_tool_use_id set. Subagent reasoning is not shown, so
    // accumulating the delta into the parent's thinking buffer used to produce a stray
    // _thinking message at the end of the parent turn's trace block and
    // persist it into the chat history after the result event.
    apiGet.mockResolvedValue([])
    const store = useProjectStore()
    const chatId = 'c-subagent-thinking'
    store.activeChatId = chatId
    store.messages[chatId] = [
      { role: 'user', content: 'run the audit', timestamp: '' },
    ]
    store.connectWs(chatId)
    const socket = fakeSockets[0]

    // Subagent-emitted thinking delta: must be dropped, not appended.
    socket.onmessage?.({
      data: JSON.stringify({ type: 'REASONING_MESSAGE_CONTENT', messageId: 'm', delta: 'subagent reasoning that should not appear in the parent trace', ciao: { parent_tool_use_id: 'task-1' } }),
    })
    // Top-level thinking delta on the same chat: must accumulate as before.
    socket.onmessage?.({
      data: JSON.stringify({ type: 'REASONING_MESSAGE_CONTENT', messageId: 'm', delta: 'parent reasoning stays in the trace' }),
    })
    // Mid-stream: the parent's thinking buffer holds only the parent text;
    // the subagent delta was discarded.
    expect(store.streamingThinking[chatId]).toBe('parent reasoning stays in the trace')

    // End-of-turn flush: the parent thinking is persisted as a _thinking
    // system message; the subagent text must not appear anywhere in messages.
    socket.onmessage?.({
      data: JSON.stringify({ type: 'RUN_FINISHED', threadId: 'chat', runId: 'run', result: { text: 'done', is_error: false, effective_model: 'claude-test', usage: {}, session_id: 'sess-1' } }),
    })

    const thinkingMsgs = (store.messages[chatId] || []).filter(m => m.tool_name === '_thinking')
    expect(thinkingMsgs.map(m => m.content)).toEqual(['parent reasoning stays in the trace'])
  })
})

describe('server-owned chat pins', () => {
  function chatInfo(chatId: string, over: Partial<ChatInfo> = {}): ChatInfo {
    return {
      chat_id: chatId,
      project_id: 'p1',
      title: 'T',
      model: 'sonnet',
      provider: 'claude',
      mode: '',
      session_id: '',
      created_at: '',
      archived: false,
      ...over,
    }
  }

  const pinChanged = (over: Record<string, unknown> = {}) => ({
    type: 'chat_pin_changed',
    chat_id: 'c-pin',
    path: '/workspace/report.md',
    dismissed_paths: [],
    revision: 1,
    ...over,
  })

  test('replayed surfaced touches no longer mutate server chat pin state', () => {
    Object.defineProperty(window, 'innerWidth', { value: 1200, configurable: true })
    const chatId = 'c-surface'
    const store = useProjectStore()
    store.chats = [chatInfo(chatId)]
    store.activeChatId = chatId
    store.connectWs(chatId)

    // A replayed `file_surface` tool call still renders an inline card, but it
    // must not become the chat's pin: the engine's durable event is the only
    // surface-intent writer.
    toolCall('file_surface', '', 'surface-1', { file_touch: { file_path: '/workspace/report.md', action: 'surfaced' } }).forEach(part => fakeSockets[0].onmessage?.({
      data: JSON.stringify(part),
    }))
    expect(store.pinnedFileFor(chatId)).toBeUndefined()
    expect(apiPatch).not.toHaveBeenCalled()
  })

  test('pin events synchronize two independent stores without feedback PATCH', () => {
    setActivePinia(createPinia())
    const storeA = useProjectStore()
    storeA.chats = [chatInfo('c-pin')]
    storeA.connectEventsWs()

    setActivePinia(createPinia())
    const storeB = useProjectStore()
    storeB.chats = [chatInfo('c-pin')]
    storeB.connectEventsWs()

    const evt = JSON.stringify(pinChanged())
    fakeSockets[0].onmessage?.({ data: evt })
    fakeSockets[1].onmessage?.({ data: evt })

    expect(storeA.pinnedFileFor('c-pin')).toBe('/workspace/report.md')
    expect(storeB.pinnedFileFor('c-pin')).toBe('/workspace/report.md')
    // Syncing via the event must not write back to the server.
    expect(apiPatch).not.toHaveBeenCalled()
  })

  test.each(['older pin', 'missing chat'])('a late reconnect snapshot (%s) cannot undo a close', async (scenario) => {
    const store = useProjectStore()
    const path = '/workspace/preview.png'
    const rows = () => [
      chatInfo('c-pin', { pinned_file_path: path, pin_revision: 1 }),
      chatInfo('c-other'),
    ]
    store.connectEventsWs()
    store.reconcileChatList(rows())
    store.activeChatId = 'c-pin'
    apiPatch.mockResolvedValueOnce(chatInfo('c-pin', {
      pinned_file_path: '', dismissed_pin_paths: [path], pin_revision: 2,
    }))
    await store.unpinFile('c-pin')
    store.activeChatId = 'c-other'
    store.reconcileChatList(rows())
    expect(store.pinnedFileFor('c-pin')).toBeUndefined()

    fakeSockets[fakeSockets.length - 1].onmessage?.({
      data: JSON.stringify({
        type: 'snapshot', active_streams: [],
        chat_pins: scenario === 'missing chat' ? {} : { 'c-pin': { path, dismissed_paths: [], revision: 1 } },
      }),
    })
    store.activeChatId = 'c-pin'
    store.reconcileChatList(rows())
    expect(store.pinnedFileFor('c-pin')).toBeUndefined()
    expect(store.chatPinRevision('c-pin')).toBe(2)
  })

  test('a reconnect still drops a deleted chat seen only in a stale list', () => {
    const store = useProjectStore()
    store.connectEventsWs()
    store.reconcileChatList([chatInfo('c-pin', { pinned_file_path: '/workspace/old.png', pin_revision: 1 })])
    expect(store.pinnedFileFor('c-pin')).toBe('/workspace/old.png')
    fakeSockets[fakeSockets.length - 1].onmessage?.({
      data: JSON.stringify({ type: 'snapshot', active_streams: [], chat_pins: {} }),
    })
    expect(store.pinnedFileFor('c-pin')).toBeUndefined()
  })

  test('snapshot clears missed closed pins', () => {
    const store = useProjectStore()
    store.chats = [chatInfo('c-pin')]
    // Local state holds an open pin the client saw before its socket dropped.
    store.applyChatPinState('c-pin', { path: '/workspace/report.md', dismissed_paths: [], revision: 2 }, { source: 'event' })

    store.connectEventsWs()
    fakeSockets[fakeSockets.length - 1].onmessage?.({
      data: JSON.stringify({
        type: 'snapshot',
        active_streams: [],
        chat_pins: { 'c-pin': { path: '', dismissed_paths: ['/workspace/report.md'], revision: 3 } },
      }),
    })
    expect(store.pinnedFileFor('c-pin')).toBeUndefined()
  })

  test('stale list and PATCH responses cannot overwrite a newer event', () => {
    const store = useProjectStore()
    store.chats = [chatInfo('c-pin')]
    store.applyChatPinState('c-pin', { path: '/workspace/new.md', dismissed_paths: [], revision: 5 }, { source: 'event' })

    // A GET that raced the event resolves with an older revision afterwards.
    store.reconcileChatList([
      chatInfo('c-pin', { pinned_file_path: '/workspace/old.md', pin_revision: 3, dismissed_pin_paths: [] }),
    ])
    expect(store.pinnedFileFor('c-pin')).toBe('/workspace/new.md')
  })

  test('agent surface from server restores on a fresh client', () => {
    const store = useProjectStore()
    store.reconcileChatList([
      chatInfo('c-surface', { pinned_file_path: '/workspace/report.md', pin_revision: 1, dismissed_pin_paths: [] }),
    ])
    expect(store.pinnedFileFor('c-surface')).toBe('/workspace/report.md')
  })

  test('pin events never select or navigate chats', () => {
    const store = useProjectStore()
    store.chats = [chatInfo('c-pin'), chatInfo('c-other')]
    store.activeChatId = 'c-other'
    store.connectEventsWs()
    routerPush.mockClear()

    fakeSockets[fakeSockets.length - 1].onmessage?.({ data: JSON.stringify(pinChanged()) })

    expect(store.activeChatId).toBe('c-other')
    expect(routerPush).not.toHaveBeenCalled()
    expect(store.pinnedFileFor('c-pin')).toBe('/workspace/report.md')
  })

  test('deleted chat drops shared pin state', () => {
    const store = useProjectStore()
    store.chats = [chatInfo('c-pin')]
    store.applyChatPinState('c-pin', { path: '/workspace/report.md', dismissed_paths: [], revision: 1 }, { source: 'event' })
    store.connectEventsWs()

    fakeSockets[fakeSockets.length - 1].onmessage?.({
      data: JSON.stringify({ type: 'chat_deleted', chat_id: 'c-pin', project_id: 'p1' }),
    })
    expect(store.pinnedFileFor('c-pin')).toBeUndefined()
  })

  test('a 409 conflict adopts the server pin and surfaces the conflict', async () => {
    const store = useProjectStore()
    store.chats = [chatInfo('c-pin')]
    store.applyChatPinState('c-pin', { path: '/workspace/a.md', dismissed_paths: [], revision: 4 }, { source: 'event' })

    // Another device replaced the pin between read and write: the PATCH 409s
    // with the server's truth.
    apiPatch.mockRejectedValue(Object.assign(new Error('pin_revision_conflict'), {
      status: 409,
      payload: {
        error: 'pin_revision_conflict',
        pin: { path: '/workspace/other.md', dismissed_paths: ['/workspace/a.md'], revision: 7 },
      },
    }))

    await store.unpinFile('c-pin')

    // One PATCH, no retry; the server's pin is adopted…
    expect(apiPatch).toHaveBeenCalledTimes(1)
    expect(store.pinnedFileFor('c-pin')).toBe('/workspace/other.md')
    // …and the loss is surfaced, not silently folded into the other device's choice.
    expect(store.toasts).toHaveLength(1)
    expect(store.toasts[0].title).toBe('Could not update pinned file')
    expect(store.toasts[0].errorText).toBe('Pinned file was changed on another device')
  })
})

describe('needs-you chat actions', () => {
  // A transient needs-you action on a chat (a command to run, ...). The engine
  // owns it and sends it on the chat row, the snapshot and the event; the
  // client holds a copy under the same read-start watermark as the offers.

  function chatInfo(chatId: string, over: Partial<ChatInfo> = {}): ChatInfo {
    return {
      chat_id: chatId,
      project_id: 'p1',
      title: 'T',
      model: 'sonnet',
      provider: 'claude',
      mode: '',
      session_id: '',
      created_at: '',
      archived: false,
      ...over,
    }
  }

  const action = (id: string, over: Partial<ChatAction> = {}): ChatAction => ({
    id,
    kind: 'command',
    origin: 'engine',
    state: 'open',
    params: { command: 'echo review-only' },
    error: '',
    created_at: 1,
    ...over,
  })

  function events(store: ReturnType<typeof useProjectStore>) {
    store.connectEventsWs()
    return fakeSockets[fakeSockets.length - 1]
  }

  const frame = (payload: unknown) => ({ data: JSON.stringify(payload) })

  const snapshotFrame = (over: Record<string, unknown> = {}) => ({
    type: 'snapshot',
    active_streams: [],
    chat_pins: {},
    chat_actions: {},
    ...over,
  })

  const actionsChanged = (chatId: string, actions: unknown[]) => ({
    type: 'chat_actions_changed',
    chat_id: chatId,
    actions,
  })

  test('a fresh client holds no actions', () => {
    const store = useProjectStore()
    expect(store.chatActions).toEqual({})
  })

  test('the snapshot replaces the action map wholesale', () => {
    const store = useProjectStore()
    const sock = events(store)
    sock.onmessage?.(frame(snapshotFrame({ chat_actions: { 'c-1': [action('a1')] } })))
    expect(store.chatActions['c-1']?.[0]?.id).toBe('a1')

    sock.onmessage?.(frame(snapshotFrame({ chat_actions: { 'c-2': [action('a2')] } })))
    expect(store.chatActions['c-1']).toBeUndefined()
    expect(store.chatActions['c-2']?.[0]?.id).toBe('a2')
  })

  test('chat_actions_changed sets the list and an empty list removes the key', () => {
    const store = useProjectStore()
    const sock = events(store)
    sock.onmessage?.(frame(actionsChanged('c-1', [action('a1')])))
    expect(store.chatActions['c-1']?.map(a => a.id)).toEqual(['a1'])

    sock.onmessage?.(frame(actionsChanged('c-1', [])))
    expect(store.chatActions['c-1']).toBeUndefined()
  })

  test('request input survives snapshots and live replacement events', () => {
    const store = useProjectStore()
    const sock = events(store)
    const question = action('q1', { kind: 'request_input', params: {}, revision: 'r1', input: {
      question: 'Choose', fields: [{ id: 'note', label: 'Note', kind: 'text', required: false }],
    } })
    sock.onmessage?.(frame(snapshotFrame({ chat_actions: { 'c-1': [question] } })))
    expect(store.chatActions['c-1']?.[0]?.input?.question).toBe('Choose')
    sock.onmessage?.(frame(actionsChanged('c-1', [{ ...question, id: 'q2', revision: 'r2' }])))
    expect(store.chatActions['c-1']?.[0]?.revision).toBe('r2')
    sock.onmessage?.(frame(actionsChanged('c-1', [])))
    expect(store.chatActions['c-1']).toBeUndefined()
  })

  test('an archived chat is not given actions by a late event', () => {
    const store = useProjectStore()
    store.chats = [chatInfo('c-1', { archived: true })]
    const sock = events(store)
    sock.onmessage?.(frame(actionsChanged('c-1', [action('a1')])))
    expect(store.chatActions['c-1']).toBeUndefined()
  })

  test('a read that started before an event cannot roll it back', () => {
    const store = useProjectStore()
    const sock = events(store)
    const readStartedAt = store.chatReadStart()
    sock.onmessage?.(frame(actionsChanged('c-1', [action('a1')])))
    store.reconcileChatList([chatInfo('c-1', { actions: [] })], readStartedAt)
    expect(store.chatActions['c-1']?.[0]?.id).toBe('a1')
  })

  test('a later-started read heals a missed event', () => {
    const store = useProjectStore()
    const readStartedAt = store.chatReadStart()
    store.reconcileChatList([chatInfo('c-1', { actions: [action('healed')] })], readStartedAt)
    expect(store.chatActions['c-1']?.[0]?.id).toBe('healed')
  })

  test('chatNeedsYou is true while a chat holds an action', () => {
    const store = useProjectStore()
    store.chats = [chatInfo('c-1')]
    const sock = events(store)
    expect(store.chatNeedsYou('c-1')).toBe(false)

    sock.onmessage?.(frame(actionsChanged('c-1', [action('a1', { kind: 'command', params: { command: 'echo review-only' } })])))
    expect(store.chatNeedsYou('c-1')).toBe(true)

    sock.onmessage?.(frame(actionsChanged('c-1', [])))
    expect(store.chatNeedsYou('c-1')).toBe(false)
  })

  test.each(['open', 'working', 'waiting', 'done', 'failed'] as const)(
    'an action in %s state creates attention and clears with its card',
    (state) => {
      const store = useProjectStore()
      store.chats = [chatInfo('c-1')]
      const sock = events(store)
      const card = action('a1', { state })
      sock.onmessage?.(frame(actionsChanged('c-1', [card])))
      expect(store.chatActions['c-1']).toEqual([card])
      expect(store.chatNeedsYou('c-1')).toBe(true)
      sock.onmessage?.(frame(actionsChanged('c-1', [])))
      expect(store.chatActions['c-1']).toBeUndefined()
      expect(store.chatNeedsYou('c-1')).toBe(false)
    },
  )

  test.each(['command', 'permission_mode', 'device_code', 'system_setting', 'restart', 'limit'] as const)(
    'a %s action creates attention',
    (kind) => {
      const store = useProjectStore()
      store.chats = [chatInfo('c-1')]
      store.chatActions['c-1'] = [action('other', { kind })]
      expect(store.chatNeedsYou('c-1')).toBe(true)
    },
  )

  test('snapshot and subsequent event retain and clear an action', () => {
    const store = useProjectStore()
    store.chats = [chatInfo('c-1')]
    const sock = events(store)
    sock.onmessage?.(frame(snapshotFrame({ chat_actions: { 'c-1': [action('card')] } })))
    expect(store.chatActions['c-1']).toEqual([action('card')])
    expect(store.chatNeedsYou('c-1')).toBe(true)
    sock.onmessage?.(frame(actionsChanged('c-1', [])))
    expect(store.chatActions['c-1']).toBeUndefined()
  })

  test('memory pass remains excluded even with a real blocker and an action', () => {
    const store = useProjectStore()
    store.chats = [chatInfo('c-1', {
      last_error: 'failed turn',
      helper: { kind: 'memory_pass', state: 'running' } as never,
    })]
    store.chatActions['c-1'] = [action('card'), action('command', { kind: 'command' })]
    expect(store.chatNeedsYou('c-1')).toBe(false)
  })

  test('a deleted chat drops its actions', () => {
    const store = useProjectStore()
    store.chats = [chatInfo('c-1')]
    const sock = events(store)
    sock.onmessage?.(frame(actionsChanged('c-1', [action('a1')])))
    sock.onmessage?.(frame({ type: 'chat_deleted', chat_id: 'c-1', project_id: 'p1' }))
    expect(store.chatActions['c-1']).toBeUndefined()
  })

  test('startChatAction posts to the start route and adopts the returned action', async () => {
    const store = useProjectStore()
    apiPost.mockResolvedValueOnce({ action: action('a1', { state: 'waiting', params: { url: 'https://example.com/authorize' } }) })
    const result = await store.startChatAction('c-1', 'a1')
    expect(apiPost).toHaveBeenCalledWith('/api/chats/c-1/actions/a1/start', {})
    expect(result?.state).toBe('waiting')
    expect(store.chatActions['c-1']?.[0]?.state).toBe('waiting')
  })

  test('startChatAction sends the given body and posts {} without one', async () => {
    const store = useProjectStore()
    apiPost.mockResolvedValue({ action: action('a1') })
    await store.startChatAction('c-1', 'a1', { step: 'typed' })
    expect(apiPost).toHaveBeenLastCalledWith('/api/chats/c-1/actions/a1/start', { step: 'typed' })
    await store.startChatAction('c-1', 'a1')
    expect(apiPost).toHaveBeenLastCalledWith('/api/chats/c-1/actions/a1/start', {})
  })

  test('a permission_mode start that is done updates the cached chat mode', async () => {
    const store = useProjectStore()
    store.chats = [chatInfo('c-1', { mode: 'auto' })]
    apiPost.mockResolvedValueOnce({
      action: action('a1', { kind: 'permission_mode', state: 'done', params: { mode: 'plan' } }),
    })
    await store.startChatAction('c-1', 'a1')
    expect(store.chats[0]?.mode).toBe('plan')
  })

  test('a 400 start adopts the current action and rethrows', async () => {
    const store = useProjectStore()
    apiPost.mockRejectedValueOnce(Object.assign(new Error('invalid_state'), {
      status: 400,
      payload: { error: 'invalid_state', action: action('a1', { state: 'waiting' }) },
    }))
    await expect(store.startChatAction('c-1', 'a1')).rejects.toThrow('invalid_state')
    expect(store.chatActions['c-1']?.[0]?.state).toBe('waiting')
  })

  test('dismissChatAction applies the remaining list', async () => {
    const store = useProjectStore()
    const sock = events(store)
    sock.onmessage?.(frame(actionsChanged('c-1', [action('a1'), action('a2')])))
    apiPost.mockResolvedValueOnce({ actions: [action('a2')] })
    await expect(store.dismissChatAction('c-1', 'a1')).resolves.toBe('dismissed')
    expect(apiPost).toHaveBeenCalledWith('/api/chats/c-1/actions/a1/dismiss', {})
    expect(store.chatActions['c-1']?.map(a => a.id)).toEqual(['a2'])
  })

  test('a dismissal conflict adopts the engine list and reports the conflict', async () => {
    const store = useProjectStore()
    const sock = events(store)
    sock.onmessage?.(frame(actionsChanged('c-1', [action('a1')])))
    apiPost.mockRejectedValueOnce(Object.assign(new Error('chat_action_conflict'), {
      status: 409,
      payload: { error: 'chat_action_conflict', actions: [action('a9')] },
    }))
    await expect(store.dismissChatAction('c-1', 'a1')).resolves.toBe('conflict')
    expect(store.chatActions['c-1']?.map(a => a.id)).toEqual(['a9'])
  })

  test('continueChatAction posts to the continue route', async () => {
    const store = useProjectStore()
    apiPost.mockResolvedValueOnce({ actions: [], delivery: 'started' })
    await expect(store.continueChatAction('c-1', 'a1')).resolves.toBe('continued')
    expect(apiPost).toHaveBeenCalledWith('/api/chats/c-1/actions/a1/continue', {})
  })

  test('a chat id with a slash is encoded in the action path', async () => {
    const store = useProjectStore()
    apiPost.mockResolvedValueOnce({ action: action('a1') })
    await store.startChatAction('a/b', 'a1')
    expect(apiPost).toHaveBeenCalledWith('/api/chats/a%2Fb/actions/a1/start', {})
  })
})

describe('chat closing', () => {
  // #1116: Home is a view, not a request to destroy anything. This helper is
  // what the route reconciliation in ChatLayout calls, and it must be strictly
  // non-destructive where closeChat() is deliberately destructive.
  describe('clearActiveChatView', () => {
    function seedDraft() {
      const chatId = 'chat-keep-draft'
      const store = useProjectStore()
      store.chats = [{
        chat_id: chatId,
        project_id: 'p1',
        title: 'New Chat',
        model: 'sonnet',
        provider: 'claude',
        mode: 'auto',
        session_id: '',
        created_at: '',
        archived: false,
      }]
      store.messages[chatId] = []
      store.activeChatId = chatId
      store.pendingImages = ['img-1']
      localStorage.setItem('ciao-chat-drafts', JSON.stringify({ [chatId]: 'half a thought' }))
      store.applyChatPinState(chatId, { path: '/workspace/report.md', dismissed_paths: [], revision: 1 }, { source: 'test' })
      return { store, chatId }
    }

    test('preserves chats, drafts, pins and running turns', () => {
      const { store, chatId } = seedDraft()
      // A turn in flight when the user clicks Home.
      store.streaming[chatId] = true
      const stopChat = vi.spyOn(store, 'stopChat')

      store.clearActiveChatView()

      // Only the view moved.
      expect(store.activeChatId).toBeNull()
      // The conversation, its unsent text and its staged screenshot survive.
      expect(store.chats.map(c => c.chat_id)).toEqual([chatId])
      expect(store.messages[chatId]).toEqual([])
      expect(JSON.parse(localStorage.getItem('ciao-chat-drafts') || '{}')[chatId]).toBe('half a thought')
      // Its pin is still stored, ready to come back with the chat.
      expect(store.pinnedFileFor(chatId)).toBe('/workspace/report.md')
      // And nothing was stopped on the way out.
      expect(store.streaming[chatId]).toBe(true)
      expect(stopChat).not.toHaveBeenCalled()
    })

    test('makes no mutation call and pushes no route', () => {
      const { store } = seedDraft()
      routerPush.mockClear()

      store.clearActiveChatView()

      expect(apiDel).not.toHaveBeenCalled()
      expect(apiPost).not.toHaveBeenCalled()
      expect(apiPatch).not.toHaveBeenCalled()
      expect(apiGet).not.toHaveBeenCalled()
      // A view change the caller already navigated for: pushing again here
      // would eject the user from wherever they have since gone.
      expect(routerPush).not.toHaveBeenCalled()
    })

    test('detaches the selected chat socket but keeps global awareness', () => {
      const { store, chatId } = seedDraft()
      store.connectWs(chatId)
      store.connectWs('chat-other')
      store.connectEventsWs()
      const chatSocket = fakeSockets.find(s => s.url.includes(`/ws/chat/${chatId}`))
      const otherSocket = fakeSockets.find(s => s.url.includes('/ws/chat/chat-other'))
      const eventsSocket = fakeSockets.find(s => s.url.includes('/ws/events'))
      expect(chatSocket).toBeDefined()

      store.clearActiveChatView()

      // The selected chat has no pane left to stream into.
      expect(chatSocket!.readyState).toBe(FakeWebSocket.CLOSED)
      // Every other channel is untouched: awareness carries cross-chat events
      // for chats with no pane open, and another chat may still be running.
      expect(eventsSocket!.readyState).toBe(FakeWebSocket.OPEN)
      expect(otherSocket!.readyState).toBe(FakeWebSocket.OPEN)
    })

    test('is a no-op with nothing selected', () => {
      const store = useProjectStore()
      routerPush.mockClear()

      store.clearActiveChatView()

      expect(store.activeChatId).toBeNull()
      expect(routerPush).not.toHaveBeenCalled()
      expect(apiDel).not.toHaveBeenCalled()
    })

    test('closeChat still deletes an empty draft', () => {
      // The mirror image, and the reason the two paths must not be merged: the
      // explicit Close gesture keeps its destructive policy.
      const chatId = 'chat-really-empty'
      const store = useProjectStore()
      store.chats = [{
        chat_id: chatId,
        project_id: 'p1',
        title: 'New Chat',
        model: 'sonnet',
        provider: 'claude',
        mode: 'auto',
        session_id: '',
        created_at: '',
        archived: false,
      }]
      store.messages[chatId] = []
      store.activeChatId = chatId
      apiDel.mockResolvedValue({ ok: true, deleted: true })

      return store.closeChat().then(() => {
        expect(apiDel).toHaveBeenCalledWith(`/api/chats/${chatId}?only_if_empty=1`)
        expect(store.chats).toHaveLength(0)
      })
    })
  })

  test('deletes an unused draft chat instead of leaving it in the sidebar', async () => {
    const store = useProjectStore()
    const chatId = 'chat-unused-draft'
    store.chats = [{
      chat_id: chatId,
      project_id: 'p1',
      title: 'New Chat',
      model: 'sonnet',
      provider: 'claude',
      mode: 'auto',
      session_id: '',
      created_at: '',
      archived: false,
    }]
    store.messages[chatId] = []
    store.activeChatId = chatId
    apiDel.mockResolvedValue({ ok: true, deleted: true })

    await store.closeChat()

    // only_if_empty makes the server re-apply its own _is_empty_chat rule.
    // The client cannot see user_turn_count, so it must not be the one
    // deciding whether a chat is disposable.
    expect(apiDel).toHaveBeenCalledWith(`/api/chats/${chatId}?only_if_empty=1`)
    expect(store.chats).toHaveLength(0)
    expect(store.activeChatId).toBeNull()
    expect(routerPush).toHaveBeenCalledWith('/')
  })

  test('keeps a chat holding an unsent composer draft', async () => {
    // Esc closes the chat even while the composer is focused, so a chat whose
    // only content is a typed-but-unsent prompt must not be treated as a
    // discardable draft.
    const store = useProjectStore()
    const chatId = 'chat-with-draft'
    store.chats = [{
      chat_id: chatId,
      project_id: 'p1',
      title: 'New Chat',
      model: 'sonnet',
      provider: 'claude',
      mode: 'auto',
      session_id: '',
      created_at: '',
      archived: false,
    }]
    store.messages[chatId] = []
    store.activeChatId = chatId
    localStorage.setItem('ciao-chat-drafts', JSON.stringify({ [chatId]: 'half a thought' }))

    await store.closeChat()

    expect(apiDel).not.toHaveBeenCalled()
    expect(store.chats).toHaveLength(1)
    localStorage.removeItem('ciao-chat-drafts')
  })

  test('keeps a chat whose staged image is in the legacy array shape', async () => {
    // Same coupling as the draft above, one storage key over. `normalizePendingBuckets`
    // still accepts the pre-per-chat array shape; if it stopped, this chat would
    // read as empty and be deleted with the screenshot in it.
    // Both keys must be set BEFORE the store exists: `restoreState` runs once at
    // creation, and it restores the active chat id before the buckets — which is
    // what lets the legacy array be attributed to a chat at all.
    const chatId = 'chat-legacy-image'
    localStorage.setItem('ciao-active-chat', chatId)
    localStorage.setItem('ciao-pending-images', JSON.stringify(['img-1']))
    const store = useProjectStore()
    store.chats = [{
      chat_id: chatId,
      project_id: 'p1',
      title: 'New Chat',
      model: 'sonnet',
      provider: 'claude',
      mode: 'auto',
      session_id: '',
      created_at: '',
      archived: false,
    }]
    store.messages[chatId] = []
    expect(store.activeChatId).toBe(chatId)
    expect(store.pendingImages).toEqual(['img-1'])

    await store.closeChat()

    expect(apiDel).not.toHaveBeenCalled()
    expect(store.chats).toHaveLength(1)
    localStorage.removeItem('ciao-pending-images')
    localStorage.removeItem('ciao-active-chat')
  })

  test('keeps a chat holding only a staged image', async () => {
    // The server cannot see a staged attachment either, so if the client calls
    // the chat empty the delete goes through and the screenshot goes with it.
    const store = useProjectStore()
    const chatId = 'chat-with-image'
    store.chats = [{
      chat_id: chatId,
      project_id: 'p1',
      title: 'New Chat',
      model: 'sonnet',
      provider: 'claude',
      mode: 'auto',
      session_id: '',
      created_at: '',
      archived: false,
    }]
    store.messages[chatId] = []
    store.activeChatId = chatId
    store.pendingImages = ['img-1']

    await store.closeChat()

    expect(apiDel).not.toHaveBeenCalled()
    expect(store.chats).toHaveLength(1)
    store.pendingImages = []
  })

  test('keeps a chat the server declines to delete', async () => {
    // The client cannot see user_turn_count, so its "is this a draft" guess
    // can be wrong — a chat whose messages are not loaded, or one that just
    // got a fresh session, looks empty locally. The server has the real rule
    // and says no; closing must then be an ordinary close, not a deletion.
    const store = useProjectStore()
    const chatId = 'chat-looks-empty'
    store.chats = [{
      chat_id: chatId,
      project_id: 'p1',
      title: 'New Chat',
      model: 'sonnet',
      provider: 'claude',
      mode: 'auto',
      session_id: '',
      created_at: '',
      archived: false,
    }]
    store.messages[chatId] = []
    store.activeChatId = chatId
    apiDel.mockResolvedValue({ ok: false, deleted: false, reason: 'not empty' })

    await store.closeChat()

    expect(store.chats).toHaveLength(1)
    expect(store.activeChatId).toBeNull()
    expect(routerPush).toHaveBeenCalledWith('/')
  })

  test('does not clobber a different chat opened while the draft delete is in flight', async () => {
    // closeChat() clears activeChatId synchronously so the close gesture
    // feels immediate, then awaits the DELETE. If the user opens a different
    // chat during that window, the delayed cleanup must leave it alone.
    const store = useProjectStore()
    const draftId = 'chat-draft'
    const otherId = 'chat-other'
    store.chats = [
      {
        chat_id: draftId, project_id: 'p1', title: 'New Chat', model: 'sonnet',
        provider: 'claude', mode: 'auto', session_id: '', created_at: '', archived: false,
      },
      {
        chat_id: otherId, project_id: 'p1', title: 'Another chat', model: 'sonnet',
        provider: 'claude', mode: 'auto', session_id: 'session-1', created_at: '', archived: false,
      },
    ] as unknown as typeof store.chats
    store.messages[draftId] = []
    store.activeChatId = draftId
    let resolveDelete: (value: { ok: boolean; deleted: boolean }) => void = () => {}
    apiDel.mockImplementation(() => new Promise(resolve => { resolveDelete = resolve }))

    const closing = store.closeChat()
    expect(store.activeChatId).toBeNull()
    // closeChat() awaits a dynamic router import before calling deleteChat();
    // wait for the actual DELETE call so resolveDelete is the real resolver.
    await vi.waitFor(() => expect(apiDel).toHaveBeenCalled())
    // The user opens a different chat before the DELETE resolves.
    store.activeChatId = otherId
    resolveDelete({ ok: true, deleted: true })
    await closing

    expect(store.activeChatId).toBe(otherId)
  })

  test('leaves a newly opened chat route alone when the draft delete lands late', async () => {
    // Selecting a chat navigates first and sets activeChatId only once the
    // async open (workspace switch, history fetch) finishes, so the stale
    // cleanup can run with activeChatId still null while the router is
    // already on the new chat. Keying the `/` push off "any chat route"
    // bounced the user straight back home.
    const { router } = await import('../router')
    const store = useProjectStore()
    const draftId = 'chat-draft'
    store.chats = [{
      chat_id: draftId, project_id: 'p1', title: 'New Chat', model: 'sonnet',
      provider: 'claude', mode: 'auto', session_id: '', created_at: '', archived: false,
    }]
    store.messages[draftId] = []
    store.activeChatId = draftId
    let resolveDelete: (value: { ok: boolean; deleted: boolean }) => void = () => {}
    apiDel.mockImplementation(() => new Promise(resolve => { resolveDelete = resolve }))
    routerPush.mockClear()

    const closing = store.closeChat()
    await vi.waitFor(() => expect(apiDel).toHaveBeenCalled())
    router.currentRoute.value.path = '/chat/chat-other'
    resolveDelete({ ok: true, deleted: true })
    await closing

    expect(routerPush).not.toHaveBeenCalledWith('/')
    router.currentRoute.value.path = '/'
  })

  test('clears the reopened draft once its own delete succeeds', async () => {
    // Same race, but the user reopens the *same* draft. Once the delete
    // lands it is gone server-side, so the view must not stay pointed at it.
    const store = useProjectStore()
    const draftId = 'chat-draft'
    store.chats = [{
      chat_id: draftId, project_id: 'p1', title: 'New Chat', model: 'sonnet',
      provider: 'claude', mode: 'auto', session_id: '', created_at: '', archived: false,
    }]
    store.messages[draftId] = []
    store.activeChatId = draftId
    let resolveDelete: (value: { ok: boolean; deleted: boolean }) => void = () => {}
    apiDel.mockImplementation(() => new Promise(resolve => { resolveDelete = resolve }))

    const closing = store.closeChat()
    expect(store.activeChatId).toBeNull()
    await vi.waitFor(() => expect(apiDel).toHaveBeenCalled())
    store.activeChatId = draftId
    resolveDelete({ ok: true, deleted: true })
    await closing

    expect(store.chats).toHaveLength(0)
    expect(store.activeChatId).toBeNull()
    expect(routerPush).toHaveBeenCalledWith('/')
  })

  test('clears the reopened draft without ejecting the user from Settings', async () => {
    // The user reopens the same draft, then leaves for Settings (which
    // retains activeChatId, so reopening plus that navigation leaves it
    // still equal to draftId). Once the delete lands the dangling id must
    // still be cleared, but the user must not be yanked out of Settings.
    const { router } = await import('../router')
    const store = useProjectStore()
    const draftId = 'chat-draft'
    store.chats = [{
      chat_id: draftId, project_id: 'p1', title: 'New Chat', model: 'sonnet',
      provider: 'claude', mode: 'auto', session_id: '', created_at: '', archived: false,
    }]
    store.messages[draftId] = []
    store.activeChatId = draftId
    let resolveDelete: (value: { ok: boolean; deleted: boolean }) => void = () => {}
    apiDel.mockImplementation(() => new Promise(resolve => { resolveDelete = resolve }))
    routerPush.mockClear()

    const closing = store.closeChat()
    await vi.waitFor(() => expect(apiDel).toHaveBeenCalled())
    store.activeChatId = draftId
    router.currentRoute.value.path = '/settings'
    resolveDelete({ ok: true, deleted: true })
    await closing

    expect(store.chats).toHaveLength(0)
    expect(store.activeChatId).toBeNull()
    expect(routerPush).not.toHaveBeenCalledWith('/')
    router.currentRoute.value.path = '/'
  })

  test('does not force navigation home when the user left for Settings mid-delete', async () => {
    // activeChatId is null here too (Settings retains it, but this draft
    // close already cleared it before the DELETE started) - the stale
    // cleanup must not use that to yank the user back to `/`.
    const { router } = await import('../router')
    const store = useProjectStore()
    const draftId = 'chat-draft'
    store.chats = [{
      chat_id: draftId, project_id: 'p1', title: 'New Chat', model: 'sonnet',
      provider: 'claude', mode: 'auto', session_id: '', created_at: '', archived: false,
    }]
    store.messages[draftId] = []
    store.activeChatId = draftId
    let resolveDelete: (value: { ok: boolean; deleted: boolean }) => void = () => {}
    apiDel.mockImplementation(() => new Promise(resolve => { resolveDelete = resolve }))
    routerPush.mockClear()

    const closing = store.closeChat()
    expect(store.activeChatId).toBeNull()
    await vi.waitFor(() => expect(apiDel).toHaveBeenCalled())
    // The user navigates to Settings before the DELETE resolves.
    router.currentRoute.value.path = '/settings'
    resolveDelete({ ok: true, deleted: true })
    await closing

    expect(routerPush).not.toHaveBeenCalledWith('/')
    router.currentRoute.value.path = '/'
  })

  // /device lives entirely outside ChatLayout (the escape hatch when a
  // remote host is unreachable), so it can never appear in a list of
  // "routes that retain the chat" - the fix has to be route-agnostic.
  test('does not force navigation home when the user left for the device page mid-delete', async () => {
    const { router } = await import('../router')
    const store = useProjectStore()
    const draftId = 'chat-draft'
    store.chats = [{
      chat_id: draftId, project_id: 'p1', title: 'New Chat', model: 'sonnet',
      provider: 'claude', mode: 'auto', session_id: '', created_at: '', archived: false,
    }]
    store.messages[draftId] = []
    store.activeChatId = draftId
    let resolveDelete: (value: { ok: boolean; deleted: boolean }) => void = () => {}
    apiDel.mockImplementation(() => new Promise(resolve => { resolveDelete = resolve }))
    routerPush.mockClear()

    const closing = store.closeChat()
    await vi.waitFor(() => expect(apiDel).toHaveBeenCalled())
    router.currentRoute.value.path = '/device'
    resolveDelete({ ok: true, deleted: true })
    await closing

    expect(routerPush).not.toHaveBeenCalledWith('/')
    router.currentRoute.value.path = '/'
  })
})

describe('provider continuation wake notice', () => {
  // Frames recorded from a disposable engine: a Claude background shell ended
  // and Claude's own continuation answered the claimed notice.
  const NOTICE = '[Ciaobot] 1 background run finished.\n\n— sleep 8 ; echo bg-done-marker (ran 8 s) (toolu_01WW)\nlog: /private/tmp/claude-501/s/tasks/bkudb0t2v.output'
  const REPLY = 'The background sleep finished, so `bg-done-marker` was printed.'
  const envelope = (items: Array<Record<string, unknown>>) => (path: string) =>
    path.includes('/messages')
      ? Promise.resolve({ events: snapshot(items), total: items.length, offset: 0, limit: 50, hasMore: false, nextOffset: null })
      : Promise.resolve([])
  const firstTurn = [
    { role: 'user', content: 'run it in the background', turn_index: 0, sent_at: '2026-12-08T15:33:59Z', i: 0 },
    { role: 'assistant', content: 'Started it.', sent_at: '2026-12-08T15:34:01Z', i: 1 },
  ]

  async function liveWake(chatId: string) {
    const store = useProjectStore()
    store.activeChatId = chatId
    apiGet.mockImplementation(envelope(firstTurn))
    await store.loadMessages(chatId)
    store.connectWs(chatId)
    const socket = fakeSockets[fakeSockets.length - 1]
    const send = (frame: Record<string, unknown>) => socket.onmessage?.({ data: JSON.stringify(frame) })
    return { store, send }
  }

  test('draws the notice as the system row history serves, so the reconcile keeps one copy', async () => {
    const chatId = 'chat-wake-notice'
    const { store, send } = await liveWake(chatId)
    send({ type: 'CUSTOM', name: 'ciao.wake_notice', value: { text: NOTICE, origin: 'background_run' } })
    send({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: REPLY })
    send({ type: 'RUN_FINISHED', threadId: 'chat', runId: 'run', result: { text: REPLY, is_error: false } })

    const live = store.messages[chatId]
    expect(live.filter(m => m.content === NOTICE)).toEqual([
      expect.objectContaining({ role: 'system', origin: 'background_run' }),
    ])

    // The post-result reconcile reads the recorded turn: the notice as a system
    // row with no turn index, then the reply.
    apiGet.mockImplementation(envelope([
      ...firstTurn,
      { role: 'system', content: NOTICE, origin: 'background_run', i: 2 },
      { role: 'assistant', content: REPLY, sent_at: '2026-12-08T15:34:10Z', i: 3 },
    ]))
    await store.loadMessages(chatId, { background: true })

    const rows = store.messages[chatId]
    expect(rows.filter(m => m.content === NOTICE)).toHaveLength(1)
    expect(rows.filter(m => m.role === 'assistant' && m.content === REPLY)).toHaveLength(1)
    expect(rows.map(m => m.content)).toEqual(['run it in the background', 'Started it.', NOTICE, REPLY])
  })

  test('a reconnect replaying the buffered notice does not draw it again', async () => {
    const chatId = 'chat-wake-notice-replay'
    const { store, send } = await liveWake(chatId)
    send({ type: 'CUSTOM', name: 'ciao.wake_notice', value: { text: NOTICE, origin: 'background_run' } })
    send({ type: 'CUSTOM', name: 'ciao.wake_notice', value: { text: NOTICE, origin: 'background_run' } })
    expect(store.messages[chatId].filter(m => m.content === NOTICE)).toHaveLength(1)
  })
})

describe('queued message replay handling', () => {
  test('user_echo carries origin onto the pushed bubble', () => {
    const store = useProjectStore()
    const chatId = 'chat-origin'
    store.connectWs(chatId)

    fakeSockets[0].onmessage?.({
      data: JSON.stringify({ type: 'CUSTOM', name: 'ciao.user_echo', value: { text: '[Ciaobot] 1 background run finished.', turn_index: 0, origin: 'background_run' } }),
    })

    const user = (store.messages[chatId] || []).find(m => m.role === 'user')
    expect(user?.origin).toBe('background_run')
  })

  test('keeps later queued messages visible when the first follow-up starts', () => {
    const store = useProjectStore()
    const chatId = 'chat-queue'
    store.queuedMessages[chatId] = [
      { id: 'q-1', text: 'msg A' },
      { id: 'q-2', text: 'msg B' },
    ]
    store.connectWs(chatId)

    fakeSockets[0].onmessage?.({
      data: JSON.stringify({ type: 'CUSTOM', name: 'ciao.user_echo', value: { entry_id: 'q-1', text: 'msg A', turn_index: 1 } }),
    })

    expect(store.queuedMessages[chatId]).toEqual([
      { id: 'q-2', text: 'msg B' },
    ])
  })

  test('legacy echoes remove only one matching queue entry', () => {
    const store = useProjectStore()
    const chatId = 'chat-queue'
    store.queuedMessages[chatId] = [
      { id: 'q-1', text: 'same prompt' },
      { id: 'q-2', text: 'same prompt' },
    ]
    store.connectWs(chatId)

    fakeSockets[0].onmessage?.({
      data: JSON.stringify({ type: 'CUSTOM', name: 'ciao.user_echo', value: { text: 'same prompt', turn_index: 1 } }),
    })

    expect(store.queuedMessages[chatId]).toEqual([
      { id: 'q-2', text: 'same prompt' },
    ])
  })

  test('an echo for the current turn does not clear unrelated queued messages', () => {
    const store = useProjectStore()
    const chatId = 'chat-queue'
    store.queuedMessages[chatId] = [
      { id: 'q-1', text: 'follow-up A' },
      { id: 'q-2', text: 'follow-up B' },
    ]
    store.connectWs(chatId)

    fakeSockets[0].onmessage?.({
      data: JSON.stringify({ type: 'CUSTOM', name: 'ciao.user_echo', value: { text: 'original turn', turn_index: 0 } }),
    })

    expect(store.queuedMessages[chatId]).toEqual([
      { id: 'q-1', text: 'follow-up A' },
      { id: 'q-2', text: 'follow-up B' },
    ])
  })

  test('clears local queued chips when server history contains the flushed user turn', async () => {
    const store = useProjectStore()
    const chatId = 'chat-queue'
    store.queuedMessages[chatId] = [{ id: 'q-1', text: 'msg A' }]
    apiGet.mockResolvedValue(snapshot([
      { role: 'user', content: 'initial', sent_at: '', turn_index: 0 },
      { role: 'assistant', content: 'reply', sent_at: '' },
      { role: 'user', content: 'msg A', sent_at: '', turn_index: 1 },
    ]))

    await store.loadMessages(chatId)

    expect(store.queuedMessages[chatId]).toBeUndefined()
  })

  test('ignores stale queued replay when the flushed user turn is already hydrated', () => {
    const store = useProjectStore()
    const chatId = 'chat-queue'
    store.messages[chatId] = [
      { role: 'user', content: 'initial', timestamp: '', turn_index: 0 },
      { role: 'assistant', content: 'reply', timestamp: '' },
      { role: 'user', content: 'msg A', timestamp: '', turn_index: 1 },
    ]

    store.connectWs(chatId)
    fakeSockets[0].onmessage?.({
      data: JSON.stringify({ type: 'CUSTOM', name: 'ciao.queued', value: { id: 'q-1', text: 'msg A' } }),
    })

    expect(store.queuedMessages[chatId]).toBeUndefined()
  })
})

describe('optimistic user bubble reconciliation', () => {
  test('reconciles a bubble stranded behind a prior turn instead of duplicating it', async () => {
    // Repro: the user sends while the client thinks it is idle, so an
    // optimistic bubble (no turn_index) is rendered. The server queues the
    // send behind a still-running turn whose activity/assistant blocks stream
    // on top, then records + echoes the turn later with a fresh turn_index.
    // The echo must reconcile the stranded bubble, not push a second copy.
    apiGet.mockResolvedValue([])
    const store = useProjectStore()
    const chatId = 'chat-strand'
    store.messages[chatId] = [
      { role: 'user', content: 'queued question', timestamp: '', turn_index: undefined },
      { role: 'assistant', content: 'prior turn reply', timestamp: '' },
    ]

    store.connectWs(chatId)
    fakeSockets[0].onmessage?.({
      data: JSON.stringify({ type: 'CUSTOM', name: 'ciao.user_echo', value: { text: 'queued question', turn_index: 1, sent_at: '2026-07-16T13:07:59Z' } }),
    })

    const userMsgs = store.messages[chatId].filter(
      m => m.role === 'user' && m.content === 'queued question',
    )
    expect(userMsgs.length).toBe(1)
    expect(userMsgs[0].turn_index).toBe(1)
  })

  test('upgrades an optimistic bubble in place when nothing streamed between send and echo', async () => {
    apiGet.mockResolvedValue([])
    const store = useProjectStore()
    const chatId = 'chat-fast'
    store.messages[chatId] = [
      { role: 'assistant', content: 'earlier reply', timestamp: '' },
      { role: 'user', content: 'hello', timestamp: '', turn_index: undefined },
    ]

    store.connectWs(chatId)
    fakeSockets[0].onmessage?.({
      data: JSON.stringify({ type: 'CUSTOM', name: 'ciao.user_echo', value: { text: 'hello', turn_index: 2 } }),
    })

    const userMsgs = store.messages[chatId].filter(
      m => m.role === 'user' && m.content === 'hello',
    )
    expect(userMsgs.length).toBe(1)
    expect(userMsgs[0].turn_index).toBe(2)
  })

  test('loadMessages heals an orphaned optimistic bubble the live echo missed', async () => {
    // Existing chats already carrying the duplicate must self-heal on reload.
    const store = useProjectStore()
    const chatId = 'chat-heal'
    store.messages[chatId] = [
      { role: 'user', content: 'dup question', timestamp: '', turn_index: undefined },
      { role: 'assistant', content: 'prior reply', timestamp: '' },
      { role: 'user', content: 'dup question', timestamp: '2026-07-16T13:07:59Z', turn_index: 1 },
      { role: 'assistant', content: 'answer', timestamp: '' },
    ]
    apiGet.mockResolvedValue(snapshot([
      { role: 'assistant', content: 'prior reply', sent_at: '' },
      { role: 'user', content: 'dup question', sent_at: '2026-07-16T13:07:59Z', turn_index: 1 },
      { role: 'assistant', content: 'answer', sent_at: '' },
    ]))

    await store.loadMessages(chatId)

    const userMsgs = store.messages[chatId].filter(
      m => m.role === 'user' && m.content === 'dup question',
    )
    expect(userMsgs.length).toBe(1)
    expect(userMsgs[0].turn_index).toBe(1)
  })

  // #1663: a transcript-fallback history serves the user row with no
  // turn_index, so the optimistic bubble cannot pair by index. The reload must
  // still leave exactly one bubble for both bare and paginated event logs.
  test('loadMessages keeps one bubble when a snapshot row has no turn_index', async () => {
    const store = useProjectStore()
    const chatId = 'chat-fallback-dup-flat'
    store.messages[chatId] = [
      { role: 'user', content: 'earlier', timestamp: '2026-10-20T11:00:00Z' },
      { role: 'assistant', content: 'earlier reply', timestamp: '' },
      { role: 'user', content: 'Still working?', timestamp: '', turn_index: undefined },
    ]
    apiGet.mockResolvedValue(snapshot([
      { role: 'user', content: 'earlier', sent_at: '2026-10-20T11:00:00Z' },
      { role: 'assistant', content: 'earlier reply', sent_at: '' },
      { role: 'user', content: 'Still working?', sent_at: '2026-10-20T12:08:41Z' },
    ]))

    await store.loadMessages(chatId)

    const userMsgs = store.messages[chatId].filter(
      m => m.role === 'user' && m.content === 'Still working?',
    )
    expect(userMsgs.length).toBe(1)
  })

  test('loadMessages merges an envelope fallback row without turn_index onto the optimistic bubble', async () => {
    const store = useProjectStore()
    const chatId = 'chat-fallback-dup-envelope'
    store.messages[chatId] = [
      { i: 0, role: 'user', content: 'earlier', timestamp: '2026-10-20T11:00:00Z' },
      { i: 1, role: 'assistant', content: 'earlier reply', timestamp: '' },
      { role: 'user', content: 'Still working?', timestamp: '', turn_index: undefined },
    ]
    apiGet.mockResolvedValue({
      events: snapshot([
        { i: 0, role: 'user', content: 'earlier', sent_at: '2026-10-20T11:00:00Z' },
        { i: 1, role: 'assistant', content: 'earlier reply', sent_at: '' },
        { i: 2, role: 'user', content: 'Still working?', sent_at: '2026-10-20T12:08:41Z' },
      ]),
      total: 3, offset: 0, limit: 50, hasMore: false, nextOffset: null,
    })

    await store.loadMessages(chatId)

    const msgs = store.messages[chatId]
    const userMsgs = msgs.filter(m => m.role === 'user' && m.content === 'Still working?')
    expect(userMsgs.length).toBe(1)
    expect(userMsgs[0].i).toBe(2)
    expect(msgs.map(m => m.i)).toEqual([0, 1, 2])
  })

  test('loadMessages background reload does not wipe the optimistic bubble on a still-empty server window', async () => {
    // Regression for "first message can vanish on new chats": a background
    // reload (the 15s poll, say) landing before the first turn persisted
    // server-side used to wholesale-adopt the still-empty envelope, wiping
    // the just-sent optimistic bubble until the next reload.
    const store = useProjectStore()
    const chatId = 'chat-new-empty-window'
    store.messages[chatId] = [
      { role: 'user', content: 'first message', timestamp: '', turn_index: undefined },
    ]
    apiGet.mockResolvedValue({
      events: snapshot([]), total: 0, offset: 0, limit: 50, hasMore: false, nextOffset: null,
    })

    await store.loadMessages(chatId, { background: true })

    expect(
      store.messages[chatId].some(m => m.role === 'user' && m.content === 'first message'),
    ).toBe(true)
  })

  test('loadMessages discards trailing optimistic user bubbles when server has settled without them', async () => {
    const store = useProjectStore()
    const chatId = 'chat-unsent'
    store.messages[chatId] = [
      { role: 'user', content: 'prior question', timestamp: '2026-07-16T13:07:59Z', turn_index: 1 },
      { role: 'assistant', content: 'prior reply', timestamp: '' },
      { role: 'user', content: 'unsent question', timestamp: '', turn_index: undefined },
    ]
    apiGet.mockResolvedValue(snapshot([
      { role: 'user', content: 'prior question', sent_at: '2026-07-16T13:07:59Z', turn_index: 1 },
      { role: 'assistant', content: 'prior reply', sent_at: '' },
    ]))

    await store.loadMessages(chatId)

    const msgs = store.messages[chatId]
    expect(msgs.length).toBe(2)
    expect(msgs.some(m => m.content === 'unsent question')).toBe(false)
  })

  test('loadMessages replaces the live copy of a turn once the server window delivers it', async () => {
    // The client renders a streamed turn as its trace plus ONE merged answer
    // bubble; the server replays the provider's own text parts as separate
    // rows with the tool groups between them. Neither pairs by exact content,
    // so both copies used to survive the window merge and the reply rendered
    // once whole and then again in pieces.
    const store = useProjectStore()
    const chatId = 'chat-live-dup'
    store.messages[chatId] = [
      { role: 'user', content: 'rewrite the speech', timestamp: '2026-08-30T13:23:00Z', turn_index: 0, i: 0 },
      { role: 'system', content: '· read wedding-speech.md', timestamp: '', tool_name: '_activity' },
      {
        role: 'assistant',
        content: 'part one\n\npart two',
        timestamp: '2026-08-30T13:23:23Z',
        effective_model: 'openai/gpt-5.6-luna',
        usage: { input_tokens: '10007', output_tokens: '92' },
      },
    ]
    apiGet.mockResolvedValue({
      events: snapshot([
        { i: 0, role: 'user', content: 'rewrite the speech', sent_at: '2026-08-30T13:23:00Z', turn_index: 0 },
        { i: 1, role: 'assistant', content: 'part one' },
        { i: 2, role: 'system', content: '· read wedding-speech.md · edit wedding-speech.md', tool_name: '_activity' },
        { i: 3, role: 'assistant', content: 'part two', sent_at: '2026-08-30T13:23:23Z', duration_ms: 23000 },
      ]),
      total: 4, offset: 0, limit: 50, hasMore: false, nextOffset: null,
    })

    await store.loadMessages(chatId)

    const msgs = store.messages[chatId]
    expect(msgs.map(m => m.content)).toEqual([
      'rewrite the speech',
      'part one',
      '· read wedding-speech.md · edit wedding-speech.md',
      'part two',
    ])
    // The dropped bubble was the only carrier of the turn's cost; it has to
    // land on the server row that closes the turn.
    const last = msgs[msgs.length - 1]
    expect(last.usage).toEqual({ input_tokens: '10007', output_tokens: '92' })
    expect(last.effective_model).toBe('openai/gpt-5.6-luna')
    expect(last.duration_ms).toBe(23000)
  })

  test('loadMessages keeps the server turn footer facts on a cold hydrate', async () => {
    // The provider session file carries no usage/model, so the server stitches
    // both on from the durable transcript. The row mapper used to drop them,
    // which left every reloaded turn's footer with just the time and duration
    // — no model, no context %.
    const store = useProjectStore()
    const chatId = 'chat-cold-hydrate'
    apiGet.mockResolvedValue({
      events: snapshot([
        { i: 0, role: 'user', content: 'why are links missing?', sent_at: '2026-09-03T09:33:00Z', turn_index: 0 },
        {
          i: 1,
          role: 'assistant',
          content: 'Because the mapper dropped them.',
          sent_at: '2026-09-03T09:34:00Z',
          duration_ms: 47000,
          effective_model: 'claude-opus-5',
          usage: { input_tokens: '10007', output_tokens: '92', context_pct: '13.2%' },
        },
      ]),
      total: 2, offset: 0, limit: 50, hasMore: false, nextOffset: null,
    })

    await store.loadMessages(chatId)

    const last = store.messages[chatId][store.messages[chatId].length - 1]
    expect(last.effective_model).toBe('claude-opus-5')
    expect(last.usage).toEqual({ input_tokens: '10007', output_tokens: '92', context_pct: '13.2%' })
  })

  test('loadMessages keeps the live copy while the server window has no settled reply for it', async () => {
    // Half-persisted turn: the window has the first part but not the row that
    // closes it, so the client's copy is still the only complete rendering.
    const store = useProjectStore()
    const chatId = 'chat-live-partial'
    store.messages[chatId] = [
      { role: 'user', content: 'rewrite the speech', timestamp: '2026-08-30T13:23:00Z', turn_index: 0, i: 0 },
      { role: 'assistant', content: 'part one\n\npart two', timestamp: '2026-08-30T13:23:23Z' },
    ]
    apiGet.mockResolvedValue({
      events: snapshot([
        { i: 0, role: 'user', content: 'rewrite the speech', sent_at: '2026-08-30T13:23:00Z', turn_index: 0 },
        { i: 1, role: 'assistant', content: 'part one' },
      ]),
      total: 2, offset: 0, limit: 50, hasMore: false, nextOffset: null,
    })

    await store.loadMessages(chatId)

    expect(
      store.messages[chatId].some(m => m.content === 'part one\n\npart two'),
    ).toBe(true)
  })

  test('a complete AG-UI log replaces stale cached turns even when the log is shorter', async () => {
    const store = useProjectStore()
    const chatId = 'chat-dataloss'
    store.messages[chatId] = [
      { role: 'user', content: 'question 1', timestamp: '', turn_index: 1 },
      { role: 'assistant', content: 'reply 1', timestamp: '' },
      { role: 'user', content: 'question 2', timestamp: '', turn_index: 2 },
      { role: 'assistant', content: 'reply 2', timestamp: '' },
    ]
    // The conversation log is authoritative even after a provider switch.
    apiGet.mockResolvedValue(snapshot([
      { role: 'user', content: 'question 2', sent_at: '', turn_index: 1 },
      { role: 'assistant', content: 'reply 2', sent_at: '' },
    ]))

    await store.loadMessages(chatId)

    const msgs = store.messages[chatId]
    expect(msgs.map(row => row.content)).toEqual(['question 2', 'reply 2'])
  })

  test('loadMessages skips mid-turn assistant progress while the server is streaming', async () => {
    // The server session file is updated in real time during a streaming turn.
    // If /messages returns that partial progress while the live trace owns the
    // current turn, the PWA would render two Activity rows: one historical and
    // one live. Truncate the server response to the last known user message.
    const store = useProjectStore()
    const chatId = 'chat-streaming'
    store.messages[chatId] = [
      { role: 'user', content: 'prior question', timestamp: '', turn_index: 0 },
      { role: 'assistant', content: 'prior reply', timestamp: '' },
      { role: 'user', content: 'check first', timestamp: '', turn_index: 1 },
    ]
    store.projectStreaming[chatId] = true
    apiGet.mockResolvedValue(snapshot([
      { role: 'user', content: 'prior question', sent_at: '', turn_index: 0 },
      { role: 'assistant', content: 'prior reply', sent_at: '' },
      { role: 'user', content: 'check first', sent_at: '', turn_index: 1 },
      // Mid-turn progress that must not land in the historical timeline yet.
      { role: 'system', content: 'Read file.md', tool_name: '_activity', sent_at: '' },
      { role: 'system', content: 'thinking...', tool_name: '_thinking', sent_at: '' },
    ]))

    await store.loadMessages(chatId)

    const msgs = store.messages[chatId]
    expect(msgs.length).toBe(3)
    expect(msgs.some(m => m.tool_name === '_activity')).toBe(false)
    expect(msgs.some(m => m.tool_name === '_thinking')).toBe(false)
  })

  test('loadMessages keeps a settled assistant reply even when projectStreaming is stale', async () => {
    // The turn finished server-side and the durable history ends in a
    // completed assistant reply carrying a completion timestamp. Even if the
    // events-WS still declares this chat streaming (e.g. the push notification
    // was tapped before the snapshot caught up), the final answer must render
    // rather than being truncated away to just the user's last turn.
    const store = useProjectStore()
    const chatId = 'chat-settled'
    store.messages[chatId] = [
      { role: 'user', content: 'make it robust', timestamp: '', turn_index: 0 },
    ]
    // Stale local view of the events WS — the real bug scenario.
    store.projectStreaming[chatId] = true
    apiGet.mockResolvedValue(snapshot([
      { role: 'user', content: 'make it robust', sent_at: '2026-07-18T08:00:00Z', turn_index: 0 },
      // Completed reply: orchestration layer overlaid a completion sent_at.
      { role: 'assistant', content: 'Done — hardened the parser.', sent_at: '2026-07-18T08:00:05Z' },
    ]))

    await store.loadMessages(chatId)

    const msgs = store.messages[chatId]
    expect(msgs.length).toBe(2)
    expect(msgs.at(-1)?.content).toBe('Done — hardened the parser.')
    expect(msgs.at(-1)?.role).toBe('assistant')
  })

  test('an envelope reload leaves one bubble when it meets the optimistic copy', async () => {
    // The optimistic bubble sits above the indexed rows, so the window's own
    // copy of that turn lands beside it instead of replacing it. The leftover
    // prune drops the orphaned bubble: one send, one bubble.
    const store = useProjectStore()
    const chatId = 'chat-envelope-orphan'
    store.messages[chatId] = [
      { role: 'user', content: 'prior', timestamp: '2026-10-20T12:00:00Z', i: 0 },
      { role: 'user', content: 'say hi', timestamp: '', turn_index: undefined },
      { role: 'assistant', content: 'reply', timestamp: '2026-10-20T12:00:30Z', i: 1 },
    ]
    apiGet.mockResolvedValue({
      events: snapshot([
        { i: 0, role: 'user', content: 'prior', sent_at: '2026-10-20T12:00:00Z' },
        { i: 1, role: 'assistant', content: 'reply', sent_at: '2026-10-20T12:00:30Z' },
        { i: 2, role: 'user', content: 'say hi', sent_at: '2026-10-20T12:20:40Z' },
      ]),
      total: 3, offset: 0, limit: 50, hasMore: false, nextOffset: null,
    })

    await store.loadMessages(chatId)

    const userMsgs = store.messages[chatId].filter(m => m.role === 'user' && m.content === 'say hi')
    expect(userMsgs).toHaveLength(1)
  })

  test('a second identical send keeps two bubbles', async () => {
    // A deliberate repeat is not a duplicate: the server holds the message
    // twice, so the transcript must show it twice.
    const store = useProjectStore()
    const chatId = 'chat-envelope-repeat'
    store.messages[chatId] = [
      { role: 'user', content: 'again', timestamp: '2026-10-20T12:20:40Z', i: 0 },
      { role: 'user', content: 'again', timestamp: '', turn_index: undefined },
      { role: 'user', content: 'again', timestamp: '', turn_index: undefined },
    ]
    apiGet.mockResolvedValue({
      events: snapshot([
        { i: 0, role: 'user', content: 'again', sent_at: '2026-10-20T12:20:40Z' },
        { i: 1, role: 'user', content: 'again', sent_at: '2026-10-20T12:25:19Z' },
      ]),
      total: 2, offset: 0, limit: 50, hasMore: false, nextOffset: null,
    })

    await store.loadMessages(chatId)

    const userMsgs = store.messages[chatId].filter(m => m.role === 'user' && m.content === 'again')
    expect(userMsgs).toHaveLength(2)
  })

  test('a flat reload leaves one bubble when it meets the optimistic copy', async () => {
    // The flat (non-envelope) response is what an older server answers with,
    // and it has its own merge path. The client's optimistic bubble (no
    // turn_index) and the server's own copy of the same text must end up as
    // ONE bubble: the prune that drops the orphan belongs to this path too.
    const store = useProjectStore()
    const chatId = 'chat-flat-orphan'
    store.messages[chatId] = [
      { role: 'user', content: 'same words', timestamp: '', turn_index: undefined },
      { role: 'user', content: 'same words', timestamp: '2026-10-20T12:20:40Z', turn_index: 0 },
    ]
    apiGet.mockResolvedValue(snapshot([
      { role: 'user', content: 'same words', sent_at: '2026-10-20T12:20:40Z', turn_index: 0 },
    ]))

    await store.loadMessages(chatId)

    const userMsgs = store.messages[chatId].filter(m => m.role === 'user' && m.content === 'same words')
    expect(userMsgs).toHaveLength(1)
  })

  test('server history and the live bubble agree after a failed turn', async () => {
    // Pins the merge rule this test relies on: two user rows that both carry a
    // turn index pair only when the indices are equal. The fixture is the
    // POST-fix payload (#1861). The pre-fix payload repeated the failed send's
    // indexing, so the server row for "again?" arrived at turn_index 1 while
    // the live bubble carried 2 — a different index each, so they could not
    // pair and BOTH rendered, the duplicate the issue reports. No client
    // behaviour change is expected; this test fails if the rule is weakened.
    const store = useProjectStore()
    const chatId = 'chat-failed-turn'
    store.messages[chatId] = [
      { role: 'user', content: 'why?', timestamp: '2026-10-22T11:52:58Z', turn_index: 1, i: 0 },
      { role: 'assistant', content: 'Nothing is stuck.', timestamp: '2026-10-22T11:54:18Z', i: 1 },
      // The live bubble for the send still in flight: no server index yet.
      { role: 'user', content: 'again?', timestamp: '2026-10-22T12:00:00Z', turn_index: 2 },
    ]
    apiGet.mockResolvedValue({
      events: snapshot([
        { i: 0, role: 'user', content: 'why?', sent_at: '2026-10-22T11:52:58Z', turn_index: 1 },
        { i: 1, role: 'assistant', content: 'Nothing is stuck.', sent_at: '2026-10-22T11:54:18Z' },
        { i: 2, role: 'user', content: 'again?', sent_at: '2026-10-22T12:00:00Z', turn_index: 2 },
      ]),
      total: 3, offset: 0, limit: 50, hasMore: false, nextOffset: null,
    })

    await store.loadMessages(chatId)

    const msgs = store.messages[chatId]
    expect(msgs.map(m => `${m.role}:${m.content}`)).toEqual([
      'user:why?',
      'assistant:Nothing is stuck.',
      'user:again?',
    ])
    // The live bubble adopted the server row for its own turn (index 2) instead
    // of being left below the answer as a second copy.
    const bubbles = msgs.filter(m => m.role === 'user')
    expect(bubbles.map(m => m.turn_index)).toEqual([1, 2])
    expect(msgs.at(-1)?.i).toBe(2)
  })

  test('a flat reload keeps both bubbles when the server holds the text twice', async () => {
    // The mirror of the case above: a deliberate repeat. The server holds the
    // message twice, so both bubbles are real and must survive the reload.
    const store = useProjectStore()
    const chatId = 'chat-flat-repeat'
    store.messages[chatId] = [
      { role: 'user', content: 'same words', timestamp: '', turn_index: undefined },
      { role: 'user', content: 'same words', timestamp: '2026-10-20T12:20:40Z', turn_index: 0 },
    ]
    apiGet.mockResolvedValue(snapshot([
      { role: 'user', content: 'same words', sent_at: '2026-10-20T12:20:40Z', turn_index: 0 },
      { role: 'user', content: 'same words', sent_at: '2026-10-20T12:25:19Z', turn_index: 1 },
    ]))

    await store.loadMessages(chatId)

    const userMsgs = store.messages[chatId].filter(m => m.role === 'user' && m.content === 'same words')
    expect(userMsgs).toHaveLength(2)
  })
})

describe('provider-neutral input state', () => {
  test('chatNeedsInput reflects live and persisted permission-approval state', () => {
    const store = useProjectStore()
    const chatId = 'approval-chat'
    store.chats = [{
      chat_id: chatId,
      project_id: 'p1',
      title: 'Approval',
      model: 'gpt-test',
      provider: 'opencode',
      mode: 'auto',
      session_id: 'thread-1',
      created_at: '',
      archived: false,
      pending_permission: JSON.stringify({
        request_id: 'req-1', tool_name: 'Bash', message: 'Approve use of Bash?', tool_input: 'rm x',
      }),
    }]

    // Persisted-only (e.g. a chat reopened before the live WS event arrives).
    expect(store.chatNeedsInput(chatId)).toBe(true)

    store.pendingPermissions[chatId] = [{
      request_id: 'req-1', tool_name: 'Bash', message: 'Approve use of Bash?', tool_input: 'rm x', received_at: Date.now(),
    }]
    expect(store.chatNeedsInput(chatId)).toBe(true)

    delete store.pendingPermissions[chatId]
    store.chats[0].pending_permission = ''
    expect(store.chatNeedsInput(chatId)).toBe(false)
  })

  test('rebuilds the Approve/Deny card from a persisted pending_permission on chat open', async () => {
    apiGet.mockResolvedValue([])
    const store = useProjectStore()
    const chatId = 'approval-reload'
    store.chats = [{
      chat_id: chatId,
      project_id: 'p1',
      title: 'Approval',
      model: 'gpt-test',
      provider: 'opencode',
      mode: 'auto',
      session_id: 'thread-1',
      created_at: '',
      archived: false,
      pending_permission: JSON.stringify({
        request_id: 'req-42', tool_name: 'Bash', message: 'Approve use of Bash?', tool_input: 'rm x', shell_command: true,
      }),
    }]

    await store.loadMessages(chatId)

    expect(store.pendingPermissions[chatId] || []).toHaveLength(0)
  })

  test('parses alternate text/type AskUserQuestion payloads', () => {
    // MiniMax (and possibly other Claude-compatible providers) emit
    // `text` + `type: single_select` instead of `question`/`multiSelect`.
    const store = useProjectStore()
    const chatId = 'alt-schema-chat'
    store.chats = [{
      chat_id: chatId,
      project_id: 'p1',
      title: 'Alt',
      model: 'minimax-m3:cloud',
      provider: 'claude',
      mode: 'auto',
      session_id: 's1',
      created_at: '',
      archived: false,
    }]
    store.connectWs(chatId)
    const socket = fakeSockets[fakeSockets.length - 1]
    toolCall('AskUserQuestion', JSON.stringify({
          questions: [
            {
              text: 'How do you want to handle the booking form?',
              type: 'single_select',
              options: [
                { label: 'A. Link manually', value: 'manual' },
                { label: 'B. Leave as-is', value: 'skip' },
              ],
            },
            {
              text: 'Which guests first?',
              type: 'multi_select',
              options: [{ label: 'All Yes', value: 'all_yes' }],
            },
          ],
        })).forEach(part => socket.onmessage?.({
      data: JSON.stringify(part),
    }))

    expect(store.activeQuestions[chatId]).toHaveLength(2)
    expect(store.activeQuestions[chatId][0]).toMatchObject({
      question: 'How do you want to handle the booking form?',
      multiSelect: false,
    })
    expect(store.activeQuestions[chatId][0].options.map(o => o.label)).toEqual([
      'A. Link manually',
      'B. Leave as-is',
    ])
    expect(store.activeQuestions[chatId][1]).toMatchObject({
      question: 'Which guests first?',
      multiSelect: true,
    })
  })

  test('keeps a live AskUserQuestion picker when history reloads before the chat list refreshes', async () => {
    // The live picker used to set only `activeQuestions`. The question pause
    // ends the turn and reloads history, which rebuilt from the chat list's
    // pre-question snapshot (`pending_question: ''`), dismissed the picker and
    // marked it resolved, so the same question asked again stayed hidden too.
    const store = useProjectStore()
    const chatId = 'live-question-reload'
    store.chats = [{
      chat_id: chatId,
      project_id: 'p1',
      title: 'Live question',
      model: 'opus',
      provider: 'claude',
      mode: 'bypass',
      session_id: 's1',
      created_at: '',
      archived: false,
      pending_question: '',
    }]
    store.connectWs(chatId)
    const socket = fakeSockets[fakeSockets.length - 1]
    toolCall('AskUserQuestion', JSON.stringify({
          questions: [{ question: 'Pick a color', header: 'Color', options: [{ label: 'Red' }, { label: 'Blue' }] }],
        })).forEach(part => socket.onmessage?.({
      data: JSON.stringify(part),
    }))
    expect(store.activeQuestions[chatId]).toHaveLength(1)

    apiGet.mockResolvedValue([])
    await store.loadMessages(chatId)

    expect(store.activeQuestions[chatId]).toHaveLength(1)
    expect(store.activeQuestions[chatId][0].question).toBe('Pick a color')
  })

  test('a chat-list read that started before a live question does not erase it', async () => {
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })
    const store = useProjectStore()
    const chatId = 'live-question-stale-list'
    const row = {
      chat_id: chatId,
      project_id: 'p1',
      title: 'Live question',
      model: 'opus',
      provider: 'claude',
      mode: 'bypass',
      session_id: 's1',
      created_at: '',
      archived: false,
      pending_question: '',
    }
    store.chats = [{ ...row }]
    store.connectWs(chatId)
    const socket = fakeSockets[fakeSockets.length - 1]

    // The poll is in flight with the pre-question snapshot when the question lands.
    let releaseList: (rows: unknown[]) => void = () => {}
    apiGet.mockImplementation((path: string) => {
      if (path === '/api/chats?active_only=1') {
        return new Promise(resolve => { releaseList = resolve })
      }
      return Promise.resolve([])
    })
    const sync = store.syncLatest()
    toolCall('AskUserQuestion', JSON.stringify({
          questions: [{ question: 'Pick a color', header: 'Color', options: [{ label: 'Red' }, { label: 'Blue' }] }],
        }), undefined, { request_id: 'req-1', session_id: 's1' }).forEach(part => socket.onmessage?.({
      data: JSON.stringify(part),
    }))
    releaseList([{ ...row }])
    await sync

    const mirrored = JSON.parse(store.chats.find(c => c.chat_id === chatId)?.pending_question || '{}')
    expect(mirrored.request_id).toBe('req-1')
    expect(mirrored.session_id).toBe('s1')
    apiGet.mockResolvedValue([])
    await store.loadMessages(chatId)
    expect(store.activeQuestions[chatId]).toHaveLength(1)
  })

  test('surfaces an empty AskUserQuestion as a free-form fallback', () => {
    const store = useProjectStore()
    const chatId = 'empty-question-chat'
    store.chats = [{
      chat_id: chatId,
      project_id: 'p1',
      title: 'Empty question',
      model: 'gpt-test',
       provider: 'opencode',
      mode: 'auto',
      session_id: 'thread-1',
      created_at: '',
      archived: false,
    }]
    store.connectWs(chatId)
    const socket = fakeSockets[fakeSockets.length - 1]
    toolCall('AskUserQuestion', JSON.stringify({ questions: [] }), undefined, { request_id: 'question-empty-1' }).forEach(part => socket.onmessage?.({
      data: JSON.stringify(part),
    }))

    expect(store.activeQuestions[chatId]).toHaveLength(1)
    expect(store.activeQuestions[chatId][0]).toMatchObject({
      id: '__freeform__',
      allowOther: true,
       requestId: 'question-empty-1',
    })
    expect(store.activeQuestions[chatId][0].question).toContain('needs your input')
  })

  test('surfaces approval requests and preserves quota metadata', () => {
    const store = useProjectStore()
    const chatId = 'provider-gates'
    store.chats = [{
      chat_id: chatId,
      project_id: 'p1',
      title: 'Provider',
      model: 'gpt-test',
      provider: 'opencode',
      mode: 'normal',
      session_id: 'thread-1',
      created_at: '',
      archived: false,
    }]
    store.connectWs(chatId)
    const socket = fakeSockets[0]
    socket.onmessage?.({ data: JSON.stringify({ type: 'CUSTOM', name: 'ciao.permission_request', value: { request_id: 'approval-1', tool_name: 'Bash', tool_input: 'touch safe.txt', message: 'Approve?' } }) })

    expect(store.pendingPermissions[chatId][0].request_id).toBe('approval-1')
    store.respondPermission(chatId, 'approval-1', true)
    expect(socket.send).toHaveBeenCalledWith(JSON.stringify({
      type: 'permission_response',
      request_id: 'approval-1',
      approved: true,
      reason: '',
    }))

    socket.onmessage?.({ data: JSON.stringify({ type: 'RUN_FINISHED', threadId: 'chat', runId: 'run', result: { text: 'done', is_error: false, effective_model: 'gpt-test', usage: { input_tokens: '10' }, quota: { planType: 'plus', utilization: '0.2' }, session_id: 'thread-1' } }) })
    expect(store.messages[chatId].at(-1)?.quota).toEqual({
      planType: 'plus',
      utilization: '0.2',
    })
  })

  test('the Stop ack after a result does not restart the spinner', () => {
    const store = useProjectStore()
    const chatId = 'stop-ack-after-result'
    store.chats = [{
      chat_id: chatId,
      project_id: 'p1',
      title: 'Stopped',
      model: 'gpt-test',
      provider: 'opencode',
      mode: 'normal',
      session_id: 'session-1',
      created_at: '',
      archived: false,
    }]
    store.activeChatId = chatId
    store.connectWs(chatId)
    const socket = fakeSockets[0]
    toolCall('shell', 'ls', 'tool-1').forEach(part => socket.onmessage?.({ data: JSON.stringify(part) }))
    expect(store.isStreaming).toBe(true)

    // A turn stopped before any text: the result is empty, and the server
    // acknowledges the Stop request only after it.
    socket.onmessage?.({ data: JSON.stringify({ type: 'RUN_FINISHED', threadId: 'chat', runId: 'run', result: { text: '', is_error: false, session_id: 'session-1' } }) })
    socket.onmessage?.({ data: JSON.stringify({ type: 'CUSTOM', name: 'ciao.status', value: { message: 'stopped' } }) })

    expect(store.isStreaming).toBe(false)
  })

  test('keeps a native permission card across a terminal stream frame', () => {
    const store = useProjectStore()
    const chatId = 'permission-survives-result'
    store.chats = [{
      chat_id: chatId,
      project_id: 'p1',
      title: 'Approval',
      model: 'gpt-test',
      provider: 'opencode',
      mode: 'auto',
      session_id: 'session-1',
      created_at: '',
      archived: false,
      pending_permission: JSON.stringify({
        request_id: 'permission-live',
        session_id: 'session-1',
        shell_command: true,
      }),
    }]
    store.connectWs(chatId)
    const socket = fakeSockets[0]
    socket.onmessage?.({ data: JSON.stringify({ type: 'CUSTOM', name: 'ciao.permission_request', value: { request_id: 'permission-live', session_id: 'session-1', tool_name: 'Shell', tool_input: 'printf "{\\"x\\":1}"\n' + '# ' + 'x'.repeat(300) + ' unique-tail', shell_command: true, message: 'Shell command needs approval' } }) })
    socket.onmessage?.({ data: JSON.stringify({ type: 'RUN_FINISHED', threadId: 'chat', runId: 'run', result: { text: '', is_error: false, effective_model: 'gpt-test', usage: {}, session_id: 'session-1' } }) })

    expect(store.pendingPermissions[chatId]?.[0]?.request_id).toBe('permission-live')
    expect(store.pendingPermissions[chatId]?.[0]).toMatchObject({
      shell_command: true,
      tool_input: 'printf "{\\"x\\":1}"\n' + '# ' + 'x'.repeat(300) + ' unique-tail',
    })
  })

  test('queues a permission verdict while the socket is down and flushes it on reconnect', () => {
    const store = useProjectStore()
    const chatId = 'queued-permission'
    store.chats = [{
      chat_id: chatId,
      project_id: 'p1',
      title: 'Queued approval',
      model: 'gpt-test',
      provider: 'opencode',
      mode: 'auto',
      session_id: 'session-1',
      created_at: '',
      archived: false,
      pending_permission: JSON.stringify({
        request_id: 'permission-1',
        session_id: 'session-1',
      }),
    }]
    store.pendingPermissions[chatId] = [{
      request_id: 'permission-1',
      session_id: 'session-1',
      tool_name: 'shell',
      tool_input: 'echo ok',
      message: 'Approve?',
      received_at: Date.now(),
    }]

    expect(store.respondPermission(chatId, 'permission-1', false, 'User denied')).toBe(false)
    expect(store.permissionSubmissions[chatId]?.queued).toBe(true)
    expect(store.pendingPermissions[chatId]).toHaveLength(1)

    store.connectWs(chatId)
    const sent = fakeSockets[0].send.mock.calls.map(([raw]) => JSON.parse(String(raw)))
    expect(sent).toContainEqual({
      type: 'permission_response',
      request_id: 'permission-1',
      session_id: 'session-1',
      approved: false,
      reason: 'User denied',
    })
    expect(store.permissionSubmissions[chatId]?.queued).toBe(false)

    fakeSockets[0].onmessage?.({ data: JSON.stringify({ type: 'CUSTOM', name: 'ciao.permission_response_result', value: { request_id: 'permission-1', session_id: 'session-1', ok: true } }) })
    expect(store.pendingPermissions[chatId]).toBeUndefined()
  })

  test('reconciles settled native cards from the authoritative chat snapshot', async () => {
    const store = useProjectStore()
    const chatId = 'snapshot-reconcile'
    store.chats = [{
      chat_id: chatId,
      project_id: 'p1',
      title: 'Snapshot',
      model: 'gpt-test',
      provider: 'opencode',
      mode: 'auto',
      session_id: 'session-1',
      created_at: '',
      archived: false,
      pending_permission: JSON.stringify({
        request_id: 'permission-snapshot',
        session_id: 'session-1',
      }),
      pending_question: JSON.stringify({
        request_id: 'form-snapshot',
        session_id: 'session-1',
        questions: [{ id: 'choice', question: 'Continue?' }],
      }),
    }]
    store.pendingPermissions[chatId] = [{
      request_id: 'permission-snapshot',
      session_id: 'session-1',
      tool_name: 'shell',
      tool_input: 'echo ok',
      message: 'Approve?',
      received_at: Date.now(),
    }]
    store.activeQuestions[chatId] = [{
      id: 'choice',
      question: 'Continue?',
      header: '',
      multiSelect: false,
      allowOther: true,
      isSecret: false,
      requestId: 'form-snapshot',
      sessionId: 'session-1',
      options: [],
    }]
    apiGet.mockResolvedValue([])

    await store.loadMessages(chatId)
    expect(store.pendingPermissions[chatId]).toHaveLength(1)
    expect(store.activeQuestions[chatId]).toHaveLength(1)

    store.chats[0].pending_permission = ''
    store.chats[0].pending_question = ''
    await store.loadMessages(chatId)
    expect(store.pendingPermissions[chatId]).toBeUndefined()
    expect(store.activeQuestions[chatId]).toBeUndefined()
  })

  test('keeps answers and queued delivery state when the broker replays the same form', () => {
    const store = useProjectStore()
    const chatId = 'replayed-form'
    store.chats = [{
      chat_id: chatId,
      project_id: 'p1',
      title: 'Replayed form',
      model: 'gpt-test',
      provider: 'opencode',
      mode: 'normal',
      session_id: 'session-1',
      created_at: '',
      archived: false,
    }]
    store.connectWs(chatId)
    const socket = fakeSockets[0]
    const event = toolCall('AskUserQuestion', JSON.stringify({
        questions: [{ id: 'choice', question: 'Choose?', header: 'Choice' }],
      }), undefined, { request_id: 'form-1', session_id: 'session-1' })
    event.forEach(part => socket.onmessage?.({ data: JSON.stringify(part) }))
    const firstReference = store.activeQuestions[chatId]
    expect(store.respondQuestion(chatId, 'form-1', { choice: ['yes'] })).toBe(true)

    event.forEach(part => socket.onmessage?.({ data: JSON.stringify(part) }))

    expect(store.activeQuestions[chatId]).toBe(firstReference)
    expect(store.questionSubmissions[chatId]?.requestId).toBe('form-1')
    expect(store.questionSubmissions[chatId]?.pending).toBe(true)
  })

  test('a timed-out chat answer blocks Home and replays the original exactly once', () => {
    vi.useFakeTimers()
    try {
      const store = useProjectStore()
      const id = 'mixed-answer'
      store.connectWs(id)
      const socket = fakeSockets[0]
      toolCall('AskUserQuestion', JSON.stringify({ questions: [{ id: 'choice', question: 'Choose?' }] }),
        undefined, { request_id: 'form', session_id: 'session' })
        .forEach(part => socket.onmessage?.({ data: JSON.stringify(part) }))
      store.streaming[id] = true
      const eligibility: boolean[] = []
      const stop = watch(() => store.canAnswerHere(id), value => eligibility.push(value), { immediate: true, flush: 'sync' })
      expect(store.respondQuestion(id, 'form', { choice: ['original'] }, 'reply', 'session')).toBe(true)
      vi.advanceTimersByTime(15_001)
      expect(store.questionSubmissions[id]).toMatchObject({ queued: true, pending: false })
      const attempts = socket.send.mock.calls.length
      socket.send.mockImplementationOnce(() => { throw new Error('must not reach the socket') })
      expect(store.respondQuestion(id, 'form', { choice: ['replacement'] }, 'reply', 'session', 'home')).toBe(false)
      expect(socket.send).toHaveBeenCalledTimes(attempts)
      expect(eligibility).toEqual([true, false])
      const original = store.questionSubmissions[id]
      expect(original).toMatchObject({ queued: true, answers: { choice: ['original'] } })
      // The queue outlives transient card state. A reused id in another
      // session must remain independent, even while the old frame is held.
      delete store.questionSubmissions[id]
      store.activeQuestions[id][0].sessionId = 'different'
      expect(store.canAnswerHere(id)).toBe(true)
      store.activeQuestions[id][0].sessionId = 'session'
      expect(store.canAnswerHere(id)).toBe(false)
      store.questionSubmissions[id] = original
      stop()
      socket.close()
      store.connectWs(id)
      const replay = fakeSockets[1]
      replay.onmessage?.({ data: JSON.stringify({ type: 'CUSTOM', name: 'ciao.question_response_result',
        value: { request_id: 'form', session_id: 'session', ok: true } }) })
      replay.close()
      store.connectWs(id)
      const frames = fakeSockets.slice(1).flatMap(ws => ws.send.mock.calls.map(([raw]) => JSON.parse(raw)))
      expect(frames.filter(frame => frame.type === 'question_response')).toEqual([{
        type: 'question_response', request_id: 'form', session_id: 'session', action: 'reply', answers: { choice: ['original'] },
      }])
    } finally { vi.useRealTimers() }
  })

  test.each(['throw', 'disconnect', 'timeout', 'intentional'] as const)('Home never replays an answer after %s', failure => {
    vi.useFakeTimers()
    try {
      const store = useProjectStore()
      const id = 'home-form'
      store.connectWs(id)
      const socket = fakeSockets[0]
      toolCall('AskUserQuestion', JSON.stringify({ questions: [{ id: 'choice', question: 'Choose?' }] }),
        undefined, { request_id: 'form-1', session_id: 'session-1' })
        .forEach(part => socket.onmessage?.({ data: JSON.stringify(part) }))
      if (failure === 'throw') socket.send.mockImplementationOnce(() => { throw new Error('closed') })
      expect(store.respondQuestion(id, 'form-1', { choice: ['yes'] }, 'reply', 'session-1', 'home')).toBe(failure !== 'throw')
      if (failure === 'timeout') vi.advanceTimersByTime(15_001)
      if (failure === 'intentional') store.disconnectWs(id)
      else socket.close()
      expect(store.questionSubmissions[id]).toMatchObject({ pending: false, queued: false, error: expect.stringContaining('not confirmed') })
      store.connectWs(id)
      vi.advanceTimersByTime(15_001)
      fakeSockets[1].close()
      store.connectWs(id)
      for (const next of fakeSockets.slice(1)) {
        expect(next.send.mock.calls.map(([raw]) => JSON.parse(raw).type)).not.toContain('question_response')
      }
    } finally { vi.useRealTimers() }
  })

  test('Home observes delayed native handshakes and checks readiness again on submit', () => {
    let open: (() => void) | null = null
    class DelayedSocket extends FakeWebSocket {
      override readyState = FakeWebSocket.CONNECTING
      override set onopen(fn: (() => void) | null) {
        open = () => { this.readyState = FakeWebSocket.OPEN; fn?.() }
      }
    }
    vi.stubGlobal('WebSocket', DelayedSocket)
    const store = useProjectStore()
    const states: boolean[] = []
    const stop = watch(() => store.canAnswerHere('home'), value => states.push(value), { flush: 'sync' })
    for (let i = 0; i < 2; i++) {
      store.connectWs('home')
      expect(store.canAnswerHere('home')).toBe(false)
      open!()
      const socket = fakeSockets[i]
      toolCall('AskUserQuestion', JSON.stringify({ questions: [{ id: 'x', question: 'Choose?' }] }),
        undefined, { request_id: 'form' }).forEach(part => socket.onmessage?.({ data: JSON.stringify(part) }))
      socket.readyState = FakeWebSocket.CLOSING
      expect(store.respondQuestion('home', 'form', { x: ['yes'] }, 'reply', '', 'home')).toBe(false)
      expect(store.questionSubmissions.home).toBeUndefined()
      socket.close()
    }
    stop()
    expect(states).toEqual([true, false, true, false])
  })

  test('does not send a second native question response while acknowledgement is pending', () => {
    const store = useProjectStore()
    const chatId = 'duplicate-question-response'
    store.chats = [{
      chat_id: chatId, project_id: 'p1', title: 'Question response', model: 'gpt-test',
      provider: 'opencode', mode: 'normal', session_id: 'session-1', created_at: '', archived: false,
    }]
    store.connectWs(chatId)
    const socket = fakeSockets[0]
    toolCall('AskUserQuestion', JSON.stringify({ questions: [{ id: 'choice', question: 'Choose?' }] }), undefined, { request_id: 'form-1', session_id: 'session-1' }).forEach(part => socket.onmessage?.({ data: JSON.stringify(part) }))

    expect(store.respondQuestion(chatId, 'form-1', { choice: ['yes'] }, 'reply', 'session-1')).toBe(true)
    expect(store.respondQuestion(chatId, 'form-1', { choice: ['yes'] }, 'reply', 'session-1')).toBe(true)

    expect(store.questionSubmissions[chatId]?.pending).toBe(true)
    expect(store.activeQuestions[chatId]).toHaveLength(1)
    expect(socket.send.mock.calls.map(([raw]) => JSON.parse(raw)).filter((frame: { type?: string }) => frame.type === 'question_response')).toEqual([{
      type: 'question_response', request_id: 'form-1', session_id: 'session-1', action: 'reply', answers: { choice: ['yes'] },
    }])

    socket.onmessage?.({ data: JSON.stringify({ type: 'CUSTOM', name: 'ciao.question_response_result', value: { request_id: 'form-1', session_id: 'session-1', ok: true } }) })
    expect(store.activeQuestions[chatId]).toBeUndefined()
    expect(store.questionSubmissions[chatId]).toBeUndefined()
  })

  test('ignores stale success frames when a provider reuses a request id in a new session', () => {
    const store = useProjectStore()
    const chatId = 'reused-request-session'
    store.chats = [{
      chat_id: chatId,
      project_id: 'p1',
      title: 'Session scoped',
      model: 'gpt-test',
      provider: 'opencode',
      mode: 'normal',
      session_id: 'ses_new',
      created_at: '',
      archived: false,
    }]
    store.connectWs(chatId)
    const socket = fakeSockets[0]
    store.pendingPermissions[chatId] = [{
      request_id: 'reused',
      session_id: 'ses_new',
      tool_name: 'shell',
      tool_input: 'echo new',
      message: 'Approve new?',
      received_at: Date.now(),
    }]
    store.permissionSubmissions[chatId] = {
      requestId: 'reused',
      sessionId: 'ses_new',
      approved: true,
      reason: '',
      pending: true,
      queued: false,
      error: '',
      retryable: true,
    }
    store.activeQuestions[chatId] = [{
      id: 'choice',
      question: 'Continue?',
      header: 'Choice',
      multiSelect: false,
      allowOther: true,
      isSecret: false,
      requestId: 'reused',
      sessionId: 'ses_new',
      options: [],
      type: 'string',
      required: true,
    }]
    store.questionSubmissions[chatId] = {
      requestId: 'reused',
      sessionId: 'ses_new',
      action: 'reply',
      answers: { choice: ['yes'] },
      pending: true,
      queued: false,
      error: '',
      retryable: true,
    }

    socket.onmessage?.({ data: JSON.stringify({ type: 'CUSTOM', name: 'ciao.permission_response_result', value: { request_id: 'reused', session_id: 'ses_old', ok: true } }) })
    socket.onmessage?.({ data: JSON.stringify({ type: 'CUSTOM', name: 'ciao.question_response_result', value: { request_id: 'reused', session_id: 'ses_old', ok: true } }) })

    expect(store.pendingPermissions[chatId]?.[0]?.session_id).toBe('ses_new')
    expect(store.activeQuestions[chatId]?.[0]?.sessionId).toBe('ses_new')
  })

  test('accepts the same request id again after the provider changes session', () => {
    const store = useProjectStore()
    const chatId = 'new-session-same-request'
    store.chats = [{
      chat_id: chatId,
      project_id: 'p1',
      title: 'New session form',
      model: 'gpt-test',
      provider: 'opencode',
      mode: 'normal',
      session_id: 'ses_new',
      created_at: '',
      archived: false,
    }]
    store.connectWs(chatId)
    const socket = fakeSockets[0]
    const event = (sessionId: string) => (toolCall('AskUserQuestion', JSON.stringify({
        questions: [{ id: 'choice', question: 'Continue?' }],
      }), undefined, { request_id: 'reused', session_id: sessionId }))

    event('ses_old').forEach(part => socket.onmessage?.({ data: JSON.stringify(part) }))
    store.questionSubmissions[chatId] = {
      requestId: 'reused',
      sessionId: 'ses_old',
      action: 'reply',
      answers: {},
      pending: true,
      queued: false,
      error: '',
      retryable: true,
    }
    socket.onmessage?.({ data: JSON.stringify({ type: 'CUSTOM', name: 'ciao.question_response_result', value: { request_id: 'reused', session_id: 'ses_old', ok: true } }) })
    event('ses_new').forEach(part => socket.onmessage?.({ data: JSON.stringify(part) }))

    expect(store.activeQuestions[chatId]?.[0]?.sessionId).toBe('ses_new')
  })

  test('queues a native form response while the socket is down and flushes it on reconnect', () => {
    const store = useProjectStore()
    const chatId = 'queued-form'
    store.chats = [{
      chat_id: chatId,
      project_id: 'p1',
      title: 'Queued form',
      model: 'gpt-test',
      provider: 'opencode',
      mode: 'normal',
      session_id: 'thread-1',
      created_at: '',
      archived: false,
    }]
    store.activeQuestions[chatId] = [{
      id: 'choice',
      question: 'Choose?',
      header: 'Choice',
      multiSelect: false,
      allowOther: true,
      isSecret: false,
      requestId: 'form-1',
      type: 'string',
      required: true,
      options: [],
    }]

    expect(store.respondQuestion(chatId, 'form-1', { choice: ['yes'] }, 'reply')).toBe(false)
    expect(store.questionSubmissions[chatId]?.queued).toBe(true)
    expect(store.activeQuestions[chatId]).toHaveLength(1)

    store.connectWs(chatId)
    const socket = fakeSockets[0]
    expect(socket.send).toHaveBeenCalledWith(JSON.stringify({
      type: 'question_response',
      request_id: 'form-1',
      action: 'reply',
      answers: { choice: ['yes'] },
    }))
    expect(store.questionSubmissions[chatId]?.queued).toBe(false)

    socket.onmessage?.({ data: JSON.stringify({ type: 'CUSTOM', name: 'ciao.question_response_result', value: { request_id: 'form-1', ok: true } }) })
    expect(store.activeQuestions[chatId]).toBeUndefined()
    expect(store.questionSubmissions[chatId]).toBeUndefined()
  })
})

describe('dead native forms', () => {
  const chatId = 'dead-form'

  function setup(extra: Record<string, unknown> = {}) {
    const store = useProjectStore()
    store.chats = [{
      chat_id: chatId,
      project_id: 'p1',
      title: 'Dead form',
      model: 'gpt-test',
      provider: 'opencode',
      mode: 'normal',
      session_id: 'thread-1',
      created_at: '',
      archived: false,
    }]
    store.activeQuestions[chatId] = [{
      id: 'choice',
      question: 'Choose?',
      header: 'Choice',
      multiSelect: false,
      allowOther: true,
      isSecret: false,
      requestId: 'form-1',
      type: 'string',
      required: true,
      options: [],
      ...extra,
    }]
    store.connectWs(chatId)
    return { store, socket: fakeSockets[0] }
  }

  const sentMessages = (socket: FakeWebSocket) => socket.send.mock.calls
    .map(([raw]) => JSON.parse(raw as string))
    .filter(frame => frame.runId).map(sentRun)

  test('blocks a send while a live native form is open and toasts once', () => {
    const { store, socket } = setup()
    expect(store.sendMessage(chatId, 'hello')).toBe(false)
    expect(store.sendMessage(chatId, 'hello again')).toBe(false)
    const toasts = store.toasts.filter(t => t.title === 'Answer the open question first')
    expect(toasts).toHaveLength(1)
    expect(toasts[0].variant).toBeUndefined()
    expect(toasts[0].actionLabel).toBe('Show question')
    expect(sentMessages(socket)).toHaveLength(0)
  })

  test('sends through a stale native form and clears the card', () => {
    const { store, socket } = setup({ stale: true })
    store.chats[0].pending_question = '{"request_id":"form-1","stale":true,"questions":[]}'
    expect(store.sendMessage(chatId, 'hello')).toBe(true)
    expect(sentMessages(socket)).toHaveLength(1)
    expect(store.activeQuestions[chatId]).toBeUndefined()
    expect(store.chats[0].pending_question).toBe('')
  })

  const retryable = {
    requestId: 'form-1',
    sessionId: '',
    action: 'reply' as const,
    answers: {},
    pending: false,
    queued: false,
    error: 'OpenCode form provider is unavailable; retry when it reconnects',
    retryable: true,
  }

  test('sends through after a retryable failure while idle', () => {
    const { store, socket } = setup()
    store.questionSubmissions[chatId] = { ...retryable }
    expect(store.sendMessage(chatId, 'hello')).toBe(true)
    expect(sentMessages(socket)).toHaveLength(1)
  })

  test('still blocks after a retryable failure while the chat is streaming', () => {
    const { store } = setup()
    store.questionSubmissions[chatId] = { ...retryable }
    store.streaming[chatId] = true
    expect(store.sendMessage(chatId, 'hello')).toBe(false)
  })

  test('answer delivered as a message closes the card and shows the spinner', () => {
    const { store, socket } = setup()
    store.respondQuestion(chatId, 'form-1', { choice: ['yes'] }, 'reply')
    socket.onmessage?.({ data: JSON.stringify({ type: 'CUSTOM', name: 'ciao.question_response_result', value: { request_id: 'form-1', ok: true, state: 'answered', delivered_as_message: true } }) })
    expect(store.activeQuestions[chatId]).toBeUndefined()
    expect(store.streaming[chatId]).toBe(true)
  })

  test('cancel acknowledged by the engine clears the card', () => {
    const { store, socket } = setup()
    store.respondQuestion(chatId, 'form-1', {}, 'cancel')
    socket.onmessage?.({ data: JSON.stringify({ type: 'CUSTOM', name: 'ciao.question_response_result', value: { request_id: 'form-1', ok: true, state: 'cancelled' } }) })
    expect(store.activeQuestions[chatId]).toBeUndefined()
  })

  test('rebuild marks an already-open card stale without replacing it', async () => {
    const { store } = setup({ sessionId: 'thread-1' })
    const card = store.activeQuestions[chatId]
    store.chats[0].pending_question = JSON.stringify({
      request_id: 'form-1',
      stale: true,
      questions: [{ id: 'choice', question: 'Choose?', header: 'Choice' }],
    })
    apiGet.mockResolvedValue([])
    await store.loadMessages(chatId)
    expect(store.activeQuestions[chatId]).toBe(card)
    expect(store.activeQuestions[chatId][0].stale).toBe(true)
  })

  function expiredPermission(approved: boolean) {
    const store = useProjectStore()
    store.chats = [{
      chat_id: chatId,
      project_id: 'p1',
      title: 'Dead permission',
      model: 'gpt-test',
      provider: 'opencode',
      mode: 'normal',
      session_id: 'session-1',
      created_at: '',
      archived: false,
      pending_permission: JSON.stringify({
        request_id: 'permission-1',
        session_id: 'session-1',
      }),
    }]
    store.pendingPermissions[chatId] = [{
      request_id: 'permission-1',
      session_id: 'session-1',
      tool_name: 'shell',
      tool_input: 'echo ok',
      message: 'Approve?',
      received_at: Date.now(),
    }]
    store.respondPermission(chatId, 'permission-1', approved, '')
    store.connectWs(chatId)
    fakeSockets[0].onmessage?.({ data: JSON.stringify({ type: 'CUSTOM', name: 'ciao.permission_response_result', value: { request_id: 'permission-1', session_id: 'session-1', ok: true, expired: true } }) })
    return store
  }

  test('an approval for an expired permission clears the card and says the tool did not run', () => {
    const store = expiredPermission(true)
    expect(store.pendingPermissions[chatId]).toBeUndefined()
    const toasts = store.toasts.filter(t => t.title === 'Approval not applied')
    expect(toasts).toHaveLength(1)
  })

  test('a deny for an expired permission clears the card without a toast', () => {
    const store = expiredPermission(false)
    expect(store.pendingPermissions[chatId]).toBeUndefined()
    expect(store.toasts.filter(t => t.title === 'Approval not applied')).toHaveLength(0)
  })
})

describe('image-capability questions', () => {
  test('parses a model_capability_question event into the active list', () => {
    const store = useProjectStore()
    const chatId = 'cap-chat'
    store.chats = [{
      chat_id: chatId,
      project_id: 'p1',
      title: 'Cap',
      model: 'deepseek-v4-flash:cloud',
      provider: 'claude',
      mode: 'auto',
      session_id: '',
      created_at: '',
      archived: false,
    }]
    store.connectWs(chatId)
    const socket = fakeSockets[0]
    socket.onmessage?.({ data: JSON.stringify({ type: 'CUSTOM', name: 'ciao.model_capability_question', value: { request_id: 'cap-abc', missing: 'image_input', current_model: 'deepseek-v4-flash:cloud', candidates: [
        { id: 'deepseek-v4-flash:cloud', label: 'deepseek-v4-flash:cloud', disabled: true },
        { id: 'minimax-m3:cloud', label: 'minimax-m3:cloud', supports_vision: true },
      ], timeout_s: 30 } }) })

    const q = store.activeCapabilityQuestions[chatId]?.[0]
    expect(q).toMatchObject({
      request_id: 'cap-abc',
      missing: 'image_input',
      current_model: 'deepseek-v4-flash:cloud',
      timeout_s: 30,
    })
    expect(q?.candidates[0]).toMatchObject({ id: 'deepseek-v4-flash:cloud', disabled: true })
    expect(q?.candidates[1]).toMatchObject({ id: 'minimax-m3:cloud', supports_vision: true })
    expect(typeof q?.opened_at).toBe('number')
  })

  test('dedupes a replayed question by request_id', () => {
    const store = useProjectStore()
    const chatId = 'cap-chat'
    store.chats = [{
      chat_id: chatId,
      project_id: 'p1',
      title: 'Cap',
      model: 'deepseek-v4-flash:cloud',
      provider: 'claude',
      mode: 'auto',
      session_id: '',
      created_at: '',
      archived: false,
    }]
    store.connectWs(chatId)
    const socket = fakeSockets[0]
    const payload = JSON.stringify({ type: 'CUSTOM', name: 'ciao.model_capability_question', value: { request_id: 'cap-abc', missing: 'image_input', current_model: 'deepseek-v4-flash:cloud', candidates: [], timeout_s: 30 } })
    socket.onmessage?.({ data: payload })
    socket.onmessage?.({ data: payload })
    expect(store.activeCapabilityQuestions[chatId]).toHaveLength(1)
  })

  test('respondCapability sends capability_response and pops the card', () => {
    const store = useProjectStore()
    const chatId = 'cap-chat'
    store.chats = [{
      chat_id: chatId,
      project_id: 'p1',
      title: 'Cap',
      model: 'deepseek-v4-flash:cloud',
      provider: 'claude',
      mode: 'auto',
      session_id: '',
      created_at: '',
      archived: false,
    }]
    store.connectWs(chatId)
    const socket = fakeSockets[0]
    socket.onmessage?.({ data: JSON.stringify({ type: 'CUSTOM', name: 'ciao.model_capability_question', value: { request_id: 'cap-abc', missing: 'image_input', current_model: 'deepseek-v4-flash:cloud', candidates: [{ id: 'minimax-m3:cloud', label: 'minimax-m3:cloud', supports_vision: true }], timeout_s: 30 } }) })
    expect(store.activeCapabilityQuestions[chatId]).toHaveLength(1)

    store.respondCapability(chatId, 'cap-abc', 'switch', 'minimax-m3:cloud')

    expect(store.activeCapabilityQuestions[chatId]).toBeUndefined()
    expect(socket.send).toHaveBeenCalledWith(JSON.stringify({
      type: 'capability_response',
      request_id: 'cap-abc',
      action: 'switch',
      model_id: 'minimax-m3:cloud',
    }))
  })

  test('sendMessage clears any open capability question for the chat', () => {
    const store = useProjectStore()
    const chatId = 'cap-chat'
    store.chats = [{
      chat_id: chatId,
      project_id: 'p1',
      title: 'Cap',
      model: 'deepseek-v4-flash:cloud',
      provider: 'claude',
      mode: 'auto',
      session_id: '',
      created_at: '',
      archived: false,
    }]
    store.connectWs(chatId)
    const socket = fakeSockets[0]
    socket.onmessage?.({ data: JSON.stringify({ type: 'CUSTOM', name: 'ciao.model_capability_question', value: { request_id: 'cap-abc', missing: 'image_input', current_model: 'deepseek-v4-flash:cloud', candidates: [], timeout_s: 30 } }) })
    expect(store.activeCapabilityQuestions[chatId]).toHaveLength(1)

    store.sendMessage(chatId, 'hello')

    expect(store.activeCapabilityQuestions[chatId]).toBeUndefined()
  })
})

describe('latest status sync', () => {
  test('hydrates settled active chat history and clears stale streaming state', async () => {
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })
    const store = useProjectStore()
    const chatId = 'c-sync'
    store.chats = [
      { chat_id: chatId, project_id: 'p1', title: 'Old title', model: '', provider: 'claude', mode: '', session_id: '', created_at: '', archived: false },
    ]
    store.activeChatId = chatId
    store.messages[chatId] = [
      { role: 'user', content: 'status?', timestamp: '', turn_index: 0 },
    ]
    store.streaming[chatId] = true
    store.streamingText[chatId] = 'partial'

    apiGet.mockImplementation((path: string) => {
      if (path === '/api/chats?active_only=1') {
        return Promise.resolve([
          { chat_id: chatId, project_id: 'p1', title: 'Fresh title', model: '', provider: 'claude', mode: '', session_id: '', created_at: '', archived: false, last_activity_at: '2026-07-06T10:00:00Z' },
        ])
      }
      // Prefix match: loadMessages now requests the paginated envelope
      // (?limit=50), so exact equality silently misses and falls through.
      if (path.startsWith(`/api/chats/${chatId}/messages`)) {
        return Promise.resolve(snapshot([
          { role: 'user', content: 'status?', sent_at: '2026-07-06T09:59:00Z', turn_index: 0 },
          { role: 'assistant', content: 'done', sent_at: '2026-07-06T10:00:00Z' },
        ]))
      }
      return Promise.resolve([])
    })

    await store.syncLatest()

    expect(store.chats.find(c => c.chat_id === chatId)?.title).toBe('Fresh title')
    expect(store.messages[chatId].at(-1)?.content).toBe('done')
    expect(store.streaming[chatId]).toBe(false)
    expect(store.streamingText[chatId]).toBe('')
  })

  test('keeps Working live when /messages hydrates mid-turn progress text', async () => {
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })
    const store = useProjectStore()
    const chatId = 'c-midturn'
    store.chats = [
      { chat_id: chatId, project_id: 'p1', title: 'Mid turn', model: '', provider: 'claude', mode: '', session_id: '', created_at: '', archived: false },
    ]
    store.activeChatId = chatId
    store.messages[chatId] = [
      { role: 'user', content: 'yes make it more robust', timestamp: '', turn_index: 0 },
    ]
    store.streaming[chatId] = true
    store.streamingText[chatId] = 'I\'m in the ciao repo'
    // Server still running this turn — events WS truth.
    store.projectStreaming[chatId] = true

    apiGet.mockImplementation((path: string) => {
      if (path === '/api/chats?active_only=1') {
        return Promise.resolve([
          { chat_id: chatId, project_id: 'p1', title: 'Mid turn', model: '', provider: 'claude', mode: '', session_id: '', created_at: '', archived: false },
        ])
      }
      if (path.startsWith(`/api/chats/${chatId}/messages`)) {
        // Claude session files already contain progress notes mid-turn.
        return Promise.resolve(snapshot([
          { role: 'user', content: 'yes make it more robust', sent_at: '2026-07-18T08:00:00Z', turn_index: 0 },
          { role: 'assistant', content: 'Interesting — mismatch found.' },
          { role: 'assistant', content: 'I\'m in the ciao repo, not ciaobot. Let me cd:' },
        ]))
      }
      return Promise.resolve([])
    })

    await store.syncLatest()

    expect(store.streaming[chatId]).toBe(true)
    expect(store.projectStreaming[chatId]).toBe(true)
    expect(store.isStreaming).toBe(true)
    expect(store.streamingText[chatId]).toBe('I\'m in the ciao repo')
  })

  test('active-only syncLatest preserves locally-held archived chats', async () => {
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })
    const store = useProjectStore()
    const activeId = 'c-act'
    const archivedId = 'c-arch'
    store.chats = [
      { chat_id: activeId, project_id: 'p1', title: 'Old', model: '', provider: 'claude', mode: '', session_id: '', created_at: '', archived: false },
      { chat_id: archivedId, project_id: 'p1', title: 'Done', model: '', provider: 'claude', mode: '', session_id: '', created_at: '', archived: true },
    ]
    store.activeChatId = activeId

    // The server's active-only poll omits archived chats entirely.
    apiGet.mockImplementation((path: string) => {
      if (path === '/api/chats?active_only=1') {
        return Promise.resolve([
          { chat_id: activeId, project_id: 'p1', title: 'Fresh', model: '', provider: 'claude', mode: '', session_id: '', created_at: '', archived: false },
        ])
      }
      return Promise.resolve([])
    })
    await store.syncLatest()

    // Active row refreshed; archived row survived the active-only poll.
    expect(store.chats.find(c => c.chat_id === activeId)?.title).toBe('Fresh')
    expect(store.chats.some(c => c.chat_id === archivedId && c.archived)).toBe(true)
  })
})

describe('store disposal', () => {
  test('a disposed store stops its liveness watchdog and window listeners', async () => {
    // The watcher-owned polls were only half the leak. `checkWsLiveness` and the
    // focus/blur/visibility listeners are registered at setup time, so every
    // store a test builds kept a real-clock 2s timer and a live focus handler
    // for the rest of the run — and `checkWsLiveness` can reach `apiGet` and
    // push a FakeWebSocket onto the module-level array later tests read.
    // Hidden, so the assertion is this store's socket and focus frame: a visible
    // page would also poll from stores earlier tests stranded on an untracked pinia.
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] })
    try {
      const store = useProjectStore()
      apiGet.mockImplementation(() => Promise.resolve([]))
      const chatId = 'c-dispose-live'
      store.activeChatId = chatId
      // A frame time of 0 is "never", so open the sockets after the clock moves.
      await vi.advanceTimersByTimeAsync(1)
      store.connectWs(chatId)
      store.connectEventsWs()
      const chatSock = fakeSockets.find(s => s.url.includes('/ws/chat/'))!
      const events = fakeSockets.find(s => s.url.includes('/ws/events'))!

      store.$dispose()
      const socketsBefore = fakeSockets.length
      const sendsBefore = chatSock.send.mock.calls.length
      apiGet.mockClear()

      // Nothing the disposed store registered may still fire. A leftover
      // watchdog would see the events socket go stale and close it; a leftover
      // focus listener would send another focus frame.
      await vi.advanceTimersByTimeAsync(30_000)
      window.dispatchEvent(new Event('focus'))
      window.dispatchEvent(new Event('blur'))
      document.dispatchEvent(new Event('visibilitychange'))
      await vi.advanceTimersByTimeAsync(0)

      expect(apiGet.mock.calls).toEqual([])
      expect(fakeSockets.length).toBe(socketsBefore)
      expect(events.readyState).toBe(FakeWebSocket.OPEN)
      expect(chatSock.send.mock.calls.length).toBe(sendsBefore)
    } finally {
      vi.useRealTimers()
    }
  })

  test('a store left on a superseded pinia is disposed too', async () => {
    // A test that swaps the pinia mid-run strands its first store on an
    // instance `getActivePinia()` can no longer reach. Disposing only the
    // survivor left that one holding its watchdog and listeners, which is the
    // leak this file's cleanup exists to prevent — so the cleanup tracks every
    // pinia it created rather than the current one.
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] })
    try {
      const stranded = useProjectStore()
      stranded.activeChatId = 'c1'
      stranded.streaming = { c1: true }
      // A frame time of 0 is "never", so open the sockets after the clock moves.
      await vi.advanceTimersByTimeAsync(1)
      stranded.connectWs('c1')
      stranded.connectEventsWs()
      const chatSock = fakeSockets.find(s => s.url.includes('/ws/chat/'))!
      const events = fakeSockets.find(s => s.url.includes('/ws/events'))!
      await Promise.resolve()

      setActivePinia(createPinia())
      const current = useProjectStore()
      expect(current).not.toBe(stranded)

      // Both are reachable for disposal, which is what afterEach relies on.
      expect(piniasCreated.length).toBeGreaterThanOrEqual(2)
      for (const pinia of piniasCreated) {
        pinia._s.forEach((store) => store.$dispose())
      }

      const sendsBefore = chatSock.send.mock.calls.length
      apiGet.mockClear()
      await vi.advanceTimersByTimeAsync(30_000)
      window.dispatchEvent(new Event('focus'))
      document.dispatchEvent(new Event('visibilitychange'))
      await vi.advanceTimersByTimeAsync(0)
      expect(apiGet.mock.calls).toEqual([])
      expect(events.readyState).toBe(FakeWebSocket.OPEN)
      expect(chatSock.send.mock.calls.length).toBe(sendsBefore)
    } finally {
      vi.useRealTimers()
    }
  })

  test('a disposed store does not resume a settled-reply retry it already scheduled', async () => {
    // The open path re-fetches /messages on delays while it waits for a settled
    // reply. Those waits are timers the store owns; a disposed store must cancel
    // them rather than resume and call the API, or an earlier test's store keeps
    // calling it on the real clock during a later test.
    vi.useFakeTimers()
    try {
      const store = useProjectStore()
      const chatId = 'c-dispose-retry'
      const unsettled: ChatMessage = { role: 'user', content: 'Question', timestamp: '2026-08-27T00:00:00Z', turn_index: 0 }
      store.activeChatId = chatId
      store.messages[chatId] = [unsettled]
      apiGet.mockImplementation((path: string) => {
        if (!String(path).includes('/messages')) return Promise.resolve([])
        return Promise.resolve(snapshot([unsettled]))
      })

      void store.loadMessages(chatId, { waitForSettledReply: true })
      // The first fetch lands and the first retry wait is now pending.
      await vi.advanceTimersByTimeAsync(0)
      expect(apiGet.mock.calls.filter(c => String(c[0]).includes('/messages')).length).toBeGreaterThan(0)

      store.$dispose()
      apiGet.mockClear()
      await vi.advanceTimersByTimeAsync(30_000)
      expect(apiGet.mock.calls).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('projectChats order', () => {
  function chat(chatId: string, createdAt: string, lastActivityAt?: string): ChatInfo {
    return {
      chat_id: chatId,
      project_id: 'p1',
      title: chatId,
      model: '',
      provider: 'claude',
      mode: '',
      session_id: '',
      created_at: createdAt,
      last_activity_at: lastActivityAt,
      archived: false,
    }
  }

  test('lists the most recently active chat first', () => {
    const store = useProjectStore()
    store.chats = [
      chat('stale', '2026-01-15T00:00:00Z', '2026-01-20T00:00:00Z'),
      chat('active', '2026-01-01T00:00:00Z', '2026-03-01T00:00:00Z'),
      chat('created', '2026-02-01T00:00:00Z'),
    ]
    // created_at ascending would be active, stale, created.
    // created_at descending would be created, stale, active.
    expect(store.projectChats('p1').map(c => c.chat_id)).toEqual(['active', 'created', 'stale'])
  })
})

describe('parked pending_queue chips', () => {
  function chat(over: Partial<ChatInfo> & { chat_id: string }): ChatInfo {
    return {
      project_id: 'p1',
      title: 'T',
      model: '',
      provider: 'claude',
      mode: '',
      session_id: '',
      created_at: '2026-01-01T00:00:00Z',
      archived: false,
      ...over,
      chat_id: over.chat_id,
    }
  }

  test('hydrates unacknowledged takes without duplicating them on reconcile', () => {
    const store = useProjectStore()
    const take = { entry_id: 'a', text: 'draft', images: ['shot.png'] }
    store.reconcileChatList([chat({ chat_id: 'idle', pending_takes: [take] })])
    store.reconcileChatList([chat({ chat_id: 'idle', pending_takes: [take] })])
    expect(store.pendingQueueTakes.idle).toEqual([take])
  })

  test('an idle chat payload with pending_queue becomes chips', () => {
    const store = useProjectStore()
    store.queuedMessages.idle = [{ id: 'old', text: 'stale chip' }]
    store.reconcileChatList([
      chat({
        chat_id: 'idle',
        pending_queue: [{ id: 'q-1', text: ' after the error ', images: ['shot.png'] }],
      }),
    ])
    expect(store.queuedMessages.idle).toEqual([
      { id: 'q-1', text: 'after the error', images: ['shot.png'], waiting: true },
    ])
  })

  test('a reload distinguishes automatic holds from manual ones and clears the hold after Stop', () => {
    const store = useProjectStore()
    const held = { id: 'held', text: 'next' }
    const manual = { id: 'manual', text: 'later' }
    store.reconcileChatList([chat({ chat_id: 'idle', pending_queue: [{ ...held, settling: true }, manual] })])
    expect(store.queuedFor('idle').map(q => !!q.settling)).toEqual([true, false])
    store.reconcileChatList([chat({ chat_id: 'idle', pending_queue: [held, manual] })])
    expect(store.queuedFor('idle').map(q => !!q.settling)).toEqual([false, false])
  })

  test('a parked chat payload while streaming adds missing waiting chips ahead of the live ones', () => {
    const store = useProjectStore()
    store.streaming.live = true
    store.queuedMessages.live = [{ id: 'q-live', text: 'live' }]
    store.reconcileChatList([
      chat({ chat_id: 'live', pending_queue: [{ id: 'q-wait', text: 'held' }, { id: 'q-live', text: 'live' }] }),
    ])
    expect(store.queuedMessages.live.map(q => q.id)).toEqual(['q-wait', 'q-live'])
  })

  test('an empty pending_queue during streaming does not clear existing chips', () => {
    const store = useProjectStore()
    store.streaming.live = true
    store.queuedMessages.live = [{ id: 'q-live', text: 'still queued' }]
    store.reconcileChatList([
      chat({ chat_id: 'live', pending_queue: [] }),
    ])
    expect(store.queuedMessages.live).toEqual([{ id: 'q-live', text: 'still queued' }])
  })

  test('an empty pending_queue on an idle chat clears parked chips', () => {
    const store = useProjectStore()
    store.queuedMessages.idle = [{ id: 'q-1', text: 'after the error' }]
    store.reconcileChatList([
      chat({ chat_id: 'idle', pending_queue: [] }),
    ])
    expect(store.queuedMessages.idle).toBeUndefined()
  })
})

describe('memoryInsightRows', () => {
  // The pass is a real chat, so it used to be listed twice for one archived
  // conversation: once in the Home tiers under its own internal title, and
  // once as the conversation it works on. These pin the single row and the
  // filtering that removed the other one.

  function passChat(over: Record<string, unknown> = {}, sourceId = 'src') {
    return {
      chat_id: 'pass-1', project_id: 'p-mem', title: 'Memory pass · Deck figures',
      archived: false, local: true,
      created_at: '2026-08-27T01:00:00Z', last_activity_at: '2026-08-27T01:00:00Z',
      helper: {
        kind: 'memory_pass', state: 'running', source_chat_id: sourceId, archive_path: 'chats/src.md',
        doc_path: '', source_title: 'Deck figures', source_project: '', archive_policy: 'when_clean',
      },
      ...over,
    }
  }

  function sourceChat(over: Record<string, unknown> = {}) {
    return {
      chat_id: 'src', project_id: 'p1', title: 'Deck figures',
      archived: true, local: true, archive_path: 'chats/src.md',
      created_at: '2026-08-27T00:00:00Z', last_activity_at: '2026-08-27T00:00:00Z',
      postprocess: { steps: { memory_pass: { status: 'running', extra: { chat_id: 'pass-1' } } } },
      ...over,
    }
  }

  test('joins the archive pipeline and the pass onto one row keyed on the source', () => {
    const store = useProjectStore()
    store.chats = [sourceChat(), passChat()] as unknown as typeof store.chats
    expect(store.memoryInsightRows).toHaveLength(1)
    expect(store.memoryInsightRows[0]).toMatchObject({
      sourceChatId: 'src',
      title: 'Deck figures',
      passChatId: 'pass-1',
      phase: 'running',
    })
  })

  test('keeps a pass out of the home tiers and the sidebar project list', () => {
    const store = useProjectStore()
    store.projects = [
      { project_id: 'p1', name: 'General', workspace: 'personal', order: 0 },
      { project_id: 'p-mem', name: 'Memory', workspace: 'personal', order: 1, kind: 'memory' },
    ] as unknown as typeof store.projects
    store.chats = [
      { chat_id: 'ordinary', project_id: 'p1', title: 'Ordinary', archived: false, local: true, created_at: '2026-08-27T02:00:00Z', last_activity_at: '2026-08-27T02:00:00Z' },
      passChat(),
    ] as unknown as typeof store.chats

    expect(store.activeChatsAll.map(c => c.chat_id)).toEqual(['ordinary'])
    // The pass would otherwise be counted in a project row's needs/unread
    // rollup, and be offered as a schedule target.
    expect(store.projectChats('p-mem')).toEqual([])
    expect(store.projectUnread('p-mem')).toBe(0)
    expect(store.projectNeedsInput('p-mem')).toBe(0)
  })

  test('does not count a working pass as unread mail', () => {
    const store = useProjectStore()
    store.chats = [
      { chat_id: 'plain', project_id: 'p1', title: 'Unread', archived: false, local: true, last_activity_at: '2026-08-24T10:00:00Z', last_read_at: '2026-08-24T09:00:00Z' },
      passChat({ last_activity_at: '2026-08-24T10:00:00Z', last_read_at: '2026-08-24T09:00:00Z' }),
    ] as unknown as typeof store.chats

    // A pass advances its own activity while it works, so counting it made a
    // routine archive pass light the bell and the document title.
    expect(store.totalUnread).toBe(1)
    expect(store.chatIsAttentionItem(store.chats[1])).toBe(false)
  })

  test('a blocked pass is not an attention item but its memory insight row says needs you', () => {
    const store = useProjectStore()
    store.projects = [
      { project_id: 'p-mem', name: 'Memory', workspace: 'personal', order: 1, kind: 'memory' },
    ] as unknown as typeof store.projects
    const question = JSON.stringify({ questions: [{ question: 'Which project?' }] })
    const blocked = passChat({ chat_id: 'blocked', pending_question: question })
    // A pass whose helper failed closed: the registry loader normalises the
    // helper away, so what the server sends is a chat with no helper at all —
    // the project kind is the only thing that still identifies it.
    const fallback = passChat({
      chat_id: 'fallback-blocked',
      pending_question: question,
      helper: {},
    })
    store.chats = [
      sourceChat(),
      blocked,
      sourceChat({ chat_id: 'src-2' }),
      passChat({ chat_id: 'plain' }, 'src-2'),
      fallback,
    ] as unknown as typeof store.chats

    // Badges and the bell stay silent even while the pass is blocked; Home's
    // memory-insight row is the one place that surfaces it.
    expect(store.chatIsAttentionItem(blocked as unknown as ChatInfo)).toBe(false)
    expect(store.chatIsAttentionItem(fallback as unknown as ChatInfo)).toBe(false)
    expect(store.chatIsAttentionItem(store.chats[3] as unknown as ChatInfo)).toBe(false)
    expect(store.attentionChatCount).toBe(0)
    expect(store.chatUnread('blocked')).toBe(0)
    expect(store.chatUnread('fallback-blocked')).toBe(0)
    // The row says the same thing out loud, with the question on it.
    const row = store.memoryInsightRows.find(r => r.passChatId === 'blocked')
    expect(row).toMatchObject({ phase: 'needsYou', blocking: true, question: 'Which project?' })
  })

  test('a project-kind fallback pass stays reachable but silent', () => {
    const store = useProjectStore()
    store.projects = [
      { project_id: 'p-mem', name: 'Memory', workspace: 'personal', order: 1, kind: 'memory' },
    ] as unknown as typeof store.projects
    const question = JSON.stringify({ questions: [{ question: 'Which project?' }] })
    // The loader normalises a malformed helper away, so a failed-closed pass
    // reaches the PWA with no helper: only the project kind still names it.
    const fallback = passChat({
      chat_id: 'fallback-blocked',
      helper: {},
      pending_question: question,
      last_activity_at: '2026-08-27T02:00:00Z',
      last_read_at: '2026-08-27T01:00:00Z',
    })
    store.chats = [fallback] as unknown as typeof store.chats

    // No helper means no memory-insight row, so the ordinary chat row is the
    // only way back to the pending question. It must stay discoverable.
    expect(store.memoryInsightRows).toEqual([])
    expect(store.activeChatsAll.map(c => c.chat_id)).toEqual(['fallback-blocked'])
    expect(store.projectChats('p-mem').map(c => c.chat_id)).toEqual(['fallback-blocked'])
    expect(store.chatNeedsInput('fallback-blocked')).toBe(true)
    expect(store.chatPendingQuestion('fallback-blocked')).toBe('Which project?')
    expect(store.chatNeedsYou('fallback-blocked')).toBe(false)

    // Every notification surface stays silent: no unread, attention, project
    // needs-you count or workspace needs-you count for the fallback pass.
    expect(store.chatUnread('fallback-blocked')).toBe(0)
    expect(store.chatIsAttentionItem(fallback as unknown as ChatInfo)).toBe(false)
    expect(store.attentionChatCount).toBe(0)
    expect(store.projectUnread('p-mem')).toBe(0)
    expect(store.projectNeedsInput('p-mem')).toBe(0)
    expect(store.workspaceUnread('personal')).toBe(0)
    expect(store.workspaceNeedsInput('personal')).toBe(0)
    expect(store.totalUnread).toBe(0)
  })

  test('a pass never enters the service worker unread map', async () => {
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
    try {
      const store = useProjectStore()
      store.projects = [
        { project_id: 'p1', name: 'General', workspace: 'personal', order: 0 },
        { project_id: 'p-mem', name: 'Memory', workspace: 'personal', order: 1, kind: 'memory' },
      ] as unknown as typeof store.projects
      store.chats = [
        { chat_id: 'ordinary', project_id: 'p1', title: 'Unread', archived: false, local: true, last_activity_at: '2026-08-24T10:00:00Z', last_read_at: '2026-08-24T09:00:00Z' },
        passChat({ chat_id: 'declared', last_activity_at: '2026-08-24T10:00:00Z', last_read_at: '2026-08-24T09:00:00Z' }),
        passChat({
          chat_id: 'fallback',
          helper: {},
          last_activity_at: '2026-08-24T10:00:00Z',
          last_read_at: '2026-08-24T09:00:00Z',
        }),
      ] as unknown as typeof store.chats
      await nextTick()
      await Promise.resolve()

      const syncs = postMessage.mock.calls
        .map(([message]) => message as { type?: string; state?: Record<string, number> })
        .filter(message => message.type === 'sync-unread')
      expect(syncs.at(-1)?.state).toEqual({ ordinary: 1 })
    } finally {
      Reflect.deleteProperty(navigator, 'serviceWorker')
    }
  })

  // Archiving a chat spawns a pass, and the pass ends as an ordinary turn, so
  // it announced itself as one: a "Memory pass · <title>" toast at whoever
  // archived. The server already refuses the OS push for a pass
  // (`_schedule_push`); the in-app toast had no such guard.
  test('a finished memory pass does not toast the owner', () => {
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })
    apiGet.mockResolvedValue([])
    const store = useProjectStore()
    store.projects = [
      { project_id: 'p1', name: 'General', workspace: 'personal', order: 0 },
      { project_id: 'p-mem', name: 'Memory', workspace: 'personal', order: 1, kind: 'memory' },
    ] as unknown as typeof store.projects
    const question = JSON.stringify({ questions: [{ question: 'Which project?' }] })
    store.chats = [
      passChat(),
      passChat({ chat_id: 'blocked', pending_question: question }),
      passChat({ chat_id: 'fallback', helper: {} }),
    ] as unknown as typeof store.chats
    // The archived source closed the pane it was archived from, so nothing is
    // focused: the exact state the toast used to fire in.
    store.activeChatId = null

    store.connectEventsWs()
    const sock = fakeSockets[fakeSockets.length - 1]
    const resultReady = (chatId: string, title: string, projectId = 'p-mem', event_id = 'reply-1') =>
      sock.onmessage?.({
        data: JSON.stringify({
          type: 'chat_result_ready',
          event_id,
          chat_id: chatId,
          project_id: projectId,
          title,
          snippet: 'Stamped the pricing note.',
        }),
      })

    resultReady('pass-1', 'Memory pass · Deck figures')
    resultReady('blocked', 'Memory pass · Needs an answer')
    resultReady('fallback', 'Memory pass · Pricing rework')
    expect(store.toasts).toHaveLength(0)
    expect(store.chatUnread('pass-1')).toBe(0)
    expect(store.chatUnread('blocked')).toBe(0)
    expect(store.chatUnread('fallback')).toBe(0)

    // Ordinary replies still set unread without interrupting the user.
    store.chats = [
      { chat_id: 'plain', project_id: 'p1', title: 'Pricing rework', archived: false, local: true, created_at: '', last_activity_at: '' },
    ] as unknown as typeof store.chats
    resultReady('plain', 'Pricing rework', 'p1')
    expect(store.toasts).toHaveLength(0)
    expect(store.chatUnread('plain')).toBe(1)
    resultReady('plain', 'Loop stopped', 'p1', 'notice:stop')
    resultReady('plain', 'Loop stopped', 'p1', 'notice:stop')
    expect(store.toasts.map(t => t.title)).toEqual(['Loop stopped'])
  })

  test('a pass never toasts its question or permission', () => {
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true })
    const store = useProjectStore()
    store.projects = [
      { project_id: 'p1', name: 'General', workspace: 'personal', order: 0 },
      { project_id: 'p-mem', name: 'Memory', workspace: 'personal', order: 1, kind: 'memory' },
    ] as unknown as typeof store.projects
    store.chats = [
      passChat({ chat_id: 'declared' }),
      passChat({ chat_id: 'fallback', helper: {} }),
      { chat_id: 'plain', project_id: 'p1', title: 'Pricing rework', archived: false, local: true, created_at: '', last_activity_at: '' },
    ] as unknown as typeof store.chats
    store.activeChatId = null

    const send = (chatId: string, event: Record<string, unknown>) => {
      store.connectWs(chatId)
      const sock = fakeSockets[fakeSockets.length - 1]
      sock.onmessage?.({ data: JSON.stringify(event) })
    }
    const question = toolCall('AskUserQuestion', JSON.stringify({ questions: [{ question: 'Which project?' }] }), undefined, { request_id: 'q1' })
    const permission = { type: 'CUSTOM', name: 'ciao.permission_request', value: { request_id: 'req-1', tool_name: 'Bash', message: 'Approve use of Bash?' } }

    question.forEach(part => send('declared', part))
    send('declared', permission)
    question.forEach(part => send('fallback', part))
    send('fallback', permission)
    expect(store.toasts).toHaveLength(0)

    // The ordinary controls still nudge, so the guard only hides passes.
    question.forEach(part => send('plain', part))
    send('plain', permission)
    expect(store.toasts.map(t => t.title)).toEqual([
      'ciaobot has a question',
      'ciaobot needs approval',
    ])
  })

  test('a pass title alone does not suppress a real result', () => {
    // A user project may legitimately be called "Memory", and a user may
    // retitle anything. Only the kind is a discriminator.
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })
    apiGet.mockResolvedValue([])
    const store = useProjectStore()
    store.projects = [
      { project_id: 'p1', name: 'Memory', workspace: 'personal', order: 0 },
    ] as unknown as typeof store.projects
    store.chats = [
      { chat_id: 'c-mem', project_id: 'p1', title: 'Memory pass · my own notes', archived: false, local: true, created_at: '', last_activity_at: '' },
    ] as unknown as typeof store.chats
    store.activeChatId = null

    store.connectEventsWs()
    const sock = fakeSockets[fakeSockets.length - 1]
    sock.onmessage?.({
      data: JSON.stringify({
        type: 'chat_result_ready',
        chat_id: 'c-mem',
        project_id: 'p1',
        title: 'Memory pass · my own notes',
        snippet: 'done',
      }),
    })

    expect(store.chatUnread('c-mem')).toBe(1)
  })
})

describe('chat_streaming_done clears stale streaming for inactive chats', () => {
  const loc = { path: '/r/wt', branch: 'feat', is_worktree: true, exists: true }

  it('chat_streaming_done applies repo_location to the chat', () => {
    apiGet.mockResolvedValue([])
    const store = useProjectStore()
    store.chats = [{ chat_id: 'c-loc', project_id: 'p1', title: 'T' } as never]
    store.connectEventsWs()
    const sock = fakeSockets[fakeSockets.length - 1]
    sock.onmessage?.({
      data: JSON.stringify({
        type: 'chat_streaming_done',
        chat_id: 'c-loc',
        project_id: 'p1',
        is_error: false,
        repo_location: loc,
      }),
    })
    expect(store.chats[0].repo_location).toEqual(loc)
  })

  it('chat_repo_location updates the chat', () => {
    apiGet.mockResolvedValue([])
    const store = useProjectStore()
    store.chats = [{ chat_id: 'c-loc', project_id: 'p1', title: 'T' } as never]
    store.connectEventsWs()
    const sock = fakeSockets[fakeSockets.length - 1]
    sock.onmessage?.({
      data: JSON.stringify({
        type: 'chat_repo_location',
        chat_id: 'c-loc',
        project_id: 'p1',
        repo_location: { ...loc, exists: false },
      }),
    })
    expect(store.chats[0].repo_location).toEqual({ ...loc, exists: false })
  })

  test('Home clears Working on reconnect after missing an inactive chat completion', () => {
    apiGet.mockResolvedValue([])
    const store = useProjectStore()
    store.connectEventsWs()
    const sock = fakeSockets[fakeSockets.length - 1]
    store.streaming.away = true
    store.projectStreaming.away = true
    store.streaming.live = true
    sock.onmessage?.({
      data: JSON.stringify({
        type: 'snapshot', active_streams: [{ chat_id: 'live', project_id: 'p1' }], chat_pins: {},
      }),
    })
    expect(store.isChatStreaming('live')).toBe(true)
    expect(store.projectStreaming.away).toBeUndefined()
    expect(store.streaming.away).toBe(false)
    expect(store.isChatStreaming('away')).toBe(false)
  })

  test('an inactive chat finishing clears its orphaned local streaming flag', () => {
    apiGet.mockResolvedValue([])
    const store = useProjectStore()
    const activeId = 'c-active'
    const otherId = 'c-other'
    store.activeChatId = activeId
    // The user was streaming `otherId`, then switched away: its per-chat WS is
    // gone but the local optimistic flag is frozen true, and projectStreaming
    // still reflects the running turn.
    store.streaming[otherId] = true
    store.projectStreaming[otherId] = true
    store.connectEventsWs()
    const sock = fakeSockets[fakeSockets.length - 1]
    sock.onmessage?.({
      data: JSON.stringify({
        type: 'chat_streaming_done',
        chat_id: otherId,
        project_id: 'p1',
        is_error: false,
      }),
    })
    // Both flags cleared → the sidebar dot (projectStreaming || streaming)
    // stops showing "working" without a full reload.
    expect(store.projectStreaming[otherId]).toBeUndefined()
    expect(store.streaming[otherId]).toBe(false)
    expect(store.isChatStreaming(otherId)).toBe(false)
  })

  test('an active chat ending with an empty transcript clears the stuck spinner', async () => {
    // The image-capability pre-flight aborts before dispatch: no provider
    // session, no transcript row, so /messages returns nothing. This used to
    // leave "Thinking…" on screen forever, because every settle path required
    // a trailing assistant/system row to exist.
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })
    apiGet.mockImplementation((path: string) =>
      path.endsWith('/messages') ? Promise.resolve([]) : Promise.resolve([]),
    )
    const store = useProjectStore()
    const chatId = 'c-empty-turn'
    store.activeChatId = chatId
    store.streaming[chatId] = true
    store.connectEventsWs()
    const sock = fakeSockets[fakeSockets.length - 1]
    sock.onmessage?.({
      data: JSON.stringify({
        type: 'chat_streaming_done',
        chat_id: chatId,
        project_id: 'p1',
        is_error: false,
      }),
    })
    // reconcileAfterResult is async; let its first (delay-0) pass run.
    await new Promise(r => setTimeout(r, 0))
    expect(store.streaming[chatId]).toBe(false)
    expect(store.isChatStreaming(chatId)).toBe(false)
  })
})

describe('server restart overlay', () => {
  test('server_restarting over /ws/events flips the global overlay', () => {
    const store = useProjectStore()
    store.connectEventsWs()
    const sock = fakeSockets[fakeSockets.length - 1]
    sock.onmessage?.({
      data: JSON.stringify({
        type: 'server_restarting',
        message: 'Ciaobot is waiting for active chats to finish before restarting',
      }),
    })
    expect(store.serverRestarting).toBe(true)
    expect(store.serverRestartMessage).toContain('waiting for active chats')
    expect(reloadWhenServerReady).toHaveBeenCalled()
  })

  test('snapshot.restarting flips the overlay for late connectors', () => {
    const store = useProjectStore()
    store.connectEventsWs()
    const sock = fakeSockets[fakeSockets.length - 1]
    sock.onmessage?.({
      data: JSON.stringify({
        type: 'snapshot',
        active_streams: [],
        restarting: true,
        chat_pins: {},
      }),
    })
    expect(store.serverRestarting).toBe(true)
  })

  // An update drain that timed out reopens admission. Without this the
  // overlay would stick on an engine that is perfectly healthy, blocking the
  // user's next turn behind a restart that is never coming.
  test('server_restart_cancelled over /ws/events clears the overlay', () => {
    const store = useProjectStore()
    store.connectEventsWs()
    const sock = fakeSockets[fakeSockets.length - 1]
    sock.onmessage?.({
      data: JSON.stringify({
        type: 'server_restarting',
        message: 'Ciaobot is waiting for active chats to finish before restarting',
      }),
    })
    expect(store.serverRestarting).toBe(true)
    const signal = reloadWhenServerReady.mock.calls.at(-1)?.[1]
    expect(signal?.aborted).toBe(false)

    sock.onmessage?.({
      data: JSON.stringify({ type: 'server_restart_cancelled' }),
    })
    expect(store.serverRestarting).toBe(false)
    expect(store.serverRestartMessage).toBe('')
    // The reload loop is stopped too. Left running, it would hard-reload
    // every tab at the end of its timeout against an engine that is healthy.
    expect(signal?.aborted).toBe(true)
  })

  test('per-chat server_restarting undoes the optimistic send and skips the error bubble', () => {
    const store = useProjectStore()
    const chatId = 'c-restart'
    store.messages[chatId] = [
      { role: 'user', content: 'hello', timestamp: '2026-07-17T19:36:00Z' },
    ]
    store.streaming[chatId] = true
    store.connectWs(chatId)
    const sock = fakeSockets[fakeSockets.length - 1]
    sock.onmessage?.({
      data: JSON.stringify({ type: 'CUSTOM', name: 'ciao.server_restarting', value: { message: 'Ciaobot is waiting for active chats to finish before restarting' } }),
    })
    expect(store.serverRestarting).toBe(true)
    expect(store.messages[chatId]).toEqual([])
    expect(store.streaming[chatId]).toBe(false)
  })

  test('legacy error drain message also opens the overlay without an error bubble', () => {
    const store = useProjectStore()
    const chatId = 'c-legacy'
    store.messages[chatId] = [
      { role: 'user', content: 'hello', timestamp: '2026-07-17T19:36:00Z' },
    ]
    store.streaming[chatId] = true
    store.connectWs(chatId)
    const sock = fakeSockets[fakeSockets.length - 1]
    sock.onmessage?.({
      data: JSON.stringify({ type: 'RUN_ERROR', message: 'Ciaobot is waiting for active chats to finish before restarting' }),
    })
    expect(store.serverRestarting).toBe(true)
    expect(store.messages[chatId]).toEqual([])
  })
})

describe('deep-link chat navigation', () => {
  beforeEach(() => {
    routerPush.mockReset()
    apiPost.mockReset()
    apiGet.mockResolvedValue([])
  })

  test('openChatFromDeepLink switches workspace before opening the chat', async () => {
    const store = useProjectStore()
    store.projects = [
      { project_id: 'p-personal', name: 'Proj Personal', workspace: 'personal', context: '', created_at: '', order: 0, vault_folder: '' },
      { project_id: 'p-work', name: 'Proj Work', workspace: 'work', context: '', created_at: '', order: 0, vault_folder: '' },
    ]
    store.chats = [
      { chat_id: 'c-personal', project_id: 'p-personal', title: 'Chat Personal', model: '', provider: 'claude', mode: '', session_id: '', created_at: '', archived: false },
      { chat_id: 'c-work', project_id: 'p-work', title: 'Chat Work', model: '', provider: 'claude', mode: '', session_id: '', created_at: '', archived: false },
    ]
    store.activeWorkspace = 'personal'
    store.activeChatId = 'c-personal'

    await store.openChatFromDeepLink('c-work')

    expect(store.activeWorkspace).toBe('work')
    expect(store.activeChatId).toBe('c-work')
    expect(routerPush).toHaveBeenCalledWith('/chat/c-work')
  })

  // Reproduces the notification-tap bug: the chat was already active when the
  // reply finished server-side, but the per-chat socket went half-open while
  // backgrounded, so `streaming` never got cleared and the finished reply
  // never made it into local history. Tapping the notification re-opens the
  // same already-active chat, and must reconcile instead of no-opping.
  test('openChatFromDeepLink reconciles an already-active chat with stuck streaming state', async () => {
    const store = useProjectStore()
    store.projects = [
      { project_id: 'p1', name: 'Proj', workspace: 'personal', context: '', created_at: '', order: 0, vault_folder: '' },
    ]
    store.chats = [
      { chat_id: 'c1', project_id: 'p1', title: 'Chat', model: '', provider: 'claude', mode: '', session_id: '', created_at: '', archived: false },
    ]
    store.activeWorkspace = 'personal'
    store.activeChatId = 'c1'
    store.connectWs('c1')
    const staleSocket = fakeSockets[0]
    store.streaming['c1'] = true

    apiGet.mockImplementation((path: string) => {
      if (path.startsWith('/api/chats/c1/messages')) {
        return Promise.resolve(snapshot([
          { role: 'user', content: 'hi', sent_at: '2026-01-01T00:00:00Z' },
          { role: 'assistant', content: 'the answer', sent_at: '2026-01-01T00:00:05Z' },
        ]))
      }
      return Promise.resolve([])
    })

    await store.openChatFromDeepLink('c1')

    expect(store.messages['c1']?.map(m => m.content)).toEqual(['hi', 'the answer'])
    expect(store.streaming['c1']).toBe(false)
    expect(staleSocket.close).toBeDefined()
    expect(fakeSockets.length).toBeGreaterThan(1)
  })

  test('chat_archived does not finish a local archive before memory capture returns', async () => {
    const store = useProjectStore()
    store.chats = [{ chat_id: 'c1', project_id: 'p1', archived: false } as ChatInfo]
    store.connectEventsWs()
    const sock = fakeSockets[fakeSockets.length - 1]
    let finish!: () => void
    apiPost.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve }))
    const request = store.archiveChat('c1')
    sock.onmessage?.({ data: JSON.stringify({ type: 'chat_archived', chat_id: 'c1', project_id: 'p1' }) })
    expect(store.isArchiving('c1')).toBe(true)
    finish()
    await request
    expect(store.isArchiving('c1')).toBe(false)
  })

  test('chat_archived event over /ws/events marks chat archived and clears active chat', async () => {
    const store = useProjectStore()
    store.projects = [
      { project_id: 'p1', name: 'Proj', workspace: 'personal', context: '', created_at: '', order: 0, vault_folder: '' },
    ]
    store.chats = [
      { chat_id: 'c1', project_id: 'p1', title: 'Chat 1', model: '', provider: 'claude', mode: '', session_id: '', created_at: '', archived: false },
    ]
    store.activeChatId = 'c1'
    store.connectEventsWs()
    const sock = fakeSockets[fakeSockets.length - 1]

    sock.onmessage?.({
      data: JSON.stringify({ type: 'chat_archived', chat_id: 'c1', project_id: 'p1', archive_path: 'archive/c1.md' }),
    })

    expect(store.chats[0].archived).toBe(true)
    expect(store.chats[0].archive_path).toBe('archive/c1.md')
    expect(store.activeChatId).toBeNull()
  })

  // ── #619: an archived chat is viewable, just inert ─────────────────────
  // The deep link kept the URL and rendered nothing, because the only
  // predicate guarding activation was the liveness one. These cover the split:
  // `canOpenChat` (may this be opened at all) accepts an archived chat,
  // `chatExistsInList` (may this be re-attached) still does not.
  describe('archived chat selection', () => {
    const ARCHIVED: ChatInfo = {
      chat_id: 'c-archived',
      project_id: 'p1',
      title: 'Archived',
      model: '',
      provider: 'claude',
      mode: '',
      session_id: '',
      created_at: '',
      archived: true,
      archive_path: 'archive/c-archived.jsonl',
    }
    const LIVE: ChatInfo = {
      chat_id: 'c-live',
      project_id: 'p1',
      title: 'Live',
      model: '',
      provider: 'claude',
      mode: '',
      session_id: '',
      created_at: '',
      archived: false,
    }

    function chatSockets(): FakeWebSocket[] {
      return fakeSockets.filter(s => s.url.includes('/ws/chat/'))
    }

    function fetchedPaths(): string[] {
      return apiGet.mock.calls.map(([path]) => String(path))
    }

    let store: ReturnType<typeof useProjectStore>

    beforeEach(() => {
      store = useProjectStore()
      store.projects = [
        { project_id: 'p1', name: 'Proj', workspace: 'personal', context: '', created_at: '', order: 0, vault_folder: '' },
      ]
      store.chats = [LIVE, ARCHIVED]
      store.activeWorkspace = 'personal'
    })

    test('openChatFromDeepLink selects an archived chat and loads its transcript without going live', async () => {
      await store.openChatFromDeepLink(ARCHIVED.chat_id)

      // Selected, and `activeChat` resolves — that is all ChatLayout's
      // `v-else-if` needed to mount the panel and its archived branch.
      expect(store.activeChatId).toBe(ARCHIVED.chat_id)
      expect(store.activeChat?.archived).toBe(true)
      expect(routerPush).toHaveBeenCalledWith('/chat/c-archived')
      // History once: /messages serves the archived vault transcript, and
      // without it a browser that never cached the chat rendered it empty.
      expect(fetchedPaths().filter(p => p.includes('/api/chats/c-archived/messages'))).toHaveLength(1)
      // Otherwise inert: no socket, no subagents. The provider reclaimed the
      // session, so either is a request that cannot change anything.
      expect(chatSockets()).toEqual([])
      expect(fetchedPaths().some(p => p.includes('/subagents'))).toBe(false)
      // Marking it read is the one request an open still makes.
      expect(apiPost.mock.calls.some(([path]) => path === '/api/chats/c-archived/read')).toBe(true)
    })

    // The liveness predicate is deliberately *not* widened. It gates
    // reloadAndReconnectChat, the funnel behind resume-from-background, the
    // watchdog, reconnectNow and re-opening the already-active chat — so an
    // archived chat must not be re-attached from any of them.
    test('re-opening the already-active archived chat does not re-attach a socket', async () => {
      await store.openChatFromDeepLink(ARCHIVED.chat_id)
      apiGet.mockClear()
      const before = chatSockets().length

      store.reconnectNow()

      expect(chatSockets()).toHaveLength(before)
      expect(fetchedPaths().some(p => p.includes('/messages'))).toBe(false)
    })

    test('the same path still re-attaches a live chat', async () => {
      await store.openChatFromDeepLink(LIVE.chat_id)
      apiGet.mockClear()
      const before = chatSockets().length

      store.reconnectNow()

      expect(chatSockets().length).toBeGreaterThan(before)
      expect(fetchedPaths().some(p => p.includes('/messages'))).toBe(true)
    })

    test('archiving the open chat still clears the selection', async () => {
      // The inverse of this fix, and the one that must not have regressed: you
      // archived the chat you had open, so the pane closes.
      await store.openChatFromDeepLink(LIVE.chat_id)
      expect(store.activeChatId).toBe(LIVE.chat_id)
      apiPost.mockResolvedValue({ ok: true })
      const haptic = vi.fn()
      ;(globalThis as { ciaobotNative?: unknown }).ciaobotNative = { platform: 'ios', haptic }

      try {
        await store.archiveChat(LIVE.chat_id)
      } finally {
        delete (globalThis as { ciaobotNative?: unknown }).ciaobotNative
      }

      expect(store.activeChatId).toBeNull()
      expect(store.chats.find(c => c.chat_id === LIVE.chat_id)?.archived).toBe(true)
      // In the iOS app the archive answers the tap with a success haptic.
      expect(haptic).toHaveBeenCalledWith('success')
    })

    test('the boot URL restore loads an archived chat transcript without going live', async () => {
      window.history.replaceState({}, '', '/chat/c-archived')
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })
      apiGet.mockImplementation((path: string) => {
        if (path === '/api/workspaces') {
          return Promise.resolve({ workspaces: [], active: 'home', provider_options: [] })
        }
        if (path === '/api/projects') {
          return Promise.resolve([
            { project_id: 'p1', name: 'General', workspace: 'home', context: '', created_at: '', order: 0, vault_folder: 'general' },
          ])
        }
        if (path === '/api/chats?active_only=1') return Promise.resolve([LIVE])
        if (path === '/api/chats/c-archived') return Promise.resolve(ARCHIVED)
        return Promise.resolve([])
      })

      await store.fetchAll()

      expect(store.activeChatId).toBe(ARCHIVED.chat_id)
      expect(store.activeChat?.archived).toBe(true)
      expect(fetchedPaths()).toContain('/api/chats/c-archived')
      await vi.waitFor(() => {
        expect(fetchedPaths().filter(p => p.includes('/api/chats/c-archived/messages'))).toHaveLength(1)
      })
      expect(chatSockets()).toEqual([])
      window.history.replaceState({}, '', '/')
    })
  })

  function workspaceFixture(store: ReturnType<typeof useProjectStore>) {
    store.projects = [
      { project_id: 'p-personal', name: 'General', workspace: 'personal', context: '', created_at: '', order: 0, vault_folder: '' },
      { project_id: 'p-work', name: 'General', workspace: 'work', context: '', created_at: '', order: 0, vault_folder: '' },
    ]
    store.chats = [
      { chat_id: 'c-personal', project_id: 'p-personal', title: 'Personal', model: '', provider: 'claude', mode: '', session_id: '', created_at: '', archived: false },
      { chat_id: 'c-work', project_id: 'p-work', title: 'Work', model: '', provider: 'claude', mode: '', session_id: '', created_at: '', archived: false },
    ]
    store.activeWorkspace = 'work'
    store.activeChatId = 'c-work'
    store.connectWs('c-work')
    return fakeSockets[fakeSockets.length - 1]
  }

  const archivedResponse = {
    workspaces: [{ name: 'personal', vault_root: 'personal', default_provider: 'claude' }],
    active: 'personal',
    archived: { path: '.archived-workspaces/work-20260923-000000' },
  }

  test('archiveWorkspace clears the selected chat of the archived workspace', async () => {
    const store = useProjectStore()
    const chatSocket = workspaceFixture(store)
    localStorage.setItem('ciao-active-chat', 'c-work')
    apiPost.mockResolvedValue(archivedResponse)
    routerPush.mockClear()

    await store.archiveWorkspace('work')

    expect(store.activeWorkspace).toBe('personal')
    expect(store.activeChatId).toBeNull()
    expect(store.chats.map(c => c.chat_id)).toEqual(['c-personal'])
    expect(store.projects.map(p => p.project_id)).toEqual(['p-personal'])
    expect(chatSocket.readyState).toBe(FakeWebSocket.CLOSED)
    // Settings stays open; only the selection is cleared, and durably.
    expect(routerPush).not.toHaveBeenCalled()
    expect(localStorageData['ciao-active-chat']).toBeUndefined()
  })

  test('archiveWorkspace clears the selection when project_deleted lands first', async () => {
    const store = useProjectStore()
    const chatSocket = workspaceFixture(store)
    store.connectEventsWs()
    const events = fakeSockets[fakeSockets.length - 1]
    apiPost.mockImplementation(async () => {
      events.onmessage?.({ data: JSON.stringify({ type: 'project_deleted', project_id: 'p-work' }) })
      return archivedResponse
    })

    await store.archiveWorkspace('work')

    expect(store.activeChatId).toBeNull()
    expect(store.chats.map(c => c.chat_id)).toEqual(['c-personal'])
    expect(chatSocket.readyState).toBe(FakeWebSocket.CLOSED)
  })

  test('project_deleted event clears the selected chat and closes its socket', () => {
    const store = useProjectStore()
    const chatSocket = workspaceFixture(store)
    store.connectEventsWs()
    const events = fakeSockets[fakeSockets.length - 1]

    events.onmessage?.({ data: JSON.stringify({ type: 'project_deleted', project_id: 'p-work' }) })

    expect(store.activeChatId).toBeNull()
    expect(store.chats.map(c => c.chat_id)).toEqual(['c-personal'])
    expect(chatSocket.readyState).toBe(FakeWebSocket.CLOSED)
  })

  test('workspaces_changed from another client refetches the registry and drops archived projects', async () => {
    const store = useProjectStore()
    const chatSocket = workspaceFixture(store)
    store.connectEventsWs()
    const events = fakeSockets[fakeSockets.length - 1]
    apiGet.mockImplementation(async (path: string) => {
      if (path === '/api/workspaces') {
        return { workspaces: [{ name: 'personal', vault_root: 'personal', default_provider: 'claude' }], active: 'personal' }
      }
      if (path === '/api/projects') {
        return [{ project_id: 'p-personal', name: 'General', workspace: 'personal', context: '', created_at: '', order: 0, vault_folder: '' }]
      }
      return {}
    })
    const revision = store.workspaceRegistryRevision

    events.onmessage?.({ data: JSON.stringify({ type: 'workspaces_changed' }) })

    await vi.waitFor(() => {
      expect(store.workspaceRegistryRevision).toBe(revision + 1)
    })
    expect(store.workspaces.map(w => w.name)).toEqual(['personal'])
    expect(store.activeWorkspace).toBe('personal')
    expect(store.projects.map(p => p.project_id)).toEqual(['p-personal'])
    expect(store.chats.map(c => c.chat_id)).toEqual(['c-personal'])
    expect(store.activeChatId).toBeNull()
    expect(chatSocket.readyState).toBe(FakeWebSocket.CLOSED)
  })

  test('a workspaces_changed pair keeps the renamed workspace active', async () => {
    const store = useProjectStore()
    store.activeWorkspace = 'personal'
    store.connectEventsWs()
    const events = fakeSockets[fakeSockets.length - 1]
    apiGet.mockImplementation(async (path: string) => {
      if (path === '/api/workspaces') {
        // The refetch would pick the first (or `active`) workspace if the
        // pair were ignored, so both point away from `santo`.
        return {
          workspaces: [
            { name: 'work', vault_root: 'work', default_provider: 'claude' },
            { name: 'santo', vault_root: 'santo', default_provider: 'claude' },
          ],
          active: 'work',
        }
      }
      if (path === '/api/projects') return []
      return {}
    })
    const revision = store.workspaceRegistryRevision

    events.onmessage?.({ data: JSON.stringify({ type: 'workspaces_changed', from: 'personal', to: 'santo' }) })

    await vi.waitFor(() => {
      expect(store.workspaceRegistryRevision).toBe(revision + 1)
    })
    expect(store.activeWorkspace).toBe('santo')
    expect(localStorage.getItem('ciao-active-workspace')).toBe('santo')
  })

  test('workspace events invalidate before rename and fence an older read', async () => {
    const store = useProjectStore()
    apiGet.mockResolvedValueOnce({ workspaces: [{ name: 'personal' }] })
    await store.fetchWorkspaces()
    let finishOld!: (value: unknown) => void
    apiGet.mockReturnValueOnce(new Promise(resolve => { finishOld = resolve }))
    const old = store.fetchWorkspaces()
    const states: string[] = []
    const stop = watch(() => store.activeWorkspace, () => states.push(store.workspaceRegistryStatus), { flush: 'sync' })
    store.connectEventsWs()
    const events = fakeSockets[fakeSockets.length - 1]
    apiGet.mockImplementation(async (path: string) => path === '/api/workspaces'
      ? { workspaces: [{ name: 'renamed' }] }
      : [])
    events.onmessage?.({ data: JSON.stringify({ type: 'workspaces_changed', from: 'personal', to: 'renamed' }) })
    expect(states).toEqual(['loading'])
    finishOld({ workspaces: [{ name: 'personal' }] })
    await old
    expect(store.workspaceRegistryStatus).toBe('loading')
    expect(store.activeWorkspace).toBe('renamed')
    await vi.waitFor(() => expect(store.workspaceRegistryStatus).toBe('ready'))
    expect(store.workspaces.map(w => w.name)).toEqual(['renamed'])
    stop()
  })

  test('workspace scope follows the successful registry and distinguishes an explicit switch', async () => {
    const store = useProjectStore()
    store.bootstrapped = true
    expect(store.activeWorkspace).toBe('personal')
    expect(store.workspaceScopeReady).toBe(false)

    apiGet.mockRejectedValueOnce(new Error('registry unavailable'))
    await expect(store.fetchWorkspaces()).rejects.toThrow('registry unavailable')
    expect(store.workspaceScopeReady).toBe(false)
    expect(store.lastWorkspaceSwitch).toBeNull()

    const retry = deferred<unknown>()
    apiGet.mockReturnValueOnce(retry.promise)
    const loading = store.fetchWorkspaces()
    expect(store.workspaceScopeReady).toBe(false)
    retry.resolve({ workspaces: [{ name: 'work' }, { name: 'other' }], active: 'work' })
    await loading
    expect(store.activeWorkspace).toBe('work')
    expect(store.workspaceScopeReady).toBe(true)
    expect(store.lastWorkspaceSwitch).toBeNull()

    await store.switchWorkspace('other', { transition: false })
    expect(store.workspaceScopeReady).toBe(true)
    expect(store.lastWorkspaceSwitch).toEqual({ workspace: 'other' })
  })

  test.each([true, false])('event (rename=%s) fences a blocked read throughout the debounce', async rename => {
    const store = useProjectStore()
    apiGet.mockResolvedValueOnce({ workspaces: [{ name: 'personal' }] })
    await store.fetchWorkspaces()
    store.connectEventsWs()
    const events = fakeSockets[fakeSockets.length - 1]
    const old = deferred<unknown>()
    const fresh = deferred<unknown>()
    apiGet.mockReturnValueOnce(old.promise)
    const oldRead = store.fetchWorkspaces()
    const observed: Array<[string, string, string[]]> = []
    const stop = watch(
      () => [store.workspaceRegistryStatus, store.activeWorkspace, store.workspaces] as const,
      () => observed.push([store.workspaceRegistryStatus, store.activeWorkspace, store.workspaces.map(w => w.name)]),
      { flush: 'sync' },
    )
    vi.useFakeTimers()
    try {
      apiGet.mockImplementation((path: string) => path === '/api/workspaces' ? fresh.promise : Promise.resolve([]))
      const revision = store.workspaceRegistryRevision
      events.onmessage?.({ data: JSON.stringify(rename
        ? { type: 'workspaces_changed', from: 'personal', to: 'renamed' }
        : { type: 'workspaces_changed' }) })
      expect(store.workspaceRegistryStatus).toBe('loading')
      if (rename) expect(observed).toContainEqual(['loading', 'renamed', ['personal']])
      old.resolve({ workspaces: [{ name: 'old' }], active: 'old' })
      await oldRead
      expect(store.workspaces.map(w => w.name)).toEqual(['personal'])
      expect(store.activeWorkspace).toBe(rename ? 'renamed' : 'personal')
      await vi.advanceTimersByTimeAsync(149)
      expect(apiGet).not.toHaveBeenCalledWith('/api/projects')
      expect(store.workspaceRegistryStatus).toBe('loading')
      await vi.advanceTimersByTimeAsync(1)
      expect(apiGet).toHaveBeenCalledWith('/api/projects')
      expect(store.workspaceRegistryStatus).toBe('loading')
      const name = rename ? 'renamed' : 'personal'
      fresh.resolve({ workspaces: [{ name }] })
      await vi.advanceTimersByTimeAsync(0)
      expect(store.workspaceRegistryStatus).toBe('ready')
      expect(store.workspaces.map(w => w.name)).toEqual([name])
      expect(store.workspaceRegistryRevision).toBe(revision + 1)
      expect(observed.filter(([status]) => status === 'ready')).toEqual([['ready', name, [name]]])
    } finally {
      stop()
      vi.useRealTimers()
    }
  })

  test('a rename event invalidates a ready registry before changing selection', async () => {
    const store = useProjectStore()
    apiGet.mockResolvedValueOnce({ workspaces: [{ name: 'personal' }] })
    await store.fetchWorkspaces()
    store.connectEventsWs()
    const events = fakeSockets[fakeSockets.length - 1]
    const selectionStates: string[] = []
    const stop = watch(() => store.activeWorkspace, () => selectionStates.push(store.workspaceRegistryStatus), { flush: 'sync' })
    vi.useFakeTimers()
    try {
      events.onmessage?.({ data: JSON.stringify({ type: 'workspaces_changed', from: 'personal', to: 'renamed' }) })
      expect(selectionStates).toEqual(['loading'])
      expect(store.workspaceRegistryStatus).toBe('loading')
      expect(store.activeWorkspace).toBe('renamed')
      expect(apiGet).toHaveBeenCalledTimes(1)
    } finally {
      stop()
      vi.useRealTimers()
    }
  })

  test('updateWorkspace adopts renamed.from into the active workspace', async () => {
    const store = useProjectStore()
    store.activeWorkspace = 'personal'
    apiPatch.mockResolvedValue({
      workspaces: [
        { name: 'work', vault_root: 'work', default_provider: 'claude' },
        { name: 'santo', vault_root: 'santo', default_provider: 'claude' },
      ],
      active: 'work',
      renamed: { from: 'personal', to: 'santo' },
    })

    await store.updateWorkspace('personal', { name: 'santo' })

    expect(apiPatch).toHaveBeenCalledWith('/api/workspaces/personal', { name: 'santo' })
    expect(store.activeWorkspace).toBe('santo')
    expect(localStorage.getItem('ciao-active-workspace')).toBe('santo')
  })

  function twoChats(): ChatInfo[] {
    return [
      { chat_id: 'parent', project_id: 'p1', title: 'Parent', model: '', provider: 'claude', mode: '', session_id: '', created_at: '', archived: false },
      { chat_id: 'other', project_id: 'p1', title: 'Other', model: '', provider: 'claude', mode: '', session_id: '', created_at: '', archived: false },
    ]
  }

  test('archiving a chat archives only that chat', async () => {
    const store = useProjectStore()
    store.chats = twoChats()
    apiPost.mockResolvedValue({ ok: true })

    await store.archiveChat('parent')

    expect(apiPost).toHaveBeenCalledWith('/api/chats/parent/archive')
    expect(store.chats.map(chat => chat.archived)).toEqual([true, false])
  })

  test('archive response keeps the queued memory pass visible', async () => {
    const store = useProjectStore()
    store.chats = twoChats()
    apiPost.mockResolvedValue({
      ok: true,
      postprocess: {
        steps: { memory_pass: { status: 'queued', extra: { chat_id: 'pass-1' } } },
      },
    })

    await store.archiveChat('parent')

    expect(store.chatPostprocess('parent')?.steps?.memory_pass?.status).toBe('queued')
    // The "Chat archived — processing insights in the background" toast was
    // removed: archiving is immediate and the memory pass is visible on Home,
    // so no toast is needed.
    expect(store.toasts.find(t => t.title === 'Chat archived')).toBeUndefined()
  })

  test('a stale /api/chats payload does not resurrect a chat being archived', async () => {
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })
    const store = useProjectStore()
    store.projects = [
      { project_id: 'p1', name: 'Proj', workspace: 'personal', context: '', created_at: '', order: 0, vault_folder: '' },
    ]
    store.chats = twoChats()
    apiPost.mockResolvedValue({ ok: true })

    await store.archiveChat('parent')

    // A GET that left before the archive committed (the 15s poll, or the
    // refresh chat_result_ready fires) still reports the chat as active.
    // Taking it at face value put the row back in the sidebar until the next
    // poll corrected it — the archive flicker.
    apiGet.mockImplementation((path: string) => {
      if (path === '/api/chats?active_only=1') return Promise.resolve(twoChats())
      return Promise.resolve([])
    })
    await store.syncLatest()

    expect(store.chats.find(c => c.chat_id === 'parent')?.archived).toBe(true)
    expect(store.projectChats('p1').map(c => c.chat_id)).toEqual(['other'])

    // Once the server agrees, its payload is authoritative again.
    apiGet.mockImplementation((path: string) => {
      if (path === '/api/chats?active_only=1') {
        return Promise.resolve(twoChats().map(c => ({ ...c, archived: true })))
      }
      return Promise.resolve([])
    })
    await store.syncLatest()
    expect(store.chats.every(chat => chat.archived)).toBe(true)
  })

  test('a rolled-back archive lets the server payload show the chat as active', async () => {
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })
    const store = useProjectStore()
    store.projects = [
      { project_id: 'p1', name: 'Proj', workspace: 'personal', context: '', created_at: '', order: 0, vault_folder: '' },
    ]
    store.chats = twoChats()
    apiPost.mockRejectedValue(new Error('archive exploded'))

    await expect(store.archiveChat('parent')).rejects.toThrow('archive exploded')

    apiGet.mockImplementation((path: string) => {
      if (path === '/api/chats?active_only=1') return Promise.resolve(twoChats())
      return Promise.resolve([])
    })
    await store.syncLatest()

    expect(store.chats.some(chat => chat.archived)).toBe(false)
    expect(store.projectChats('p1')).toHaveLength(2)
  })

  test('a failed archive POST reconnects the socket and raises an error toast', async () => {
    const store = useProjectStore()
    store.chats = twoChats()
    store.activeChatId = 'parent'
    store.connectWs('parent')
    const opened = fakeSockets.slice()
    apiPost.mockRejectedValue(new Error('archive exploded'))

    await expect(store.archiveChat('parent')).rejects.toThrow('archive exploded')

    // Nothing was archived, so nothing may be marked archived.
    expect(store.chats.some(chat => chat.archived)).toBe(false)
    // disconnectWs marked the close intentional, so onclose scheduled no
    // reconnect; without an explicit one this live chat goes permanently
    // silent — no tokens, no permission cards, no AskUserQuestion prompts.
    expect(fakeSockets.some(s => !opened.includes(s) && s.url.includes('parent'))).toBe(true)
    const errors = store.toasts.filter(t => t.variant === 'error')
    expect(errors).toHaveLength(1)
    expect(errors[0].title).toBe('Could not archive chat')
    // The chat stays open, because it was not archived.
    expect(store.activeChatId).toBe('parent')
  })
})

describe('compact chat', () => {
  test('posts the compact route and clears its in-flight flag when accepted', async () => {
    const store = useProjectStore()
    apiPost.mockResolvedValue({ ok: true, chat_id: 'chat-1' })

    const pending = store.compactChat('chat-1')
    expect(store.compactRequests['chat-1']).toBe(true)
    await pending

    expect(apiPost).toHaveBeenCalledWith('/api/chats/chat-1/compact', {})
    expect(store.compactRequests['chat-1']).toBeUndefined()
    expect(store.toasts.filter(t => t.variant === 'error')).toHaveLength(0)
  })

  test('a second request while one is in flight is not sent', async () => {
    const store = useProjectStore()
    let accept: (value: unknown) => void = () => {}
    apiPost.mockReturnValue(new Promise(resolve => { accept = resolve }))

    const first = store.compactChat('chat-1')
    await store.compactChat('chat-1')
    expect(apiPost).toHaveBeenCalledTimes(1)

    accept({ ok: true, chat_id: 'chat-1' })
    await first
    expect(store.compactRequests['chat-1']).toBeUndefined()
  })

  test('a refused compaction raises an error toast and clears its flag', async () => {
    const store = useProjectStore()
    apiPost.mockRejectedValue(new Error('chat is busy'))

    await store.compactChat('chat-1')

    expect(store.compactRequests['chat-1']).toBeUndefined()
    const errors = store.toasts.filter(t => t.variant === 'error')
    expect(errors).toHaveLength(1)
    expect(errors[0].title).toBe('Could not compact chat')
    expect(errors[0].body).toBe('chat is busy')
  })
})

describe('chat creation', () => {
  test('an older poll cannot remove a chat discovered by a newer list request', async () => {
    const store = useProjectStore()
    store.connectEventsWs()
    const poll = deferred<ChatInfo[]>()
    apiGet.mockReturnValueOnce(poll.promise)
    const syncing = store.syncLatest()
    apiGet.mockResolvedValueOnce([{ chat_id: 'fresh', project_id: 'p1', archived: false }])
    fakeSockets[0].onmessage?.({
      data: JSON.stringify({ type: 'chat_result_ready', chat_id: 'other' }),
    })
    await vi.waitFor(() => expect(store.chats.some(c => c.chat_id === 'fresh')).toBe(true))
    store.activeChatId = 'fresh'
    poll.resolve([])
    await syncing
    expect(store.activeChat?.chat_id).toBe('fresh')
  })

  test('distinct pending creations stay distinct while identical finding requests join', async () => {
    const store = useProjectStore()
    const first = deferred<ChatInfo>()
    apiPost.mockReturnValueOnce(first.promise).mockResolvedValueOnce({ chat_id: 'linked', project_id: 'p1' })
    const ordinary = store.createChat('p1', 'Normal', undefined, undefined, { deferOpen: true })
    const options = { unsureItemId: 'finding', unsureSection: 'Section', unsureToken: 'vault-revision', deferOpen: true, shouldOpen: () => true }
    const linked = store.createChat('p1', 'Settle', 'context', undefined, options)
    const repeated = store.createChat('p1', 'Settle', 'context', undefined, options)
    first.resolve({ chat_id: 'normal', project_id: 'p1' } as ChatInfo)
    expect((await Promise.all([ordinary, linked, repeated])).map(chat => chat.chat_id)).toEqual(['normal', 'linked', 'linked'])
    expect(apiPost).toHaveBeenCalledTimes(2)
    expect(apiPost).toHaveBeenLastCalledWith('/api/projects/p1/chats', { title: 'Settle', unsure_item_id: 'finding', unsure_section: 'Section', unsure_token: 'vault-revision' })
  })

  test.each(['empty', 'started', 'history', 'draft arrived'] as const)('recovers a seed only for an untouched linked chat: %s', async state => {
    const store = useProjectStore()
    store.projects = [{ project_id: 'p1', workspace: 'work' }] as ProjectInfo[]
    const chat = { chat_id: 'chat-seed', project_id: 'p1', title: 'Settle', created_at: '2026-12-01',
      archived: false, user_turn_count: 0, session_id: '', last_activity_at: '', pending_queue: [] }
    apiGet.mockImplementation(async (url: string) => {
      if (url.includes('/messages?')) return state === 'history' ? { events: snapshot([{}]), total: 1 } : { events: snapshot([]), total: 0 }
      if (state === 'draft arrived') localStorage.setItem('ciao-chat-drafts', JSON.stringify({ 'chat-seed': 'Typed while loading' }))
      return { ...chat, user_turn_count: state === 'started' ? 1 : 0 }
    })
    await store.recoverDiscussionDraft('chat-seed', 'Settle', 'Finding context', 'work')
    const drafts = localStorage.getItem('ciao-chat-drafts') ?? ''
    if (state === 'empty') expect(drafts).toContain('Finding context')
    else expect(drafts).not.toContain('Finding context')
    if (state === 'draft arrived') expect(drafts).toContain('Typed while loading')
    expect(apiPost).not.toHaveBeenCalled()
  })

  test('a retried finding discussion preserves the existing draft and conversation', async () => {
    const store = useProjectStore()
    const chat = { chat_id: 'c-original', project_id: 'p1', title: 'Settle', archived: false }
    localStorage.setItem('ciao-chat-drafts', JSON.stringify({ 'c-original': 'My edited draft' }))
    store.messages['c-original'] = [{ role: 'user', content: 'Already started', timestamp: '' }]
    apiPost.mockResolvedValueOnce({ ...chat, discussion_reused: true })
    await store.createChat('p1', 'Settle', 'replacement', undefined, { unsureItemId: 'finding', deferOpen: true })
    expect(apiPost).toHaveBeenCalledWith('/api/projects/p1/chats', { title: 'Settle', unsure_item_id: 'finding', unsure_section: '' })
    expect(store.messages['c-original']).toHaveLength(1)
    expect(localStorage.getItem('ciao-chat-drafts')).toContain('My edited draft')
  })

  test('a guarded late creation does not navigate away from the current workspace', async () => {
    const store = useProjectStore()
    const chat: ChatInfo = {
      chat_id: 'c-late', project_id: 'p1', title: 'New Chat', model: 'sonnet',
      provider: 'claude', mode: 'default', session_id: '', created_at: '2026-08-02T10:00:00Z', archived: false,
    }
    let resolvePost!: (value: ChatInfo) => void
    apiPost.mockReturnValue(new Promise<ChatInfo>(resolve => { resolvePost = resolve }))
    let current = true
    const before = store.activeChatId
    const creating = store.createChat('p1', 'New Chat', 'draft', undefined, { shouldOpen: () => current })
    current = false
    resolvePost(chat)
    await creating
    expect(store.activeChatId).toBe(before)
    expect(store.chats.some(c => c.chat_id === 'c-late')).toBe(true)
  })

  test('a workspace change while the navigation guard is pending prevents late chat navigation', async () => {
    const store = useProjectStore()
    const gate = deferred<boolean>()
    let entered = false
    store.registerWorkspaceSwitchGuard(async () => { entered = true; return gate.promise })
    const chat: ChatInfo = {
      chat_id: 'c-guarded', project_id: 'p1', title: 'New Chat', model: 'sonnet',
      provider: 'claude', mode: 'default', session_id: '', created_at: '2026-08-02T10:00:00Z', archived: false,
    }
    apiPost.mockResolvedValue(chat)
    let current = true
    const before = store.activeChatId
    const creating = store.createChat('p1', 'New Chat', 'draft', undefined, { shouldOpen: () => current })
    await vi.waitFor(() => expect(entered).toBe(true))
    current = false
    gate.resolve(true)
    await creating
    expect(store.activeChatId).toBe(before)
  })

  test('a poll started before creation cannot send the new chat back to Home', async () => {
    const store = useProjectStore()
    const poll = deferred<ChatInfo[]>()
    apiGet.mockReturnValueOnce(poll.promise)
    const syncing = store.syncLatest()
    const chat: ChatInfo = {
      chat_id: 'c-new', project_id: 'p1', title: 'New Chat', model: 'sonnet',
      provider: 'claude', mode: 'default', session_id: '', created_at: '', archived: false,
    }
    apiPost.mockResolvedValueOnce(chat)
    await store.createChat('p1')
    await vi.waitFor(() => expect(store.activeChat?.chat_id).toBe(chat.chat_id))
    poll.resolve([])
    await syncing
    expect(store.activeChatId).toBe(chat.chat_id)
    expect(store.chats.some(c => c.chat_id === chat.chat_id)).toBe(true)
    expect(store.activeChat?.chat_id).toBe(chat.chat_id)
    expect(store.messages[chat.chat_id]).toEqual([])

    // A subsequent poll can still report a genuine deletion.
    apiGet.mockResolvedValueOnce([])
    await store.syncLatest()
    expect(store.activeChat).toBeFalsy()
  })

  test('does not duplicate a chat when its event arrives before the POST response', async () => {
    const store = useProjectStore()
    const chat: ChatInfo = {
      chat_id: 'c-new',
      project_id: 'p1',
      title: 'New Chat',
      model: 'sonnet',
      provider: 'claude',
      mode: 'default',
      session_id: '',
      created_at: '2026-08-02T10:00:00Z',
      archived: false,
    }
    let resolvePost!: (value: ChatInfo) => void
    apiPost.mockReturnValue(new Promise<ChatInfo>(resolve => { resolvePost = resolve }))

    const creating = store.createChat('p1')
    const poll = deferred<ChatInfo[]>()
    apiGet.mockReturnValueOnce(poll.promise)
    const syncing = store.syncLatest()
    store.connectEventsWs()
    fakeSockets[0].onmessage?.({
      data: JSON.stringify({ type: 'chat_created', chat }),
    })
    poll.resolve([])
    await syncing
    expect(store.chats.map(c => c.chat_id)).toContain(chat.chat_id)
    resolvePost(chat)
    await creating

    expect(store.chats.filter(c => c.chat_id === chat.chat_id)).toHaveLength(1)
  })
})

describe('workspace and chat transitions', () => {
  beforeEach(() => {
    routerPush.mockReset()
    apiPost.mockReset()
    apiDel.mockReset()
  })

  test('fetchAll loads configured workspaces and keeps saved custom workspace', async () => {
    window.localStorage.setItem('ciao-active-workspace', 'client')
    const store = useProjectStore()
    expect(store.bootstrapped).toBe(false)
    apiGet.mockImplementation((path: string) => {
      if (path === '/api/workspaces') {
        return Promise.resolve({
          workspaces: [
            { name: 'home', vault_root: 'memory-vault/home', default_provider: 'opencode' },
            { name: 'client', vault_root: 'vaults/client', default_provider: 'claude' },
          ],
          active: 'home',
          provider_options: [
            { value: 'claude', label: 'Claude' },
            { value: 'opencode', label: 'OpenCode' },
          ],
        })
      }
      if (path === '/api/projects') {
        return Promise.resolve([
          { project_id: 'p-home', name: 'General', workspace: 'home', context: '', created_at: '', order: 0, vault_folder: 'general' },
          { project_id: 'p-client', name: 'General', workspace: 'client', context: '', created_at: '', order: 0, vault_folder: 'general' },
        ])
      }
      if (path === '/api/chats?active_only=1') {
        return Promise.resolve([
          { chat_id: 'c-client', project_id: 'p-client', title: 'Client chat', model: '', provider: 'claude', mode: '', session_id: '', created_at: '', archived: false },
        ])
      }
      if (path.startsWith('/api/chats/c-client/messages')) return Promise.resolve([])
      return Promise.resolve([])
    })

    await store.fetchAll()

    expect(store.workspaceOptions.map(w => w.name)).toEqual(['home', 'client'])
    expect(store.activeWorkspace).toBe('client')
    expect(store.activeChatId).toBeNull()
    expect(store.bootstrapped).toBe(true)
  })

  test('fetchAll starts on home instead of restoring the last open chat', async () => {
    window.localStorage.setItem('ciao-active-chat', 'c-saved')
    const store = useProjectStore()
    apiGet.mockImplementation((path: string) => {
      if (path === '/api/workspaces') {
        return Promise.resolve({ workspaces: [], active: 'home', provider_options: [] })
      }
      if (path === '/api/projects') {
        return Promise.resolve([
          { project_id: 'p1', name: 'General', workspace: 'home', context: '', created_at: '', order: 0, vault_folder: 'general' },
        ])
      }
      if (path === '/api/chats?active_only=1') {
        return Promise.resolve([
          { chat_id: 'c-saved', project_id: 'p1', title: 'Last open', model: '', provider: 'claude', mode: '', session_id: '', created_at: '', archived: false },
        ])
      }
      return Promise.resolve([])
    })

    await store.fetchAll()

    expect(store.activeChatId).toBeNull()
    expect(window.localStorage.getItem('ciao-active-chat')).toBeNull()
    expect(apiGet).not.toHaveBeenCalledWith('/api/chats/c-saved/messages')
  })

  // The app shell renders once fetchAll resolves, so it must not wait on the
  // active chat's message history — a long transcript would otherwise delay the
  // whole home page behind parsing one chat.
  test('fetchAll resolves without waiting for the active chat history', async () => {
    window.history.replaceState({}, '', '/chat/c1')
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })
    const store = useProjectStore()
    let releaseMessages: (value: unknown) => void = () => {}
    const messagesRequested = new Promise<void>(seen => {
      apiGet.mockImplementation((path: string) => {
        if (path === '/api/workspaces') {
          return Promise.resolve({ workspaces: [], active: 'home', provider_options: [] })
        }
        if (path === '/api/projects') {
          return Promise.resolve([
            { project_id: 'p1', name: 'General', workspace: 'home', context: '', created_at: '', order: 0, vault_folder: 'general' },
          ])
        }
        if (path === '/api/chats?active_only=1') {
          return Promise.resolve([
            { chat_id: 'c1', project_id: 'p1', title: 'Long chat', model: '', provider: 'claude', mode: '', session_id: '', created_at: '', archived: false },
          ])
        }
        if (path.startsWith('/api/chats/c1/messages')) {
          seen()
          // Never resolves until we say so: stands in for a slow transcript.
          return new Promise(resolve => { releaseMessages = resolve })
        }
        return Promise.resolve([])
      })
    })

    await store.fetchAll()

    // Shell is ready even though the history is still in flight.
    expect(store.bootstrapped).toBe(true)
    expect(store.activeChatId).toBe('c1')
    expect(store.messageHistoryLoading).toBe(true)
    await messagesRequested
    expect(store.messages['c1'] ?? []).toEqual([])

    releaseMessages([])
    await vi.waitFor(() => expect(store.messageHistoryLoading).toBe(false))
    window.history.replaceState({}, '', '/')
  })

  // A fetchAll on an explicit chat route must only mark that chat read when it
  // is actually visible. This protects unread state for background tabs while
  // keeping direct chat links read as soon as they are displayed.
  test.each([
    ['visible', true],
    ['hidden', false],
  ])('fetchAll marks the active chat read only when %s', async (visibility, shouldMark) => {
    window.history.replaceState({}, '', '/chat/c1')
    Object.defineProperty(document, 'visibilityState', { value: visibility, configurable: true })
    const store = useProjectStore()
    apiGet.mockImplementation((path: string) => {
      if (path === '/api/workspaces') {
        return Promise.resolve({ workspaces: [], active: 'home', provider_options: [] })
      }
      if (path === '/api/projects') {
        return Promise.resolve([
          { project_id: 'p1', name: 'General', workspace: 'home', context: '', created_at: '', order: 0, vault_folder: 'general' },
        ])
      }
      if (path === '/api/chats?active_only=1') {
        return Promise.resolve([
          { chat_id: 'c1', project_id: 'p1', title: 'Done', model: '', provider: 'claude', mode: '', session_id: '', created_at: '', archived: false },
        ])
      }
      return Promise.resolve([])
    })

    await store.fetchAll()

    expect(store.activeChatId).toBe('c1')
    const markedRead = apiPost.mock.calls.some(([path]) => path === '/api/chats/c1/read')
    expect(markedRead).toBe(shouldMark)
    window.history.replaceState({}, '', '/')
  })

  test('restoreState loads the saved selection before fetchAll resolves the launch route', () => {
    window.localStorage.setItem('ciao-active-chat', 'saved-chat')
    const store = useProjectStore()
    expect(store.activeChatId).toBe('saved-chat')
    expect(store.bootstrapped).toBe(false)
  })

  test('switchWorkspace lands on home without loading an arbitrary chat', async () => {
    const store = useProjectStore()
    store.projects = [
      { project_id: 'p-personal', name: 'Proj Personal', workspace: 'personal', context: '', created_at: '', order: 0, vault_folder: '' },
      { project_id: 'p-work', name: 'Proj Work', workspace: 'work', context: '', created_at: '', order: 0, vault_folder: '' },
    ]
    store.chats = [
      { chat_id: 'c-personal', project_id: 'p-personal', title: 'Chat Personal', model: '', provider: 'claude', mode: '', session_id: '', created_at: '', archived: false },
      { chat_id: 'c-work', project_id: 'p-work', title: 'Chat Work', model: '', provider: 'claude', mode: '', session_id: '', created_at: '', archived: false },
    ]
    store.activeWorkspace = 'work'
    store.activeChatId = 'c-work'

    apiGet.mockImplementation((path: string) => {
      if (path.startsWith('/api/chats/c-personal/messages')) {
        return new Promise(() => {}) // a transcript that would block forever
      }
      return Promise.resolve([])
    })

    await store.switchWorkspace('personal')

    expect(store.activeWorkspace).toBe('personal')
    expect(store.activeChatId).toBeNull()
    expect(routerPush).toHaveBeenCalledWith('/')
    expect(apiGet).not.toHaveBeenCalledWith('/api/chats/c-personal/messages')
    expect(apiPost).not.toHaveBeenCalledWith('/api/chats/c-personal/read', {})
  })

  test('cross-workspace new chat does not wait for the target workspace history', async () => {
    const store = useProjectStore()
    store.projects = [
      { project_id: 'p-personal', name: 'General', workspace: 'personal', context: '', created_at: '', order: 0, vault_folder: '' },
      { project_id: 'p-work', name: 'General', workspace: 'work', context: '', created_at: '', order: 0, vault_folder: '' },
    ]
    store.chats = [
      { chat_id: 'c-personal-old', project_id: 'p-personal', title: 'Long chat', model: '', provider: 'claude', mode: '', session_id: '', created_at: '', archived: false },
      { chat_id: 'c-work', project_id: 'p-work', title: 'Work chat', model: '', provider: 'claude', mode: '', session_id: '', created_at: '', archived: false },
    ]
    store.activeWorkspace = 'work'
    store.activeChatId = 'c-work'
    apiGet.mockImplementation((path: string) => {
      if (path.startsWith('/api/chats/c-personal-old/messages')) {
        return new Promise(() => {})
      }
      return Promise.resolve([])
    })
    apiPost.mockImplementation((path: string) => {
      if (path === '/api/projects/p-personal/chats') {
        return Promise.resolve({
          chat_id: 'c-personal-new',
          project_id: 'p-personal',
          title: 'New Chat',
          model: '',
          provider: 'claude',
          mode: '',
          session_id: '',
          created_at: '',
          archived: false,
        })
      }
      return Promise.resolve({})
    })

    await store.switchWorkspace('personal')
    await store.createChat('p-personal')
    await vi.waitFor(() => expect(store.activeChatId).toBe('c-personal-new'))

    expect(apiPost).toHaveBeenCalledWith('/api/projects/p-personal/chats', { title: 'New Chat' })
    expect(apiGet).not.toHaveBeenCalledWith('/api/chats/c-personal-old/messages')
  })

  test('switchWorkspace with transition false updates workspace, opens no chat and does not redirect', async () => {
    const store = useProjectStore()
    store.projects = [
      { project_id: 'p-personal', name: 'Proj Personal', workspace: 'personal', context: '', created_at: '', order: 0, vault_folder: '' },
      { project_id: 'p-work', name: 'Proj Work', workspace: 'work', context: '', created_at: '', order: 0, vault_folder: '' },
    ]
    store.chats = [
      { chat_id: 'c-personal', project_id: 'p-personal', title: 'Chat Personal', model: '', provider: 'claude', mode: '', session_id: '', created_at: '', archived: false },
      { chat_id: 'c-work', project_id: 'p-work', title: 'Chat Work', model: '', provider: 'claude', mode: '', session_id: '', created_at: '', archived: false },
    ]
    store.activeWorkspace = 'work'
    store.activeChatId = 'c-work'

    routerPush.mockClear()
    apiPost.mockClear()

    await store.switchWorkspace('personal', { transition: false })

    expect(store.activeWorkspace).toBe('personal')
    expect(store.activeChatId).toBeNull()
    expect(routerPush).not.toHaveBeenCalled()
    expect(apiPost).not.toHaveBeenCalled()
  })

  test('switchWorkspace asks the settings guard first and stays when it declines', async () => {
    const store = useProjectStore()
    store.activeWorkspace = 'work'
    const guard = vi.fn().mockResolvedValue(false)
    store.setWorkspaceSwitchGuard(guard)

    expect(await store.switchWorkspace('personal', { transition: false })).toBe(false)
    expect(guard).toHaveBeenCalledWith('work')
    expect(store.activeWorkspace).toBe('work')

    guard.mockResolvedValue(true)
    expect(await store.switchWorkspace('personal', { transition: false })).toBe(true)
    expect(store.activeWorkspace).toBe('personal')
    // Already there counts as switched.
    expect(await store.switchWorkspace('personal', { transition: false })).toBe(true)

    store.setWorkspaceSwitchGuard(null)
    await store.switchWorkspace('work', { transition: false })
    expect(guard).toHaveBeenCalledTimes(2)
    expect(store.activeWorkspace).toBe('work')
  })

  test('clearWorkspaceSwitchGuard only clears the guard that is still installed', async () => {
    const store = useProjectStore()
    store.activeWorkspace = 'work'
    const older = vi.fn().mockResolvedValue(false)
    const newer = vi.fn().mockResolvedValue(false)
    store.setWorkspaceSwitchGuard(older)
    store.setWorkspaceSwitchGuard(newer)
    store.clearWorkspaceSwitchGuard(older)
    expect(await store.switchWorkspace('personal', { transition: false })).toBe(false)
    expect(newer).toHaveBeenCalled()
    store.clearWorkspaceSwitchGuard(newer)
    expect(await store.switchWorkspace('personal', { transition: false })).toBe(true)
  })

  test('registered workspace guards run after the settings guard, in order', async () => {
    const store = useProjectStore()
    store.activeWorkspace = 'work'
    const calls: string[] = []
    const settings = vi.fn(async () => {
      calls.push('settings')
      return true
    })
    store.setWorkspaceSwitchGuard(settings)
    const unregisterFirst = store.registerWorkspaceSwitchGuard(async (from) => {
      calls.push(`first:${from}`)
      return true
    })
    store.registerWorkspaceSwitchGuard(async () => {
      calls.push('second')
      return true
    })

    expect(await store.switchWorkspace('personal', { transition: false })).toBe(true)
    // The slot belongs to Settings and keeps its place; the registry is what
    // an in-session overlay adds beside it.
    expect(calls).toEqual(['settings', 'first:work', 'second'])
    expect(store.activeWorkspace).toBe('personal')
    unregisterFirst()
    store.setWorkspaceSwitchGuard(null)
  })

  test('a registered guard that declines keeps the workspace and stops the later ones', async () => {
    const store = useProjectStore()
    store.activeWorkspace = 'work'
    const later = vi.fn(async () => true)
    store.registerWorkspaceSwitchGuard(async () => false)
    store.registerWorkspaceSwitchGuard(later)

    expect(await store.switchWorkspace('personal', { transition: false })).toBe(false)
    expect(later).not.toHaveBeenCalled()
    expect(store.activeWorkspace).toBe('work')
  })

  test('a registered guard is removed by the function registering it returned', async () => {
    const store = useProjectStore()
    store.activeWorkspace = 'work'
    const guard = vi.fn(async () => false)
    const unregister = store.registerWorkspaceSwitchGuard(guard)

    unregister()
    expect(await store.switchWorkspace('personal', { transition: false })).toBe(true)
    expect(guard).not.toHaveBeenCalled()
    expect(store.activeWorkspace).toBe('personal')
  })

  test('a predicate that turns false while a guard is pending stops the switch from applying', async () => {
    const store = useProjectStore()
    store.activeWorkspace = 'work'
    store.activeChatId = 'c-open'
    window.localStorage.setItem('ciao-active-workspace', 'work')
    let release: (allowed: boolean) => void = () => {}
    store.registerWorkspaceSwitchGuard(() => new Promise<boolean>(resolve => { release = resolve }))
    let current = true

    const switching = store.switchWorkspace('personal', { transition: false, isCurrent: () => current })
    // The route moved on (A then B) while A's guard was still asking.
    current = false
    release(true)

    expect(await switching).toBe(false)
    expect(store.activeWorkspace).toBe('work')
    expect(store.activeChatId).toBe('c-open')
    expect(window.localStorage.getItem('ciao-active-workspace')).toBe('work')
  })

  test('a predicate that is already false returns before any guard or fast path', async () => {
    const store = useProjectStore()
    store.activeWorkspace = 'work'
    const guard = vi.fn(async () => true)
    store.registerWorkspaceSwitchGuard(guard)

    expect(await store.switchWorkspace('personal', { transition: false, isCurrent: () => false })).toBe(false)
    // Even a switch to the workspace already active reports the stale caller.
    expect(await store.switchWorkspace('work', { transition: false, isCurrent: () => false })).toBe(false)
    expect(guard).not.toHaveBeenCalled()
    expect(store.activeWorkspace).toBe('work')
  })

  test('a declining settings guard stops the registered guards', async () => {
    const store = useProjectStore()
    store.activeWorkspace = 'work'
    const registered = vi.fn(async () => true)
    store.setWorkspaceSwitchGuard(async () => false)
    store.registerWorkspaceSwitchGuard(registered)

    expect(await store.switchWorkspace('personal', { transition: false })).toBe(false)
    expect(registered).not.toHaveBeenCalled()
    expect(store.activeWorkspace).toBe('work')
    store.setWorkspaceSwitchGuard(null)
  })

  test('a cross-workspace project open asks the registered guards first', async () => {
    const store = useProjectStore()
    store.projects = [
      { project_id: 'p-personal', name: 'General', workspace: 'personal', context: '', created_at: '', order: 0, vault_folder: '' },
      { project_id: 'p-work', name: 'General', workspace: 'work', context: '', created_at: '', order: 0, vault_folder: '' },
    ]
    store.chats = [
      { chat_id: 'c-work', project_id: 'p-work', title: 'Work chat', model: '', provider: 'claude', mode: '', session_id: '', created_at: '', archived: false },
    ]
    store.activeWorkspace = 'work'
    store.registerWorkspaceSwitchGuard(async () => false)

    // Cmd+T into another workspace is a switch like any other: an overlay that
    // refuses to close must keep the workspace it is drawing.
    await expect(store.newChatInProject('p-personal')).resolves.toBeUndefined()
    expect(store.activeWorkspace).toBe('work')
    expect(apiPost).not.toHaveBeenCalledWith('/api/projects/p-personal/chats', expect.anything())
  })

  test('a chat in another workspace is not opened while a guard refuses the switch', async () => {
    const store = useProjectStore()
    store.projects = [
      { project_id: 'p-personal', name: 'General', workspace: 'personal', context: '', created_at: '', order: 0, vault_folder: '' },
      { project_id: 'p-work', name: 'General', workspace: 'work', context: '', created_at: '', order: 0, vault_folder: '' },
    ]
    store.chats = [
      { chat_id: 'c-personal', project_id: 'p-personal', title: 'Personal chat', model: '', provider: 'claude', mode: '', session_id: '', created_at: '', archived: false },
      { chat_id: 'c-work', project_id: 'p-work', title: 'Work chat', model: '', provider: 'claude', mode: '', session_id: '', created_at: '', archived: false },
    ]
    store.activeWorkspace = 'personal'
    store.activeChatId = 'c-personal'
    store.registerWorkspaceSwitchGuard(async () => false)

    // A sidebar row, a toast or a deep link into the other workspace is a
    // switch too: opening its chat would draw it under the overlay that just
    // refused to close.
    await store.switchChat('c-work')

    expect(store.activeWorkspace).toBe('personal')
    expect(store.activeChatId).toBe('c-personal')
    expect(routerPush).not.toHaveBeenCalledWith('/chat/c-work')
  })

  test('a chat switch a guard refuses leaves the open chat and the route alone', async () => {
    const store = useProjectStore()
    store.projects = [
      { project_id: 'p-personal', name: 'General', workspace: 'personal', context: '', created_at: '', order: 0, vault_folder: '' },
    ]
    store.chats = [
      { chat_id: 'c1', project_id: 'p-personal', title: 'Chat 1', model: '', provider: 'claude', mode: '', session_id: '', created_at: '', archived: false },
      { chat_id: 'c2', project_id: 'p-personal', title: 'Chat 2', model: '', provider: 'claude', mode: '', session_id: '', created_at: '', archived: false },
    ]
    store.activeWorkspace = 'personal'
    store.activeChatId = 'c1'
    // Same workspace, so nothing here is a workspace switch: the guard is about
    // the view a surface is drawing, and a chat switch replaces that view.
    store.registerWorkspaceSwitchGuard(async () => false)

    await store.switchChat('c2')

    // The draft kept the route, so the chat under it must not move either: a
    // switched activeChatId under an unchanged URL is the half-state this test
    // exists to prevent.
    expect(store.activeChatId).toBe('c1')
    expect(routerPush).not.toHaveBeenCalledWith('/chat/c2')
  })

  test('deleteChat on active chat transitions to first chat of current workspace', async () => {
    const store = useProjectStore()
    store.projects = [
      { project_id: 'p1', name: 'Proj 1', workspace: 'personal', context: '', created_at: '', order: 0, vault_folder: '' },
    ]
    store.chats = [
      { chat_id: 'c1', project_id: 'p1', title: 'Chat 1', model: '', provider: 'claude', mode: '', session_id: '', created_at: '', archived: false },
      { chat_id: 'c2', project_id: 'p1', title: 'Chat 2', model: '', provider: 'claude', mode: '', session_id: '', created_at: '', archived: false },
    ]
    store.activeWorkspace = 'personal'
    store.activeChatId = 'c1'

    apiGet.mockResolvedValue([]) // loadMessages mock response

    await store.deleteChat('c1')

    expect(store.chats.find(c => c.chat_id === 'c1')).toBeUndefined()
    expect(store.activeChatId).toBe('c2')
    expect(routerPush).toHaveBeenCalledWith('/chat/c2')
    expect(apiPost).toHaveBeenCalledWith('/api/chats/c2/read', {})
  })

  test('deleteChat keeps socket and beside pane when the server refuses', async () => {
    // The server answers 409 while the chat is still stopping: nothing about
    // the chat is gone, so its socket and beside pane must stay as they were.
    const store = useProjectStore()
    store.projects = [
      { project_id: 'p1', name: 'Proj 1', workspace: 'personal', context: '', created_at: '', order: 0, vault_folder: '' },
    ]
    store.chats = [
      { chat_id: 'c1', project_id: 'p1', title: 'Chat 1', model: '', provider: 'claude', mode: '', session_id: '', created_at: '', archived: false },
      { chat_id: 'c2', project_id: 'p1', title: 'Chat 2', model: '', provider: 'claude', mode: '', session_id: '', created_at: '', archived: false },
    ]
    store.activeWorkspace = 'personal'
    store.activeChatId = 'c2'
    apiGet.mockResolvedValue([])
    store.connectWs('c1')
    store.besideChatId = 'c1'
    const socketsBefore = fakeSockets.length
    apiDel.mockRejectedValue(new Error('This chat is still stopping. Try again when stopping finishes.'))

    await expect(store.deleteChat('c1')).rejects.toThrow('still stopping')

    expect(store.chats.find(c => c.chat_id === 'c1')).toBeDefined()
    expect(store.besideChatId).toBe('c1')
    expect(fakeSockets.length).toBe(socketsBefore)
    expect(fakeSockets[0].readyState).toBe(FakeWebSocket.OPEN)
    expect(store.activeChatId).toBe('c2')
  })

  test('deleteChat clears any lingering draft for the deleted chat', async () => {
    // A deliberate delete is never a sweep casualty: clear its draft key
    // immediately so a later reconciliation pass never mistakes it for one (#277).
    const store = useProjectStore()
    store.projects = [
      { project_id: 'p1', name: 'Proj 1', workspace: 'personal', context: '', created_at: '', order: 0, vault_folder: '' },
    ]
    store.chats = [
      { chat_id: 'c1', project_id: 'p1', title: 'Chat 1', model: '', provider: 'claude', mode: '', session_id: '', created_at: '', archived: false },
    ]
    store.activeChatId = null
    localStorage.setItem('ciao-chat-drafts', JSON.stringify({ c1: 'leftover text' }))
    apiGet.mockResolvedValue([])

    await store.deleteChat('c1', { selectNext: false })

    expect(localStorageData['ciao-chat-drafts']).toBeUndefined()
  })

  test('deleteProject on project with active chat transitions to first chat of workspace', async () => {
    const store = useProjectStore()
    store.projects = [
      { project_id: 'p1', name: 'Proj 1', workspace: 'personal', context: '', created_at: '', order: 0, vault_folder: '' },
      { project_id: 'p2', name: 'Proj 2', workspace: 'personal', context: '', created_at: '', order: 0, vault_folder: '' },
    ]
    store.chats = [
      { chat_id: 'c1', project_id: 'p1', title: 'Chat 1', model: '', provider: 'claude', mode: '', session_id: '', created_at: '', archived: false },
      { chat_id: 'c2', project_id: 'p2', title: 'Chat 2', model: '', provider: 'claude', mode: '', session_id: '', created_at: '', archived: false },
    ]
    store.activeWorkspace = 'personal'
    store.activeChatId = 'c1'

    apiGet.mockResolvedValue([]) // loadMessages mock response

    await store.deleteProject('p1')

    expect(store.projects.find(p => p.project_id === 'p1')).toBeUndefined()
    expect(store.chats.find(c => c.project_id === 'p1')).toBeUndefined()
    expect(store.activeChatId).toBe('c2')
    expect(routerPush).toHaveBeenCalledWith('/chat/c2')
    expect(apiPost).toHaveBeenCalledWith('/api/chats/c2/read', {})
  })

  test('deleteProject clears drafts for every chat it cascades away', async () => {
    const store = useProjectStore()
    store.projects = [
      { project_id: 'p1', name: 'Proj 1', workspace: 'personal', context: '', created_at: '', order: 0, vault_folder: '' },
    ]
    store.chats = [
      { chat_id: 'c1', project_id: 'p1', title: 'Chat 1', model: '', provider: 'claude', mode: '', session_id: '', created_at: '', archived: false },
      { chat_id: 'c2', project_id: 'p1', title: 'Chat 2', model: '', provider: 'claude', mode: '', session_id: '', created_at: '', archived: false },
    ]
    store.activeChatId = null
    localStorage.setItem('ciao-chat-drafts', JSON.stringify({ c1: 'draft one', c2: 'draft two' }))

    await store.deleteProject('p1')

    expect(localStorageData['ciao-chat-drafts']).toBeUndefined()
  })

  test('deleteProject asks for the vault entry to go too and returns the report', async () => {
    // A vault-backed project is deleted with its folder, so the request asks
    // for it explicitly; the report tells the UI what was cleaned up.
    const store = useProjectStore()
    store.projects = [
      { project_id: 'p1', name: 'Proj 1', workspace: 'personal', context: '', created_at: '', order: 0, vault_folder: 'proj-1' },
    ]
    store.chats = []
    store.activeChatId = null
    const report = {
      ok: true,
      vault_entry_removed: true,
      removed_notes: 2,
      removed_files: 3,
      edited_backlinks: ['memory-vault/personal/Notes/Ref.md'],
    }
    apiDel.mockResolvedValue(report)

    const result = await store.deleteProject('p1')

    expect(apiDel).toHaveBeenCalledWith('/api/projects/p1?delete_vault=1')
    expect(result).toEqual(report)
    expect(store.projects.find(p => p.project_id === 'p1')).toBeUndefined()
  })

  test('keeps the affected record when an action fails outside its own page', () => {
    const store = useProjectStore()
    history.replaceState({}, '', '/tasks/t-12?token=private#unrelated')
    try {
      const page = store.pushErrorToast('Task failed', 'boom')
      expect(page.errorSource?.page).toBe('/tasks/t-12')
      const sidebar = store.pushErrorToast('Archive failed', 'boom', { source: { chatId: 'chat-other' } })
      expect(sidebar.errorSource?.chatId).toBe('chat-other')
      expect(sidebar.errorSource?.page).toBeUndefined()
    } finally {
      history.replaceState({}, '', '/')
    }
  })

  test('fixError sends the error and original records to General in the source workspace', async () => {
    const store = useProjectStore()
    store.projects = [
      { project_id: 'pg', name: 'General', workspace: 'personal', context: '', created_at: '', order: 0, vault_folder: 'general', is_auto: true },
      { project_id: 'pother', name: 'General', workspace: 'work', context: '', created_at: '', order: 0, vault_folder: 'general', is_auto: true },
    ]
    store.activeWorkspace = 'personal'
    apiGet.mockResolvedValue([]) // loadMessages / loadSubagents
    apiPost.mockResolvedValue({
      chat_id: 'c-fix', project_id: 'pg', title: 'Fix error', model: '',
      provider: 'claude', mode: '', session_id: '', created_at: '', archived: false,
    })

    vi.useFakeTimers()
    try {
      store.chats = [{ chat_id: 'c-origin', project_id: 'pg', schedule_id: 'routine-1',
        helper: { kind: 'task_delegation', task_id: 'task-42', attempt_id: 'attempt-2', task_revision: 'r1' },
      } as ChatInfo]
      const toast = store.pushErrorToast('Send failed', 'Error: boom', { source: { chatId: 'c-origin' } })
      store.activeWorkspace = 'work'
      const chat = await store.fixError({ errorText: 'Error: boom', context: 'I clicked send', source: toast.errorSource })
      expect(chat?.chat_id).toBe('c-fix')
      // The socket opens async (switchChat awaits a dynamic import), so sendMessage
      // defers the first send by 500ms — advance timers to flush it.
      await vi.advanceTimersByTimeAsync(600)
    } finally {
      vi.useRealTimers()
    }

    expect(apiPost).toHaveBeenCalledWith('/api/projects/pg/chats', { title: 'Fix error' })

    // The fix prompt (with the error log + approval-gated GitHub-issue fallback) was sent over the WS.
    const sent = fakeSockets.flatMap(s => (s.send as Mock).mock.calls.map((c: unknown[]) => String(c[0])))
    const fixMsg = sent.find(m => m.includes('Error: boom'))
    expect(fixMsg).toBeTruthy()
    expect(fixMsg).toContain('ask for my approval')
    expect(fixMsg).toContain('gh auth login')
    expect(fixMsg).toContain('I clicked send')
    for (const id of ['c-origin', 'task-42', 'attempt-2', 'routine-1', 'pg', 'personal']) {
      expect(fixMsg).toContain(id)
    }
  })

  test('fixError surfaces an error toast when the workspace has no General project', async () => {
    const store = useProjectStore()
    store.projects = [
      { project_id: 'p1', name: 'Proj 1', workspace: 'personal', context: '', created_at: '', order: 0, vault_folder: '' },
    ]
    store.activeWorkspace = 'personal'

    const chat = await store.fixError({ errorText: 'Error: boom' })

    expect(chat).toBeUndefined()
    expect(apiPost).not.toHaveBeenCalled()
    expect(store.toasts.some(t => t.variant === 'error')).toBe(true)
  })

  test('restoreDraft reopens the text in its original project and clears the old key', async () => {
    const store = useProjectStore()
    store.projects = [
      { project_id: 'p1', name: 'Proj 1', workspace: 'personal', context: '', created_at: '', order: 0, vault_folder: '' },
    ]
    store.activeWorkspace = 'personal'
    localStorage.setItem('ciao-chat-drafts', JSON.stringify({ 'dead-chat': { text: 'recover me', projectId: 'p1', updatedAt: Date.now() } }))
    apiGet.mockResolvedValue([])
    apiPost.mockResolvedValue({
      chat_id: 'c-new', project_id: 'p1', title: 'New Chat', model: '',
      provider: 'claude', mode: '', session_id: '', created_at: '', archived: false,
    })

    vi.useFakeTimers()
    try {
      await store.restoreDraft({ originalChatId: 'dead-chat', projectId: 'p1', text: 'recover me' })
      await vi.advanceTimersByTimeAsync(600)
    } finally {
      vi.useRealTimers()
    }

    expect(apiPost).toHaveBeenCalledWith('/api/projects/p1/chats', { title: 'New Chat' })
    const drafts = JSON.parse(localStorageData['ciao-chat-drafts'] || '{}')
    expect(drafts['dead-chat']).toBeUndefined()
    expect(drafts['c-new']?.text).toBe('recover me')
  })

  test('restoreDraft falls back to General when the original project is gone', async () => {
    const store = useProjectStore()
    store.projects = [
      { project_id: 'pg', name: 'General', workspace: 'personal', context: '', created_at: '', order: 0, vault_folder: 'general', is_auto: true },
    ]
    store.activeWorkspace = 'personal'
    apiGet.mockResolvedValue([])
    apiPost.mockResolvedValue({
      chat_id: 'c-new', project_id: 'pg', title: 'New Chat', model: '',
      provider: 'claude', mode: '', session_id: '', created_at: '', archived: false,
    })

    vi.useFakeTimers()
    try {
      await store.restoreDraft({ originalChatId: 'dead-chat', projectId: 'deleted-project', text: 'recover me' })
      await vi.advanceTimersByTimeAsync(600)
    } finally {
      vi.useRealTimers()
    }

    expect(apiPost).toHaveBeenCalledWith('/api/projects/pg/chats', { title: 'New Chat' })
  })

  test('restoreDraft throws when there is nothing to restore into', async () => {
    const store = useProjectStore()
    store.projects = [
      { project_id: 'p1', name: 'Proj 1', workspace: 'personal', context: '', created_at: '', order: 0, vault_folder: '' },
    ]
    store.activeWorkspace = 'personal'

    await expect(
      store.restoreDraft({ originalChatId: 'dead-chat', projectId: 'deleted-project', text: 'recover me' }),
    ).rejects.toThrow()
    expect(apiPost).not.toHaveBeenCalled()
  })

  test('newChatInProject creates the chat in the chosen project and switches to its workspace', async () => {
    const store = useProjectStore()
    store.projects = [
      { project_id: 'p-home', name: 'General', workspace: 'home', is_auto: true, context: '', created_at: '', order: 0, vault_folder: '' },
      { project_id: 'p-client', name: 'General', workspace: 'client', is_auto: true, context: '', created_at: '', order: 0, vault_folder: '' },
    ]
    store.activeWorkspace = 'home'
    const chat: ChatInfo = { chat_id: 'c-new', project_id: 'p-client', title: 'New Chat', model: 'sonnet', provider: 'claude', mode: 'default', session_id: '', created_at: '', archived: false }
    apiPost.mockResolvedValue(chat)

    const created = await store.newChatInProject('p-client')

    expect(created?.chat_id).toBe('c-new')
    expect(apiPost).toHaveBeenCalledWith('/api/projects/p-client/chats', { title: expect.any(String) })
    expect(store.activeWorkspace).toBe('client')
    await vi.waitFor(() => expect(store.activeChatId).toBe('c-new'))
  })

  test('newChatInProject creates the chat in the same workspace General without switching', async () => {
    const store = useProjectStore()
    store.projects = [
      { project_id: 'p-home', name: 'General', workspace: 'home', is_auto: true, context: '', created_at: '', order: 0, vault_folder: '' },
      { project_id: 'p-other', name: 'Notes', workspace: 'home', context: '', created_at: '', order: 0, vault_folder: '' },
    ]
    store.activeWorkspace = 'home'
    const chat: ChatInfo = { chat_id: 'c-new', project_id: 'p-other', title: 'New Chat', model: 'sonnet', provider: 'claude', mode: 'default', session_id: '', created_at: '', archived: false }
    apiPost.mockResolvedValue(chat)

    const created = await store.newChatInProject('p-other')

    expect(created?.chat_id).toBe('c-new')
    expect(apiPost).toHaveBeenCalledWith('/api/projects/p-other/chats', { title: expect.any(String) })
    expect(store.activeWorkspace).toBe('home')
  })

  test('newChatInProject puts the workspace back when creation fails', async () => {
    const store = useProjectStore()
    store.projects = [
      { project_id: 'p-home', name: 'General', workspace: 'home', is_auto: true, context: '', created_at: '', order: 0, vault_folder: '' },
      { project_id: 'p-client', name: 'General', workspace: 'client', is_auto: true, context: '', created_at: '', order: 0, vault_folder: '' },
    ] as unknown as typeof store.projects
    store.activeWorkspace = 'home'
    store.activeChatId = 'c-old'
    apiPost.mockRejectedValue(new Error('nope'))

    // The switch is committed before the POST, so a rejected creation used to
    // leave the app scoped to 'client' while still showing the 'home' chat it
    // had just disconnected.
    await expect(store.newChatInProject('p-client')).rejects.toThrow('nope')

    expect(store.activeWorkspace).toBe('home')
    expect(store.activeChatId).toBe('c-old')
  })

  test('newChatInProject surfaces a toast when the project is not found', async () => {
    const store = useProjectStore()
    store.projects = [
      { project_id: 'p-notes', name: 'Notes', workspace: 'home', context: '', created_at: '', order: 0, vault_folder: '' },
    ]
    store.activeWorkspace = 'home'

    const created = await store.newChatInProject('missing')

    expect(created).toBeUndefined()
    expect(apiPost).not.toHaveBeenCalled()
    expect(store.toasts.at(-1)).toMatchObject({ title: 'Cannot open a new chat' })
  })
})

/** Lets the boot's unawaited orphan offer run to the end. */
const settle = () => new Promise<void>(resolve => setTimeout(resolve, 0))

describe('orphaned draft recovery on load', () => {
  test('fetchAll on first boot offers a toast for a draft whose chat is gone', async () => {
    const store = useProjectStore()
    store.projects = [
      { project_id: 'p1', name: 'Proj 1', workspace: 'personal', context: '', created_at: '', order: 0, vault_folder: '' },
    ]
    localStorage.setItem('ciao-chat-drafts', JSON.stringify({ 'dead-chat': { text: 'stranded text', projectId: 'p1', updatedAt: Date.now() } }))
    apiGet.mockImplementation((path: string) => {
      if (path === '/api/workspaces') return Promise.resolve({ workspaces: [], active: 'personal', provider_options: [] })
      if (path === '/api/projects') return Promise.resolve(store.projects)
      if (path === '/api/chats?active_only=1') return Promise.resolve([]) // dead-chat no longer exists server-side
      return Promise.resolve([])
    })

    await store.fetchAll()

    // The offer is not awaited by the boot, so it lands after fetchAll returns.
    await vi.waitFor(() => expect(store.toasts.some(t => t.restoreDraft?.originalChatId === 'dead-chat')).toBe(true))
    const toast = store.toasts.find(t => t.restoreDraft?.originalChatId === 'dead-chat')
    expect(toast).toBeTruthy()
    expect(toast?.body).toContain('stranded text')
    // Not cleared yet — only on successful restore or explicit dismissal, so
    // a reload before either happens re-offers it instead of losing it (#277).
    expect(JSON.parse(localStorageData['ciao-chat-drafts'] || '{}')['dead-chat']).toBeTruthy()
  })

  test('does not re-offer the same orphaned draft on a later in-session refresh', async () => {
    const store = useProjectStore()
    localStorage.setItem('ciao-chat-drafts', JSON.stringify({ 'dead-chat': { text: 'stranded text', projectId: 'p1', updatedAt: Date.now() } }))
    apiGet.mockImplementation((path: string) => {
      if (path === '/api/workspaces') return Promise.resolve({ workspaces: [], active: 'personal', provider_options: [] })
      if (path === '/api/projects') return Promise.resolve([])
      if (path === '/api/chats?active_only=1') return Promise.resolve([])
      return Promise.resolve([])
    })

    await store.fetchAll()
    store.toasts = []
    await store.fetchAll()
    await settle()

    expect(store.toasts.some(t => t.restoreDraft)).toBe(false)
  })

  test('ignores a draft whose chat still exists', async () => {
    const store = useProjectStore()
    localStorage.setItem('ciao-chat-drafts', JSON.stringify({ 'live-chat': { text: 'still typing', projectId: 'p1', updatedAt: Date.now() } }))
    apiGet.mockImplementation((path: string) => {
      if (path === '/api/workspaces') return Promise.resolve({ workspaces: [], active: 'personal', provider_options: [] })
      if (path === '/api/projects') return Promise.resolve([])
      if (path === '/api/chats?active_only=1') return Promise.resolve([
        { chat_id: 'live-chat', project_id: 'p1', title: 'New Chat', model: '', provider: 'claude', mode: '', session_id: '', created_at: '', archived: false },
      ])
      return Promise.resolve([])
    })

    await store.fetchAll()
    await settle()

    expect(store.toasts.some(t => t.restoreDraft)).toBe(false)
  })

  test('does not offer a draft whose chat is archived, not gone', async () => {
    // The boot's list is active chats only, so an archived chat's draft looks like
    // an orphan there. The full list is what says the chat still exists.
    const store = useProjectStore()
    store.projects = [
      { project_id: 'p1', name: 'Proj 1', workspace: 'personal', context: '', created_at: '', order: 0, vault_folder: '' },
    ]
    localStorage.setItem('ciao-chat-drafts', JSON.stringify({ 'archived-chat': { text: 'kept draft', projectId: 'p1', updatedAt: Date.now() } }))
    apiGet.mockImplementation((path: string) => {
      if (path === '/api/workspaces') return Promise.resolve({ workspaces: [], active: 'personal', provider_options: [] })
      if (path === '/api/projects') return Promise.resolve(store.projects)
      if (path === '/api/chats?active_only=1') return Promise.resolve([])
      if (path === '/api/chats') return Promise.resolve([
        { chat_id: 'archived-chat', project_id: 'p1', title: 'Old', model: '', provider: 'claude', mode: '', session_id: '', created_at: '', archived: true },
      ])
      return Promise.resolve([])
    })

    await store.fetchAll()
    await settle()

    expect(store.toasts.some(t => t.restoreDraft)).toBe(false)
    expect(apiGet).toHaveBeenCalledWith('/api/chats')
  })

  test('offers nothing when the full chat list cannot be read', async () => {
    const store = useProjectStore()
    localStorage.setItem('ciao-chat-drafts', JSON.stringify({ 'dead-chat': { text: 'maybe archived', projectId: 'p1', updatedAt: Date.now() } }))
    apiGet.mockImplementation((path: string) => {
      if (path === '/api/workspaces') return Promise.resolve({ workspaces: [], active: 'personal', provider_options: [] })
      if (path === '/api/projects') return Promise.resolve([])
      if (path === '/api/chats?active_only=1') return Promise.resolve([])
      if (path === '/api/chats') return Promise.reject(new Error('offline'))
      return Promise.resolve([])
    })

    await store.fetchAll()
    await settle()

    expect(store.toasts.some(t => t.restoreDraft)).toBe(false)
  })

  test('makes no full-list request when no draft is a candidate', async () => {
    const store = useProjectStore()
    apiGet.mockImplementation((path: string) => {
      if (path === '/api/workspaces') return Promise.resolve({ workspaces: [], active: 'personal', provider_options: [] })
      if (path === '/api/projects') return Promise.resolve([])
      if (path === '/api/chats?active_only=1') return Promise.resolve([])
      return Promise.resolve([])
    })

    await store.fetchAll()
    await settle()

    expect(apiGet).not.toHaveBeenCalledWith('/api/chats')
  })
})

describe('update-available notification', () => {
  test('checkPackageStatus sets packageStatus and toasts once per new version', async () => {
    const store = useProjectStore()
    apiGet.mockImplementation((path: string) => {
      if (path === '/api/package/status') {
        return Promise.resolve({
          current_version: '0.9.1', latest_version: '9.9.9', update_available: true, mode: 'bundled_app',
        })
      }
      return Promise.resolve({})
    })

    await store.checkPackageStatus()

    expect(store.packageStatus?.update_available).toBe(true)
    const toast = store.toasts.find(t => t.title === 'Update available')
    expect(toast).toBeTruthy()
    expect(toast?.body).toContain('9.9.9')

    // A second check for the same version must not toast again.
    store.toasts.length = 0
    await store.checkPackageStatus()
    expect(store.toasts.some(t => t.title === 'Update available')).toBe(false)
  })

  test('checkPackageStatus does not toast when already up to date', async () => {
    const store = useProjectStore()
    apiGet.mockImplementation((path: string) => {
      if (path === '/api/package/status') {
        return Promise.resolve({
          current_version: '0.9.1', latest_version: '0.9.1', update_available: false, mode: 'bundled_app',
        })
      }
      return Promise.resolve({})
    })

    await store.checkPackageStatus()

    expect(store.packageStatus?.update_available).toBe(false)
    expect(store.toasts.some(t => t.title === 'Update available')).toBe(false)
  })
})

test('a gws_health event is ignored', () => {
  const store = useProjectStore()
  store.connectEventsWs()
  const sock = fakeSockets[fakeSockets.length - 1]
  sock.onmessage?.({ data: JSON.stringify({ type: 'gws_health', profile: 'p', token_valid: false, token_error: '', title: 't', body: 'b' }) })
  expect(store.toasts).toHaveLength(0)
})

describe('conversation forks', () => {
  test('creates a fork with the selected history and switches to it', async () => {
    const store = useProjectStore()
    const sourceId = 'chat-source'
    const copied = [
      { role: 'user' as const, content: 'Question', timestamp: '', turn_index: 0 },
      { role: 'assistant' as const, content: 'Answer', timestamp: '' },
    ]
    store.chats = [{
      chat_id: sourceId,
      project_id: 'project-1',
      title: 'Original',
      model: 'opus',
      provider: 'claude',
      mode: 'auto',
      session_id: 'session-source',
      created_at: '',
      archived: false,
    }]
    store.messages[sourceId] = [...copied, {
      role: 'user',
      content: 'Later question',
      timestamp: '',
      turn_index: 1,
    }]
    store.activeChatId = sourceId
    apiGet.mockResolvedValue([])
    apiPost.mockImplementation((path: string) => {
      if (path === `/api/chats/${sourceId}/fork`) {
        return Promise.resolve({
          ...store.chats[0],
          chat_id: 'chat-fork',
          title: 'Original · Fork 1',
          session_id: '',
        })
      }
      return Promise.resolve({})
    })

    const fork = await store.forkChat(sourceId, copied, 0)

    expect(apiPost).toHaveBeenCalledWith(`/api/chats/${sourceId}/fork`, {
      messages: copied,
      turn_index: 0,
    })
    expect(fork.chat_id).toBe('chat-fork')
    expect(store.activeChatId).toBe('chat-fork')
    expect(store.messages['chat-fork']).toEqual(copied)
  })
})

describe('switchChat workspace alignment', () => {
  test('automatically switches activeWorkspace to match target chat workspace', async () => {
    apiGet.mockImplementation((url: string) => {
      if (url.includes('/messages')) return Promise.resolve([])
      return Promise.resolve([])
    })
    const store = useProjectStore()
    store.activeWorkspace = 'personal'
    store.projects = [
      { project_id: 'p-personal', name: 'Personal Proj', workspace: 'personal' } as unknown as ProjectInfo,
      { project_id: 'p-work', name: 'Work Proj', workspace: 'work' } as unknown as ProjectInfo,
    ]
    store.chats = [
      { chat_id: 'c-personal', project_id: 'p-personal', title: 'Personal Chat' } as unknown as ChatInfo,
      { chat_id: 'c-work', project_id: 'p-work', title: 'Work Chat' } as unknown as ChatInfo,
    ]

    await store.switchChat('c-work')

    expect(store.activeWorkspace).toBe('work')
    expect(store.activeChatId).toBe('c-work')
  })
})

describe('workspaceNeedsInput', () => {
  test('sums only the requested workspace and returns zero when clear', () => {
    const store = useProjectStore()
    store.projects = [
      { project_id: 'p-personal', name: 'Personal', workspace: 'personal' },
      { project_id: 'p-work', name: 'Work', workspace: 'work' },
    ] as unknown as ProjectInfo[]
    store.chats = [
      {
        chat_id: 'c-personal', project_id: 'p-personal', title: 'Personal', archived: false, local: true,
        pending_question: JSON.stringify({ questions: [{ question: 'Answer?' }] }),
      },
      {
        chat_id: 'c-work', project_id: 'p-work', title: 'Work', archived: false, local: true,
      },
    ] as unknown as ChatInfo[]

    expect(store.workspaceNeedsInput('personal')).toBe(1)
    expect(store.workspaceNeedsInput('work')).toBe(0)
    expect(store.workspaceNeedsInput('missing')).toBe(0)
  })
})

describe('attentionChatCount', () => {
  test('counts each non-archived unread or needs-input chat globally', () => {
    const store = useProjectStore()
    store.chats = [
      {
        chat_id: 'unread', project_id: 'p1', title: 'Unread', archived: false, local: true,
        last_activity_at: '2026-08-24T10:00:00Z', last_read_at: '2026-08-24T09:00:00Z',
      },
      {
        chat_id: 'needs-input', project_id: 'p2', title: 'Question', archived: false, local: true,
        pending_question: JSON.stringify({ questions: [{ question: 'Answer?' }] }),
      },
      {
        chat_id: 'archived-unread', project_id: 'p3', title: 'Archived', archived: true, local: true,
        last_activity_at: '2026-08-24T10:00:00Z', last_read_at: '2026-08-24T09:00:00Z',
      },
    ] as unknown as ChatInfo[]

    expect(store.attentionChatCount).toBe(2)
  })
})

describe('envelope history window', () => {
  test('reattaching during B ignores completed A and rebuilds B from its first delta', () => {
    const store = useProjectStore()
    const emit = (frame: object) => fakeSockets.at(-1)!.onmessage?.({ data: JSON.stringify(frame) })
    const a = [
      { type: 'RUN_STARTED', threadId: 'chat', runId: 'a' },
      { type: 'CUSTOM', name: 'ciao.user_echo', value: { text: 'first', turn_index: 0 } },
      { type: 'RUN_FINISHED', threadId: 'chat', runId: 'a', result: { text: 'same' } },
    ]
    const b = [
      { type: 'RUN_STARTED', threadId: 'chat', runId: 'b' },
      { type: 'CUSTOM', name: 'ciao.user_echo', value: { text: 'second', turn_index: 1 } },
      { type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: 'sa' },
    ]
    store.connectWs('chat')
    ;[...a, ...b].forEach(emit)
    store.disconnectWs('chat')
    store.connectWs('chat')
    a.forEach(emit)
    expect(store.streamingTextFor('chat')).toBe('sa')
    b.forEach(emit)
    emit({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: 'me' })
    expect(store.streamingTextFor('chat')).toBe('same')
    emit({ type: 'RUN_FINISHED', threadId: 'chat', runId: 'b', result: { text: 'same' } })
    expect(store.messages.chat.map(row => row.content)).toEqual(['first', 'same', 'second', 'same'])
  })

  test('an error arriving after an unfinished history page inherits the hydrated run ID', async () => {
    const store = useProjectStore()
    const start = { type: 'RUN_STARTED', threadId: 'chat', runId: 'in-flight' }
    const error = { type: 'RUN_ERROR', message: 'offline' }
    apiGet.mockResolvedValue({ events: [start, { type: 'CUSTOM', name: 'ciao.user_echo',
      value: { text: 'go', turn_index: 0 } }], total: 1, limit: 50, offset: 0 })
    store.connectWs('chat')
    await store.loadMessages('chat')
    const emit = (frame: object) => fakeSockets.at(-1)!.onmessage?.({ data: JSON.stringify(frame) })
    emit(error)
    store.disconnectWs('chat')
    store.connectWs('chat')
    emit(start)
    emit(error)
    expect(store.messages.chat.map(row => row.content)).toEqual(['go', 'Error: offline'])
  })

  test('live completion survives socket replacement, including an error with no runId', () => {
    const store = useProjectStore()
    const events = [
      { type: 'RUN_STARTED', threadId: 'chat', runId: 'failed' },
      { type: 'CUSTOM', name: 'ciao.user_echo', value: { text: 'first', turn_index: 0 } },
      { type: 'RUN_ERROR', message: 'failed' },
    ]
    const emit = (frame: object) => fakeSockets.at(-1)!.onmessage?.({ data: JSON.stringify(frame) })
    store.connectWs('chat')
    events.forEach(emit)
    store.disconnectWs('chat')
    store.connectWs('chat')
    events.forEach(emit)
    expect(store.messages.chat.map(row => row.content)).toEqual(['first', 'Error: failed'])
    expect(store.streaming.chat).toBe(false)
  })

  test('refreshing an unfinished run keeps a single compaction notice before the answer', async () => {
    const store = useProjectStore()
    const status = { type: 'CUSTOM', name: 'ciao.status', value: { message: 'Compacted context' } }
    const events: object[] = [
      { type: 'RUN_STARTED', threadId: 'chat', runId: 'r' },
      { type: 'CUSTOM', name: 'ciao.user_echo', value: { text: 'go', turn_index: 0 } },
      status,
    ]
    apiGet.mockResolvedValue({ events, total: 1, offset: 0, limit: 50 })
    await store.loadMessages('chat')
    await store.loadMessages('chat')
    expect(store.messages.chat.map(row => row.content)).toEqual(['go', 'Compacted context'])
    events.push(status, { type: 'RUN_FINISHED', threadId: 'chat', runId: 'r', result: { text: 'answer' } })
    await store.loadMessages('chat')
    expect(store.messages.chat.map(row => row.content)).toEqual(['go', 'Compacted context', 'answer'])
  })

  test('refresh inserts late workflow cards before the already indexed answer', async () => {
    const store = useProjectStore()
    const events: object[] = [
      { type: 'RUN_STARTED', threadId: 'chat', runId: 'r' },
      ...toolCall('Workflow', '', 'wf'),
      { type: 'RUN_FINISHED', threadId: 'chat', runId: 'r', result: { text: 'answer' } },
    ]
    apiGet.mockResolvedValue({ events, total: 1, offset: 0, limit: 50 })
    await store.loadMessages('chat')
    events.push(...toolCall('Agent', 'late', 'child', { workflow_tool_use_id: 'wf' }))
    await store.loadMessages('chat')
    await store.loadMessages('chat')
    expect(store.messages.chat.map(row => [row.content, row.run_row])).toEqual([
      ['⚙️ Workflow', 0], ['Subagent: late', 2], ['answer', 1],
    ])
  })

  test.each(['answer', 'empty', 'error'])('replayed completed run (%s) cannot touch the next turn', async kind => {
    const store = useProjectStore()
    const start = (runId: string) => ({ type: 'RUN_STARTED', threadId: 'chat', runId })
    const echo = (text: string, turn_index: number) => ({ type: 'CUSTOM', name: 'ciao.user_echo', value: { text, turn_index } })
    const a = [start('a'), echo('first', 0), ...toolCall('Read', 'one', 't'),
      kind === 'error' ? { type: 'RUN_ERROR', message: 'failed', ciao: { is_error: true } }
        : { type: 'RUN_FINISHED', threadId: 'chat', runId: 'a', result: { text: kind === 'empty' ? '' : 'ok' } }]
    const b = [start('b'), echo('second', 1)]
    apiGet.mockResolvedValue({ events: [...a, ...b], total: 2, offset: 0, limit: 50 })
    await store.loadMessages('chat')
    const before = store.messages.chat.map(row => row.content)
    store.connectWs('chat')
    const emit = (frame: object) => fakeSockets.at(-1)!.onmessage?.({ data: JSON.stringify(frame) })
    const reads = apiGet.mock.calls.length
    a.forEach(emit)
    expect(store.messages.chat.map(row => row.content)).toEqual(before)
    expect(store.unread.chat).toBeFalsy()
    expect(apiGet.mock.calls).toHaveLength(reads)
    b.forEach(emit)
    emit({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: 'next' })
    emit({ type: 'RUN_FINISHED', threadId: 'chat', runId: 'a', result: { text: 'old' } })
    expect(store.streamingTextFor('chat')).toBe('next')
    emit({ type: 'RUN_FINISHED', threadId: 'chat', runId: 'b', result: { text: 'next' } })
    expect(store.messages.chat.map(row => row.content)).toEqual([...before, 'next'])
  })

  test('a later page settles a suspended agent when its launch is paged in', async () => {
    const store = useProjectStore()
    const page = (offset: number, events: object[]) => ({ events, total: 2, offset, limit: 1, hasMore: !offset, nextOffset: offset ? null : 1 })
    const later = page(0, [
      { type: 'RUN_STARTED', threadId: 'chat', runId: 'two' },
      { type: 'SUBAGENT_ERROR', subagentRunId: 'agent', message: 'oops' },
      { type: 'TOOL_CALL_RESULT', messageId: 'm', toolCallId: 'agent', content: 'oops', ciao: { subagent_status: 'failed' } },
      { type: 'RUN_FINISHED', threadId: 'chat', runId: 'two', result: { text: 'later' } },
    ])
    apiGet.mockResolvedValueOnce(later).mockResolvedValueOnce(page(1, [
      { type: 'RUN_STARTED', threadId: 'chat', runId: 'one' },
      ...toolCall('Agent', 'check', 'agent'),
      { type: 'SUBAGENT_FINISHED', subagentRunId: 'agent', outcome: { type: 'suspended' } },
      { type: 'RUN_FINISHED', threadId: 'chat', runId: 'one', result: { text: 'sent' } },
    ])).mockResolvedValue(later)
    await store.loadMessages('chat')
    await store.loadOlderMessages('chat')
    expect(store.messages.chat[0].subagent?.state).toBe('failed')
    await store.loadMessages('chat')
    expect(store.messages.chat[0].subagent?.state).toBe('failed')
  })

  test('Stop releases the turn index for a new prompt, including after a missed cancellation and reload', async () => {
    const store = useProjectStore()
    const start = (runId: string) => ({ type: 'RUN_STARTED', threadId: 'chat', runId })
    const echo = (text: string) => ({ type: 'CUSTOM', name: 'ciao.user_echo', value: { text, turn_index: 3 } })
    const events: object[] = [start('old'), echo('cancel this')]
    apiGet.mockResolvedValueOnce({ events, offset: 0, limit: 50, total: 1 })
    await store.loadMessages('chat')
    expect(store.messages.chat.map(m => m.content)).toEqual(['cancel this'])
    events.push(
      { type: 'TEXT_MESSAGE_CONTENT', messageId: 'old', delta: 'partial' },
      { type: 'CUSTOM', name: 'ciao.prompt_cancelled', value: { turn_index: 3 } },
      { type: 'RUN_FINISHED', threadId: 'chat', runId: 'old', result: { stopped: true } },
      start('new'), echo('replacement'),
      { type: 'RUN_FINISHED', threadId: 'chat', runId: 'new', result: { text: 'ready' } },
    )
    apiGet.mockResolvedValue({ events, offset: 0, limit: 50, total: 2 })
    await store.loadMessages('chat')
    expect(store.messages.chat.map(m => m.content)).toEqual(['replacement', 'ready'])
    await store.loadMessages('chat')
    expect(store.messages.chat.map(m => m.content)).toEqual(['replacement', 'ready'])
    store.messages.chat = []
    await store.loadMessages('chat')
    expect(store.messages.chat.map(m => m.content)).toEqual(['replacement', 'ready'])
  })

  test('a failed provider run retains its trace, error card and footer on the socket and after reload', async () => {
    const store = useProjectStore()
    store.connectWs('chat')
    const events: object[] = [
      { type: 'RUN_STARTED', threadId: 'chat', runId: 'failed' },
      { type: 'CUSTOM', name: 'ciao.user_echo', value: { text: 'try', turn_index: 0 } },
      ...toolCall('Read', 'notes', 'tool'),
      { type: 'RUN_ERROR', message: 'quota exceeded', usage: [{ model: 'opus', inputTokens: 3 }], ciao: {
        is_error: true, text: 'quota exceeded', effective_model: 'opus', usage: { inputTokens: '3' }, duration_ms: 90,
      } },
    ]
    apiGet.mockResolvedValue({ events, offset: 0, limit: 50, total: 1 })
    for (const event of events) fakeSockets[0].onmessage?.({ data: JSON.stringify(event) })
    const expected = [
      { role: 'user', content: 'try' }, { tool_name: '_activity', content: expect.stringContaining('Read notes') },
      { role: 'assistant', is_error: true, content: 'quota exceeded', effective_model: 'opus', usage: { input_tokens: '3' }, duration_ms: 90 },
    ]
    expect(store.streaming.chat).toBe(false)
    expect(store.messages.chat).toMatchObject(expected)
    store.messages.chat = []
    // The persisted log keeps usage on the standard event and strips ciao.text.
    events.splice(-1, 1, { type: 'RUN_ERROR', message: 'quota exceeded', usage: [{ model: 'opus', inputTokens: 3 }],
      ciao: { is_error: true, effective_model: 'opus', duration_ms: 90 } })
    await store.loadMessages('chat')
    expect(store.messages.chat).toMatchObject(expected)
  })

  test('paging past a cancelled run still reaches the previous reply', async () => {
    const store = useProjectStore()
    apiGet.mockResolvedValueOnce({ events: snapshot([{ role: 'assistant', content: 'recent', i: 2 }]),
      total: 3, offset: 0, limit: 1, hasMore: true, nextOffset: 1 })
      .mockResolvedValueOnce({ events: [
        { type: 'RUN_STARTED', threadId: 'chat', runId: 'cancelled' },
        { type: 'CUSTOM', name: 'ciao.user_echo', value: { text: 'stop', turn_index: 1 } },
        { type: 'CUSTOM', name: 'ciao.prompt_cancelled', value: { turn_index: 1 } },
      ], total: 3, offset: 1, limit: 1, hasMore: true, nextOffset: 2 })
      .mockResolvedValueOnce({ events: snapshot([{ role: 'assistant', content: 'older', i: 0 }]),
        total: 3, offset: 2, limit: 1, hasMore: false, nextOffset: null })
    await store.loadMessages('chat')
    await store.loadOlderMessages('chat')
    expect(store.messages.chat.map(row => row.content)).toEqual(['older', 'recent'])
  })

  test('whole runs occupy one page slot each and retain every row across refresh and prepend', async () => {
    const store = useProjectStore()
    const run = (id: number) => [
      { type: 'RUN_STARTED', threadId: 'chat', runId: String(id) },
      { type: 'CUSTOM', name: 'ciao.user_echo', value: { text: `ask ${id}`, turn_index: id } },
      ...toolCall('Read', 'notes', `tool-${id}`),
      { type: 'RUN_FINISHED', threadId: 'chat', runId: String(id), result: { text: `reply ${id}` } },
    ]
    apiGet.mockImplementation(async (path: string) => path.includes('offset=1')
      ? { events: run(0), total: 2, offset: 1, limit: 1, hasMore: false, nextOffset: null }
      : { events: run(1), total: 2, offset: 0, limit: 1, hasMore: true, nextOffset: 1 })
    await store.loadMessages('chat')
    await store.loadMessages('chat')
    await store.loadOlderMessages('chat')
    expect(store.messages.chat.map(m => [m.i, m.content])).toEqual([
      [0, 'ask 0'], [0, expect.stringContaining('Read notes')], [0, 'reply 0'],
      [1, 'ask 1'], [1, expect.stringContaining('Read notes')], [1, 'reply 1'],
    ])
  })
  test('adopts the server window when the assembled history shrinks', async () => {
    const store = useProjectStore()
    const chatId = 'chat-history-shrank'
    store.activeChatId = chatId

    const row = (i: number, content: string) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content,
      i,
      sent_at: '2026-08-24T10:00:00Z',
    })
    const envelope = (items: ReturnType<typeof row>[]) => (path: string) =>
      path.includes('/messages')
        ? Promise.resolve({
            events: snapshot(items),
            total: items.length,
            offset: 0,
            limit: 50,
            hasMore: false,
            nextOffset: null,
          })
        : Promise.resolve([])

    apiGet.mockImplementation(
      envelope([row(0, 'one'), row(1, 'two'), row(2, 'three'), row(3, 'four')]),
    )
    await store.loadMessages(chatId)
    expect(store.messages[chatId].map(m => m.content)).toEqual([
      'one', 'two', 'three', 'four',
    ])

    // An older provider session segment is pruned or becomes unreadable, so the
    // backend skips it and assembles a SHORTER history. firstIndex is still 0,
    // so the old `total <= firstIndex` guard let this through to the
    // index-addressed merge, which refreshed rows 0-1 and left 2-3 in place -
    // showing two messages that are no longer part of the chat.
    apiGet.mockImplementation(envelope([row(0, 'one'), row(1, 'two')]))
    await store.loadMessages(chatId)

    expect(store.messages[chatId].map(m => m.content)).toEqual(['one', 'two'])
  })

  test('still merges by index when the history only grows', async () => {
    const store = useProjectStore()
    const chatId = 'chat-history-grew'
    store.activeChatId = chatId

    const row = (i: number, content: string) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content,
      i,
      sent_at: '2026-08-24T10:00:00Z',
    })
    const envelope = (items: ReturnType<typeof row>[]) => (path: string) =>
      path.includes('/messages')
        ? Promise.resolve({
            events: snapshot(items),
            total: items.length,
            offset: 0,
            limit: 50,
            hasMore: false,
            nextOffset: null,
          })
        : Promise.resolve([])

    apiGet.mockImplementation(envelope([row(0, 'one'), row(1, 'two')]))
    await store.loadMessages(chatId)

    apiGet.mockImplementation(
      envelope([row(0, 'one'), row(1, 'two'), row(2, 'three')]),
    )
    await store.loadMessages(chatId)

    // The shrink check must not cost us the ordinary append path.
    expect(store.messages[chatId].map(m => m.content)).toEqual([
      'one', 'two', 'three',
    ])
  })

  test.each([83, 285])('a resumed turn with %i activity rows keeps its reply below its prompt', async activityCount => {
    const store = useProjectStore()
    const chatId = 'chat-long-resume'
    const rows: ServerRow[] = [
      { i: 0, role: 'user', content: 'earlier question', turn_index: 0 },
      { i: 1, role: 'assistant', content: 'earlier answer', sent_at: '2026-12-11T16:57:24Z' },
    ]
    apiGet.mockImplementation(async (path: string) => {
      const params = new URL(path, 'https://example.test').searchParams
      const limit = Math.min(200, Number(params.get('limit')))
      const offset = Number(params.get('offset'))
      const end = rows.length - offset
      const start = Math.max(0, end - limit)
      return { events: snapshot(rows.slice(start, end)), total: rows.length, offset, limit, hasMore: start > 0, nextOffset: start ? offset + limit : null }
    })
    await store.loadMessages(chatId)
    const prompt = { role: 'user' as const, content: 'review these', turn_index: 1, images: ['one', 'two', 'three'] }
    store.messages[chatId].push({ ...prompt, timestamp: '2026-12-11T19:36:07Z' })
    rows.push({ ...prompt, i: 2, sent_at: '2026-12-11T19:36:07Z' })
    for (let n = 0; n < activityCount; n++) {
      rows.push({ i: rows.length, role: 'system', tool_name: '_activity', content: `step ${n}` })
    }
    rows.push({ i: rows.length, role: 'assistant', content: 'review ready', sent_at: '2026-12-11T19:43:45Z' })
    await store.loadMessages(chatId, { background: true })
    expect(store.messages[chatId].filter(row => row.role !== 'system').map(row => row.content))
      .toEqual(['earlier question', 'earlier answer', 'review these', 'review ready'])
    expect(store.messages[chatId].map(row => row.i)).toEqual(rows.map(row => row.i))
    expect(store.messages[chatId][2].images).toEqual(prompt.images)
  })

  test('merges by absolute index across un-indexed local rows', async () => {
    const store = useProjectStore()
    const chatId = 'chat-unindexed-local-row'
    store.activeChatId = chatId

    const row = (i: number, content: string) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content,
      i,
      sent_at: '2026-08-24T10:00:00Z',
    })
    const envelope = (items: ReturnType<typeof row>[]) => (path: string) =>
      path.includes('/messages')
        ? Promise.resolve({
            events: snapshot(items),
            total: items.length,
            offset: 0,
            limit: 50,
            hasMore: false,
            nextOffset: null,
          })
        : Promise.resolve([])

    apiGet.mockImplementation(envelope([row(0, 'one'), row(1, 'two')]))
    await store.loadMessages(chatId)

    // recoverUnackedSend pushes this notice straight into the cache, so it
    // carries NO server index — same shape as an optimistic user bubble or a
    // flushed streaming row.
    const notice = "Error: a message didn't reach the engine and its automatic retry failed. Please send it again."
    store.messages[chatId] = [
      ...store.messages[chatId],
      { role: 'system', content: notice, timestamp: '2026-08-24T10:01:00Z' },
    ]

    // The next turn lands two more server rows. Position arithmetic
    // (`abs - firstIndex`) counted the un-indexed notice as index 2, so row 2
    // overwrote the warning and every later row was off by one.
    apiGet.mockImplementation(
      envelope([row(0, 'one'), row(1, 'two'), row(2, 'three'), row(3, 'four')]),
    )
    await store.loadMessages(chatId)

    expect(store.messages[chatId].map(m => m.content)).toEqual([
      'one', 'two', notice, 'three', 'four',
    ])
  })

  test('does not duplicate a row when an un-indexed row sits above indexed rows', async () => {
    const store = useProjectStore()
    const chatId = 'chat-unindexed-row-above'
    store.activeChatId = chatId

    const row = (i: number, content: string) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content,
      i,
      sent_at: '2026-08-24T10:00:00Z',
    })
    const envelope = (items: ReturnType<typeof row>[]) => (path: string) =>
      path.includes('/messages')
        ? Promise.resolve({
            events: snapshot(items),
            total: items.length,
            offset: 0,
            limit: 50,
            hasMore: false,
            nextOffset: null,
          })
        : Promise.resolve([])

    apiGet.mockImplementation(envelope([row(0, 'one'), row(1, 'two')]))
    await store.loadMessages(chatId)

    // Splice an un-indexed row BETWEEN two indexed rows (a flushed streaming
    // row that the server never indexed). One shift is enough: the refresh
    // wrote the assistant reply over that row while its own slot kept the
    // stale copy, so the same reply rendered twice.
    store.messages[chatId] = [
      store.messages[chatId][0],
      { role: 'system', content: 'local activity', timestamp: '2026-08-24T10:00:30Z' },
      store.messages[chatId][1],
    ]

    await store.loadMessages(chatId)

    expect(store.messages[chatId].map(m => m.content)).toEqual([
      'one', 'local activity', 'two',
    ])
  })

  test('mid-turn refresh reconciles the live user bubble instead of appending the server copy', async () => {
    // Repro: a send renders an optimistic bubble, the echo upgrades it with a
    // turn_index, and a refresh lands mid-turn (WS reconnect, chat switch
    // back). The server session already holds the user row, the window is
    // truncated to it by the streaming guard, and the index merge appended
    // that copy below the live one — the same user turn rendered twice.
    const store = useProjectStore()
    const chatId = 'chat-echo-dup'
    store.activeChatId = chatId

    const row = (i: number, content: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
      role: 'assistant',
      content,
      i,
      sent_at: '2026-08-25T09:00:00Z',
      ...extra,
    })
    const envelope = (items: ReturnType<typeof row>[]) => (path: string) =>
      path.includes('/messages')
        ? Promise.resolve({
            events: snapshot(items),
            total: 4,
            offset: 0,
            limit: 50,
            hasMore: false,
            nextOffset: null,
          })
        : Promise.resolve([])

    apiGet.mockImplementation(envelope([
      { ...row(0, 'prior question'), role: 'user' },
      row(1, 'prior reply'),
    ]))
    await store.loadMessages(chatId)

    // Live turn: optimistic bubble, then the echo upgrade.
    store.messages[chatId].push({
      role: 'user',
      content: 'follow up',
      timestamp: '2026-08-25T09:23:00Z',
    })
    store.connectWs(chatId)
    fakeSockets[0].onmessage?.({
      data: JSON.stringify({ type: 'CUSTOM', name: 'ciao.user_echo', value: { text: 'follow up', turn_index: 1, sent_at: '2026-08-25T09:23:00Z' } }),
    })
    expect(store.messages[chatId].filter(m => m.content === 'follow up').length).toBe(1)

    // Mid-turn refresh: the session file already holds the user turn, and the
    // streaming guard truncates the window to end at it.
    store.projectStreaming[chatId] = true
    apiGet.mockImplementation(envelope([
      { ...row(0, 'prior question'), role: 'user' },
      row(1, 'prior reply'),
      { ...row(2, 'follow up'), role: 'user', turn_index: 1, sent_at: '2026-08-25T09:23:00Z' },
      { ...row(3, 'Read file.md'), role: 'system', tool_name: '_activity' },
    ]))
    await store.loadMessages(chatId)

    const userMsgs = store.messages[chatId].filter(
      m => m.role === 'user' && m.content === 'follow up',
    )
    expect(userMsgs.length).toBe(1)
    expect(userMsgs[0].i).toBe(2)
    expect(userMsgs[0].turn_index).toBe(1)
    // The bubble stays ahead of the live trace, not appended after it.
    expect(store.messages[chatId].map(m => m.content)).toEqual([
      'prior question', 'prior reply', 'follow up',
    ])
  })

  test('settled-turn refresh reconciles the whole live turn instead of appending its server copy', async () => {
    // Repro: a turn streams live (user bubble, activity group, final answer
    // with usage) and the post-result refresh lands once the events socket
    // already cleared projectStreaming, so nothing truncates the window. The
    // index merge appended every server row of that turn below the live
    // copies — the answer rendered twice, each under its own Activity group.
    const store = useProjectStore()
    const chatId = 'chat-turn-dup'
    store.activeChatId = chatId

    const row = (i: number, content: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
      role: 'assistant',
      content,
      i,
      sent_at: '2026-08-25T09:00:00Z',
      ...extra,
    })
    const envelope = (items: ReturnType<typeof row>[]) => (path: string) =>
      path.includes('/messages')
        ? Promise.resolve({
            events: snapshot(items),
            total: 5,
            offset: 0,
            limit: 50,
            hasMore: false,
            nextOffset: null,
          })
        : Promise.resolve([])

    apiGet.mockImplementation(envelope([
      { ...row(0, 'prior question'), role: 'user' },
      row(1, 'prior reply'),
    ]))
    await store.loadMessages(chatId)

    // The turn renders live: optimistic bubble, streamed activity group, and
    // the final answer bubble carrying result-event metadata.
    store.messages[chatId].push(
      { role: 'user', content: 'do the thing', timestamp: '2026-08-25T09:24:00Z', turn_index: 1 },
      { role: 'system', content: '⚙️ Read notes.md', timestamp: '2026-08-25T09:24:10Z', tool_name: '_activity' },
      {
        role: 'assistant',
        content: 'Done — the thing is done.',
        timestamp: '2026-08-25T09:24:55Z',
        phase: 'final_answer',
        usage: { input_tokens: '4', output_tokens: '3513' },
        effective_model: 'claude-opus-5',
        duration_ms: 55000,
      },
    )

    // Settled refresh: projectStreaming already cleared, so the window holds
    // the full turn with server indices and no usage.
    apiGet.mockImplementation(envelope([
      { ...row(0, 'prior question'), role: 'user' },
      row(1, 'prior reply'),
      { ...row(2, 'do the thing'), role: 'user', turn_index: 1, sent_at: '2026-08-25T09:24:00Z' },
      { ...row(3, '⚙️ Read notes.md'), role: 'system', tool_name: '_activity' },
      row(4, 'Done — the thing is done.'),
    ]))
    await store.loadMessages(chatId)

    expect(store.messages[chatId].map(m => m.content)).toEqual([
      'prior question', 'prior reply', 'do the thing', '⚙️ Read notes.md', 'Done — the thing is done.',
    ])
    // The surviving answer is the live copy: result metadata survives the
    // reconcile, only the server index is adopted.
    const answer = store.messages[chatId][4]
    expect(answer.i).toBe(4)
    expect(answer.phase).toBe('final_answer')
    expect(answer.usage).toEqual({ input_tokens: '4', output_tokens: '3513' })
    expect(answer.effective_model).toBe('claude-opus-5')
  })

  test('wire-pruned lazy thinking row reconciles with the live full-text copy', async () => {
    // The server elides an oversized _thinking row's middle (head + marker +
    // tail) while the live copy still holds the full text, so exact-content
    // matching can never pair them. Without lazy-aware matching the pruned
    // copy appended after the final answer: duplicated reasoning, out of
    // order.
    const store = useProjectStore()
    const chatId = 'chat-lazy-thinking'
    store.activeChatId = chatId

    const row = (i: number, content: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
      role: 'assistant',
      content,
      i,
      sent_at: '2026-08-25T09:00:00Z',
      ...extra,
    })
    const envelope = (items: ReturnType<typeof row>[]) => (path: string) =>
      path.includes('/messages')
        ? Promise.resolve({
            events: snapshot(items),
            total: 4,
            offset: 0,
            limit: 50,
            hasMore: false,
            nextOffset: null,
          })
        : Promise.resolve([])

    apiGet.mockImplementation(envelope([
      { ...row(0, 'prior question'), role: 'user' },
      row(1, 'prior reply'),
    ]))
    await store.loadMessages(chatId)

    // Live turn with a large reasoning trace (1200 chars — over the 2×512
    // keep + 64 gap threshold the server prunes at).
    const fullThinking = 'a'.repeat(600) + 'b'.repeat(600)
    store.messages[chatId].push(
      { role: 'user', content: 'think hard', timestamp: '2026-08-25T09:30:00Z', turn_index: 1 },
      { role: 'system', content: fullThinking, timestamp: '2026-08-25T09:30:10Z', tool_name: '_thinking' },
      { role: 'assistant', content: 'Answer.', timestamp: '2026-08-25T09:31:00Z', phase: 'final_answer' },
    )

    // Settled refresh: the thinking row arrives pruned, the rest verbatim.
    const pruned = fullThinking.slice(0, 512)
      + '\n… (176 chars hidden, expand to load)\n'
      + fullThinking.slice(-512)
    apiGet.mockImplementation(envelope([
      { ...row(0, 'prior question'), role: 'user' },
      row(1, 'prior reply'),
      { ...row(2, 'think hard'), role: 'user', turn_index: 1 },
      { ...row(3, pruned), role: 'system', tool_name: '_thinking', lazy: true, full_length: 1200 },
      row(4, 'Answer.'),
    ]))
    await store.loadMessages(chatId)

    expect(store.messages[chatId].map(m => m.content)).toEqual([
      'prior question', 'prior reply', 'think hard', fullThinking, 'Answer.',
    ])
    // The surviving copy keeps the full text — no lazy marker needed.
    const thinking = store.messages[chatId][3]
    expect(thinking.i).toBe(3)
    expect(thinking.content).toBe(fullThinking)
    expect(thinking.lazy).toBeUndefined()
  })

  test('reconciled user bubble keeps the unattended marker on an older server', async () => {
    // A loop/schedule turn observed live carries unattended on the echo
    // bubble. A server row without the field (older backend) must not strip
    // it during the reconcile, or the ↻ marker disappears on the first
    // refresh and the automated turn reads as user-authored.
    const store = useProjectStore()
    const chatId = 'chat-unattended-reconcile'
    store.activeChatId = chatId

    const row = (i: number, content: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
      role: 'assistant',
      content,
      i,
      sent_at: '2026-08-25T09:00:00Z',
      ...extra,
    })
    const envelope = (items: ReturnType<typeof row>[]) => (path: string) =>
      path.includes('/messages')
        ? Promise.resolve({
            events: snapshot(items),
            total: 3,
            offset: 0,
            limit: 50,
            hasMore: false,
            nextOffset: null,
          })
        : Promise.resolve([])

    apiGet.mockImplementation(envelope([
      { ...row(0, 'prior question'), role: 'user' },
      row(1, 'prior reply'),
    ]))
    await store.loadMessages(chatId)

    store.messages[chatId].push({
      role: 'user',
      content: 'nightly check',
      timestamp: '2026-08-25T09:30:00Z',
      turn_index: 1,
      unattended: true,
    })

    apiGet.mockImplementation(envelope([
      { ...row(0, 'prior question'), role: 'user' },
      row(1, 'prior reply'),
      { ...row(2, 'nightly check'), role: 'user', turn_index: 1 },
    ]))
    await store.loadMessages(chatId)

    const userMsgs = store.messages[chatId].filter(
      m => m.role === 'user' && m.content === 'nightly check',
    )
    expect(userMsgs.length).toBe(1)
    expect(userMsgs[0].unattended).toBe(true)
    expect(userMsgs[0].i).toBe(2)
  })

  test('hydrated user rows map the unattended marker from the server', async () => {
    // Reload path: the backend records unattended per turn, so history rows
    // must carry it or every automated turn reads as user-authored after a
    // reload.
    const store = useProjectStore()
    const chatId = 'chat-unattended-hydrate'
    apiGet.mockResolvedValue(snapshot([
      { role: 'user', content: 'nightly check', sent_at: '2026-08-25T09:30:00Z', turn_index: 0, unattended: true },
      { role: 'assistant', content: 'done', sent_at: '2026-08-25T09:31:00Z' },
    ]))

    await store.loadMessages(chatId)

    const msgs = store.messages[chatId]
    expect(msgs[0].unattended).toBe(true)
    expect(msgs[1].unattended).toBeUndefined()
  })

  describe('a queued turn reconciled before the turn ahead of it', () => {
    // Repro of chat-1215d5ae: a message queued behind a running turn starts
    // seconds after that turn ends, which stops the first turn's post-result
    // reconcile before it indexed anything. The second turn's reconcile then
    // brings both turns at once. The old merge inserted every unmatched server
    // row before the "follow-up" bubble, so the queued turn's activity and
    // answer rendered under the previous turn and its own bubble sat empty.
    const T = '2026-09-30T12:29:26Z'
    const serverRows = [
      { role: 'user', content: 'first ask', turn_index: 0, i: 0 },
      { role: 'system', tool_name: '_activity', content: '$ Bash rename', i: 1 },
      { role: 'system', tool_name: '_activity', content: '📖 Read a.png', i: 2 },
      { role: 'assistant', content: 'renamed it', i: 3, sent_at: T },
      { role: 'user', content: 'queued ask', turn_index: 1, i: 4 },
      { role: 'system', tool_name: '_activity', content: '$ Bash move', i: 5 },
      { role: 'system', tool_name: '_activity', content: '📖 Read b.png', i: 6 },
      { role: 'assistant', content: 'moved it', i: 7, sent_at: T },
    ]
    const envelopeOf = (items: ServerRow[]) => (path: string) =>
      path.includes('/messages')
        ? Promise.resolve({ events: snapshot(items), total: items.length, offset: 0, limit: 50, hasMore: false, nextOffset: null })
        : Promise.resolve([])
    const liveTurn = (ask: string, turnIndex: number, trace: string, answer: string): ChatMessage[] => [
      { role: 'user', content: ask, turn_index: turnIndex, timestamp: T },
      // The live trace joins consecutive tool calls into one group, so it
      // never equals the server's per-message rows.
      { role: 'system', tool_name: '_activity', content: trace, timestamp: T },
      { role: 'assistant', content: answer, timestamp: T, phase: 'final_answer' },
    ]
    const rendered = (chatId: string) => useProjectStore().messages[chatId].map(m => m.content)
    const expected = serverRows.map(r => r.content)

    test('identical queued sends remain separate turns on repeated refreshes', async () => {
      const store = useProjectStore()
      const chatId = 'c-identical-queued'
      store.messages[chatId] = [
        { role: 'assistant', content: 'older', i: 0, timestamp: T },
        ...liveTurn('repeat', 0, 'live tools 1', 'done'),
        ...liveTurn('repeat', 1, 'live tools 2', 'done'),
      ]
      const items = [
        { role: 'assistant', content: 'older', i: 0, sent_at: T },
        ...serverRows.map(r => ({
          ...r,
          i: r.i + 1,
          content: r.role === 'user' ? 'repeat' : r.role === 'assistant' ? 'done' : r.content,
        })),
      ]
      apiGet.mockImplementation(envelopeOf(items))
      await store.loadMessages(chatId)
      await store.loadMessages(chatId)
      expect(rendered(chatId)).toEqual(items.map(r => r.content))
      expect(store.messages[chatId].map(r => r.i)).toEqual(items.map(r => r.i))
    })

    test('a later completion overlay prunes trace before an already indexed answer', async () => {
      const store = useProjectStore()
      const chatId = 'c-delayed-completion'
      store.messages[chatId] = [
        { role: 'assistant', content: 'older', i: 0, timestamp: T },
        ...liveTurn('first ask', 0, '$ Bash rename\n📖 Read a.png', 'renamed it'),
      ]
      const items = [
        { role: 'assistant', content: 'older', i: 0, sent_at: T } as (typeof serverRows)[number],
        ...serverRows.slice(0, 4).map(r => ({ ...r, i: r.i + 1, sent_at: '' })),
      ]
      // The provider file is visible before record_turn adds completion times.
      apiGet.mockImplementation(envelopeOf(items))
      await store.loadMessages(chatId)
      expect(rendered(chatId)).toContain('$ Bash rename\n📖 Read a.png')
      apiGet.mockImplementation(envelopeOf(items.map(r => r.i === 4 ? { ...r, sent_at: T } : r)))
      await store.loadMessages(chatId)
      expect(rendered(chatId)).toEqual(['older', ...expected.slice(0, 4)])
    })

    for (const firstTurnIndexed of [false, true]) {
      test(`each turn keeps its own rows (first turn ${firstTurnIndexed ? 'indexed' : 'still live'})`, async () => {
        const store = useProjectStore()
        const chatId = `c-queued-order-${firstTurnIndexed}`
        store.messages[chatId] = [
          { role: 'assistant', content: 'older', i: 0, timestamp: T },
          ...(firstTurnIndexed
            ? serverRows.slice(0, 4).map(r => ({ ...r, i: r.i + 1, timestamp: r.sent_at || '' } as ChatMessage))
            : liveTurn('first ask', 0, '$ Bash rename\n📖 Read a.png', 'renamed it')),
          ...liveTurn('queued ask', 1, '$ Bash move\n📖 Read b.png', 'moved it'),
        ]
        const shifted = serverRows.map(r => ({ ...r, i: r.i + 1 }))
        apiGet.mockImplementation(envelopeOf([
          { role: 'assistant', content: 'older', i: 0, sent_at: T } as (typeof serverRows)[number],
          ...shifted,
        ]))

        await store.loadMessages(chatId)

        expect(rendered(chatId)).toEqual(['older', ...expected])
      })
    }

    test('an answer the live copy cannot pair with still lands under its own bubble', async () => {
      // The live answer bubble merges streamed text the server stores as
      // separate parts, so exact matching can miss it too.
      const store = useProjectStore()
      const chatId = 'c-queued-order-unpaired'
      store.messages[chatId] = [
        { role: 'assistant', content: 'older', i: 0, timestamp: T },
        ...liveTurn('first ask', 0, '$ Bash rename\n📖 Read a.png', 'renamed it'),
        ...liveTurn('queued ask', 1, '$ Bash move\n📖 Read b.png', 'moved it\n\nand checked'),
      ]
      apiGet.mockImplementation(envelopeOf([
        { role: 'assistant', content: 'older', i: 0, sent_at: T } as (typeof serverRows)[number],
        ...serverRows.map(r => ({ ...r, i: r.i + 1 })),
      ]))

      await store.loadMessages(chatId)

      expect(rendered(chatId)).toEqual(['older', ...expected])
    })

    test('an undelivered bubble ahead of the turn does not orphan its live copy', async () => {
      // A failed send stays in the transcript as an un-indexed bubble. The
      // next delivered turn must still pair with its own live bubble (by
      // turn_index), or its live trace and answer render a second time.
      const store = useProjectStore()
      const chatId = 'c-queued-order-undelivered'
      store.messages[chatId] = [
        { role: 'assistant', content: 'older', i: 0, timestamp: T },
        { role: 'user', content: 'lost ask', timestamp: T },
        ...liveTurn('first ask', 0, '$ Bash rename\n📖 Read a.png', 'renamed it'),
      ]
      apiGet.mockImplementation(envelopeOf([
        { role: 'assistant', content: 'older', i: 0, sent_at: T } as (typeof serverRows)[number],
        ...serverRows.slice(0, 4).map(r => ({ ...r, i: r.i + 1 })),
      ]))

      await store.loadMessages(chatId)

      expect(rendered(chatId)).toEqual(['older', 'lost ask', ...expected.slice(0, 4)])
    })

    test('a queued turn still streaming keeps its live trace below its bubble', async () => {
      const store = useProjectStore()
      const chatId = 'c-queued-order-streaming'
      store.messages[chatId] = [
        { role: 'assistant', content: 'older', i: 0, timestamp: T },
        ...liveTurn('first ask', 0, '$ Bash rename\n📖 Read a.png', 'renamed it'),
        { role: 'user', content: 'queued ask', turn_index: 1, timestamp: T },
      ]
      store.projectStreaming[chatId] = true
      // The session already holds the queued turn's first tool call.
      apiGet.mockImplementation(envelopeOf([
        { role: 'assistant', content: 'older', i: 0, sent_at: T } as (typeof serverRows)[number],
        ...serverRows.slice(0, 6).map(r => ({ ...r, i: r.i + 1 })),
      ]))

      await store.loadMessages(chatId)

      expect(rendered(chatId)).toEqual(['older', ...expected.slice(0, 5)])
    })
  })
})

describe('older history pages', () => {
  // Emulates the server's backward-counting pagination: `offset` is measured
  // from the CURRENT total, so a page covers
  // [total - offset - limit, total - offset - 1].
  function pagedHistory(total: () => number) {
    const row = (i: number) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `m${i}`,
      i,
      sent_at: '2026-08-24T10:00:00Z',
    })
    return (path: string) => {
      if (!path.includes('/messages')) return Promise.resolve([])
      const params = new URLSearchParams(path.split('?')[1] || '')
      const limit = Number(params.get('limit') || 50)
      const offset = Number(params.get('offset') || 0)
      const now = total()
      const start = Math.max(0, now - offset - limit)
      const end = now - offset - 1
      const items = []
      for (let i = start; i <= end; i++) items.push(row(i))
      return Promise.resolve({
        events: snapshot(items),
        total: now,
        offset,
        limit,
        hasMore: start > 0,
        nextOffset: start > 0 ? offset + limit : null,
      })
    }
  }

  test.each([true, false])('direct open reveals fresh history before metadata (live=%s)', async live => {
    vi.useFakeTimers()
    try {
      const store = useProjectStore()
      const id = 'cold-link'
      store.activeChatId = id
      store.streaming[id] = live
      const total = live ? 121 : 120
      apiGet.mockImplementation(pagedHistory(() => total))
      const opening = store.loadMessages(id, { waitForSettledReply: true })
      await vi.advanceTimersByTimeAsync(0)
      expect(store.messages[id].at(-1)?.i).toBe(total - 1)
      expect(store.messageHistoryLoading).toBe(false)
      await opening
      expect(store.messages[id].length).toBeLessThanOrEqual(12)
      expect(apiGet).toHaveBeenCalledTimes(1)
      const initial = store.messages[id].length
      await store.loadOlderMessages(id)
      expect(store.messages[id]).toHaveLength(initial + 50)
      await store.loadOlderMessages(id)
      await store.loadOlderMessages(id)
      expect(store.canLoadOlderByChat[id]).toBe(false)
      expect(store.messages[id].map(row => row.i)).toEqual(Array.from({ length: total }, (_, i) => i))
    } finally {
      vi.useRealTimers()
    }
  })

  test('a wider refresh leaves the short open window anchored and its older runs reachable', async () => {
    const store = useProjectStore()
    const runs = Array.from({ length: 24 }, (_, i) => [
      { type: 'RUN_STARTED', threadId: 'chat', runId: String(i) },
      { type: 'CUSTOM', name: 'ciao.user_echo', value: { text: `ask ${i}`, turn_index: i } },
      { type: 'RUN_FINISHED', threadId: 'chat', runId: String(i), result: { text: `reply ${i}` } },
    ])
    apiGet.mockImplementation(async (path: string) => {
      const params = new URLSearchParams(path.split('?')[1])
      const offset = Number(params.get('offset'))
      const limit = Number(params.get('limit'))
      const end = runs.length - offset
      const start = Math.max(0, end - limit)
      return { events: runs.slice(start, end).flat(), total: runs.length, offset, limit,
        hasMore: start > 0, nextOffset: start ? offset + limit : null }
    })
    await store.loadMessages('chat', { waitForSettledReply: true })
    const recent = store.messages.chat.map(row => row.content)
    await store.loadMessages('chat', { background: true })
    expect(store.messages.chat.map(row => row.content)).toEqual(recent)
    expect(store.canLoadOlderByChat.chat).toBe(true)
    await store.loadOlderMessages('chat')
    expect(store.messages.chat.map(row => row.content)).toEqual(runs.flatMap((_, i) => [`ask ${i}`, `reply ${i}`]))
  })

  test('a stream starting during the reply wait prevents a redundant history read', async () => {
    vi.useFakeTimers()
    try {
      const store = useProjectStore()
      store.bootstrapped = true
      apiGet.mockImplementation(pagedHistory(() => 21))
      const opening = store.loadMessages('live', { waitForSettledReply: true })
      await vi.advanceTimersByTimeAsync(100)
      expect(store.isMessageHistoryLoading('live')).toBe(false)
      store.streaming.live = true
      await vi.advanceTimersByTimeAsync(200)
      await opening
      expect(apiGet).toHaveBeenCalledTimes(1)
      expect(store.messagesFor('live').at(-1)?.content).toBe('m20')
    } finally {
      vi.useRealTimers()
    }
  })

  test('a cold page of cancelled runs still opens on the latest visible reply', async () => {
    const store = useProjectStore()
    apiGet.mockResolvedValueOnce({
      events: Array.from({ length: 12 }, (_, i) => [
        { type: 'RUN_STARTED', threadId: 'chat', runId: `cancelled-${i}` },
        { type: 'CUSTOM', name: 'ciao.user_echo', value: { text: 'stop', turn_index: i } },
        { type: 'CUSTOM', name: 'ciao.prompt_cancelled', value: { turn_index: i } },
      ]).flat(),
      total: 14, offset: 0, limit: 12, hasMore: true, nextOffset: 12,
    }).mockImplementation(pagedHistory(() => 14))
    await store.loadMessages('chat', { waitForSettledReply: true })
    expect(store.messages.chat.map(row => row.content)).toEqual(['m0', 'm1'])
    expect(store.canLoadOlderByChat.chat).toBe(false)
  })

  test('a growing history keeps the gap aligned and older pages reachable on resume', async () => {
    const store = useProjectStore()
    const chatId = 'chat-resumed-growing'
    let total = 70
    apiGet.mockImplementation((path: string) => {
      if (path.includes('offset=') && total === 150) total += 2
      return pagedHistory(() => total)(path)
    })
    await store.loadMessages(chatId)
    total = 150
    await store.loadMessages(chatId)
    expect(store.messages[chatId].map(row => row.i)).toEqual(Array.from({ length: 130 }, (_, i) => i + 20))
    await store.loadOlderMessages(chatId)
    await store.loadMessages(chatId)
    expect(store.messages[chatId].map(row => row.i)).toEqual(Array.from({ length: 152 }, (_, i) => i))
  })

  test('an older page arriving after a background refresh preserves the new reply and paging boundary', async () => {
    const store = useProjectStore()
    const chatId = 'chat-older-in-flight'
    let total = 101 // m100 is the unanswered prompt.
    const page = pagedHistory(() => total)
    apiGet.mockImplementation(page)
    await store.loadMessages(chatId)
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    apiGet.mockImplementationOnce(async (path: string) => {
      const older = await page(path)
      await held
      return older
    })
    const loading = store.loadOlderMessages(chatId)
    total++
    await store.loadMessages(chatId, { background: true })
    expect(store.messages[chatId].at(-1)?.content).toBe('m101')
    release()
    await loading
    expect(store.messages[chatId].at(-1)?.content).toBe('m101')
    await store.loadOlderMessages(chatId)
    expect(apiGet.mock.calls.at(-1)?.[0]).toContain('offset=101')
    expect(store.messages[chatId].map(row => row.i)).toEqual(Array.from({ length: total }, (_, i) => i))
  })

  test('prepends the previous page when the history is unchanged', async () => {
    const store = useProjectStore()
    const chatId = 'chat-older-stable'
    store.activeChatId = chatId

    // Tail window of an 8-row history, page size 5: indices 3-7.
    apiGet.mockImplementation((path: string) =>
      path.includes('offset=')
        ? pagedHistory(() => 8)(path)
        : Promise.resolve({
            events: snapshot([3, 4, 5, 6, 7].map(i => ({
              role: i % 2 === 0 ? 'user' : 'assistant',
              content: `m${i}`,
              i,
              sent_at: '2026-08-24T10:00:00Z',
            }))),
            total: 8,
            offset: 3,
            limit: 5,
            hasMore: true,
            nextOffset: 5,
          }),
    )
    await store.loadMessages(chatId)
    expect(store.canLoadOlderByChat[chatId]).toBe(true)

    await store.loadOlderMessages(chatId)

    expect(store.messages[chatId].map(m => m.content)).toEqual([
      'm0', 'm1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7',
    ])
    expect(store.canLoadOlderByChat[chatId]).toBe(false)
  })

  test('still reaches the oldest page after the history grows', async () => {
    const store = useProjectStore()
    const chatId = 'chat-older-grew'
    store.activeChatId = chatId

    let serverTotal = 8
    apiGet.mockImplementation((path: string) =>
      path.includes('offset=')
        ? pagedHistory(() => serverTotal)(path)
        : Promise.resolve({
            events: snapshot([3, 4, 5, 6, 7].map(i => ({
              role: i % 2 === 0 ? 'user' : 'assistant',
              content: `m${i}`,
              i,
              sent_at: '2026-08-24T10:00:00Z',
            }))),
            total: 8,
            offset: 3,
            limit: 5,
            hasMore: true,
            nextOffset: 5,
          }),
    )
    await store.loadMessages(chatId)

    // Two rows arrive after the tail was loaded. `meta.nextOffset` (5) still
    // counts back from the OLD total of 8, so against 10 rows it answers with
    // indices 0-4 instead of 0-2: the continuity check rejects the overlap and
    // the rejected page's `hasMore: false` used to stop every further attempt,
    // stranding m0-m2 forever.
    serverTotal = 10

    await store.loadOlderMessages(chatId)

    expect(store.messages[chatId].map(m => m.content)).toEqual([
      'm0', 'm1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7',
    ])
    expect(store.canLoadOlderByChat[chatId]).toBe(false)
  })

  test('pagination state reads do not replace the active pinia', async () => {
    const piniaA = createPinia()
    const storeA = useProjectStore(piniaA)
    const chatId = 'chat-older-pinia'
    apiGet.mockResolvedValue({
      events: snapshot([{ role: 'user', content: 'old', i: 1, sent_at: '2026-08-24T10:00:00Z' }]),
      total: 2,
      offset: 1,
      limit: 1,
      hasMore: true,
      nextOffset: 1,
    })
    await storeA.loadMessages(chatId)

    const piniaB = createPinia()
    setActivePinia(piniaB)
    useProjectStore(piniaB)

    expect(storeA.canLoadOlderByChat[chatId]).toBe(true)
    expect(storeA.isLoadingOlderByChat[chatId]).toBe(false)
    expect(getActivePinia()).toBe(piniaB)
  })

  test('pagination state stays reactive while an older page is loading', async () => {
    const store = useProjectStore()
    const chatId = 'chat-older-reactive'
    let resolvePage!: (value: unknown) => void
    apiGet.mockImplementation((path: string) => path.includes('offset=')
      ? new Promise(resolve => { resolvePage = resolve })
      : Promise.resolve({
          events: snapshot([{ role: 'user', content: 'new', i: 1, sent_at: '2026-08-24T10:00:00Z' }]),
          total: 2,
          offset: 1,
          limit: 1,
          hasMore: true,
          nextOffset: 1,
        }))
    await store.loadMessages(chatId)
    expect(store.canLoadOlderByChat[chatId]).toBe(true)
    expect(store.isLoadingOlderByChat[chatId]).toBe(false)

    const loading = store.loadOlderMessages(chatId)
    await nextTick()
    expect(store.isLoadingOlderByChat[chatId]).toBe(true)
    resolvePage({ events: snapshot([]), total: 2, offset: 0, limit: 1, hasMore: false, nextOffset: null })
    await loading
    expect(store.isLoadingOlderByChat[chatId]).toBe(false)
  })
})

describe('mark unread', () => {
  test('markUnread clears the read stamp locally and posts to the server', async () => {
    const store = useProjectStore()
    store.chats = [{
      chat_id: 'c1',
      project_id: 'p1',
      title: 'Read',
      archived: false,
      local: true,
      created_at: '2026-07-31T00:00:00Z',
      last_activity_at: '2026-07-31T01:00:00Z',
      last_read_at: '2026-07-31T01:00:00Z',
    }] as unknown as ChatInfo[]

    await store.markUnread('c1')

    expect(store.chats[0].last_read_at).toBe('')
    expect(store.chatUnread('c1')).toBe(1)
    expect(apiPost).toHaveBeenCalledWith('/api/chats/c1/unread', {})
  })

  test('a chat_unread event from another device raises the dot here', () => {
    const store = useProjectStore()
    store.chats = [{
      chat_id: 'c1',
      project_id: 'p1',
      title: 'Read',
      archived: false,
      local: true,
      created_at: '2026-07-31T00:00:00Z',
      last_activity_at: '2026-07-31T01:00:00Z',
      last_read_at: '2026-07-31T01:00:00Z',
    }] as unknown as ChatInfo[]
    store.activeChatId = 'other'
    store.connectEventsWs()
    const sock = fakeSockets[fakeSockets.length - 1]

    sock.onmessage?.({
      data: JSON.stringify({ type: 'chat_unread', chat_id: 'c1', last_read_at: '' }),
    })

    expect(store.chats[0].last_read_at).toBe('')
    expect(store.chatUnread('c1')).toBe(1)
  })
})

describe('chatLastSnippet', () => {
  test('reads the persisted last_snippet before any WS event, and a live snippet overrides it', () => {
    const store = useProjectStore()
    store.chats = [{
      chat_id: 'c1',
      project_id: 'p1',
      title: 'A finished chat',
      archived: false,
      local: true,
      created_at: '2026-08-27T00:00:00Z',
      last_activity_at: '2026-08-27T01:00:00Z',
      last_read_at: '2026-08-27T00:00:00Z',
      last_snippet: 'Persisted from the last server response.',
    }] as unknown as ChatInfo[]

    // No WS event has arrived this session — falls back to the persisted value.
    expect(store.chatLastSnippet('c1')).toBe('Persisted from the last server response.')

    // A live chat_result_ready snippet takes priority over the persisted one:
    // the event fired after the record was fetched, so its stamp is newer
    // than the (stale) last_activity_at the store still holds.
    store.lastResultSnippet = { c1: 'Fresh snippet from a turn that just finished.' }
    store.lastResultSnippetAt = { c1: '2026-08-27T01:00:01Z' }
    expect(store.chatLastSnippet('c1')).toBe('Fresh snippet from a turn that just finished.')

    // No snippet in either place: no preview.
    expect(store.chatLastSnippet('unknown-chat')).toBeNull()
  })

  test('a persisted snippet newer than the cached one wins after a missed event', () => {
    const store = useProjectStore()
    store.chats = [{
      chat_id: 'c1',
      project_id: 'p1',
      title: 'A chat that moved on',
      archived: false,
      local: true,
      created_at: '2026-08-27T00:00:00Z',
      last_activity_at: '2026-08-27T03:00:00Z',
      last_read_at: '2026-08-27T00:00:00Z',
      // Result B: the server record reconciled after this tab missed the
      // chat_result_ready event that carried it.
      last_snippet: 'Newer response B.',
    }] as unknown as ChatInfo[]
    // Result A: cached before the WS gap; the chat's activity time as of
    // that event was 01:00.
    store.lastResultSnippet = { c1: 'Stale response A.' }
    store.lastResultSnippetAt = { c1: '2026-08-27T01:00:00Z' }

    // B is newer than the cached A: the persisted record must win.
    expect(store.chatLastSnippet('c1')).toBe('Newer response B.')
  })

  test('keeps the cached snippet while the record still reflects the previous turn', () => {
    const store = useProjectStore()
    store.chats = [{
      chat_id: 'c1',
      project_id: 'p1',
      title: 'Live turn, stale record',
      archived: false,
      local: true,
      created_at: '2026-08-27T00:00:00Z',
      // The record has not reconciled yet: its activity time still names the
      // PREVIOUS turn, older than the event that just landed.
      last_activity_at: '2026-08-27T00:30:00Z',
      last_read_at: '2026-08-27T00:00:00Z',
      last_snippet: 'Persisted, previous turn.',
    }] as unknown as ChatInfo[]
    store.lastResultSnippet = { c1: 'Live snippet.' }
    store.lastResultSnippetAt = { c1: '2026-08-27T01:00:00Z' }
    expect(store.chatLastSnippet('c1')).toBe('Live snippet.')

    // A record with no activity time cannot claim to be newer either.
    store.chats[0].last_activity_at = ''
    expect(store.chatLastSnippet('c1')).toBe('Live snippet.')
  })

  test('prefers the persisted snippet on a tied activity timestamp', () => {
    const store = useProjectStore()
    store.chats = [{
      chat_id: 'c1',
      project_id: 'p1',
      title: 'Two responses in one second',
      archived: false,
      local: true,
      created_at: '2026-08-27T00:00:00Z',
      // The backend truncates to whole seconds, so the second response
      // reconciles with the same activity time the first event recorded.
      last_activity_at: '2026-08-27T01:00:00Z',
      last_read_at: '2026-08-27T00:00:00Z',
      // Response B: newer on the server, event missed while the WS was down.
      last_snippet: 'Newer response B.',
    }] as unknown as ChatInfo[]
    // Response A: caught live, stamped 01:00 before the record refreshed.
    store.lastResultSnippet = { c1: 'Older response A.' }
    store.lastResultSnippetAt = { c1: '2026-08-27T01:00:00Z' }

    // Equality must defer to the persisted record: it carries the newer
    // response, and a same-turn persisted snippet is equivalent to a live
    // one, so the tie can only ever be the stale case.
    expect(store.chatLastSnippet('c1')).toBe('Newer response B.')
  })

  test('rebases a receipt-time stamp when an unknown chat first reconciles', () => {
    const store = useProjectStore()
    // The event arrived for a chat this tab has never seen (created on
    // another client), so the fallback stamped it with receipt time.
    store.lastResultSnippet = { c1: 'Response A.' }
    store.lastResultSnippetAt = { c1: '2026-08-27T01:00:00.123Z' }
    store.lastResultSnippetNeedsRebase.add('c1')

    // The chat reconciles with an activity time EARLIER than the receipt
    // stamp (delayed event delivery). Before the rebase, the cached snippet
    // would stay authoritative for the rest of the session.
    store.chats = [{
      chat_id: 'c1',
      project_id: 'p1',
      title: 'Created elsewhere',
      archived: false,
      local: true,
      created_at: '2026-08-27T00:00:00Z',
      last_activity_at: '2026-08-27T01:00:00Z',
      last_read_at: '2026-08-27T00:00:00Z',
      // Response B: the fresher response the record carries.
      last_snippet: 'Response B.',
    }] as unknown as ChatInfo[]
    store.reconcileChatList(store.chats as ChatInfo[])

    // The stamp was rebased to the server time, so the persisted record
    // (same second, tie) wins over the stale cached snippet.
    expect(store.lastResultSnippetAt.c1).toBe('2026-08-27T01:00:00Z')
    expect(store.chatLastSnippet('c1')).toBe('Response B.')
    expect(store.lastResultSnippetNeedsRebase.has('c1')).toBe(false)
  })
})

describe('memory pass surfaces', () => {
  function seedProjects(store: ReturnType<typeof useProjectStore>) {
    store.activeWorkspace = 'personal'
    store.projects = [
      { project_id: 'p1', name: 'General', workspace: 'personal', order: 0 },
      { project_id: 'p-mem', name: 'Memory', workspace: 'personal', order: 1, kind: 'memory' },
      { project_id: 'p-mem-work', name: 'Memory', workspace: 'work', order: 0, kind: 'memory' },
      { project_id: 'p2', name: 'Notes', workspace: 'work', order: 1 },
    ] as unknown as typeof store.projects
  }

  test('hides the memory project from workspaceProjects', () => {
    // The pass runs in an app-owned project; showing it would put a row in the
    // sidebar for something the user never created and cannot use.
    const store = useProjectStore()
    seedProjects(store)
    expect(store.workspaceProjects.map(p => p.project_id)).toEqual(['p1'])
  })

  test('finds the memory project for a workspace without showing it', () => {
    // The row an owner opens a pass from is keyed on the source conversation,
    // but a pass whose source is gone is filed under the pass's own project —
    // so the lookup still has to reach the hidden project.
    const store = useProjectStore()
    seedProjects(store)
    store.chats = [
      { chat_id: 'orphan-pass', project_id: 'p-mem-work', archived: false, created_at: '2026-08-27T00:00:00Z', helper: { kind: 'memory_pass', state: 'running', source_chat_id: 'deleted', archive_path: '', doc_path: '', source_title: 'Gone', source_project: '', archive_policy: 'when_clean' } },
    ] as unknown as typeof store.chats
    const [row] = store.memoryInsightRows
    expect(store.projectFor(row.passChatId)?.project_id).toBe('p-mem-work')
    expect(row.title).toBe('Gone')
  })

  test('flags only an unclean pass as needing attention', () => {
    const store = useProjectStore()
    seedProjects(store)
    store.chats = [
      { chat_id: 'c-attention', project_id: 'p-mem', archived: false, helper: { kind: 'memory_pass', state: 'attention', source_chat_id: 'c1', archive_path: '', doc_path: '', source_title: '', source_project: '', archive_policy: 'when_clean' } },
      { chat_id: 'c-running', project_id: 'p-mem', archived: false, helper: { kind: 'memory_pass', state: 'running', source_chat_id: 'c1', archive_path: '', doc_path: '', source_title: '', source_project: '', archive_policy: 'when_clean' } },
      { chat_id: 'c-plain', project_id: 'p1', archived: false },
    ] as unknown as typeof store.chats
    expect(store.memoryPassNeedsAttention('c-attention')).toBe(true)
    expect(store.memoryPassNeedsAttention('c-running')).toBe(false)
    expect(store.memoryPassNeedsAttention('c-plain')).toBe(false)
    expect(store.memoryPassNeedsAttention('missing')).toBe(false)
  })

  test('an unclean pass is one row that says so, not two', () => {
    const store = useProjectStore()
    seedProjects(store)
    store.chats = [
      { chat_id: 'src', project_id: 'p1', title: 'Deck figures', archived: true, archive_path: 'chats/src.md', last_activity_at: '2026-08-27T00:00:00Z' },
      { chat_id: 'c-attention', project_id: 'p-mem', archived: false, last_activity_at: '2026-08-27T01:00:00Z', helper: { kind: 'memory_pass', state: 'attention', source_chat_id: 'src', archive_path: 'chats/src.md', doc_path: '', source_title: 'Deck figures', source_project: '', archive_policy: 'when_clean' } },
    ] as unknown as typeof store.chats

    expect(store.memoryInsightRows).toHaveLength(1)
    expect(store.memoryInsightRows[0]).toMatchObject({
      title: 'Deck figures',
      phase: 'attention',
      label: 'needs attention',
      blocking: true,
    })
  })
})

describe('delegated task signals', () => {
  const ATTEMPT = 'a'.repeat(32)

  function taskRow(over: Record<string, unknown> = {}) {
    return {
      id: 't1', title: 'Delegated', status: 'in_progress', project_id: '', due: '',
      assignee: 'agent', chat_id: 'c-task', attempt_id: ATTEMPT, live_attempt_id: ATTEMPT,
      created_at: '', updated_at: '', revision: 'r'.repeat(64), relative_path: 'Tasks/t1.md',
      attempt_state: 'needs_you', attempt_outcome: 'needs_input', attempt_summary: '',
      attempt_detail: '',
      ...over,
    }
  }

  function tasksGet(rows: unknown[]) {
    apiGet.mockImplementation((path: string) => (
      path.startsWith('/api/tasks?')
        ? Promise.resolve({ tasks: rows })
        : Promise.resolve([])
    ))
  }

  function taskReads(): string[] {
    return apiGet.mock.calls.map(c => c[0] as string).filter(p => p.startsWith('/api/tasks?'))
  }

  async function seeded(rows: unknown[]) {
    tasksGet(rows)
    const store = useProjectStore()
    store.projects = [
      { project_id: 'p1', name: 'General', workspace: 'personal', order: 0 },
    ] as unknown as typeof store.projects
    store.chats = [
      {
        chat_id: 'c-task', project_id: 'p1', title: 'Delegated', archived: false, local: true,
        helper: { kind: 'task_delegation', task_id: 't1', task_revision: 'r'.repeat(64), attempt_id: ATTEMPT },
      },
      { chat_id: 'c-plain', project_id: 'p1', title: 'Plain', archived: false, local: true },
    ] as unknown as typeof store.chats
    await useTaskSignalsStore().reload('personal')
    return store
  }

  test('a chat whose task stopped for the user needs you, without a pending card', async () => {
    const store = await seeded([taskRow()])
    const chat = store.chats[0]
    expect(store.chatNeedsYou('c-task')).toBe(true)
    // No question or permission card: the card-driven signal stays off.
    expect(store.chatNeedsInput('c-task')).toBe(false)
    expect(store.chatIsAttentionItem(chat)).toBe(true)
    expect(store.attentionChatCount).toBe(1)
    expect(store.chatNeedsYou('c-plain')).toBe(false)
  })

  test('a scoped blocked task still needs you, but another workspace does not', async () => {
    const store = await seeded([taskRow({ attempt_outcome: 'blocked' })])
    expect(store.chatNeedsYou('c-task')).toBe(true)
    store.projects[0].workspace = 'other'
    expect(store.chatNeedsYou('c-task')).toBe(false)
  })

  test('the project counts a chat whose task stopped for the user', async () => {
    const store = await seeded([taskRow()])
    for (const chat of store.chats) chat.created_at = '2026-10-05T08:00:00Z'
    expect(store.projectNeedsInput('p1')).toBe(1)
    expect(store.workspaceNeedsInput('personal')).toBe(1)
  })

  test('a running or review-ready task does not need you', async () => {
    const store = await seeded([taskRow({ attempt_state: 'running', attempt_outcome: '' })])
    expect(store.chatNeedsYou('c-task')).toBe(false)
    expect(store.chatIsAttentionItem(store.chats[0])).toBe(false)

    tasksGet([taskRow({ status: 'in_review', attempt_state: 'ready_for_review', attempt_outcome: 'done' })])
    await useTaskSignalsStore().reload('personal')
    expect(store.chatNeedsYou('c-task')).toBe(false)
  })

  test('a pending question still needs you on an ordinary chat', async () => {
    const store = await seeded([])
    store.chats[1].pending_question = JSON.stringify({ questions: [{ question: 'Which?' }] })
    expect(store.chatNeedsYou('c-plain')).toBe(true)
  })

  test('tasks_changed for the active workspace re-reads the board, another workspace does not', async () => {
    tasksGet([])
    const store = useProjectStore()
    store.activeWorkspace = 'personal'
    store.connectEventsWs()
    const sock = fakeSockets[fakeSockets.length - 1]

    sock.onmessage?.({ data: JSON.stringify({ type: 'tasks_changed', workspace: 'work' }) })
    expect(taskReads()).toEqual([])

    sock.onmessage?.({ data: JSON.stringify({ type: 'tasks_changed', workspace: 'personal' }) })
    expect(taskReads()).toEqual(['/api/tasks?workspace=personal'])
  })

  test('an events snapshot after boot re-reads the board', () => {
    tasksGet([])
    const store = useProjectStore()
    store.connectEventsWs()
    const sock = fakeSockets[fakeSockets.length - 1]
    const snapshot = JSON.stringify({
      type: 'snapshot',
      active_streams: [],
      chat_pins: {},
    })

    // Before boot the workspace is not known yet; fetchAll reads it then.
    sock.onmessage?.({ data: snapshot })
    expect(taskReads()).toEqual([])

    store.bootstrapped = true
    sock.onmessage?.({ data: snapshot })
    expect(taskReads()).toEqual(['/api/tasks?workspace=personal'])
  })

  test('a workspace switch after boot re-reads the new workspace', async () => {
    tasksGet([])
    const store = useProjectStore()
    store.bootstrapped = true
    store.activeWorkspace = 'work'
    await nextTick()
    expect(taskReads()).toEqual(['/api/tasks?workspace=work'])
  })

  test('boot reads the resolved workspace', async () => {
    apiGet.mockImplementation((path: string) => {
      if (path === '/api/workspaces') {
        return Promise.resolve({ workspaces: [{ name: 'work' }], active: 'work' })
      }
      if (path.startsWith('/api/tasks?')) return Promise.resolve({ tasks: [] })
      return Promise.resolve([])
    })
    const store = useProjectStore()
    await store.fetchAll()
    expect(taskReads()).toContain('/api/tasks?workspace=work')
    expect(taskReads()).not.toContain('/api/tasks?workspace=personal')
  })
})

describe('failed chats count as needs you', () => {
  test('a chat whose last turn failed needs you until it is working again, archived, or cleared', () => {
    apiGet.mockResolvedValue([])
    const store = useProjectStore()
    store.chats = [
      { chat_id: 'failed', project_id: 'p1', title: 'Failed', archived: false, local: true, last_error: 'usage limit reached' },
      { chat_id: 'busy', project_id: 'p1', title: 'Busy', archived: false, local: true, last_error: 'boom' },
      { chat_id: 'archived', project_id: 'p1', title: 'Archived', archived: true, local: true, last_error: 'boom' },
      { chat_id: 'clean', project_id: 'p1', title: 'Clean', archived: false, local: true, last_error: '' },
    ] as unknown as ChatInfo[]
    store.projectStreaming.busy = true

    expect(store.chatNeedsYou('failed')).toBe(true)
    expect(store.chatNeedsYou('busy')).toBe(false)
    expect(store.chatNeedsYou('archived')).toBe(false)
    expect(store.chatNeedsYou('clean')).toBe(false)
    expect(store.attentionChatCount).toBe(1)
  })

  test('a newer run of the same routine supersedes the earlier run\'s failure', () => {
    apiGet.mockResolvedValue([])
    const store = useProjectStore()
    store.chats = [
      { chat_id: 'run-1', project_id: 'p1', title: 'Care - Oct 10', archived: false, local: true, schedule_id: 'sched-care', created_at: '2026-10-10T06:00:00Z', last_error: 'weekly usage limit' },
      { chat_id: 'run-2', project_id: 'p1', title: 'Care - Oct 11', archived: false, local: true, schedule_id: 'sched-care', created_at: '2026-10-11T06:00:00Z', last_error: 'weekly usage limit' },
      { chat_id: 'other', project_id: 'p1', title: 'Other - Oct 9', archived: false, local: true, schedule_id: 'sched-other', created_at: '2026-10-09T06:00:00Z', last_error: 'boom' },
    ] as unknown as ChatInfo[]

    expect(store.chatNeedsYou('run-1')).toBe(false)
    expect(store.chatNeedsYou('run-2')).toBe(true)
    expect(store.chatNeedsYou('other')).toBe(true)
    expect(store.attentionChatCount).toBe(2)
  })

  test('chat_streaming_done refreshes a failed owner loop after a retry', async () => {
    const { useTaskStore } = await import('./tasks')
    const tasks = useTaskStore()
    const loop = { owner_chat_id: 'owner', last_status: 'error' }
    tasks.schedules = [loop] as typeof tasks.schedules
    apiGet.mockResolvedValue([{ ...loop, loop_error_superseded: true }])
    const store = useProjectStore()
    store.connectEventsWs()
    const sock = fakeSockets[fakeSockets.length - 1]
    sock.onmessage?.({ data: JSON.stringify({
      type: 'chat_streaming_done', chat_id: 'owner', project_id: 'p1', is_error: false,
    }) })
    await vi.waitFor(() => expect(tasks.schedules[0]?.loop_error_superseded).toBe(true))
    expect(apiGet).toHaveBeenCalledWith('/api/schedules')
  })

  test('chat_streaming_done carries last_error onto the chat and an empty one clears it', () => {
    apiGet.mockResolvedValue([])
    const store = useProjectStore()
    store.chats = [
      { chat_id: 'c-err', project_id: 'p1', title: 'Err', archived: false, local: true },
    ] as unknown as ChatInfo[]
    store.connectEventsWs()
    const sock = fakeSockets[fakeSockets.length - 1]
    sock.onmessage?.({
      data: JSON.stringify({
        type: 'chat_streaming_done', chat_id: 'c-err', project_id: 'p1',
        is_error: true, last_error: 'API Error: bad request',
      }),
    })
    expect(store.chats[0].last_error).toBe('API Error: bad request')
    expect(store.chatNeedsYou('c-err')).toBe(true)

    sock.onmessage?.({
      data: JSON.stringify({
        type: 'chat_streaming_done', chat_id: 'c-err', project_id: 'p1',
        is_error: false, last_error: '',
      }),
    })
    expect(store.chats[0].last_error).toBe('')
    expect(store.chatNeedsYou('c-err')).toBe(false)
  })
})

describe('queue entries and settings events', () => {
  const chatId = 'chat-queue'

  function frames(socket: FakeWebSocket, type: string): Record<string, unknown>[] {
    return socket.send.mock.calls
      .map(([raw]) => JSON.parse(String(raw)) as Record<string, unknown>)
      .filter(p => type === 'run' ? p.runId : p.type === type)
      .map(p => type === 'run' ? sentRun(p) : p)
  }

  function emit(socket: FakeWebSocket, event: Record<string, unknown>) {
    socket.onmessage?.({ data: JSON.stringify(event) })
  }

  async function setup() {
    const store = useProjectStore()
    store.activeChatId = chatId
    store.connectWs(chatId)
    store.streaming[chatId] = true
    return { store, socket: fakeSockets[fakeSockets.length - 1] }
  }

  it('requests a take without changing the queue and applies only successful results', async () => {
    const { store, socket } = await setup()
    emit(socket, { type: 'CUSTOM', name: 'ciao.queue_state', value: { queue: [{ id: 'a', text: 'one' }] } })
    expect(store.requestQueuedEdit(chatId, 'a')).toBe(true)
    const request = frames(socket, 'queue_take')[0]
    expect(request).toMatchObject({ entry_id: 'a', request_id: expect.any(String) })
    expect(store.queuedMessages[chatId]).toHaveLength(1)
    emit(socket, { type: 'CUSTOM', name: 'ciao.queue_take_result', value: { request_id: request.request_id, entry_id: 'a', ok: false, text: '', images: [] } })
    expect(store.queuedMessages[chatId]).toHaveLength(1)
    emit(socket, { type: 'CUSTOM', name: 'ciao.queue_take_result', value: { request_id: request.request_id, entry_id: 'a', ok: true, text: 'one', images: ['x'] } })
    expect(store.queuedMessages[chatId]).toBeUndefined()
    expect(store.pendingQueueTakes[chatId]).toEqual([{ entry_id: 'a', text: 'one', images: ['x'] }])
    store.ackQueuedEdit(chatId, 'a')
    expect(frames(socket, 'queue_take_ack')[0]).toEqual({ type: 'queue_take_ack', entry_id: 'a' })
  })

  it('a mid-turn message is queued with no delivery field', async () => {
    const { store, socket } = await setup()
    expect(store.sendMessage(chatId, 'change course')).toBe(true)
    const frame = frames(socket, 'run')[0]
    expect(frame).toMatchObject({ text: 'change course', mode: 'queue' })
    expect(Object.keys(frame)).not.toContain('delivery')
    expect(store.queuedMessages[chatId]).toHaveLength(1)
    expect(Object.keys(store.queuedMessages[chatId][0]).sort()).toEqual(['id', 'images', 'text'])
  })

  it('sendQueuedNow sends queue_send_now while a turn runs and while idle', async () => {
    const { store, socket } = await setup()
    emit(socket, { type: 'CUSTOM', name: 'ciao.queue_state', value: { queue: [
      { id: 'a', text: 'one', waiting: true },
      { id: 'b', text: 'two', waiting: true },
      { id: 'c', text: 'three', waiting: true },
    ] } })
    socket.send.mockClear()
    store.sendQueuedNow(chatId, ['b', 'a'])
    expect(frames(socket, 'queue_send_now')).toEqual([
      { type: 'queue_send_now', entry_ids: ['a', 'b'] },
    ])
    socket.send.mockClear()
    store.streaming[chatId] = false
    store.sendQueuedNow(chatId, ['c', 'a'])
    expect(frames(socket, 'queue_send_now')).toEqual([
      { type: 'queue_send_now', entry_ids: ['a', 'c'] },
    ])
    // Nothing is changed optimistically: the echo removes the entries.
    expect(store.queuedMessages[chatId].map(q => q.id)).toEqual(['a', 'b', 'c'])
  })

  it.each(['user_echo', 'queue_state'])('retires only the resolved queue failure on %s', async (confirmation) => {
    const { store, socket } = await setup()
    const a = { id: 'a', text: 'one', waiting: true }
    const b = { id: 'b', text: 'two', waiting: true }
    const failure = { type: 'CUSTOM', name: 'ciao.queue_send_error', value: { entry_ids: ['a'], message: 'Retry A' } }
    emit(socket, { type: 'CUSTOM', name: 'ciao.queue_state', value: { queue: [a, b] } })
    store.sendQueuedNow(chatId, ['a'])
    emit(socket, failure)
    emit(socket, { type: 'CUSTOM', name: 'ciao.queue_state', value: { queue: [b, a] } })
    expect(store.toasts.map(t => t.body)).toEqual(['Retry A'])
    store.sendQueuedNow(chatId, ['a'])
    emit(socket, confirmation === 'user_echo'
      ? { type: 'CUSTOM', name: 'ciao.user_echo', value: { entry_id: 'a', text: 'one', turn_index: 1 } }
      : { type: 'CUSTOM', name: 'ciao.queue_state', value: { queue: [b] } })
    expect(store.queuedFor(chatId).map(q => q.id)).toEqual(['b'])
    expect(store.toasts).toHaveLength(0)
    emit(socket, { ...failure, value: { entry_ids: ['b'], message: 'Retry B' } })
    emit(socket, failure)
    expect(store.toasts.map(t => t.body)).toEqual(['Retry B'])
  })

  it('ignores late rejections after a double click emptied the queue', async () => {
    const { store, socket } = await setup()
    emit(socket, { type: 'CUSTOM', name: 'ciao.queue_state', value: { queue: [{ id: 'a', text: 'one', waiting: true }] } })
    store.sendQueuedNow(chatId, ['a'])
    store.sendQueuedNow(chatId, ['a'])
    emit(socket, { type: 'CUSTOM', name: 'ciao.queue_state', value: { queue: [] } })
    emit(socket, { type: 'CUSTOM', name: 'ciao.queue_send_error', value: { entry_ids: ['a'], message: 'Already gone' } })
    emit(socket, { type: 'CUSTOM', name: 'ciao.queue_send_error', value: { message: 'Already gone' } })
    expect(store.toasts).toHaveLength(0)
  })

  it('reports a disconnected queue send and keeps the entries available to retry', async () => {
    const { store, socket } = await setup()
    const other = { id: 'b', text: 'two', waiting: true }
    emit(socket, { type: 'CUSTOM', name: 'ciao.queue_state', value: { queue: [{ id: 'a', text: 'one', waiting: true }, other] } })
    socket.readyState = WebSocket.CONNECTING

    store.sendQueuedNow(chatId, ['a'])
    store.sendQueuedNow(chatId, ['a'])

    expect(frames(socket, 'queue_send_now')).toEqual([])
    expect(store.toasts).toHaveLength(1)
    expect(store.toasts.at(-1)).toMatchObject({ title: 'Queued messages not sent' })
    expect(store.queuedMessages[chatId]).toHaveLength(2)
    socket.readyState = WebSocket.OPEN
    store.sendQueuedNow(chatId, ['a'])
    emit(socket, { type: 'CUSTOM', name: 'ciao.queue_state', value: { queue: [other] } })
    expect(store.toasts).toHaveLength(0)
  })

  it('reports a declined queue send without ending the current reply', async () => {
    const { store, socket } = await setup()
    emit(socket, { type: 'CUSTOM', name: 'ciao.queue_state', value: { queue: [{ id: 'a', text: 'one', waiting: true }] } })
    store.sendQueuedNow(chatId, ['a'])
    emit(socket, { type: 'CUSTOM', name: 'ciao.queue_send_error', value: { message: 'The chat is still finishing a reply.' } })
    emit(socket, { type: 'CUSTOM', name: 'ciao.queue_send_error', value: { message: 'The chat is still finishing a reply.' } })

    expect(store.toasts).toHaveLength(1)
    expect(store.toasts.at(-1)).toMatchObject({
      chat_id: chatId,
      title: 'Queued messages not sent',
      body: 'The chat is still finishing a reply.',
    })
    expect(store.streaming[chatId]).toBe(true)
    expect(store.queuedMessages[chatId]).toHaveLength(1)
    emit(socket, { type: 'CUSTOM', name: 'ciao.queue_send_error', value: { message: 'Reattach the image.' } })
    expect(store.toasts.map(t => t.body)).toEqual(['Reattach the image.'])
    emit(socket, { type: 'CUSTOM', name: 'ciao.queue_state', value: { queue: [] } })
    expect(store.toasts).toHaveLength(0)
  })

  it('reads the waiting flag from queue_state, and the server flag wins over the chat record', async () => {
    const { store, socket } = await setup()
    store.reconcileChatList([
      { chat_id: chatId, project_id: 'p1', title: 'T', model: '', provider: 'claude', mode: '', session_id: '', created_at: '', archived: false, pending_queue: [{ id: 'w', text: 'held' }] } as never,
    ])
    expect(store.queuedMessages[chatId][0].waiting).toBe(true)
    emit(socket, { type: 'CUSTOM', name: 'ciao.queue_state', value: { queue: [
      { id: 'w', text: 'held', waiting: true },
      { id: 'l', text: 'live', waiting: false },
    ] } })
    expect(store.queuedMessages[chatId].map(q => !!q.waiting)).toEqual([true, false])
    // The server says it is live now (adopted into the turn).
    emit(socket, { type: 'CUSTOM', name: 'ciao.queue_state', value: { queue: [
      { id: 'w', text: 'held', waiting: false },
    ] } })
    expect(store.queuedMessages[chatId][0].waiting).toBe(false)
  })

  it('an entry that arrives only via queue_state after a reload is waiting', async () => {
    const { store, socket } = await setup()
    expect(store.queuedMessages[chatId]).toBeUndefined()
    emit(socket, { type: 'CUSTOM', name: 'ciao.queue_state', value: { queue: [{ id: 'w', text: 'held', waiting: true }] } })
    expect(store.queuedMessages[chatId][0]).toMatchObject({ id: 'w', waiting: true })
  })

  it('an idle send the engine queues becomes a waiting chip, not a send stuck on Thinking', async () => {
    const { store, socket } = await setup()
    store.streaming[chatId] = false
    store.messages[chatId] = []
    expect(store.sendMessage(chatId, 'run the build')).toBe(true)
    const [sent] = frames(socket, 'run')
    expect(sent.mode).toBeUndefined()
    expect(store.isChatStreaming(chatId)).toBe(true)
    expect(store.messages[chatId].filter(m => m.role === 'user')).toHaveLength(1)
    // Background work holds the chat: the engine acknowledges with a waiting entry.
    emit(socket, { type: 'CUSTOM', name: 'ciao.queued', value: { id: 'q-held', text: 'run the build', send_id: sent.send_id, waiting: true } })
    expect(store.messages[chatId].filter(m => m.role === 'user')).toHaveLength(0)
    expect(store.isChatStreaming(chatId)).toBe(false)
    expect(store.queuedFor(chatId)).toEqual([
      expect.objectContaining({ id: 'q-held', text: 'run the build', waiting: true }),
    ])
  })

  it('a queued event is live, and a queue_state entry can be waiting', async () => {
    const { store, socket } = await setup()
    emit(socket, { type: 'CUSTOM', name: 'ciao.queued', value: { id: 'n', text: 'new', waiting: false } })
    expect(store.queuedMessages[chatId][0]).toMatchObject({ id: 'n', waiting: false })
    expect(Object.keys(store.queuedMessages[chatId][0])).not.toContain('delivery')
    emit(socket, { type: 'CUSTOM', name: 'ciao.queue_state', value: { queue: [{ id: 'w', text: 'held', waiting: true }] } })
    expect(store.queuedMessages[chatId][0].waiting).toBe(true)
  })

  it('prompt_cancelled removes the bubble and partials for that turn; a resend shows once', async () => {
    const { store, socket } = await setup()
    store.messages[chatId] = []
    const bubbles = () => (store.messages[chatId] || []).filter(m => m.role === 'user' && m.turn_index === 4)
    emit(socket, { type: 'CUSTOM', name: 'ciao.user_echo', value: { text: 'do it', turn_index: 4, sent_at: '2026-10-15T10:00:00Z' } })
    emit(socket, { type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: 'partial' })
    expect(bubbles()).toHaveLength(1)
    emit(socket, { type: 'CUSTOM', name: 'ciao.prompt_cancelled', value: { turn_index: 4 } })
    expect(bubbles()).toHaveLength(0)
    expect(store.streamingText[chatId]).toBe('')
    emit(socket, { type: 'CUSTOM', name: 'ciao.user_echo', value: { text: 'do it', turn_index: 4, sent_at: '2026-10-15T10:01:00Z' } })
    expect(bubbles()).toHaveLength(1)
  })

  it('keyboard_settings_changed applies the send mode', async () => {
    const { useKeyboardSettings } = await import('../composables/useKeyboardSettings')
    const store = useProjectStore()
    apiGet.mockResolvedValue([])
    store.connectEventsWs()
    const sock = fakeSockets[fakeSockets.length - 1]
    sock.onmessage?.({ data: JSON.stringify({ type: 'keyboard_settings_changed', keyboard_shortcuts: {}, keyboard_send_mode: 'enter', revision: 'r1' }) })
    expect(useKeyboardSettings().settings.value.keyboard_send_mode).toBe('enter')
    expect(Object.keys(useKeyboardSettings().settings.value)).not.toContain('mid_turn_delivery')
    sock.onmessage?.({ data: JSON.stringify({ type: 'keyboard_settings_changed', keyboard_shortcuts: {}, keyboard_send_mode: 'modifier', revision: 'r2' }) })
    expect(useKeyboardSettings().settings.value.keyboard_send_mode).toBe('modifier')
  })

  it('appearance_settings_changed applies the value', async () => {
    const store = useProjectStore()
    apiGet.mockResolvedValue([])
    store.connectEventsWs()
    const sock = fakeSockets[fakeSockets.length - 1]
    document.documentElement.removeAttribute('data-color-theme')
    sock.onmessage?.({ data: JSON.stringify({ type: 'appearance_settings_changed', color_theme: 'nord', theme: 'dark', font_scale: 1.2, revision: 'r' }) })
    expect(document.documentElement.dataset.colorTheme).toBe('nord')
    sock.onmessage?.({ data: JSON.stringify({ type: 'appearance_settings_changed', color_theme: 'default', theme: 'dark', font_scale: 1.2, revision: 'r2' }) })
    expect(document.documentElement.dataset.colorTheme).toBeUndefined()
  })

  it('a snapshot carrying appearance applies the value', async () => {
    const store = useProjectStore()
    apiGet.mockResolvedValue([])
    store.connectEventsWs()
    const sock = fakeSockets[fakeSockets.length - 1]
    document.documentElement.removeAttribute('data-color-theme')
    sock.onmessage?.({ data: JSON.stringify({
      type: 'snapshot', active_streams: [], chat_pins: {},
      appearance: { color_theme: 'nord', theme: 'dark', font_scale: 1.2, revision: 'r' },
    }) })
    expect(document.documentElement.dataset.colorTheme).toBe('nord')
    document.documentElement.removeAttribute('data-color-theme')
  })
})

// ── The retry origin on the wire ─────────────────────────────────────────
// A deliberate retry is a new turn the user asked for, not a repeat of the
// words: it carries the 'retry' tag the engine records per turn, and it is a
// NEW logical send, so it never inherits the id of an unacked ordinary send
// that happens to carry the same text. The transport recovery of that retry
// is the same logical send again: same id, same tag.
describe('retry origin on the wire', () => {
  function sentFrames(): Array<Record<string, unknown>> {
    return fakeSockets
      .flatMap(s => (s.send as Mock).mock.calls.map((c: unknown[]) => String(c[0])))
      .map(raw => JSON.parse(raw) as Record<string, unknown>)
      .filter(p => p.runId).map(sentRun)
  }

  // The prepared message a deliberate retry builds: the original text and
  // images, plus the tag. Nothing else is client-chosen.
  function retryPayload(text: string) {
    return { composed: text, fileComments: [], chatComments: [], origin: 'retry' as const }
  }

  test('an ordinary send carries no origin at all', () => {
    const store = useProjectStore()
    const chatId = 'chat-plain-send'
    store.activeChatId = chatId
    store.connectWs(chatId)

    store.sendMessage(chatId, 'plain words')

    const frames = sentFrames()
    expect(frames).toHaveLength(1)
    expect('origin' in frames[0]).toBe(false)
  })

  test('closing-turn rejection retains distinct sends through queue snapshots and socket replacement', () => {
    const store = useProjectStore()
    const chatId = 'closing-turn'
    store.connectWs(chatId)
    const old = fakeSockets.at(-1)!
    const emit = (socket: FakeWebSocket, frame: object) =>
      socket.onmessage?.({ data: JSON.stringify(frame) })
    emit(old, { type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: 'foreground' })
    const text = 'read @notes.md'
    for (const image of ['a.png', 'b.png']) {
      store.sendMessage(chatId, text, { ...retryPayload(text), imageRefs: [image] })
    }
    const [a, b] = sentFrames()
    emit(old, { type: 'CUSTOM', name: 'ciao.queue_state', value: { queue: [] } })
    const rejection = { type: 'RUN_ERROR', message: 'Turn closing', ciao: { retryable: true } }
    emit(old, { ...rejection, ciao: { ...rejection.ciao, send_id: b.send_id } })
    emit(old, { ...rejection, ciao: { ...rejection.ciao, send_id: a.send_id } })
    expect(store.streamingText[chatId]).toBe('foreground')
    expect(store.isChatStreaming(chatId)).toBe(true)
    expect(store.queuedFor(chatId)).toEqual([])
    expect(store.unsentFor(chatId).map(s => s.send_id)).toEqual([a.send_id, b.send_id])
    store.retryUnsent(chatId, String(b.send_id))
    store.retryUnsent(chatId, String(b.send_id))
    expect(sentFrames().slice(2)).toEqual([b])
    emit(old, { type: 'RUN_ERROR', message: 'Image unavailable.', ciao: { send_id: b.send_id } })
    expect(store.unsentFor(chatId).map(s => s.send_id)).toEqual([a.send_id, b.send_id])
    expect(store.streamingText[chatId]).toBe('foreground')
    store.retryUnsent(chatId, String(b.send_id))
    expect(sentFrames().at(-1)).toEqual(b)
    store.disconnectWs(chatId)
    store.connectWs(chatId)
    emit(old, { type: 'CUSTOM', name: 'ciao.queued', value: { id: b.entry_id, text, send_id: b.send_id } })
    expect(store.unsentFor(chatId)).toHaveLength(2)
    // No rejection was observed for the latest write: replay is unsafe.
    store.retryUnsent(chatId, String(b.send_id))
    expect(sentFrames()).toHaveLength(4)
    const current = fakeSockets.at(-1)!
    emit(current, { type: 'CUSTOM', name: 'ciao.queue_state', value: { queue: [{ id: b.entry_id, text }] } })
    expect(store.unsentFor(chatId).map(s => s.send_id)).toEqual([a.send_id])
    emit(current, { type: 'CUSTOM', name: 'ciao.user_echo', value: { text, send_id: b.send_id, duplicate: true } })
    expect(store.streamingText[chatId]).toBe('foreground')
    store.retryUnsent(chatId, String(a.send_id))
    expect(sentFrames().slice(4)).toEqual([a])
    emit(current, { type: 'CUSTOM', name: 'ciao.user_echo', value: { text, send_id: a.send_id, turn_index: 1 } })
    expect(store.unsentFor(chatId)).toEqual([])
    expect(store.queuedFor(chatId).map(q => q.id)).toEqual([b.entry_id])
    emit(current, { type: 'CUSTOM', name: 'ciao.user_echo', value: { text, send_id: b.send_id, turn_index: 2 } })
    expect(store.queuedFor(chatId)).toEqual([])
  })

  test('a rejected ordinary send survives reload without auto-retrying or showing a queued chip', () => {
    let store = useProjectStore()
    const chatId = 'rejected-ordinary'
    store.connectWs(chatId)
    store.sendMessage(chatId, 'read @notes.md', {
      composed: 'read @notes.md', imageRefs: ['scan.png'], fileComments: [], chatComments: [],
    }, undefined, [], true)
    const [original] = sentFrames()
    expect(original.voice).toBe(true)
    fakeSockets.at(-1)!.onmessage?.({ data: JSON.stringify({ type: 'RUN_ERROR', message: 'Turn closing', ciao: { retryable: true, send_id: original.send_id } }) })
    expect(store.isChatStreaming(chatId)).toBe(false)
    expect(store.messages[chatId]).toEqual([])
    expect(JSON.parse(localStorageData['ciao-unacked-sends'])).not.toHaveProperty(chatId)
    store.$dispose()
    setActivePinia(createPinia())
    store = useProjectStore()
    store.connectWs(chatId)
    expect(store.unsentFor(chatId)).toEqual([{...original, rejection: 'Turn closing'}])
    store.retryUnsent(chatId, String(original.send_id))
    expect(sentFrames()).toEqual([original, original])
    fakeSockets.at(-1)!.onmessage?.({ data: JSON.stringify({ type: 'CUSTOM', name: 'ciao.user_echo', value: { send_id: original.send_id, text: original.text, turn_index: 1 } }) })
    expect(store.unsentFor(chatId)).toEqual([])
    expect(store.messages[chatId].filter(m => m.role === 'user')).toHaveLength(1)
  })

  test('reconnect settles missed queue and completed-turn acknowledgements by ID only', async () => {
    const store = useProjectStore()
    const chatId = 'missed-receipts'
    store.activeChatId = chatId
    store.connectWs(chatId)
    const socket = fakeSockets.at(-1)!
    socket.onmessage?.({ data: JSON.stringify({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: 'current work' }) })
    for (let i = 0; i < 3; i++) store.sendMessage(chatId, 'identical words')
    const ids = sentFrames().map(f => String(f.send_id))
    apiPost.mockResolvedValue({})
    apiGet.mockImplementation(async (path: string) => {
      if (!path.includes('/messages?')) return []
      const requested = new URL(path, 'https://test.invalid').searchParams.getAll('send_id')
      const receipts: Record<string, object> = {}
      if (requested.includes(ids[0])) receipts[ids[0]] = { turn_index: 0 }
      if (requested.includes(ids[1])) receipts[ids[1]] = { pending: true }
      return {
        events: snapshot([{ role: 'user', content: 'identical words', i: 0, turn_index: 0 }]),
        offset: 0, total: 1, limit: 50, nextOffset: null, hasMore: false,
        send_receipts: receipts,
      }
    })
    vi.useFakeTimers()
    try {
      socket.close()
      await vi.advanceTimersByTimeAsync(2000)
      expect(store.unsentFor(chatId).map(f => f.send_id)).toEqual([ids[2]])
      for (const id of ids) store.retryUnsent(chatId, id)
      expect(sentFrames()).toHaveLength(3)
      store.dismissUnsent(chatId, ids[2])
      expect(store.unsentFor(chatId)).toEqual([])
      expect(JSON.parse(sessionStorage.getItem('ciao-unconfirmed-messages')!)).toEqual({})
    } finally {
      vi.useRealTimers()
    }
  })

  test('a retry carries the origin on the frame and on the optimistic bubble', () => {
    const store = useProjectStore()
    const chatId = 'chat-retry-frame'
    store.activeChatId = chatId
    store.connectWs(chatId)

    store.sendMessage(chatId, 'try again', retryPayload('try again'))

    const frames = sentFrames()
    expect(frames).toHaveLength(1)
    expect(frames[0]).toMatchObject({ text: 'try again', origin: 'retry' })
    expect(frames[0].send_id).toBeTruthy()
    // The bubble the user sees carries the tag too, so the renderer and the
    // transcript agree on what this turn is.
    const bubble = (store.messages[chatId] || []).find(m => m.role === 'user')
    expect(bubble?.origin).toBe('retry')
  })

  test('a retry is a new logical send: a fresh id next to an unacked send with the same text', () => {
    const store = useProjectStore()
    const chatId = 'chat-retry-fresh-id'
    store.activeChatId = chatId
    store.connectWs(chatId)

    store.sendMessage(chatId, 'same words')
    const ordinaryId = sentFrames()[0].send_id
    expect(ordinaryId).toBeTruthy()

    store.sendMessage(chatId, 'same words', retryPayload('same words'))

    const frames = sentFrames()
    expect(frames).toHaveLength(2)
    expect(frames[1].origin).toBe('retry')
    // A new intent, so a new id: the engine must not read the retry as the
    // ordinary send it never acknowledged.
    expect(frames[1].send_id).not.toBe(ordinaryId)
  })

  test('a second submitted message has its own id even with identical text', () => {
    const store = useProjectStore()
    const chatId = 'chat-plain-same-id'
    store.activeChatId = chatId
    store.connectWs(chatId)

    store.sendMessage(chatId, 'same words')
    const firstId = sentFrames()[0].send_id
    store.sendMessage(chatId, 'same words')

    const frames = sentFrames()
    expect(frames).toHaveLength(2)
    expect(frames[1].send_id).not.toBe(firstId)
    expect('origin' in frames[1]).toBe(false)
  })

  test('a queued retry carries the origin on the queue frame', () => {
    const store = useProjectStore()
    const chatId = 'chat-retry-queued'
    store.activeChatId = chatId
    store.connectWs(chatId)
    // A turn is running: the send is queued behind it, not started.
    store.streaming[chatId] = true

    store.sendMessage(chatId, 'queued retry', retryPayload('queued retry'))

    const frames = sentFrames()
    expect(frames).toHaveLength(1)
    expect(frames[0]).toMatchObject({
      mode: 'queue', text: 'queued retry', origin: 'retry',
    })
  })

  test('a retry deferred while the socket is down keeps one tagged bubble and one tagged frame', async () => {
    // A socket that stays CONNECTING until the test opens it, so the
    // deferred window can be driven deterministically.
    const lateSockets: LateSocket[] = []
    class LateSocket {
      static CONNECTING = 0
      static OPEN = 1
      static CLOSING = 2
      static CLOSED = 3
      readyState = LateSocket.CONNECTING
      onopen: (() => void) | null = null
      onmessage: ((e: { data: string }) => void) | null = null
      onclose: (() => void) | null = null
      onerror: (() => void) | null = null
      send = vi.fn()
      close() { this.readyState = LateSocket.CLOSED; this.onclose?.() }
      constructor(public url: string) { lateSockets.push(this) }
      open() { this.readyState = LateSocket.OPEN; this.onopen?.() }
    }
    vi.stubGlobal('WebSocket', LateSocket)
    vi.useFakeTimers()
    try {
      const store = useProjectStore()
      const chatId = 'chat-retry-deferred'
      store.activeChatId = chatId

      store.sendMessage(chatId, 'deferred retry', retryPayload('deferred retry'))

      // The pending bubble is on screen and carries the tag.
      const pending = (store.messages[chatId] || []).filter(m => m.role === 'user')
      expect(pending).toHaveLength(1)
      expect(pending[0].origin).toBe('retry')

      const socket = lateSockets[0]
      socket.open()
      await vi.advanceTimersByTimeAsync(3000)

      const frames = (socket.send as Mock).mock.calls
        .map(([raw]) => JSON.parse(String(raw)) as Record<string, unknown>)
        .filter(p => p.runId).map(sentRun)
      expect(frames).toHaveLength(1)
      expect(frames[0]).toMatchObject({ text: 'deferred retry', origin: 'retry' })
      // The pending bubble was promoted in place, not duplicated.
      const bubbles = (store.messages[chatId] || []).filter(m => m.role === 'user')
      expect(bubbles).toHaveLength(1)
      expect(bubbles[0].origin).toBe('retry')
    } finally {
      vi.useRealTimers()
      vi.stubGlobal('WebSocket', FakeWebSocket)
    }
  })

  test('the uncertain draft keeps the original retry tag and ID without sending again', async () => {
    const store = useProjectStore()
    const chatId = 'chat-retry-recovery'
    store.activeChatId = chatId
    apiGet.mockResolvedValue([])
    apiPost.mockResolvedValue({})
    store.connectWs(chatId)

    store.sendMessage(chatId, 'lost retry', retryPayload('lost retry'))
    const first = sentFrames()[0]
    expect(first.origin).toBe('retry')
    expect(JSON.parse(localStorageData['ciao-unacked-sends'])[chatId]?.origin).toBe('retry')

    vi.useFakeTimers()
    try {
      fakeSockets[0].close()
      await vi.advanceTimersByTimeAsync(100)
      await vi.advanceTimersByTimeAsync(1600)
    } finally {
      vi.useRealTimers()
    }

    expect(sentFrames()).toEqual([first])
    expect(store.unsentFor(chatId)).toEqual([first])
  })

  test('a persisted unacked retry restores the tag', async () => {
    localStorageData['ciao-unacked-sends'] = JSON.stringify({
      'chat-reload-retry': {
        id: 'send-retry-1', text: 'survived the refresh', at: Date.now(), attempts: 0, origin: 'retry',
      },
    })
    const store = useProjectStore()
    store.restoreState()
    const chatId = 'chat-reload-retry'
    store.activeChatId = chatId
    apiGet.mockResolvedValue([])
    apiPost.mockResolvedValue({})
    store.connectWs(chatId)

    vi.useFakeTimers()
    try {
      fakeSockets[0].close()
      await vi.advanceTimersByTimeAsync(100)
      await vi.advanceTimersByTimeAsync(1600)
    } finally {
      vi.useRealTimers()
    }

    const frames = sentFrames()
    expect(frames).toHaveLength(0)
    expect(store.unsentFor(chatId)).toMatchObject([{ text: 'survived the refresh', origin: 'retry', send_id: 'send-retry-1' }])
  })

  test('a persisted unacked send with any other origin is dropped, not defaulted', async () => {
    // Only the exact 'retry' tag is honoured. An engine origin forged into
    // the cache must not ride the wire.
    localStorageData['ciao-unacked-sends'] = JSON.stringify({
      'chat-forged-origin': {
        id: 'send-forged', text: 'forged origin', at: Date.now(), attempts: 0, origin: 'schedule',
      },
    })
    const store = useProjectStore()
    store.restoreState()
    const chatId = 'chat-forged-origin'
    store.activeChatId = chatId
    apiGet.mockResolvedValue([])
    apiPost.mockResolvedValue({})
    store.connectWs(chatId)

    vi.useFakeTimers()
    try {
      fakeSockets[0].close()
      await vi.advanceTimersByTimeAsync(100)
      await vi.advanceTimersByTimeAsync(1600)
    } finally {
      vi.useRealTimers()
    }

    const frames = sentFrames()
    expect(frames).toHaveLength(0)
    expect(store.unsentFor(chatId)).toEqual([{ text: 'forged origin', send_id: 'send-forged' }])
  })
})

describe('reorderWorkspaces', () => {
  const ws = (name: string) => ({ name, vault_root: name, default_provider: 'claude' })
  const optionNames = (store: ReturnType<typeof useProjectStore>) =>
    store.workspaceOptions.map(w => w.name)

  function seed(store: ReturnType<typeof useProjectStore>) {
    store.workspaces = [ws('alpha'), ws('beta'), ws('gamma')] as typeof store.workspaces
    store.activeWorkspace = 'beta'
  }

  test('posts the order, reorders at once and again from the response', async () => {
    const store = useProjectStore()
    seed(store)
    let resolvePost: (value: unknown) => void = () => {}
    apiPost.mockImplementation(() => new Promise(resolve => { resolvePost = resolve }))

    const pending = store.reorderWorkspaces(['gamma', 'alpha', 'beta'])

    expect(apiPost).toHaveBeenCalledWith('/api/workspaces/reorder', { order: ['gamma', 'alpha', 'beta'] })
    expect(optionNames(store)).toEqual(['gamma', 'alpha', 'beta'])
    resolvePost({ workspaces: [ws('gamma'), ws('beta'), ws('alpha')], active: 'gamma' })
    await pending
    expect(optionNames(store)).toEqual(['gamma', 'beta', 'alpha'])
    expect(store.activeWorkspace).toBe('beta')
  })

  test('failure restores the previous order and rethrows', async () => {
    const store = useProjectStore()
    seed(store)
    apiPost.mockRejectedValue(new Error('boom'))

    await expect(store.reorderWorkspaces(['beta', 'alpha', 'gamma'])).rejects.toThrow('boom')

    expect(optionNames(store)).toEqual(['alpha', 'beta', 'gamma'])
    expect(store.activeWorkspace).toBe('beta')
  })

  test('does not post a list that is not the current workspaces', async () => {
    const store = useProjectStore()
    seed(store)

    await store.reorderWorkspaces(['alpha', 'beta'])

    expect(apiPost).not.toHaveBeenCalled()
    expect(optionNames(store)).toEqual(['alpha', 'beta', 'gamma'])
  })

  test('a workspaces_changed frame picks up an order set elsewhere', async () => {
    const store = useProjectStore()
    seed(store)
    store.connectEventsWs()
    const events = fakeSockets[fakeSockets.length - 1]
    apiGet.mockImplementation(async (path: string) => {
      if (path === '/api/workspaces') {
        return { workspaces: [ws('gamma'), ws('alpha'), ws('beta')], active: 'gamma' }
      }
      if (path === '/api/projects') return []
      return {}
    })
    const revision = store.workspaceRegistryRevision

    events.onmessage?.({ data: JSON.stringify({ type: 'workspaces_changed' }) })

    await vi.waitFor(() => {
      expect(store.workspaceRegistryRevision).toBe(revision + 1)
    })
    expect(optionNames(store)).toEqual(['gamma', 'alpha', 'beta'])
    expect(store.activeWorkspace).toBe('beta')
  })
})

describe('reorderProjects', () => {
  const proj = (id: string, order: number, extra: Record<string, unknown> = {}) => ({
    project_id: id, name: id, workspace: 'personal', context: '', created_at: '', order, vault_folder: '', ...extra,
  })
  const orderOf = (store: ReturnType<typeof useProjectStore>) =>
    store.projects.map(p => [p.project_id, p.order])

  function seed(store: ReturnType<typeof useProjectStore>) {
    store.activeWorkspace = 'personal'
    store.projects = [
      proj('general', 0, { name: 'General', is_auto: true }),
      proj('a', 1),
      proj('cli', 3, { name: 'Claude Code CLI', is_auto: true }),
      proj('b', 4),
    ] as typeof store.projects
  }

  test('sends order and expected_order and reuses the existing slots', async () => {
    const store = useProjectStore()
    seed(store)
    apiPost.mockResolvedValue([])

    const result = await store.reorderProjects(['b', 'a'], ['a', 'b'])

    expect(result).toEqual({ ok: true })
    expect(apiPost).toHaveBeenCalledWith('/api/projects/reorder', {
      workspace: 'personal',
      order: ['b', 'a'],
      expected_order: ['a', 'b'],
    })
    expect(orderOf(store)).toEqual([['general', 0], ['a', 4], ['cli', 3], ['b', 1]])
    expect(store.reorderableProjects.map(p => p.project_id)).toEqual(['b', 'a'])
  })

  test('a drag sticks when the local order values tie', async () => {
    const store = useProjectStore()
    store.activeWorkspace = 'personal'
    store.projects = [proj('a', 5), proj('b', 5), proj('c', 5)] as typeof store.projects
    apiPost.mockResolvedValue([])

    await store.reorderProjects(['c', 'a', 'b'], ['a', 'b', 'c'])

    expect(store.workspaceProjects.map(p => p.project_id)).toEqual(['c', 'a', 'b'])
  })

  test('a reordered project never ties with pinned General', async () => {
    const store = useProjectStore()
    store.activeWorkspace = 'personal'
    store.projects = [
      proj('general', 0, { name: 'General', is_auto: true }),
      proj('a', 0, { name: 'Alpha' }),
      proj('b', 0, { name: 'Beta' }),
    ] as typeof store.projects
    apiPost.mockResolvedValue([])

    await store.reorderProjects(['b', 'a'], ['a', 'b'])

    expect(store.workspaceProjects.map(p => p.project_id)).toEqual(['general', 'b', 'a'])
  })

  test('restores the previous order and refetches when the server answers 409', async () => {
    const store = useProjectStore()
    seed(store)
    const conflict = Object.assign(new Error('conflict'), {
      status: 409,
      payload: { error: 'stale', code: 'project_order_conflict', order: ['b', 'a'] },
    })
    apiPost.mockRejectedValue(conflict)
    const fresh = [proj('general', 0, { name: 'General', is_auto: true }), proj('b', 1), proj('a', 2)]
    apiGet.mockImplementation(async (path: string) => (path === '/api/projects' ? fresh : {}))

    const result = await store.reorderProjects(['b', 'a'], ['a', 'b'])

    expect(result.ok).toBe(false)
    expect(result.ok === false && result.conflict).toBe(true)
    expect(apiGet).toHaveBeenCalledWith('/api/projects')
    expect(orderOf(store)).toEqual([['general', 0], ['b', 1], ['a', 2]])
  })

  test('restores on network failure and returns the message', async () => {
    const store = useProjectStore()
    seed(store)
    apiPost.mockRejectedValue(new Error('offline'))
    apiGet.mockRejectedValue(new Error('offline'))

    const result = await store.reorderProjects(['b', 'a'], ['a', 'b'])

    expect(result).toEqual({ ok: false, conflict: false, message: 'offline' })
    expect(orderOf(store)).toEqual([['general', 0], ['a', 1], ['cli', 3], ['b', 4]])
  })

  test('projects_reordered from another device bumps projectOrderEpoch; our own in-flight reorder does not', async () => {
    const store = useProjectStore()
    seed(store)
    store.connectEventsWs()
    const events = fakeSockets[fakeSockets.length - 1]
    const reordered = { data: JSON.stringify({ type: 'projects_reordered', workspace: 'personal', order: ['general', 'b', 'a'] }) }
    const before = store.projectOrderEpoch

    events.onmessage?.(reordered)
    expect(store.projectOrderEpoch).toBe(before + 1)

    let resolvePost: (value: unknown) => void = () => {}
    apiPost.mockImplementation(() => new Promise(resolve => { resolvePost = resolve }))
    const pending = store.reorderProjects(['a', 'b'], ['b', 'a'])
    events.onmessage?.(reordered)
    expect(store.projectOrderEpoch).toBe(before + 1)
    resolvePost([])
    await pending
  })
})

describe('chatsHealth', () => {
  const chat = (id: string) => ({
    chat_id: id, project_id: 'p1', title: id, model: '', provider: 'claude', mode: '', session_id: '', created_at: '', archived: false,
  })

  function mockChatList(handler: () => Promise<unknown>) {
    apiGet.mockImplementation((path: string) => {
      if (path === '/api/chats?active_only=1') return handler()
      if (path === '/api/workspaces') return Promise.resolve({ workspaces: [] })
      return Promise.resolve([])
    })
  }

  test('chats_health_initial_checking_then_ready_after_fetch_all', async () => {
    const store = useProjectStore()
    expect(store.chatsHealth.status).toBe('checking')
    mockChatList(() => Promise.resolve([chat('c1')]))
    await store.fetchAll()
    expect(store.chatsHealth.status).toBe('ready')
    expect(Number.isNaN(Date.parse(store.chatsHealth.lastSuccessAt))).toBe(false)
  })

  test('chats_health_first_failure_unavailable_and_fetch_all_still_rejects', async () => {
    const store = useProjectStore()
    mockChatList(() => Promise.reject(new Error('boom')))
    await expect(store.fetchAll()).rejects.toThrow('boom')
    expect(store.chatsHealth.status).toBe('unavailable')
    expect(store.chatsHealth.lastSuccessAt).toBe('')
  })

  test('chats_health_sync_latest_failure_after_success_is_stale_rows_kept', async () => {
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })
    const store = useProjectStore()
    mockChatList(() => Promise.resolve([chat('c1')]))
    await store.fetchAll()
    const success = store.chatsHealth.lastSuccessAt
    mockChatList(() => Promise.reject(new Error('offline')))
    await expect(store.syncLatest()).resolves.toBeUndefined()
    expect(store.chatsHealth.status).toBe('stale')
    expect(store.chatsHealth.lastSuccessAt).toBe(success)
    expect(store.chats.map(c => c.chat_id)).toEqual(['c1'])
  })

  test('chats_health_recovers_to_ready', async () => {
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })
    const store = useProjectStore()
    mockChatList(() => Promise.reject(new Error('boom')))
    await expect(store.fetchAll()).rejects.toThrow('boom')
    mockChatList(() => Promise.resolve([chat('c1')]))
    await store.syncLatest()
    expect(store.chatsHealth.status).toBe('ready')
    expect(store.chatsHealth.error).toBe('')
  })
})


describe('chatIsWorking', () => {
  test('chatIsWorking is true only while a turn streams', () => {
    const store = useProjectStore()
    expect(store.chatIsWorking('c1')).toBe(false)
    store.streaming = { c1: true }
    expect(store.chatIsWorking('c1')).toBe(true)
    store.streaming = {}
    expect(store.chatIsWorking('c1')).toBe(false)

    store.connectEventsWs()
    const sock = fakeSockets[fakeSockets.length - 1]
    sock.onmessage?.({
      data: JSON.stringify({
        type: 'snapshot',
        active_streams: [],
        chat_pins: {},
      }),
    })
    expect(store.chatIsWorking('c1')).toBe(false)
  })
})


describe('running background shells from /ws/events', () => {
  function send(sock: (typeof fakeSockets)[number], payload: unknown) {
    sock.onmessage?.({ data: JSON.stringify(payload) })
  }
  const snapshot = (running_shells?: Record<string, number>) => ({
    type: 'snapshot', active_streams: [], chat_pins: {}, chat_actions: {}, ...(running_shells ? { running_shells } : {}),
  })

  it('keeps progress quiet from catalog reload through the gap before synthesis', async () => {
    const store = useProjectStore()
    apiGet.mockImplementation(async (path: string) => {
      if (path === '/api/workspaces') return { workspaces: [], active: 'personal', provider_options: [] }
      if (path === '/api/chats?active_only=1') return [
        { chat_id: 'a', project_id: 'p1', last_activity_at: '2026-12-20', last_read_at: '2026-12-19' },
      ]
      return []
    })
    await store.fetchAll()
    expect(store.totalUnread).toBe(0)
    const sock = fakeSockets.at(-1)!
    send(sock, { ...snapshot(), running_agents: { a: 1 } })
    send(sock, { type: 'chat_result_pending', chat_id: 'a', pending: true })
    send(sock, { type: 'chat_agents', chat_id: 'a', running_agents: 0 })
    expect(store.chatReplyPending('a')).toBe(true)
    expect(store.chatIsRunning('a')).toBe(true)
    expect(store.isChatStreaming('a')).toBe(false)
    expect(store.totalUnread).toBe(0)
    send(sock, { ...snapshot({ a: 1 }), result_pending: ['a', 'other'] })
    expect(store.totalUnread).toBe(0)
    send(sock, { type: 'chat_result_pending', chat_id: 'a', pending: false })
    expect(store.chatReplyPending('a')).toBe(false)
    expect(store.totalUnread).toBe(1)
    expect(store.chatReplyPending('other')).toBe(true)
    send(sock, { ...snapshot(), result_pending: [] })
    expect(store.chatReplyPending('other')).toBe(false)
  })

  it('projects live subagents across reconnect and drops them only at completion', () => {
    apiGet.mockResolvedValue([])
    const store = useProjectStore()
    store.connectEventsWs()
    const sock = fakeSockets[fakeSockets.length - 1]
    send(sock, { ...snapshot(), running_agents: { a: 2, other: 1 } })
    expect(store.chatRunningAgents('a')).toBe(2)
    expect(store.chatIsRunning('a')).toBe(true)
    expect(store.chatIsWorking('a')).toBe(false)
    send(sock, { type: 'chat_agents', chat_id: 'a', project_id: 'p1', running_agents: 1 })
    expect(store.chatRunningAgents('a')).toBe(1)
    send(sock, { ...snapshot(), running_agents: { a: 1, other: 1 } })
    expect(store.chatIsRunning('a')).toBe(true)
    send(sock, { type: 'chat_agents', chat_id: 'a', project_id: 'p1', running_agents: 0 })
    expect(store.chatIsRunning('a')).toBe(false)
    send(sock, { ...snapshot(), running_agents: {} })
    expect(store.chatRunningAgents('other')).toBe(0)
  })

  it('marks a silent turn, counts it as attention, and drops it when the turn ends', () => {
    apiGet.mockResolvedValue([])
    const store = useProjectStore()
    store.chats = [{ chat_id: 'a', project_id: 'p1', title: 'A', archived: false }] as typeof store.chats
    store.connectEventsWs()
    const sock = fakeSockets.at(-1)!
    const stalled = { since: '2026-12-23T10:52:00Z', step_open: false, disk: 'was_full' }
    send(sock, { ...snapshot(), active_streams: [{ chat_id: 'a', project_id: 'p1' }], stalled: { a: stalled } })
    expect(store.chatStalled('a')).toEqual(stalled)
    expect(store.chatNeedsYou('a')).toBe(true)
    send(sock, { type: 'chat_stalled', chat_id: 'a', project_id: 'p1', stalled: null })
    expect(store.chatStalled('a')).toBeNull()
    expect(store.chatNeedsYou('a')).toBe(false)
    send(sock, { type: 'chat_stalled', chat_id: 'a', project_id: 'p1', stalled })
    send(sock, { type: 'chat_streaming_done', chat_id: 'a', project_id: 'p1', is_error: false })
    expect(store.stalledTurns).toEqual({})
  })

  it('continues a silent chat only after the engine confirms the stop', async () => {
    apiGet.mockResolvedValue([])
    const store = useProjectStore()
    store.chats = [{ chat_id: 'a', project_id: 'p1', title: 'A', archived: false }] as typeof store.chats
    store.connectEventsWs()
    const sock = fakeSockets.at(-1)!
    send(sock, { ...snapshot(), active_streams: [{ chat_id: 'a', project_id: 'p1' }] })
    apiPost.mockResolvedValueOnce({ stopped: false })
    const posts = () => apiPost.mock.calls.filter(([path]) => String(path).startsWith('/api/chats/a/')).map(([path]) => path)
    expect(await continueStalledChat(store, 'a')).toBe(false)
    expect(posts()).toEqual(['/api/chats/a/stop'])
    expect(store.toasts.at(-1)?.title).toBe('Could not restart this chat')

    apiPost.mockResolvedValueOnce({ stopped: true }).mockResolvedValueOnce({ ok: true })
    expect(await continueStalledChat(store, 'a')).toBe(true)
    expect(posts().slice(1)).toEqual(['/api/chats/a/stop', '/api/chats/a/prompt'])
    expect(apiPost).toHaveBeenLastCalledWith('/api/chats/a/prompt', { prompt: expect.stringContaining('stopped responding') })
  })

  it('reads the snapshot map and chat_shells, and 0 clears a chat', () => {
    apiGet.mockResolvedValue([])
    const store = useProjectStore()
    store.connectEventsWs()
    const sock = fakeSockets[fakeSockets.length - 1]
    send(sock, snapshot({ a: 3, b: 1 }))
    expect(store.chatRunningShells('a')).toBe(3)
    expect(store.chatRunningShells('b')).toBe(1)
    expect(store.chatIsRunning('a')).toBe(true)
    // Attention reads the streaming state only: shells never make a chat "working" there.
    expect(store.chatIsWorking('a')).toBe(false)

    send(sock, { type: 'chat_shells', chat_id: 'a', project_id: 'p1', running_shells: 2 })
    send(sock, { type: 'chat_shells', chat_id: 'b', project_id: 'p1', running_shells: 0 })
    expect(store.chatRunningShells('a')).toBe(2)
    expect(store.chatRunningShells('b')).toBe(0)
    expect(store.runningShells).toEqual({ a: 2 })
  })

  it('a reconnect snapshot without a chat drops its count (an engine restart runs none)', () => {
    apiGet.mockResolvedValue([])
    const store = useProjectStore()
    store.connectEventsWs()
    const sock = fakeSockets[fakeSockets.length - 1]
    send(sock, snapshot({ a: 3 }))
    send(sock, snapshot())
    expect(store.chatRunningShells('a')).toBe(0)
    expect(store.chatIsRunning('a')).toBe(false)
  })
})

describe('approval cards follow the engine list', () => {
  const nothing = { requests: [], pending_permission: '' }
  const marker = (id: string) => JSON.stringify({ request_id: id, session_id: 's1', shell_command: true })
  const request = (id: string) => ({
    request_id: id, session_id: 's1', tool_name: 'Shell', tool_input: `make ${id}`, shell_command: true, message: 'x',
  })

  function openChat(id: string, pending = '') {
    const store = useProjectStore()
    store.chats = [{
      chat_id: id, project_id: 'p1', title: 'A', model: 'm', provider: 'claude', mode: 'auto',
      session_id: 's1', created_at: '', archived: false, pending_permission: pending,
    } as unknown as ChatInfo]
    store.activeChatId = id
    store.connectWs(id)
    const socket = fakeSockets[fakeSockets.length - 1]
    return {
      store,
      cards: () => (store.pendingPermissions[id] || []).map(card => card.request_id),
      send: (name: string, value: unknown) => socket.onmessage?.({
        data: JSON.stringify({ type: 'CUSTOM', name: `ciao.${name}`, value }),
      }),
    }
  }

  test('a history load older than the request keeps its card', async () => {
    const { store, cards, send } = openChat('live-1')
    send('permission_request', request('A'))
    await store.loadMessages('live-1', { background: true })
    expect(cards()).toEqual(['A'])

    send('permission_state', { requests: [request('A')], pending_permission: marker('A') })
    store.chats[0].pending_permission = ''
    await store.loadMessages('live-1', { background: true })
    expect(cards()).toEqual(['A'])
  })

  test('answering one card keeps the other through a history load', async () => {
    const { store, cards, send } = openChat('live-2', marker('B'))
    send('permission_state', { requests: [request('A'), request('B')], pending_permission: marker('B') })
    store.respondPermission('live-2', 'B', true, '', 's1')
    send('permission_response_result', { request_id: 'B', session_id: 's1', ok: true })
    await store.loadMessages('live-2', { background: true })
    expect(cards()).toEqual(['A'])
  })

  test('two answers in a row clear both cards', () => {
    const { store, cards, send } = openChat('live-3')
    send('permission_state', { requests: [request('A'), request('B')], pending_permission: marker('B') })
    store.respondPermission('live-3', 'A', true, '', 's1')
    store.respondPermission('live-3', 'B', true, '', 's1')
    send('permission_response_result', { request_id: 'A', session_id: 's1', ok: true })
    send('permission_response_result', { request_id: 'B', session_id: 's1', ok: true })
    expect(cards()).toEqual([])
    expect(store.permissionSubmissions['live-3']).toBeUndefined()
  })

  test('a request settled elsewhere leaves this tab', () => {
    const { store, cards, send } = openChat('live-4', marker('A'))
    send('permission_state', { requests: [request('A')], pending_permission: marker('A') })
    expect(store.pendingPermissions['live-4'][0]).toMatchObject({ tool_input: 'make A', shell_command: true })
    send('permission_state', nothing)
    expect(cards()).toEqual([])
    expect(store.chats[0].pending_permission).toBe('')
    expect(store.chatNeedsInput('live-4')).toBe(false)
  })

  test('a dead request the engine only has on record stays answerable', () => {
    const { store, cards, send } = openChat('live-5')
    const stored = JSON.stringify({ request_id: 'old', session_id: 's1', tool_name: 'Edit', message: 'x', tool_input: 'a.md' })
    send('permission_state', { requests: [], pending_permission: stored })
    expect(cards()).toEqual(['old'])
    store.respondPermission('live-5', 'old', true, '', 's1')
    send('permission_state', nothing)
    const before = store.toasts.length
    send('permission_response_result', { request_id: 'old', session_id: 's1', ok: true, expired: true })
    expect(cards()).toEqual([])
    expect(store.toasts.length).toBe(before + 1)
  })

  test('a list that arrives before the turn event does not repeat the card', () => {
    const { cards, send } = openChat('live-6')
    send('permission_state', { requests: [request('A')], pending_permission: marker('A') })
    send('permission_request', request('A'))
    send('permission_request', request('A'))
    expect(cards()).toEqual(['A'])
  })

  test('a list inside the replay of a finished run still draws its card', () => {
    const { store, cards, send } = openChat('live-7')
    const run = (type: string, runId: string) => fakeSockets[fakeSockets.length - 1].onmessage?.({
      data: JSON.stringify({ type, threadId: 'live-7', runId, result: { text: 'done', is_error: false, session_id: 's1' } }),
    })
    send('permission_state', nothing)
    run('RUN_STARTED', 'r1')
    run('RUN_FINISHED', 'r1')
    run('RUN_STARTED', 'r2')
    store.disconnectWs('live-7')
    store.connectWs('live-7')
    run('RUN_STARTED', 'r1')
    fakeSockets[fakeSockets.length - 1].onmessage?.({ data: JSON.stringify({
      type: 'CUSTOM', name: 'ciao.permission_state', value: { requests: [request('A')], pending_permission: marker('A') },
    }) })
    run('RUN_FINISHED', 'r1')
    expect(cards()).toEqual(['A'])
  })

  test('a delayed event for a settled request does not outlive a history load', async () => {
    const { store, cards, send } = openChat('live-8')
    send('permission_state', nothing)
    send('permission_request', request('A'))
    await store.loadMessages('live-8', { background: true })
    expect(cards()).toEqual([])
  })
})
