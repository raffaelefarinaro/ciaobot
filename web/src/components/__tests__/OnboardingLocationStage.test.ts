// @vitest-environment jsdom
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import OnboardingLocationStage from '../onboarding/OnboardingLocationStage.vue'
import { useProjectStore } from '../../stores/projects'
import { api } from '../../lib/api'

vi.mock('../../lib/api', () => ({ api: { get: vi.fn(), patch: vi.fn(), post: vi.fn() } }))

const context = { target: { kind: 'installation' as const }, workspace: '', revision: 1, provisioned: false }
const provisioned = { ...context, workspace: 'personal', provisioned: true }

const stageOf = (wrapper: ReturnType<typeof mount>) =>
  wrapper.vm as unknown as { save: () => Promise<boolean> }

function renamedTo(from: string, to: string) {
  return {
    workspaces: [{ name: to, vault_root: `${to}/memory-vault`, default_provider: 'claude', color: 'pink' }],
    active: to,
    primary: to,
    renamed: { from, to },
  }
}

async function chooseFolder(wrapper: ReturnType<typeof mount>, path: string) {
  await wrapper.find('input[name="folder"]').setValue(path)
  await wrapper.find('input[name="folder"]').trigger('change')
}

beforeEach(() => { setActivePinia(createPinia()); vi.resetAllMocks() })

