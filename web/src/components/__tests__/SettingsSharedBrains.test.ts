// @vitest-environment jsdom
//
// Settings > Workspace > "Shared brains", mounted on its own. The card
// owns its data: `api`, the confirm dialog and the project store are the only
// inputs. What is pinned: the privacy sentence is always shown, Folder and Git
// are an explicit choice, a save sends the whole list with each row's kind and
// re-reads, a refusal keeps the typed text and shows the engine's words, removing
// asks first and names the brain, and a stale reply never lands on another
// workspace.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import SettingsSharedBrains from '../settings/SettingsSharedBrains.vue'
import SharedBrainRoutingFields from '../settings/SharedBrainRoutingFields.vue'
import { useProjectStore } from '../../stores/projects'
import { SHARED_BRAIN_PRIVACY, sharedBrainStatus } from '../../lib/sharedBrain'
import type { SharedBrainState } from '../../lib/types'

function apiError(message: string, payload?: Record<string, unknown>): Error {
  return Object.assign(new Error(message), payload ? { payload } : {})
}

const apiGet = vi.hoisted(() => vi.fn())
const apiPost = vi.hoisted(() => vi.fn())
const askConfirm = vi.hoisted(() => vi.fn())

vi.mock('../../lib/api', () => ({
  api: { get: apiGet, post: apiPost, patch: vi.fn() },
}))
vi.mock('../../lib/confirm', () => ({ askConfirm }))

function state(over: Partial<SharedBrainState> = {}): SharedBrainState {
  return {
    name: 'team-notes',
    kind: 'git',
    enabled: true,
    identity: 'github.com/acme/team-notes',
    path: '/Users/me/team-notes',
    origin_changed: false,
    missing: false,
    problem: '',
    branch: 'main',
    head: 'abc1234',
    head_date: '2026-11-20',
    dirty: false,
    upstream: true,
    fetched_at: null,
    last_update: { outcome: 'up_to_date', reason: '', detail: '', at: '2026-11-22T10:00:00Z' },
    ...over,
  }
}

const TEAM = state()
const OTHER = state({
  name: 'other-notes',
  identity: 'github.com/acme/other-notes',
  path: '/Users/me/other-notes',
  last_update: { outcome: 'skipped', reason: 'local_changes', detail: '', at: '2026-11-22T10:00:00Z' },
})

const LOCAL = state({
  name: 'local-notes',
  kind: 'folder',
  identity: 'folder:/Users/me/local-notes',
  path: '/Users/me/local-notes',
  branch: '',
  head: '',
  head_date: '',
  dirty: false,
  upstream: false,
  fetched_at: null,
  last_update: null,
})

const mounted: VueWrapper[] = []

async function mountCard() {
  const view = mount(SettingsSharedBrains)
  mounted.push(view)
  await flushPromises()
  return view
}

function button(view: VueWrapper, label: string) {
  return view.findAll('button').find((b) => b.text() === label)
}

const CANDIDATE = {
  path: '/x/y', name: 'y', kind: 'git', sync: { origin: 'github.com/x/y', approval: 'reviewed' },
}

async function selectFolder(view: VueWrapper) {
  apiGet.mockResolvedValueOnce({ path: '/x/y', display_path: '/x/y', parent: '/x', dirs: [] })
  await button(view, 'Choose folder')!.trigger('click')
  await flushPromises()
  apiGet.mockResolvedValueOnce(CANDIDATE)
  await button(view, 'Use this folder')!.trigger('click')
  await flushPromises()
}

let projectStore: ReturnType<typeof useProjectStore>
let updateWorkspace: ReturnType<typeof vi.fn>

beforeEach(() => {
  setActivePinia(createPinia())
  projectStore = useProjectStore()
  projectStore.activeWorkspace = 'personal'
  apiGet.mockReset().mockResolvedValue({ revision: 'rev-1', shared_brains: [] })
  apiPost.mockReset().mockResolvedValue({ shared_brain: state() })
  askConfirm.mockReset().mockResolvedValue(true)
  updateWorkspace = vi.fn().mockResolvedValue({ workspaces: [] })
  projectStore.updateWorkspace = updateWorkspace as typeof projectStore.updateWorkspace
})

afterEach(() => {
  vi.unstubAllGlobals()
  while (mounted.length) mounted.pop()!.unmount()
  document.body.innerHTML = ''
})


