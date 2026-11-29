// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { effectScope } from 'vue'
import { useWorkspaceAdmin } from '../useWorkspaceAdmin'
import { useProjectStore } from '../../stores/projects'
import type { WorkspaceInfo } from '../../lib/types'

vi.mock('../../lib/api', () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), del: vi.fn() } }))

function ws(overrides?: WorkspaceInfo['provider_overrides']): WorkspaceInfo {
  return {
    name: 'work',
    vault_root: 'work',
    default_provider: 'claude',
    ...(overrides ? { provider_overrides: overrides } : {}),
  }
}

function setup(initial: WorkspaceInfo) {
  setActivePinia(createPinia())
  const store = useProjectStore()
  store.activeWorkspace = 'work'
  store.workspaces = [initial]
  store.workspaceProviderOptions = [{ value: 'claude', label: 'Claude' }]
  const update = vi.fn().mockResolvedValue({})
  store.updateWorkspace = update as never
  store.fetchWorkspaces = vi.fn().mockImplementation(async () => ({ workspaces: store.workspaces })) as never
  const scope = effectScope()
  const admin = scope.run(() => useWorkspaceAdmin({
    notifySaved: vi.fn(),
    notifyFailed: vi.fn(),
  }))!
  return { admin, update }
}

describe('useWorkspaceAdmin saveWorkspace provider_overrides', () => {
  beforeEach(() => vi.clearAllMocks())

  it.each(['pink', 'violet'] as const)('retains acknowledged save through failed refresh and retry with later %s', async later => {
    const { admin, update } = setup({ ...ws(), color: 'pink' })
    await admin.fetchWorkspacesList()
    let finish!: () => void
    update.mockImplementation(() => new Promise(resolve => { finish = () => resolve({}) }))
    const form = admin.workspaceForms.value[0]
    form.color = 'emerald'
    const save = admin.saveWorkspace('work')
    form.color = later
    useProjectStore().fetchWorkspaces = vi.fn().mockRejectedValueOnce(new Error('offline'))
      .mockImplementation(async () => { useProjectStore().workspaces = [{ ...ws(), color: 'emerald' }]; return {} }) as never
    finish()
    await save
    expect(admin.workspaceRegistryStale.value).toBe(true)
    await admin.fetchWorkspacesList()
    expect(admin.workspaceForms.value[0].color).toBe(later)
    expect(admin.workspaceDirty(admin.workspaceForms.value[0])).toBe(true)
    expect(admin.workspaceRegistryStale.value).toBe(false)
  })

  it.each(['pink', 'violet'] as const)('retains acknowledgement through a superseded read with later %s', async later => {
    const { admin, update } = setup({ ...ws(), color: 'pink' })
    await admin.fetchWorkspacesList()
    let finish!: () => void
    update.mockImplementation(() => new Promise(resolve => { finish = () => resolve({}) }))
    const form = admin.workspaceForms.value[0]
    form.color = 'emerald'
    const save = admin.saveWorkspace('work')
    form.color = later
    const releases: Array<(value: unknown) => void> = []
    useProjectStore().fetchWorkspaces = vi.fn().mockImplementation(() => new Promise(resolve => { releases.push(resolve) })) as never
    finish()
    await Promise.resolve()
    const newer = admin.fetchWorkspacesList()
    useProjectStore().workspaces = [{ ...ws(), color: 'emerald' }]
    releases[0]({})
    await save
    releases[1]({})
    await newer
    expect(admin.workspaceForms.value[0].color).toBe(later)
    expect(admin.workspaceDirty(admin.workspaceForms.value[0])).toBe(true)
    expect(admin.workspaceRegistryStale.value).toBe(false)
  })

  it('keeps a later edit fenced when a retry reveals an external conflict', async () => {
    const { admin, update } = setup({ ...ws(), color: 'pink' })
    await admin.fetchWorkspacesList()
    let finish!: () => void
    update.mockImplementation(() => new Promise(resolve => { finish = () => resolve({}) }))
    const form = admin.workspaceForms.value[0]
    form.color = 'emerald'
    const save = admin.saveWorkspace('work')
    form.color = 'violet'
    useProjectStore().fetchWorkspaces = vi.fn().mockRejectedValueOnce(new Error('offline'))
      .mockImplementation(async () => { useProjectStore().workspaces = [{ ...ws(), color: 'cyan' }]; return {} }) as never
    finish()
    await save
    await admin.fetchWorkspacesList()
    expect(admin.workspaceForms.value[0].color).toBe('violet')
    expect(admin.workspaceDirty(admin.workspaceForms.value[0])).toBe(true)
    expect(admin.workspaceRegistryStale.value).toBe(true)
  })

  it.each(['pink', 'violet'] as const)('keeps a later %s edit against the acknowledged emerald save', async later => {
    const { admin, update } = setup({ ...ws(), color: 'pink' })
    await admin.fetchWorkspacesList()
    let finish!: () => void
    update.mockImplementation(() => new Promise(resolve => { finish = () => resolve({}) }))
    const form = admin.workspaceForms.value[0]
    form.color = 'emerald'
    const save = admin.saveWorkspace('work')
    form.color = later
    useProjectStore().workspaces = [{ ...ws(), color: 'emerald' }]
    finish()
    await save
    expect(admin.workspaceForms.value[0].color).toBe(later)
    expect(admin.workspaceDirty(admin.workspaceForms.value[0])).toBe(true)
    expect(admin.workspaceRegistryStale.value).toBe(false)
    update.mockResolvedValue({})
    await admin.saveWorkspace('work')
    expect(update.mock.calls[1][1]).toMatchObject({ color: later })
  })

  it('keeps a later edit fenced if the refreshed value differs from the acknowledgement', async () => {
    const { admin, update } = setup({ ...ws(), color: 'pink' })
    await admin.fetchWorkspacesList()
    let finish!: () => void
    update.mockImplementation(() => new Promise(resolve => { finish = () => resolve({}) }))
    const form = admin.workspaceForms.value[0]
    form.color = 'emerald'
    const save = admin.saveWorkspace('work')
    form.color = 'violet'
    useProjectStore().workspaces = [{ ...ws(), color: 'cyan' }]
    finish()
    await save
    expect(admin.workspaceForms.value[0].color).toBe('violet')
    expect(admin.workspaceRegistryStale.value).toBe(true)
  })

  it('unblocks a dirty draft after an unchanged registry refresh', async () => {
    const { admin } = setup(ws())
    await admin.fetchWorkspacesList()
    admin.workspaceForms.value[0].color = 'emerald'
    await admin.fetchWorkspacesList()
    expect(admin.workspaceDirty(admin.workspaceForms.value[0])).toBe(true)
    expect(admin.workspaceRegistryStale.value).toBe(false)
  })

  it('blocks edits during an explicit refresh until an unchanged baseline is verified', async () => {
    const { admin, update } = setup(ws())
    await admin.fetchWorkspacesList()
    let release!: (value: unknown) => void
    useProjectStore().fetchWorkspaces = vi.fn().mockImplementation(() => new Promise(resolve => { release = resolve })) as never
    const refresh = admin.fetchWorkspacesList()
    admin.workspaceForms.value[0].color = 'emerald'
    await admin.saveWorkspace('work')
    expect(update).not.toHaveBeenCalled()
    release({ workspaces: [ws()] })
    await refresh
    expect(admin.workspaceRegistryStale.value).toBe(false)
    expect(admin.workspaceForms.value[0].color).toBe('emerald')
  })

  it('does not let an older explicit refresh clear a newer pending refresh', async () => {
    const { admin } = setup(ws())
    await admin.fetchWorkspacesList()
    const releases: Array<(value: unknown) => void> = []
    useProjectStore().fetchWorkspaces = vi.fn().mockImplementation(() => new Promise(resolve => { releases.push(resolve) })) as never
    const older = admin.fetchWorkspacesList()
    const newer = admin.fetchWorkspacesList()
    releases[0]({ workspaces: [ws()] })
    await older
    expect(admin.workspaceRegistryStale.value).toBe(true)
    releases[1]({ workspaces: [ws()] })
    await newer
    expect(admin.workspaceRegistryStale.value).toBe(false)
  })

  it('omits provider_overrides when unchanged', async () => {
    const { admin, update } = setup(ws({ claude: { model: 'sonnet' } }))
    await admin.fetchWorkspacesList()
    await admin.saveWorkspace('work')
    expect(update.mock.calls[0][1]).not.toHaveProperty('provider_overrides')
    expect(update.mock.calls[0][1]).not.toHaveProperty('gws_profile')
  })

  it('sends the whole map when changed', async () => {
    const { admin, update } = setup(ws({ claude: { model: 'sonnet' } }))
    await admin.fetchWorkspacesList()
    admin.workspaceForms.value[0].provider_overrides = { claude: { model: 'sonnet', thinking: 'high' }, opencode: { model: 'a/b' } }
    await admin.saveWorkspace('work')
    expect(update.mock.calls[0][1].provider_overrides).toEqual({
      claude: { model: 'sonnet', thinking: 'high' },
      opencode: { model: 'a/b' },
    })
  })

  it('sends {} when the map was emptied', async () => {
    const { admin, update } = setup(ws({ claude: { model: 'sonnet' } }))
    await admin.fetchWorkspacesList()
    admin.workspaceForms.value[0].provider_overrides = {}
    await admin.saveWorkspace('work')
    expect(update.mock.calls[0][1].provider_overrides).toEqual({})
  })

  it('a workspace with no stored overrides starts empty and is not dirty', async () => {
    const { admin } = setup(ws())
    await admin.fetchWorkspacesList()
    expect(admin.workspaceForms.value[0].provider_overrides).toEqual({})
    expect(admin.workspaceDirty(admin.workspaceForms.value[0])).toBe(false)
  })
})