describe('OnboardingLocationStage', () => {
  it('puts the folder first and does not continue on a folder alone', async () => {
    vi.mocked(api.get).mockResolvedValue({ mode: 'empty', ok: true })
    const wrapper = mount(OnboardingLocationStage, { props: { context, busy: false } })
    expect(wrapper.findAll('label')[0].text()).toContain('Vault folder')
    expect(api.get).not.toHaveBeenCalled()

    await chooseFolder(wrapper, '/home/ciaobot')
    await vi.waitFor(() => expect(api.get).toHaveBeenCalledWith(expect.stringContaining('/api/setup/inspect-folder')))
    expect(wrapper.emitted('state')?.at(-1)?.[0]).toMatchObject({ canContinue: false })

    await wrapper.find('input[name="name"]').setValue('Personal')
    expect(wrapper.emitted('state')?.at(-1)?.[0]).toMatchObject({ canContinue: true })

    // The stage has no button of its own; the shell footer owns Continue.
    expect(wrapper.find('button').exists()).toBe(false)
    expect(api.patch).not.toHaveBeenCalled()
  })

  it('rejects a name the engine would refuse, with an associated message', async () => {
    vi.mocked(api.get).mockResolvedValue({ mode: 'empty', ok: true })
    const wrapper = mount(OnboardingLocationStage, { props: { context, busy: false } })
    await chooseFolder(wrapper, '/home/ciaobot')
    await vi.waitFor(() => expect(api.get).toHaveBeenCalled())

    await wrapper.find('input[name="name"]').setValue('my workspace')
    await wrapper.find('input[name="name"]').trigger('blur')
    expect(wrapper.emitted('state')?.at(-1)?.[0]).toMatchObject({ canContinue: false })
    expect(wrapper.find('#onboarding-name-error').text()).toContain('letters, numbers')

    await wrapper.find('input[name="name"]').setValue('my-workspace_2')
    expect(wrapper.emitted('state')?.at(-1)?.[0]).toMatchObject({ canContinue: true })
  })

  it('blocks Continue when the folder cannot be inspected and reports it to the shell', async () => {
    vi.mocked(api.get).mockRejectedValue(new Error('nope'))
    const wrapper = mount(OnboardingLocationStage, { props: { context, busy: false } })
    await wrapper.find('input[name="name"]').setValue('Personal')
    await chooseFolder(wrapper, '/home/missing')
    await vi.waitFor(() => expect(wrapper.text()).toContain('Could not inspect this folder'))
    expect(wrapper.emitted('state')?.at(-1)?.[0]).toMatchObject({ canContinue: false, error: expect.stringContaining('Could not inspect') })
  })

  it('allows_retry_with_the_nested_vault_folder_after_inspection_refusal', async () => {
    // Answered by path, not by call order: a folder change may inspect twice.
    vi.mocked(api.get).mockImplementation(async (url: string) => {
      if (url.includes(encodeURIComponent('/home/clone/work/memory-vault'))) return { mode: 'existing', ok: true }
      throw new Error('400: more than one existing vault')
    })
    const wrapper = mount(OnboardingLocationStage, { props: { context, busy: false } })
    await wrapper.find('input[name="name"]').setValue('Personal')

    await chooseFolder(wrapper, '/home/clone')
    await vi.waitFor(() => expect(wrapper.text()).toContain('Could not inspect this folder'))
    expect(wrapper.emitted('state')?.at(-1)?.[0]).toMatchObject({ canContinue: false })

    // The refused path stays editable; the chosen nested vault is inspected next.
    const folderInput = wrapper.find('input[name="folder"]')
    expect((folderInput.element as HTMLInputElement).value).toBe('/home/clone')
    expect(folderInput.attributes('disabled')).toBeUndefined()
    await chooseFolder(wrapper, '/home/clone/work/memory-vault')

    await vi.waitFor(() => expect(wrapper.emitted('state')?.at(-1)?.[0]).toMatchObject({ canContinue: true }))
    expect(api.get).toHaveBeenLastCalledWith(
      expect.stringContaining(encodeURIComponent('/home/clone/work/memory-vault')),
    )
  })

  it('accepts an existing notes folder and says files stay where they are', async () => {
    vi.mocked(api.get).mockResolvedValue({ mode: 'existing', ok: true })
    const wrapper = mount(OnboardingLocationStage, { props: { context, busy: false } })
    await chooseFolder(wrapper, '/home/notes')
    await vi.waitFor(() => expect(wrapper.text()).toContain('Existing notes found'))
    await wrapper.find('input[name="name"]').setValue('Personal')
    expect(wrapper.emitted('state')?.at(-1)?.[0]).toMatchObject({ canContinue: true })
    expect(wrapper.text()).toContain('will not reorganise or upload anything')
  })

  it('keeps the operational path private when the vault read fails and retries', async () => {
    vi.mocked(api.get).mockResolvedValueOnce({ workspace_root: '/private/app' })
      .mockResolvedValueOnce({ workspace_root: '/private/app', vault_root: '/Notes' })
    const wrapper = mount(OnboardingLocationStage, { props: {
      context: { ...context, provisioned: true, workspace: 'personal' }, busy: false,
    } })
    await vi.waitFor(() => expect(wrapper.get('[role=alert]').text()).toContain('Could not load'))
    expect(wrapper.text()).not.toContain('/private/app')
    expect(wrapper.emitted('state')?.at(-1)?.[0]).toMatchObject({ canContinue: false })
    await wrapper.get('.set-row button').trigger('click')
    await vi.waitFor(() => expect(wrapper.text()).toContain('/Notes'))
    expect(wrapper.emitted('state')?.at(-1)?.[0]).toMatchObject({ canContinue: true })
  })

  it('shows the installed vault and allows workspace renaming', async () => {
    vi.mocked(api.get).mockResolvedValue({ workspace_root: '/private/app', vault_root: '/srv/ciaobot', ready: true })
    const wrapper = mount(OnboardingLocationStage, { props: {
      context: { ...context, provisioned: true, workspace: 'personal' }, busy: false,
    } })
    await vi.waitFor(() => expect(wrapper.text()).toContain('/srv/ciaobot'))
    expect(wrapper.find('input[name="folder"]').exists()).toBe(false)
    expect(wrapper.find('input[name="name"]').exists()).toBe(false)
    expect(wrapper.text()).toContain('personal')
    expect(wrapper.find('a.change').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('/private/app')
    // Nothing is asked, so the shell may continue straight away.
    expect(wrapper.emitted('state')?.at(-1)?.[0]).toMatchObject({ canContinue: true })
  })

  it('asks for the workspace name only after Change', async () => {
    vi.mocked(api.get).mockResolvedValue({ workspace_root: '/private/app', vault_root: '/srv/ciaobot', ready: true })
    const wrapper = mount(OnboardingLocationStage, { props: {
      context: { ...context, provisioned: true, workspace: 'personal' }, busy: false,
    } })
    await wrapper.get('button.change-name').trigger('click')
    expect((wrapper.get('input[name="name"]').element as HTMLInputElement).value).toBe('personal')
    await wrapper.get('input[name="name"]').setValue('my workspace')
    await wrapper.get('input[name="name"]').trigger('blur')
    expect(wrapper.emitted('state')?.at(-1)?.[0]).toMatchObject({ canContinue: false })
  })
})

describe('OnboardingLocationStage rename', () => {
  it('saves a changed name through the canonical workspace action and follows it', async () => {
    vi.mocked(api.get).mockResolvedValue({ workspace_root: '/private/app', vault_root: '/srv/ciaobot', ready: true })
    vi.mocked(api.patch).mockResolvedValue(renamedTo('personal', 'santo'))
    const projectStore = useProjectStore()
    projectStore.activeWorkspace = 'personal'
    const wrapper = mount(OnboardingLocationStage, { props: { context: provisioned, busy: false } })
    await vi.waitFor(() => expect(wrapper.text()).toContain('/srv/ciaobot'))
    await wrapper.get('button.change-name').trigger('click')
    await wrapper.get('input[name="name"]').setValue('  santo  ')

    expect(await stageOf(wrapper).save()).toBe(true)
    expect(api.patch).toHaveBeenCalledWith('/api/workspaces/personal', { name: 'santo' })
    expect(wrapper.emitted('renamed')?.at(-1)).toEqual(['santo'])
    // Shown as set again, because the rest of setup reads the new name.
    expect(wrapper.find('input[name="name"]').exists()).toBe(false)
    expect(wrapper.text()).toContain('santo')
    expect(wrapper.emitted('state')?.at(-1)?.[0]).toMatchObject({ dirty: false, canContinue: true })
    // The canonical store, not just this screen, now knows the new identity.
    expect(projectStore.activeWorkspace).toBe('santo')
    expect(projectStore.workspaces.map(item => item.name)).toEqual(['santo'])
    // A second Continue does not rename again.
    expect(await stageOf(wrapper).save()).toBe(true)
    expect(api.patch).toHaveBeenCalledTimes(1)
  })

  it('fails closed on an unconfirmed rename instead of adopting a name from the registry', async () => {
    vi.mocked(api.get).mockImplementation((url: string) => {
      if (url === '/api/setup-status') return Promise.resolve({ workspace_root: '/private/app', vault_root: '/srv/ciaobot', ready: true }) as never
      // The trap: the old name is absent and the requested name already exists,
      // which the old heuristic would have adopted as this workspace.
      if (url === '/api/workspaces') return Promise.resolve({
        workspaces: [{ name: 'taken', vault_root: 'someone-else', default_provider: 'claude', color: 'pink' }],
        active: 'taken',
        primary: 'taken',
      }) as never
      return Promise.reject(new Error(`unexpected ${url}`)) as never
    })
    vi.mocked(api.patch).mockRejectedValue(new Error('network error: response lost'))
    const wrapper = mount(OnboardingLocationStage, { props: { context: provisioned, busy: false } })
    await vi.waitFor(() => expect(wrapper.text()).toContain('/srv/ciaobot'))
    await wrapper.get('button.change-name').trigger('click')
    await wrapper.get('input[name="name"]').setValue('taken')

    expect(await stageOf(wrapper).save()).toBe(false)
    expect(wrapper.emitted('renamed')).toBeUndefined()
    expect(wrapper.text()).toContain('Reload setup to check the current workspace name')
    expect(wrapper.emitted('state')?.at(-1)?.[0]).toMatchObject({ canContinue: false })
    // No identity adoption: the draft stays the draft and nothing tells setup
    // this workspace is now "taken". The store's own reconciliation may still
    // update its registry; that is not used to resolve the rename.
    expect(wrapper.find('input[name="name"]').exists()).toBe(true)
    expect((wrapper.get('input[name="name"]').element as HTMLInputElement).value).toBe('taken')
    // The edit alone cannot re-enable Continue, and a direct retry writes nothing.
    expect((wrapper.get('input[name="name"]').element as HTMLInputElement).disabled).toBe(true)
    expect(await stageOf(wrapper).save()).toBe(false)
    expect(api.patch).toHaveBeenCalledTimes(1)
  })

  it('treats a 5xx as unconfirmed rather than retryable', async () => {
    vi.mocked(api.get).mockImplementation((url: string) => {
      if (url === '/api/setup-status') return Promise.resolve({ workspace_root: '/private/app', vault_root: '/srv/ciaobot', ready: true }) as never
      return Promise.reject(new Error(`unexpected ${url}`)) as never
    })
    vi.mocked(api.patch).mockRejectedValue(Object.assign(new Error('server error'), {
      status: 500,
      payload: { error: 'internal error' },
    }))
    const wrapper = mount(OnboardingLocationStage, { props: { context: provisioned, busy: false } })
    await vi.waitFor(() => expect(wrapper.text()).toContain('/srv/ciaobot'))
    await wrapper.get('button.change-name').trigger('click')
    await wrapper.get('input[name="name"]').setValue('santo')

    expect(await stageOf(wrapper).save()).toBe(false)
    expect(wrapper.text()).toContain('Reload setup to check the current workspace name')
    expect(wrapper.emitted('renamed')).toBeUndefined()
    expect(wrapper.emitted('state')?.at(-1)?.[0]).toMatchObject({ canContinue: false })
    expect(await stageOf(wrapper).save()).toBe(false)
    expect(api.patch).toHaveBeenCalledTimes(1)
  })

  it('resets the draft and the unconfirmed state when the identity changes', async () => {
    vi.mocked(api.get).mockResolvedValue({ workspace_root: '/private/app', vault_root: '/srv/ciaobot', ready: true })
    vi.mocked(api.patch).mockRejectedValue(new Error('network error: response lost'))
    const wrapper = mount(OnboardingLocationStage, { props: { context: provisioned, busy: false } })
    await vi.waitFor(() => expect(wrapper.text()).toContain('/srv/ciaobot'))
    await wrapper.get('button.change-name').trigger('click')
    await wrapper.get('input[name="name"]').setValue('santo')
    expect(await stageOf(wrapper).save()).toBe(false)
    expect(wrapper.text()).toContain('Reload setup')

    // Reload reports the rename actually happened: the new identity replaces
    // the draft, clears the failure and makes setup usable again.
    await wrapper.setProps({ context: { ...provisioned, workspace: 'santo' } })
    expect(wrapper.find('input[name="name"]').exists()).toBe(false)
    expect(wrapper.text()).toContain('santo')
    expect(wrapper.text()).not.toContain('Reload setup')
    expect(wrapper.emitted('state')?.at(-1)?.[0]).toMatchObject({ dirty: false, canContinue: true, error: null })
    expect(await stageOf(wrapper).save()).toBe(true)
    expect(api.patch).toHaveBeenCalledTimes(1)
  })

  it('keeps the edited name and the failure visible when the engine refuses the rename', async () => {
    vi.mocked(api.get).mockImplementation((url: string) => {
      if (url === '/api/workspaces') return Promise.resolve({ workspaces: [{ name: 'personal' }] }) as never
      return Promise.resolve({ workspace_root: '/private/app', vault_root: '/srv/ciaobot', ready: true }) as never
    })
    const refusal = Object.assign(new Error('conflict'), {
      status: 409,
      payload: { error: "a chat in 'personal' is still working; let it finish or stop it, then rename the workspace" },
    })
    vi.mocked(api.patch).mockRejectedValueOnce(refusal)
    const wrapper = mount(OnboardingLocationStage, { props: { context: provisioned, busy: false } })
    await vi.waitFor(() => expect(wrapper.text()).toContain('/srv/ciaobot'))
    await wrapper.get('button.change-name').trigger('click')
    await wrapper.get('input[name="name"]').setValue('santo')

    expect(await stageOf(wrapper).save()).toBe(false)
    expect(wrapper.emitted('renamed')).toBeUndefined()
    expect(wrapper.text()).toContain('a chat in')
    // The name stays editable so Continue can retry the same rename.
    expect((wrapper.get('input[name="name"]').element as HTMLInputElement).value).toBe('santo')
    expect(wrapper.emitted('state')?.at(-1)?.[0]).toMatchObject({ canContinue: true, pending: false })

    vi.mocked(api.patch).mockResolvedValueOnce(renamedTo('personal', 'santo'))
    expect(await stageOf(wrapper).save()).toBe(true)
    expect(api.patch).toHaveBeenLastCalledWith('/api/workspaces/personal', { name: 'santo' })
  })

  it('refuses an empty name before any rename request', async () => {
    vi.mocked(api.get).mockResolvedValue({ workspace_root: '/private/app', vault_root: '/srv/ciaobot', ready: true })
    const wrapper = mount(OnboardingLocationStage, { props: { context: provisioned, busy: false } })
    await vi.waitFor(() => expect(wrapper.text()).toContain('/srv/ciaobot'))
    await wrapper.get('button.change-name').trigger('click')
    await wrapper.get('input[name="name"]').setValue('   ')

    expect(await stageOf(wrapper).save()).toBe(false)
    expect(api.patch).not.toHaveBeenCalled()
    expect(wrapper.find('#onboarding-name-error').text()).toContain('Enter a workspace name')
    expect(wrapper.emitted('state')?.at(-1)?.[0]).toMatchObject({ canContinue: false })
  })

  it('does not rename anything before provisioning has registered a workspace', async () => {
    vi.mocked(api.get).mockResolvedValue({ mode: 'empty', ok: true })
    const wrapper = mount(OnboardingLocationStage, { props: { context, busy: false } })
    await wrapper.find('input[name="name"]').setValue('Personal')
    await chooseFolder(wrapper, '/home/ciaobot')
    await vi.waitFor(() => expect(api.get).toHaveBeenCalled())

    expect(await stageOf(wrapper).save()).toBe(true)
    expect(api.patch).not.toHaveBeenCalled()
    expect(wrapper.emitted('renamed')).toBeUndefined()
  })
})

describe('OnboardingLocationStage races', () => {
  it('uses the authoritative path when it differs from the context', async () => {
    vi.mocked(api.get).mockResolvedValue({ workspace_root: '/private/app', vault_root: '/srv/ciaobot' })
    const wrapper = mount(OnboardingLocationStage, { props: {
      context: { ...context, provisioned: true, workspace: 'personal' }, busy: false,
    } })
    await vi.waitFor(() => expect(wrapper.text()).toContain('/srv/ciaobot'))
    expect(wrapper.emitted('state')?.at(-1)?.[0]).toMatchObject({ canContinue: true })
  })

  it('ignores an inspection that resolves after the path changed', async () => {
    let resolveFirst: (value: unknown) => void = () => {}
    vi.mocked(api.get).mockReturnValueOnce(new Promise(resolve => { resolveFirst = resolve }) as never)
    const wrapper = mount(OnboardingLocationStage, { props: { context, busy: false } })
    await wrapper.find('input[name="name"]').setValue('Personal')
    await wrapper.find('input[name="folder"]').setValue('/valid')
    await wrapper.find('input[name="folder"]').trigger('change')
    await wrapper.find('input[name="folder"]').setValue('/uninspected')

    resolveFirst({ mode: 'empty', ok: true })
    await vi.waitFor(() => expect(wrapper.text()).not.toContain('Existing notes'))
    expect(wrapper.emitted('state')?.at(-1)?.[0]).toMatchObject({ canContinue: false })
  })
})