describe('SettingsSharedBrains loading and failures', () => {
  it.each([
    [String.raw`/Demo/Team\ Notes\ \(West\)`, '/Demo/Team Notes (West)'],
    [String.raw`/Demo/Library/Mobile\ Documents/com\~apple\~CloudDocs/team/`, '/Demo/Library/Mobile Documents/com~apple~CloudDocs/team/'],
    [String.raw`/Demo/Notes\archive & 100%`, String.raw`/Demo/Notes\archive & 100%`],
  ])('opens a pasted path for review without linking: %s', async (input, path) => {
    const view = await mountCard()
    apiGet.mockResolvedValueOnce({ path: '/', display_path: '/', parent: null, dirs: [] })
    await button(view, 'Choose folder')!.trigger('click')
    await flushPromises()
    const field = view.get<HTMLInputElement>('.shared-brain-direct input')
    await field.setValue(input)
    apiGet.mockResolvedValueOnce({ path, display_path: path, parent: '/Demo', dirs: [] })
    await view.get('.shared-brain-direct').trigger('submit')
    await flushPromises()
    expect(apiGet).toHaveBeenLastCalledWith(`/api/shared-brain-folders?path=${encodeURIComponent(path)}`)
    expect(field.element.value).toBe('')
    expect(updateWorkspace).not.toHaveBeenCalled()
  })

  it('reviews a native selection without linking and preserves it on cancellation', async () => {
    const postMessage = vi.fn().mockResolvedValueOnce('/x/y').mockResolvedValueOnce(null)
    vi.stubGlobal('webkit', { messageHandlers: { ciaobotFolderPicker: { postMessage } } })
    const view = await mountCard()
    apiGet.mockResolvedValueOnce(CANDIDATE)
    await button(view, 'Choose folder')!.trigger('click')
    await flushPromises()
    expect(postMessage).toHaveBeenCalledWith({ op: 'pick' })
    expect(apiGet).toHaveBeenLastCalledWith('/api/workspaces/personal/shared-brains/preview?path=%2Fx%2Fy&revision=rev-1')
    await button(view, 'Change folder')!.trigger('click')
    await flushPromises()
    expect(button(view, 'Link folder')).toBeDefined()
    expect(updateWorkspace).not.toHaveBeenCalled()
  })

  it('keeps the entered routing when changing the folder is cancelled, and drops it for a new folder', async () => {
    const postMessage = vi.fn().mockResolvedValueOnce('/x/y').mockResolvedValueOnce(null).mockResolvedValueOnce('/x/z')
    vi.stubGlobal('webkit', { messageHandlers: { ciaobotFolderPicker: { postMessage } } })
    const view = await mountCard()
    apiGet.mockResolvedValueOnce(CANDIDATE)
    await button(view, 'Choose folder')!.trigger('click')
    await flushPromises()
    const fields = () => view.findComponent(SharedBrainRoutingFields)
    fields().vm.$emit('update:modelValue', { project_ids: ['p1'], purpose: 'Private guidance' })
    fields().vm.$emit('update:limited', false)
    await flushPromises()
    await button(view, 'Change folder')!.trigger('click')
    await flushPromises()
    expect(fields().props('modelValue')).toMatchObject({ project_ids: ['p1'], purpose: 'Private guidance' })
    expect(fields().props('limited')).toBe(false)
    apiGet.mockResolvedValueOnce({ ...CANDIDATE, path: '/x/z', name: 'z' })
    await button(view, 'Change folder')!.trigger('click')
    await flushPromises()
    expect(fields().props('modelValue')).toEqual({ project_ids: [] })
    expect(fields().props('limited')).toBe(true)
  })

  it('never links a late native selection with the routing of a brain being edited', async () => {
    let select!: (value: string) => void
    const pending = new Promise<string>(resolve => { select = resolve })
    vi.stubGlobal('webkit', { messageHandlers: { ciaobotFolderPicker: { postMessage: () => pending } } })
    apiGet.mockResolvedValue({ revision: 'rev-1', shared_brains: [state({ git_push: true, purpose: 'Private guidance' })] })
    const view = await mountCard()
    await button(view, 'Choose folder')!.trigger('click')
    await button(view, 'Edit')!.trigger('click')
    select('/x/y')
    await flushPromises()
    expect(apiGet).not.toHaveBeenCalledWith(expect.stringContaining('/preview?'))
    expect(button(view, 'Link folder')).toBeUndefined()
    expect(view.findAllComponents(SharedBrainRoutingFields)).toHaveLength(1)
  })

  it.each(['folder', 'git'] as const)('says why an overlapping %s brain is not used', async (kind) => {
    apiGet.mockResolvedValue({ revision: 'rev-1', shared_brains: [state({ kind, problem: 'nested_brain' })] })
    const view = await mountCard()
    expect(view.text()).toContain('Not used: overlaps another shared brain')
    expect(view.text()).toContain('Remove one of them.')
  })

  it('ignores native selection after a workspace switch', async () => {
    let select!: (value: string) => void
    const pending = new Promise<string>(resolve => { select = resolve })
    vi.stubGlobal('webkit', { messageHandlers: { ciaobotFolderPicker: { postMessage: () => pending } } })
    const view = await mountCard()
    await button(view, 'Choose folder')!.trigger('click')
    projectStore.activeWorkspace = 'other'
    await flushPromises()
    select('/x/y')
    await flushPromises()
    expect(apiGet).not.toHaveBeenCalledWith(expect.stringContaining('/preview?'))
  })

  it('says why Finder is not offered when the Mac app is connected to another computer', async () => {
    vi.stubGlobal('__CIAOBOT_DESKTOP__', true)
    const view = await mountCard()
    apiGet.mockResolvedValueOnce({ path: '/x', display_path: '/x', parent: '/', dirs: [] })
    await button(view, 'Choose folder')!.trigger('click')
    await flushPromises()
    expect(view.text()).toContain('Finder only shows folders on this Mac')
  })

  it('falls back to host navigation if the native bridge refuses the request', async () => {
    vi.stubGlobal('webkit', { messageHandlers: { ciaobotFolderPicker: { postMessage: vi.fn().mockRejectedValue(new Error()) } } })
    const view = await mountCard()
    apiGet.mockResolvedValueOnce({ path: '/x', display_path: '/x', parent: '/', dirs: [] })
    await button(view, 'Choose folder')!.trigger('click')
    await flushPromises()
    expect(button(view, 'Use this folder')).toBeDefined()
  })
  it("reads the active workspace's brains on mount", async () => {
    await mountCard()
    expect(apiGet).toHaveBeenCalledWith('/api/workspaces/personal/shared-brains')
  })

  it('shows the privacy sentence with no brains and with brains', async () => {
    const empty = await mountCard()
    expect(empty.text()).toContain(SHARED_BRAIN_PRIVACY)
    expect(SHARED_BRAIN_PRIVACY).not.toContain('pulls')
    apiGet.mockResolvedValueOnce({ revision: 'rev-1', shared_brains: [TEAM] })
    const listed = await mountCard()
    expect(listed.text()).toContain(SHARED_BRAIN_PRIVACY)
  })

  it('shows the checked-out commit and dirty state separately from a skipped update', async () => {
    apiGet.mockResolvedValueOnce({ revision: 'rev-1', shared_brains: [state({
      dirty: true,
      last_update: { outcome: 'skipped', reason: 'local_changes', detail: '', at: '2026-11-22T10:00:00Z' },
    })] })
    const view = await mountCard()
    const row = view.find('.shared-brain-row')
    expect(row.text()).toContain('Branch main')
    expect(row.text()).toContain('Checked-out commit abc1234')
    expect(row.text()).toContain('Local changes')
    expect(row.find('.shared-brain-status').text()).toBe('Not updated: local changes in the folder')
  })

  it('shows an unknown commit without a branch and no leading separator when dirty', async () => {
    apiGet.mockResolvedValueOnce({ revision: 'rev-1', shared_brains: [state({ branch: '', head: '', dirty: true })] })
    const view = await mountCard()
    const metadata = view.find('.shared-brain-row p.hint--compact')
    expect(metadata.text()).toBe('Checked-out commit unknown · Local changes')
  })

  it('shows a pending read as its own status, never as an empty claim', async () => {
    apiGet.mockReturnValue(new Promise(() => {}))
    const view = mount(SettingsSharedBrains)
    mounted.push(view)
    await flushPromises()
    expect(view.find('[role="status"]').text()).toContain('Checking the shared brains')
    expect(button(view, 'Choose folder')).toBeUndefined()
  })

  it('a first-load failure shows the error and a retry that loads', async () => {
    apiGet.mockRejectedValueOnce(apiError('boom'))
    const view = await mountCard()
    expect(view.find('[role="alert"]').text()).toContain('Could not read the shared brains')
    apiGet.mockResolvedValueOnce({ revision: 'rev-1', shared_brains: [TEAM] })
    await button(view, 'Try again')!.trigger('click')
    await flushPromises()
    expect(view.text()).toContain('team-notes')
  })
})