describe('useWorkspaceAdmin saveWorkspace claude_trim', () => {
  beforeEach(() => vi.clearAllMocks())

  it('omits claude_trim when unchanged', async () => {
    const { admin, update } = setup({ ...ws(), claude_trim: { 'tool:NotebookEdit': false } })
    await admin.fetchWorkspacesList()
    await admin.saveWorkspace('work')
    expect(update.mock.calls[0][1]).not.toHaveProperty('claude_trim')
  })

  it('sends the whole sparse map when changed', async () => {
    const { admin, update } = setup(ws())
    await admin.fetchWorkspacesList()
    admin.workspaceForms.value[0].claude_trim = { 'tool:ReportFindings': true }
    await admin.saveWorkspace('work')
    expect(update.mock.calls[0][1].claude_trim).toEqual({ 'tool:ReportFindings': true })
  })

  it('sends {} after a reset', async () => {
    const { admin, update } = setup({ ...ws(), claude_trim: { 'tool:NotebookEdit': false } })
    await admin.fetchWorkspacesList()
    admin.workspaceForms.value[0].claude_trim = {}
    await admin.saveWorkspace('work')
    expect(update.mock.calls[0][1].claude_trim).toEqual({})
  })

  it('a stored map is normalized and the form starts clean', async () => {
    const { admin } = setup({ ...ws(), claude_trim: { b: true, a: false } as Record<string, boolean> })
    await admin.fetchWorkspacesList()
    const form = admin.workspaceForms.value[0]
    expect(Object.keys(form.claude_trim)).toEqual(['a', 'b'])
    expect(admin.workspaceDirty(form)).toBe(false)
  })

  it('a workspace with no claude_trim gets an empty map', async () => {
    const { admin } = setup(ws())
    await admin.fetchWorkspacesList()
    expect(admin.workspaceForms.value[0].claude_trim).toEqual({})
  })
})