describe('SettingsSharedBrains linking', () => {
  it('shows the detected checkout and its derived name, with updates off', async () => {
    const view = await mountCard()
    await selectFolder(view)
    expect(view.text()).toContain('Name from folder: y')
    expect(view.text()).toContain('github.com/x/y')
    expect(view.text()).toContain('every 30 minutes')
    expect((view.get('input[type="checkbox"]').element as HTMLInputElement).checked).toBe(false)
  })

  it('keeps the existing list and adds the derived name without Git approval', async () => {
    apiGet.mockResolvedValueOnce({ revision: 'rev-1', shared_brains: [TEAM] })
    const view = await mountCard()
    await selectFolder(view)
    await view.get('input[value=false]').setValue()
    await view.find('form').trigger('submit')
    await flushPromises()
    expect(updateWorkspace).toHaveBeenCalledWith('personal', {
      shared_brains: [{ path: TEAM.path, name: TEAM.name, kind: 'git', enabled: true }, { path: '/x/y', name: 'y', kind: 'folder', project_ids: [] }],
      shared_brains_if: 'rev-1',
    })
    expect(apiGet).toHaveBeenCalledTimes(4)
  })

  it('sends the reviewed origin approval only after the user enables updates', async () => {
    const view = await mountCard()
    await selectFolder(view)
    await view.get('input[value=false]').setValue()
    await view.get('input[type="checkbox"]').setValue(true)
    await view.find('form').trigger('submit')
    await flushPromises()
    expect(updateWorkspace).toHaveBeenCalledWith('personal', {
      shared_brains: [{ path: '/x/y', name: 'y', kind: 'git', sync_approval: 'reviewed', project_ids: [] }],
      shared_brains_if: 'rev-1',
    })
  })

  it("shows the engine's refusal and keeps the selected folder", async () => {
    updateWorkspace.mockRejectedValueOnce(apiError('Folder changed', { error: 'Folder changed' }))
    const view = await mountCard()
    await selectFolder(view)
    await view.get('input[value=false]').setValue()
    await view.find('form').trigger('submit')
    await flushPromises()
    expect(view.find('[role="alert"]').text()).toContain('Folder changed')
    expect(view.text()).toContain('Name from folder: y')
  })
})

describe('Shared brain setup drafts', () => {
  const project = { name: 'General', project_id: 'g', workspace: 'personal', order: 1, created_at: '', context: '', vault_folder: '', is_auto: true }
  const scoped = { ...TEAM, project_ids: ['a', 'b', 'outside'], purpose: 'private intent', audience: 'private audience', include_topics: 'private include', exclude_topics: 'private exclude' }
  beforeEach(() => {
    projectStore.workspaceRegistryStatus = 'ready'
    projectStore.workspaces = [{ name: 'personal' }] as typeof projectStore.workspaces
    projectStore.projects = [project, { ...project, name: 'A', project_id: 'a' }, { ...project, name: 'B', project_id: 'b' },
      { ...project, name: 'Other', workspace: 'work', project_id: 'outside' }]
    apiGet.mockResolvedValue({ revision: 'rev-1', shared_brains: [scoped] })
  })

  it('offers only eligible projects and opens a separate unsent draft with the name alone', async () => {
    const create = vi.spyOn(projectStore, 'createChat').mockResolvedValue({} as never)
    const view = await mountCard()
    expect(view.findAll('option').map(o => o.text())).toEqual(['A', 'B'])
    await view.get('select').setValue('b')
    await button(view, 'Open setup draft')!.trigger('click')
    await flushPromises()
    const [id, title, draft, , options] = create.mock.calls[0]
    expect(id).toBe('b')
    expect(draft).toContain(TEAM.name)
    expect(`${title} ${draft}`).not.toMatch(/private (intent|audience|include|exclude)|github\.com|\/Users|outside/)
    expect(options).toMatchObject({ requireNew: true, manualApproval: true })
    expect(options?.shouldOpen?.()).toBe(true)
    expect(options?.shouldSeed?.({ project_id: 'g' } as never)).toBe(false)
    expect(options?.shouldSeed?.({ project_id: 'b', discussion_reused: true } as never)).toBe(false)
    projectStore.activeWorkspace = 'work'
    expect(options?.shouldOpen?.()).toBe(false)
    expect(options?.shouldSeed?.({ project_id: 'b' } as never)).toBe(false)
  })

  it('defaults to General for workspace scope and rechecks the revision before creation', async () => {
    apiGet.mockResolvedValueOnce({ revision: 'rev-0', shared_brains: [TEAM] })
    const view = await mountCard()
    expect((view.get('select').element as HTMLSelectElement).value).toBe('g')
    await button(view, 'Open setup draft')!.trigger('click')
    await flushPromises()
    expect(view.get('[role=alert]').text()).toContain('Shared brains changed')
    expect(apiPost).not.toHaveBeenCalled()
  })

  it.each([{ enabled: false }, { missing: true }, { problem: 'inaccessible' }, { project_ids: ['outside'] }])('omits setup when unavailable: %o', async change => {
    apiGet.mockResolvedValueOnce({ revision: 'rev-1', shared_brains: [{ ...TEAM, ...change }] })
    expect(button(await mountCard(), 'Open setup draft')).toBeUndefined()
  })
})

describe('Shared brain setup status', () => {
  beforeEach(() => {
    projectStore.workspaceRegistryStatus = 'ready'
    projectStore.workspaces = [{ name: 'personal' }] as typeof projectStore.workspaces
    projectStore.projects = [{ name: 'General', project_id: 'g', workspace: 'personal', order: 1, created_at: '', context: '', vault_folder: '', is_auto: true }]
  })

  it.each([
    ['empty', 'Setup needed: this folder is empty', 'Next: open a setup draft', 'Open setup draft'],
    ['unfinished', 'Setup unfinished: the index is missing', 'Existing files stay as they are.', 'Open setup draft'],
    ['existing', 'Folder has existing content', 'Next: open a review draft', 'Open review draft'],
    ['unavailable', 'Setup status unavailable.', '', 'Open setup draft'],
  ] as const)('names the %s state and its next step beside availability', async (setup, status, next, action) => {
    apiGet.mockResolvedValueOnce({ revision: 'rev-1', shared_brains: [{ ...LOCAL, setup }] })
    const view = await mountCard()
    expect(view.text()).toContain('Folder is locally available.')
    expect(view.get('[data-brain-setup]').text()).toContain(status)
    expect(view.text()).toContain(next)
    expect(button(view, action)).toBeDefined()
  })

  it('offers no next step without an eligible project and no status for a link that is off', async () => {
    apiGet.mockResolvedValueOnce({ revision: 'rev-1', shared_brains: [
      { ...LOCAL, setup: 'empty', project_ids: ['gone'] }, { ...OTHER, enabled: false, setup: '' },
    ] })
    const view = await mountCard()
    expect(view.findAll('[data-brain-setup]')).toHaveLength(1)
    expect(view.text()).not.toContain('Next:')
  })
})

describe('Shared brain routing', () => {
  it('only offers push with the verified case-preserving origin and never sends it back', async () => {
    const push_origin = 'https://github.com/Acme/Team-Notes.git'
    apiGet.mockResolvedValueOnce({ revision: 'rev-1', shared_brains: [TEAM, { ...OTHER, push_origin }] })
    const view = await mountCard()
    await button(view, 'Edit')!.trigger('click')
    expect(view.find('.routing input[type=checkbox]').exists()).toBe(false)
    await button(view, 'Cancel')!.trigger('click')
    await view.get(`button[aria-label="Edit ${OTHER.name}"]`).trigger('click')
    expect(view.get('.routing').text()).toContain(push_origin)
    await view.get('.routing input[type=checkbox]').setValue(true)
    await view.get('form').trigger('submit')
    expect(updateWorkspace.mock.calls[0][1].shared_brains[1].git_push).toBe(true)
    expect(updateWorkspace.mock.calls[0][1].shared_brains[1]).not.toHaveProperty('push_origin')
  })

  const guidance = { purpose: 'Plan', audience: 'Team', include_topics: 'Release', exclude_topics: 'Payroll' }
  const scoped = { ...guidance, project_ids: ['p1'], git_push: true }

  it('preserves private routing and consent when turning off a brain', async () => {
    apiGet.mockResolvedValueOnce({ revision: 'rev-1', shared_brains: [{ ...TEAM, ...scoped }] })
    const view = await mountCard()
    await button(view, 'Turn off')!.trigger('click')
    expect(updateWorkspace).toHaveBeenCalledWith('personal', {
      shared_brains_if: 'rev-1',
      shared_brains: [{ path: TEAM.path, name: TEAM.name, kind: 'git', enabled: false, ...scoped }],
    })
  })

  it('limits selection to 100 and only clears the scope on explicit workspace selection', async () => {
    const ids = Array.from({ length: 100 }, (_, index) => `p${index}`)
    projectStore.projects = [{ name: 'New', project_id: 'new', workspace: 'personal', order: 1, created_at: '', context: '', vault_folder: '' }]
    apiGet.mockResolvedValueOnce({ revision: 'rev-1', shared_brains: [{ ...TEAM, project_ids: ids }] })
    const view = await mountCard()
    await button(view, 'Edit')!.trigger('click')
    expect(view.get('.projects input').attributes('disabled')).toBeDefined()
    await view.findAll('.projects input')[1].setValue(false)
    expect(view.get('.projects input').attributes('disabled')).toBeUndefined()
    await view.get('input[value=false]').setValue()
    await view.get('form').trigger('submit')
    await flushPromises()
    expect(askConfirm).toHaveBeenCalledWith(expect.stringContaining('future projects'), expect.anything())
    expect(updateWorkspace).toHaveBeenCalledWith('personal', {
      shared_brains_if: 'rev-1',
      shared_brains: [{ path: TEAM.path, name: TEAM.name, kind: 'git', enabled: true, project_ids: [] }],
    })
  })

  it('requires a project when limited, includes guidance at link, and clears push consent with pull consent', async () => {
    const project = { name: 'Design', project_id: 'p1', workspace: 'personal', order: 1, created_at: '', context: '', vault_folder: '' }
    projectStore.projects = [project, { ...project, name: 'Other', workspace: 'other', project_id: 'p2' }]
    const view = await mountCard()
    await selectFolder(view)
    await view.get('input[type=checkbox]').setValue(true)
    await view.get('.routing > label input').setValue(true)
    await view.get('.shared-brain-sync input').setValue(false)
    expect(view.find('.routing > label input').exists()).toBe(false)
    await view.get('.shared-brain-sync input').setValue(true)
    expect((view.get('.routing > label input').element as HTMLInputElement).checked).toBe(false)
    await view.get('.routing > label input').setValue(true)
    expect((view.get('input[value=true]').element as HTMLInputElement).checked).toBe(true)
    expect(view.get('.projects').text()).toBe('Design')
    await view.get('form').trigger('submit')
    expect(updateWorkspace).not.toHaveBeenCalled()
    await view.get('.projects input').setValue(true)
    for (const [i, text] of Object.values(guidance).entries()) await view.findAll('textarea')[i].setValue(text)
    await view.get('form').trigger('submit')
    expect(updateWorkspace).toHaveBeenCalledWith('personal', {
      shared_brains_if: 'rev-1',
      shared_brains: [{ path: '/x/y', name: 'y', kind: 'git', sync_approval: 'reviewed', ...scoped }],
    })
  })

  it('identifies duplicate names, searches without dropping choices and confirms newly included projects', async () => {
    projectStore.projects = ['p1', 'p2'].map((project_id, order) => ({
      name: 'Studio', project_id, workspace: 'personal', order, created_at: '', context: '', vault_folder: '',
    }))
    apiGet.mockResolvedValueOnce({ revision: 'rev-1', shared_brains: [{ ...TEAM, project_ids: ['p1', 'gone'] }] })
    const view = await mountCard()
    expect(view.get('.shared-brain-scope').text()).toContain('Studio · p1, Unavailable project · gone')
    await button(view, 'Edit')!.trigger('click')
    await view.get('input[value=gone]').setValue(false)
    const search = view.get('input[type=search]')
    await search.setValue('missing')
    expect(view.get('.projects').text()).toBe('No matching projects')
    await search.setValue('P2')
    expect(view.get('.projects').text()).toBe('Studio · p2')
    await view.get('input[value=p2]').setValue(true)
    askConfirm.mockResolvedValueOnce(false)
    await view.get('form').trigger('submit')
    await flushPromises()
    expect(askConfirm).toHaveBeenCalledWith(expect.stringContaining('Studio · p2'), expect.anything())
    expect(updateWorkspace).not.toHaveBeenCalled()
    await view.get('form').trigger('submit')
    await flushPromises()
    expect(updateWorkspace.mock.calls[0][1].shared_brains[0].project_ids).toEqual(['p1', 'p2'])
  })

  it('keeps unknown projects, preserves other rows and retries a failed edit without losing the draft', async () => {
    apiGet.mockResolvedValueOnce({ revision: 'rev-1', shared_brains: [{ ...TEAM, ...scoped }, { ...LOCAL, purpose: 'Study' }] })
    const view = await mountCard()
    await button(view, 'Edit')!.trigger('click')
    expect(view.get('.projects').text()).toBe('Unavailable project · p1')
    await view.get('textarea').setValue('Design')
    updateWorkspace.mockRejectedValueOnce(new Error('offline'))
    await view.get('form').trigger('submit')
    await flushPromises()
    expect(view.get('form [role=alert]').text()).toContain('offline')
    await view.get('form').trigger('submit')
    expect(updateWorkspace).toHaveBeenLastCalledWith('personal', {
      shared_brains_if: 'rev-1', shared_brains: [
        { path: TEAM.path, name: TEAM.name, kind: 'git', enabled: true, ...scoped, purpose: 'Design' },
        { path: LOCAL.path, name: LOCAL.name, kind: 'folder', enabled: true, purpose: 'Study' },
      ],
    })
  })

  it('hides push for unapproved Git and discards the editor on a workspace switch', async () => {
    apiGet.mockResolvedValueOnce({ revision: 'rev-1', shared_brains: [{ ...TEAM, problem: 'approval_needed' }] })
    const view = await mountCard()
    await button(view, 'Edit')!.trigger('click')
    expect(view.find('input[type=checkbox]').exists()).toBe(false)
    projectStore.activeWorkspace = 'other'
    await flushPromises()
    expect(view.find('form').exists()).toBe(false)
  })
})

describe('SettingsSharedBrains listed brains', () => {
  it('renders one row per brain, each with its own kind and status words', async () => {
    apiGet.mockResolvedValueOnce({ revision: 'rev-1', shared_brains: [TEAM, LOCAL] })
    const view = await mountCard()
    const rows = view.findAll('.shared-brain-row')
    expect(rows).toHaveLength(2)
    expect(rows[0].text()).toContain('Up to date')
    expect(rows[0].text()).toContain('Git repository')
    expect(rows[0].text()).toContain('Checked-out commit abc1234')
    expect(rows[1].text()).toContain('Folder')
    expect(rows[1].text()).not.toContain('reference only')
    expect(rows[1].text()).toContain('Folder is locally available. Read in place, never updated.')
    expect(rows[1].text()).toContain('does not confirm that Google Drive, iCloud or another sync service has finished syncing')
    expect(rows[1].text()).not.toContain('Checked-out commit')
  })

  it('reports an unreadable folder as local unavailability, never as pending', async () => {
    apiGet.mockResolvedValueOnce({
      revision: 'rev-1', shared_brains: [
        state({ problem: 'registry_unavailable', last_update: null }),
        state({
          ...LOCAL,
          problem: 'inaccessible',
          identity: 'folder:/Users/me/unreadable',
          path: '/Users/me/unreadable',
        }),
      ],
    })
    const view = await mountCard()
    const rows = view.findAll('.shared-brain-row')
    expect(rows[0].find('.shared-brain-status').text()).toBe('Inspection temporarily unavailable')
    expect(rows[0].text()).toContain('Try again in a moment')
    expect(rows[0].text()).not.toContain('Workspace settings')
    expect(rows[1].find('.shared-brain-status').text()).toBe('Folder is not available to read on this computer')
    expect(view.text()).not.toContain('First update pending')
  })

  it('renders mixed Git and folder links with their own state and kind-aware guidance', async () => {
    apiGet.mockResolvedValueOnce({ revision: 'rev-1', shared_brains: [TEAM, LOCAL] })
    const view = await mountCard()
    const rows = view.findAll('.shared-brain-row')
    expect(rows[0].find('.shared-brain-status').text()).toBe('Up to date')
    expect(rows[0].text()).toContain('Checked-out commit abc1234')
    expect(rows[1].find('.shared-brain-status').text()).toBe('Folder is locally available. Read in place, never updated.')
    expect(rows[1].text()).not.toContain('Checked-out commit')
  })

  it('hides the add form at the limit of five brains', async () => {
    const five = Array.from({ length: 5 }, (_, i) => state({ name: `brain-${i}`, path: `/p/${i}` }))
    apiGet.mockResolvedValueOnce({ revision: 'rev-1', shared_brains: five })
    const view = await mountCard()
    expect(button(view, 'Choose folder')).toBeUndefined()
    expect(view.text()).toContain('You can connect up to 5 shared brains. Remove one to add another.')
  })

  it('removing asks first, names the brain, and sends the list without it', async () => {
    apiGet.mockResolvedValueOnce({ revision: 'rev-1', shared_brains: [TEAM, OTHER] })
    const view = await mountCard()
    askConfirm.mockResolvedValueOnce(false)
    await view.findAll('.shared-brain-row')[0].findAll('button').find((b) => b.text() === 'Remove')!.trigger('click')
    await flushPromises()
    expect(askConfirm.mock.calls[0][0]).toContain('team-notes')
    expect(updateWorkspace).not.toHaveBeenCalled()

    askConfirm.mockResolvedValueOnce(true)
    apiGet.mockResolvedValueOnce({ revision: 'rev-1', shared_brains: [OTHER] })
    await view.findAll('.shared-brain-row')[0].findAll('button').find((b) => b.text() === 'Remove')!.trigger('click')
    await flushPromises()
    expect(updateWorkspace).toHaveBeenCalledWith('personal', { shared_brains: [{ path: OTHER.path, name: OTHER.name, kind: 'git', enabled: true }], shared_brains_if: 'rev-1' })
  })

  it('turns one brain off and back on without touching the others, and says it is off', async () => {
    apiGet.mockResolvedValueOnce({ revision: 'rev-1', shared_brains: [TEAM, OTHER] })
    const view = await mountCard()
    apiGet.mockResolvedValueOnce({ revision: 'rev-1', shared_brains: [{ ...TEAM, enabled: false }, OTHER] })
    await view.findAll('.shared-brain-row')[0].findAll('button').find((b) => b.text() === 'Turn off')!.trigger('click')
    await flushPromises()
    expect(updateWorkspace).toHaveBeenCalledWith('personal', { shared_brains: [
      { path: TEAM.path, name: TEAM.name, kind: 'git', enabled: false },
      { path: OTHER.path, name: OTHER.name, kind: 'git', enabled: true },
    ], shared_brains_if: 'rev-1' })
    const first = view.findAll('.shared-brain-row')[0]
    expect(first.find('.shared-brain-off').text()).toContain('Off')
    expect(first.find('button[aria-pressed="false"]').text()).toBe('Turn on')
    expect(view.findAll('.shared-brain-row')[1].find('.shared-brain-off').exists()).toBe(false)
  })

  it('a stale read for a previous workspace never lands on the active one', async () => {
    let answerAlpha: (v: unknown) => void = () => {}
    apiGet.mockReturnValueOnce(new Promise((resolve) => { answerAlpha = resolve }))
    const view = mount(SettingsSharedBrains)
    mounted.push(view)
    await flushPromises()
    apiGet.mockResolvedValueOnce({ revision: 'rev-1', shared_brains: [OTHER] })
    projectStore.activeWorkspace = 'other'
    await flushPromises()
    answerAlpha({ revision: 'rev-1', shared_brains: [TEAM] })
    await flushPromises()
    expect(view.text()).toContain('other-notes')
    expect(view.text()).not.toContain('team-notes')
  })

  it('removing the middle of three sends the other two rows in order, by name', async () => {
    const third = state({ name: 'third-notes', identity: 'github.com/acme/third-notes', path: '/Users/me/third-notes' })
    apiGet.mockResolvedValueOnce({ revision: 'rev-1', shared_brains: [TEAM, OTHER, third] })
    const view = await mountCard()
    askConfirm.mockResolvedValueOnce(true)
    apiGet.mockResolvedValueOnce({ revision: 'rev-1', shared_brains: [TEAM, third] })
    await view.findAll('.shared-brain-row')[1].findAll('button').find((b) => b.text() === 'Remove')!.trigger('click')
    await flushPromises()
    expect(updateWorkspace).toHaveBeenCalledTimes(1)
    expect(updateWorkspace).toHaveBeenCalledWith('personal', {
      shared_brains: [
        { path: TEAM.path, name: 'team-notes', kind: 'git', enabled: true },
        { path: third.path, name: 'third-notes', kind: 'git', enabled: true },
      ],
      shared_brains_if: 'rev-1',
    })
  })
})

describe('folder availability wording', () => {
  it.each([
    ['missing', 'Folder not available on this computer'],
    ['moved', 'Folder location changed'],
    ['outside_install', 'Folder is inside the Ciaobot install or a vault'],
    ['inaccessible', 'Folder is not available to read this computer'.replace('this computer', 'on this computer')],
  ])('describes %s as local availability', (problem, expected) => {
    expect(sharedBrainStatus(state({ kind: 'folder', problem })).text).toBe(expected)
  })
})

describe('SettingsSharedBrains workspace switch and stale lists', () => {
  it('a save still pending when the workspace changes does not leave the new one disabled', async () => {
    let finishSave: (v: unknown) => void = () => {}
    updateWorkspace.mockReturnValueOnce(new Promise((resolve) => { finishSave = resolve }))
    apiGet.mockResolvedValueOnce({ revision: 'rev-1', shared_brains: [TEAM] })
    const view = await mountCard()
    await selectFolder(view)
    await view.get('input[value=false]').setValue()
    void view.find('form').trigger('submit')
    await flushPromises()
    expect(updateWorkspace).toHaveBeenCalledOnce()

    apiGet.mockResolvedValueOnce({ revision: 'rev-1', shared_brains: [OTHER] })
    projectStore.activeWorkspace = 'other'
    await flushPromises()
    finishSave({ workspaces: [] })
    await flushPromises()

    expect(button(view, 'Choose folder')!.attributes('disabled')).toBeUndefined()
    expect(view.find('.shared-brain-row button').attributes('disabled')).toBeUndefined()
  })

  it('after a save whose re-read fails, Remove and add stay off until a re-read succeeds', async () => {
    apiGet.mockResolvedValueOnce({ revision: 'rev-1', shared_brains: [TEAM] })
    const view = await mountCard()
    await selectFolder(view)
    await view.get('input[value=false]').setValue()
    apiGet.mockRejectedValueOnce(apiError('engine blip'))
    await view.find('form').trigger('submit')
    await flushPromises()
    expect(updateWorkspace).toHaveBeenCalledWith('personal', {
      shared_brains: [{ path: TEAM.path, name: TEAM.name, kind: 'git', enabled: true }, { path: '/x/y', name: 'y', kind: 'folder', project_ids: [] }],
      shared_brains_if: 'rev-1',
    })

    expect(view.find('.shared-brain-row button').attributes('disabled')).toBeDefined()
    expect(button(view, 'Choose folder')!.attributes('disabled')).toBeDefined()

    updateWorkspace.mockClear()
    apiGet.mockResolvedValueOnce({ revision: 'rev-1', shared_brains: [TEAM] })
    await button(view, 'Try again')!.trigger('click')
    await flushPromises()
    expect(view.find('.shared-brain-row button').attributes('disabled')).toBeUndefined()
    expect(updateWorkspace).not.toHaveBeenCalled()
  })
})
