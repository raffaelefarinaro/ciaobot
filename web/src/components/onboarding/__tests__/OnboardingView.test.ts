// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import OnboardingLocationStage from '../OnboardingLocationStage.vue'
import { hasNativeFolderPicker, pickNativeFolder } from '../../../lib/nativeFolder'
import OnboardingView from '../OnboardingView.vue'
import { createPinia, setActivePinia } from 'pinia'
import { useOnboardingStore } from '../../../stores/onboarding'
import { api } from '../../../lib/api'

const replace = vi.fn()
const routeQuery = vi.hoisted(() => ({ value: {} as Record<string, string> }))
vi.mock('vue-router', async importOriginal => ({
  ...(await importOriginal<typeof import('vue-router')>()),
  useRoute: () => ({ query: routeQuery.value }),
  useRouter: () => ({ replace }),
}))
vi.mock('../../../lib/api', () => ({ api: { get: vi.fn(), patch: vi.fn(), post: vi.fn() } }))
vi.mock('../../../lib/nativeFolder', () => ({ hasNativeFolderPicker: vi.fn(), pickNativeFolder: vi.fn() }))

beforeEach(() => { setActivePinia(createPinia()); vi.resetAllMocks(); routeQuery.value = {} })

describe('onboarding route', () => {
  it('is authenticated', async () => {
    const { routes } = await import('../../../router')
    expect(routes.find(route => route.path === '/onboarding')?.meta?.requiresAuth).toBe(true)
  })
})

describe('OnboardingView resumes', () => {
  it('resumes on the access step', async () => {
    vi.mocked(api.get).mockImplementation((url: string) => {
      if (url === '/api/onboarding') return Promise.resolve({ schema: 1, revision: 2, installation: { status: 'in_progress', step: 'access_memory' }, workspaces: {} }) as never
      if (url === '/api/workspaces') return Promise.resolve({ workspaces: [{ name: 'personal' }] }) as never
      if (url === '/api/setup-status') return Promise.resolve({ workspace_root: '/private/app', vault_root: '/srv/ciaobot' }) as never
      if (url === '/api/host/terminal') return Promise.resolve({ platform: 'darwin' }) as never
      if (url === '/api/settings/routines') return Promise.resolve({ provider_default_modes: { claude: 'auto' } }) as never
      return Promise.resolve({ provider_catalog_evidence: {}, provider_models: {} }) as never
    })
    const wrapper = mount(OnboardingView)
    const loading = wrapper.get('[role="status"][aria-label="Loading setup"]')
    expect(loading.findAll('.setup-placeholder section .sk-input')).toHaveLength(2)
    expect(loading.find('button, input').exists()).toBe(false)
    await vi.waitFor(() => expect(wrapper.text()).toContain('Access'))
    expect(wrapper.find('.setup-placeholder').exists()).toBe(false)
    // No memory choice is asked here: the agent writes memory itself.
    expect(wrapper.text()).not.toContain('Memory handover')
    expect(wrapper.findAll('footer')).toHaveLength(1)
    expect(wrapper.findAll('button.continue')).toHaveLength(1)
    expect(wrapper.findAll('button.back')).toHaveLength(1)
  })
})

describe('OnboardingView', () => {
  it('inspects native folder choices before allowing a fresh setup to continue', async () => {
    vi.mocked(hasNativeFolderPicker).mockReturnValue(true)
    vi.mocked(pickNativeFolder).mockResolvedValueOnce('/Notes').mockResolvedValueOnce('/Denied')
    vi.mocked(api.get).mockResolvedValueOnce({ mode: 'notes' }).mockResolvedValueOnce({ ok: false, error: 'Not readable' })
    const wrapper = mount(OnboardingLocationStage, {
      props: { busy: false, context: { target: { kind: 'installation' }, revision: 1, provisioned: false, workspace: '' } },
    })
    await wrapper.get('#onboarding-name').setValue('personal')
    await wrapper.get('button').trigger('click')
    await flushPromises()
    expect(api.get).toHaveBeenCalledWith('/api/setup/inspect-folder?path=~%2FCiaobot&notes_folder=%2FNotes')
    expect(wrapper.text()).toContain('Existing notes found')
    expect(wrapper.emitted('state')?.at(-1)?.[0]).toMatchObject({ canContinue: true })
    await wrapper.get('button').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('Not readable')
    expect(wrapper.emitted('state')?.at(-1)?.[0]).toMatchObject({ canContinue: false })
  })

  it('waits for the context before mounting a stage', async () => {
    vi.mocked(api.get).mockImplementation((url: string) => {
      if (url === '/api/onboarding') return Promise.resolve({ schema: 1, revision: 2, installation: { status: 'in_progress', step: 'location' }, workspaces: {} }) as never
      if (url === '/api/workspaces') return Promise.resolve({ workspaces: [{ name: 'personal' }] }) as never
      if (url === '/api/setup-status') return Promise.resolve({ workspace_root: '/private/app', vault_root: '/srv/ciaobot' }) as never
      return Promise.reject(new Error('unexpected')) as never
    })
    const wrapper = mount(OnboardingView)
    await vi.waitFor(() => expect(wrapper.text()).toContain('Vault folder'))
    // The provisioned path is the engine's, shown as set rather than asked again.
    await vi.waitFor(() => expect(wrapper.text()).toContain('/srv/ciaobot'))
    expect(wrapper.text()).toContain('personal')
    expect(wrapper.find('input[name="folder"]').exists()).toBe(false)
    expect(wrapper.find('input[name="name"]').exists()).toBe(false)
  })
})

describe('OnboardingView workspace rename', () => {
  function receipt(revision: number, step: string) {
    return { schema: 1, revision, installation: { status: 'in_progress', step }, workspaces: {} }
  }

  function stubReads(reads: () => { workspace: string; revision: number }) {
    vi.mocked(api.get).mockImplementation((url: string) => {
      const current = reads()
      if (url === '/api/onboarding') {
        return Promise.resolve(receipt(current.revision, 'location')) as never
      }
      if (url === '/api/workspaces') return Promise.resolve({ workspaces: [{ name: current.workspace }] }) as never
      if (url === '/api/setup-status') return Promise.resolve({ workspace_root: '/private/app', vault_root: '/srv/ciaobot' }) as never
      if (url === '/api/settings/providers') return Promise.resolve({ connections: { claude: { ok: true, auth: 'signed in as owner', label: 'Claude Code' } } }) as never
      if (url.startsWith('/api/models')) return Promise.resolve({ provider_catalog_evidence: { claude: { status: 'observed', models: [] } }, provider_models: { claude: [] } }) as never
      return Promise.resolve({}) as never
    })
  }

  it('renames before advancing, reloads the moved receipt, and continues as the new name', async () => {
    let renamed = false
    const state = { workspace: 'personal', revision: 2 }
    stubReads(() => ({ ...state }))
    vi.mocked(api.patch).mockImplementation((url: string) => {
      if (url === '/api/workspaces/personal') {
        renamed = true
        state.workspace = 'santo'
        state.revision = 3
        return Promise.resolve({
          workspaces: [{ name: 'santo', default_provider: 'claude' }],
          active: 'santo',
          primary: 'santo',
          renamed: { from: 'personal', to: 'santo' },
        }) as never
      }
      if (url === '/api/onboarding') {
        return Promise.resolve(receipt(4, 'runtime')) as never
      }
      return Promise.resolve({}) as never
    })
    const wrapper = mount(OnboardingView)
    await vi.waitFor(() => expect(wrapper.text()).toContain('/srv/ciaobot'))
    await wrapper.get('button.change-name').trigger('click')
    await wrapper.get('input[name="name"]').setValue('santo')
    await wrapper.get('footer button.continue').trigger('click')

    await vi.waitFor(() => expect(api.patch).toHaveBeenCalledWith('/api/workspaces/personal', { name: 'santo' }))
    // The rename moved the receipt revision, so Continue writes with the
    // reloaded one rather than colliding with itself.
    await vi.waitFor(() => expect(api.patch).toHaveBeenCalledWith('/api/onboarding', {
      expected_revision: 3,
      target: { kind: 'installation' },
      step: 'runtime',
    }))
    expect(renamed).toBe(true)
    // The next stage reads the workspace under its new name.
    await vi.waitFor(() => expect(api.get).toHaveBeenCalledWith('/api/models?workspace=santo'))
    expect(wrapper.get('h1').text()).toBe('Your assistant')
  })

  it('stays on Location and writes no progress when the rename is refused', async () => {
    const state = { workspace: 'personal', revision: 2 }
    stubReads(() => ({ ...state }))
    vi.mocked(api.patch).mockImplementation((url: string) => {
      if (url === '/api/workspaces/personal') {
        return Promise.reject(Object.assign(new Error('conflict'), {
          status: 409,
          payload: { error: "a chat in 'personal' is still working; let it finish or stop it, then rename the workspace" },
        })) as never
      }
      return Promise.resolve(receipt(3, 'runtime')) as never
    })
    const wrapper = mount(OnboardingView)
    await vi.waitFor(() => expect(wrapper.text()).toContain('/srv/ciaobot'))
    await wrapper.get('button.change-name').trigger('click')
    await wrapper.get('input[name="name"]').setValue('santo')
    await wrapper.get('footer button.continue').trigger('click')

    await vi.waitFor(() => expect(wrapper.get('[role="alert"]').text()).toContain("a chat in 'personal' is still working"))
    expect(api.patch).not.toHaveBeenCalledWith('/api/onboarding', expect.anything())
    expect(wrapper.get('h1').text()).toBe('Your folder')
    // The edit survives for a retry, and the footer is usable again.
    expect((wrapper.get('input[name="name"]').element as HTMLInputElement).value).toBe('santo')
    expect(wrapper.get('footer button.continue').attributes('disabled')).toBeUndefined()
  })

  it('keeps a fresh stage draft across a reload', async () => {
    vi.mocked(api.get).mockImplementation((url: string) => {
      if (url === '/api/onboarding') {
        return Promise.resolve({ schema: 1, revision: 2, installation: { status: 'in_progress', step: 'location' }, workspaces: {} }) as never
      }
      if (url === '/api/workspaces') return Promise.resolve({ workspaces: [{ name: 'personal' }] }) as never
      if (url === '/api/setup-status') return Promise.resolve({}) as never
      if (url.startsWith('/api/setup/inspect-folder')) return Promise.reject(new Error('offline')) as never
      return Promise.resolve({}) as never
    })
    const wrapper = mount(OnboardingView)
    await vi.waitFor(() => expect(wrapper.find('input[name="folder"]').exists()).toBe(true))
    await wrapper.find('input[name="folder"]').setValue('/draft/ciaobot')
    await wrapper.find('input[name="folder"]').trigger('change')
    await vi.waitFor(() => expect(wrapper.text()).toContain('Could not inspect this folder'))
    await wrapper.find('input[name="name"]').setValue('DraftName')

    const receiptReads = () => vi.mocked(api.get).mock.calls.filter(([url]) => url === '/api/onboarding').length
    await wrapper.get('.onboarding-alert button').trigger('click')
    await vi.waitFor(() => expect(receiptReads()).toBe(2))

    // A fresh stage has no rename state to reset; reloading must not wipe what
    // the person typed into its folder and name fields.
    expect((wrapper.find('input[name="folder"]').element as HTMLInputElement).value).toBe('/draft/ciaobot')
    expect((wrapper.find('input[name="name"]').element as HTMLInputElement).value).toBe('DraftName')
  })

  it('follows a renamed workspace target reached from runtime with Back', async () => {
    routeQuery.value = { workspace: 'work' }
    let renamed = false
    const workspaces = () => (renamed
      ? { studio: { status: 'in_progress', step: 'runtime' } }
      : { work: { status: 'in_progress', step: 'runtime' } })
    vi.mocked(api.get).mockImplementation((url: string) => {
      if (url === '/api/onboarding') return Promise.resolve({
        schema: 1,
        revision: renamed ? 6 : 5,
        installation: { status: 'legacy_exempt', step: 'location' },
        workspaces: workspaces(),
      }) as never
      if (url === '/api/workspaces') {
        return Promise.resolve({ workspaces: [{ name: renamed ? 'studio' : 'work', default_provider: 'claude' }] }) as never
      }
      if (url === '/api/setup-status') return Promise.resolve({ workspace_root: '/private/app', vault_root: '/srv/ciaobot' }) as never
      if (url === '/api/settings/providers') return Promise.resolve({ connections: {} }) as never
      return Promise.resolve({}) as never
    })
    vi.mocked(api.patch).mockImplementation((url: string) => {
      if (url === '/api/workspaces/work') {
        renamed = true
        return Promise.resolve({
          workspaces: [{ name: 'studio', default_provider: 'claude' }],
          active: 'studio',
          primary: 'studio',
          renamed: { from: 'work', to: 'studio' },
        }) as never
      }
      if (url === '/api/onboarding') {
        return Promise.resolve({
          schema: 1,
          revision: 7,
          installation: { status: 'legacy_exempt', step: 'location' },
          workspaces: { studio: { status: 'in_progress', step: 'runtime' } },
        }) as never
      }
      return Promise.resolve({}) as never
    })
    const wrapper = mount(OnboardingView)
    // The real receipt starts a workspace journey at runtime.
    await vi.waitFor(() => expect(wrapper.get('h1').text()).toBe('Your assistant'))

    // Back shows Location without writing the receipt.
    await wrapper.get('footer button.back').trigger('click')
    await vi.waitFor(() => expect(wrapper.get('h1').text()).toBe('Your folder'))
    await vi.waitFor(() => expect(wrapper.find('button.change-name').exists()).toBe(true))
    await vi.waitFor(() => expect(wrapper.get('footer button.continue').attributes('disabled')).toBeUndefined())

    await wrapper.get('button.change-name').trigger('click')
    await wrapper.get('input[name="name"]').setValue('studio')
    await wrapper.get('footer button.continue').trigger('click')

    // The receipt was reloaded under the new workspace name and the step is
    // written for that target, not the old one.
    await vi.waitFor(() => expect(api.patch).toHaveBeenCalledWith('/api/onboarding', {
      expected_revision: 6,
      target: { kind: 'workspace', name: 'studio' },
      step: 'runtime',
    }))
    // A reload of this page must resume the renamed workspace.
    expect(replace).toHaveBeenCalledWith({ query: { workspace: 'studio' } })
  })

  it('resets Location after a reload with the same identity, then completes the rename', async () => {
    const state = { workspace: 'personal', revision: 2 }
    let attempts = 0
    vi.mocked(api.get).mockImplementation((url: string) => {
      if (url === '/api/onboarding') return Promise.resolve(receipt(state.revision, 'location')) as never
      if (url === '/api/workspaces') return Promise.resolve({ workspaces: [{ name: state.workspace, default_provider: 'claude' }] }) as never
      if (url === '/api/setup-status') return Promise.resolve({ workspace_root: '/private/app', vault_root: '/srv/ciaobot' }) as never
      if (url === '/api/settings/providers') return Promise.resolve({ connections: {} }) as never
      return Promise.resolve({}) as never
    })
    vi.mocked(api.patch).mockImplementation((url: string) => {
      if (url === '/api/workspaces/personal') {
        attempts++
        if (attempts === 1) return Promise.reject(new Error('network error: response lost')) as never
        state.workspace = 'santo'
        state.revision = 3
        return Promise.resolve({
          workspaces: [{ name: 'santo', default_provider: 'claude' }],
          active: 'santo',
          primary: 'santo',
          renamed: { from: 'personal', to: 'santo' },
        }) as never
      }
      if (url === '/api/onboarding') return Promise.resolve(receipt(4, 'runtime')) as never
      return Promise.resolve({}) as never
    })
    const wrapper = mount(OnboardingView, { attachTo: document.body })
    await vi.waitFor(() => expect(wrapper.text()).toContain('/srv/ciaobot'))
    await wrapper.get('button.change-name').trigger('click')
    await wrapper.get('input[name="name"]').setValue('santo')
    await wrapper.get('footer button.continue').trigger('click')
    await vi.waitFor(() => expect(wrapper.text()).toContain('Reload setup to check the current workspace name'))

    // The reload reports the rename did not happen: the same workspace name
    // must still remount the stage, or its unconfirmed block deadlocks setup.
    await wrapper.get('.onboarding-alert button').trigger('click')
    await vi.waitFor(() => expect(wrapper.text()).not.toContain('Reload setup'))
    await vi.waitFor(() => expect(wrapper.get('footer button.continue').attributes('disabled')).toBeUndefined())
    // Reload returns focus to the journey heading, not the removed button.
    await vi.waitFor(() => expect(document.activeElement).toBe(wrapper.get('#onboarding-title').element))
    expect(wrapper.find('input[name="name"]').exists()).toBe(false)
    expect(wrapper.text()).toContain('personal')

    // The reset stage can rename again, and this time setup advances.
    await wrapper.get('button.change-name').trigger('click')
    await wrapper.get('input[name="name"]').setValue('santo')
    await wrapper.get('footer button.continue').trigger('click')
    await vi.waitFor(() => expect(api.patch).toHaveBeenCalledWith('/api/onboarding', {
      expected_revision: 3,
      target: { kind: 'installation' },
      step: 'runtime',
    }))
    expect(vi.mocked(api.patch).mock.calls.filter(([url]) => url === '/api/workspaces/personal')).toHaveLength(2)
    wrapper.unmount()
  })

  it('fails closed on an unconfirmed rename without writing progress', async () => {
    const state = { workspace: 'personal', revision: 2 }
    stubReads(() => ({ ...state }))
    vi.mocked(api.patch).mockImplementation((url: string) => {
      if (url === '/api/workspaces/personal') return Promise.reject(new Error('network error: response lost')) as never
      return Promise.resolve(receipt(3, 'runtime')) as never
    })
    const wrapper = mount(OnboardingView)
    await vi.waitFor(() => expect(wrapper.text()).toContain('/srv/ciaobot'))
    await wrapper.get('button.change-name').trigger('click')
    await wrapper.get('input[name="name"]').setValue('santo')
    await wrapper.get('footer button.continue').trigger('click')

    await vi.waitFor(() => expect(wrapper.text()).toContain('Reload setup to check the current workspace name'))
    expect(wrapper.get('h1').text()).toBe('Your folder')
    expect(api.patch).not.toHaveBeenCalledWith('/api/onboarding', expect.anything())
    expect(wrapper.get('footer button.continue').attributes('disabled')).toBeDefined()
  })

  it('does not save a rename when the journey closed after the screen loaded', async () => {
    const state = { workspace: 'personal', revision: 2 }
    stubReads(() => ({ ...state }))
    const wrapper = mount(OnboardingView)
    await vi.waitFor(() => expect(wrapper.text()).toContain('/srv/ciaobot'))
    // Another tab completes the journey while this screen is open.
    useOnboardingStore().receipt = {
      schema: 1,
      revision: 2,
      installation: { status: 'completed', step: 'location' },
      workspaces: {},
    }
    await wrapper.get('button.change-name').trigger('click')
    await wrapper.get('input[name="name"]').setValue('santo')
    await wrapper.get('footer button.continue').trigger('click')

    await vi.waitFor(() => expect(wrapper.get('[role="alert"]').text()).toContain('This setup journey is closed'))
    expect(api.patch).not.toHaveBeenCalled()
    expect(wrapper.get('footer button.continue').attributes('disabled')).toBeDefined()
  })

  it('does not write the next step when the receipt reload after a rename fails, then recovers', async () => {
    const state = { workspace: 'personal', revision: 2 }
    let renamed = false
    let reloadAttempts = 0
    vi.mocked(api.get).mockImplementation((url: string) => {
      if (url === '/api/onboarding') {
        if (renamed && reloadAttempts++ === 0) return Promise.reject(new Error('offline')) as never
        return Promise.resolve(receipt(state.revision, 'location')) as never
      }
      if (url === '/api/workspaces') {
        return Promise.resolve({ workspaces: [{ name: state.workspace, default_provider: 'claude' }] }) as never
      }
      if (url === '/api/setup-status') return Promise.resolve({ workspace_root: '/private/app', vault_root: '/srv/ciaobot' }) as never
      if (url === '/api/settings/providers') return Promise.resolve({ connections: {} }) as never
      return Promise.resolve({}) as never
    })
    vi.mocked(api.patch).mockImplementation((url: string) => {
      if (url === '/api/workspaces/personal') {
        renamed = true
        state.workspace = 'santo'
        state.revision = 3
        return Promise.resolve({
          workspaces: [{ name: 'santo', default_provider: 'claude' }],
          active: 'santo',
          primary: 'santo',
          renamed: { from: 'personal', to: 'santo' },
        }) as never
      }
      if (url === '/api/onboarding') return Promise.resolve(receipt(4, 'runtime')) as never
      return Promise.resolve({}) as never
    })
    const wrapper = mount(OnboardingView)
    await vi.waitFor(() => expect(wrapper.text()).toContain('/srv/ciaobot'))
    await wrapper.get('button.change-name').trigger('click')
    await wrapper.get('input[name="name"]').setValue('santo')
    await wrapper.get('footer button.continue').trigger('click')

    // The rename landed; the receipt read that must precede the step write did
    // not. Nothing advances and no step is written against the old revision.
    await vi.waitFor(() => expect(wrapper.text()).toContain('offline'))
    expect(wrapper.get('[role="alert"]').text()).toContain('Retry')
    expect(api.patch).not.toHaveBeenCalledWith('/api/onboarding', expect.anything())
    expect(vi.mocked(api.patch).mock.calls.filter(([url]) => url === '/api/workspaces/personal')).toHaveLength(1)

    await wrapper.get('.onboarding-error button').trigger('click')
    await vi.waitFor(() => expect(wrapper.get('h1').text()).toBe('Your folder'))
    await wrapper.get('footer button.continue').trigger('click')
    await vi.waitFor(() => expect(api.patch).toHaveBeenCalledWith('/api/onboarding', {
      expected_revision: 3,
      target: { kind: 'installation' },
      step: 'runtime',
    }))
    // Retrying after the reload failure never repeats the rename.
    expect(vi.mocked(api.patch).mock.calls.filter(([url]) => url === '/api/workspaces/personal')).toHaveLength(1)
  })

  it('leaves a legacy-exempt journey alone instead of renaming its workspace', async () => {
    vi.mocked(api.get).mockImplementation((url: string) => {
      if (url === '/api/onboarding') {
        return Promise.resolve({ schema: 1, revision: 1, installation: { status: 'legacy_exempt', step: 'location' }, workspaces: {} }) as never
      }
      if (url === '/api/workspaces') return Promise.resolve({ workspaces: [{ name: 'personal' }] }) as never
      if (url === '/api/setup-status') return Promise.resolve({ workspace_root: '/private/app', vault_root: '/srv/ciaobot' }) as never
      return Promise.resolve({}) as never
    })
    const wrapper = mount(OnboardingView)
    await vi.waitFor(() => expect(replace).toHaveBeenCalledWith('/'))
    expect(wrapper.find('button.change-name').exists()).toBe(false)
    expect(api.patch).not.toHaveBeenCalled()
  })
})

describe('OnboardingView advancement', () => {
  it('completes through the visible Finish setup action', async () => {
    vi.mocked(api.get).mockImplementation((url: string) => {
      if (url === '/api/onboarding') return Promise.resolve({ schema: 1, revision: 2, installation: { status: 'in_progress', step: 'finish' }, workspaces: {} }) as never
      if (url === '/api/workspaces') return Promise.resolve({ workspaces: [{ name: 'personal' }] }) as never
      if (url === '/api/setup-status') return Promise.resolve({ workspace_root: '/private/app', vault_root: '/srv/ciaobot' }) as never
      if (url === '/api/schedules') return Promise.resolve([]) as never
      return Promise.resolve({}) as never
    })
    vi.mocked(api.post).mockResolvedValue({ schema: 1, revision: 3, installation: { status: 'completed', step: 'finish' }, workspaces: {} } as never)
    const wrapper = mount(OnboardingView)
    await vi.waitFor(() => expect((wrapper.get('footer button.continue').element as HTMLButtonElement).disabled).toBe(false))
    expect(wrapper.get('footer button.continue').text()).toBe('Finish setup')
    // The Finish stage carries no button row of its own.
    expect(wrapper.find('.finish-stage button.primary').exists()).toBe(false)
    await wrapper.get('footer button.continue').trigger('click')
    await vi.waitFor(() => expect(api.post).toHaveBeenCalledWith('/api/onboarding/complete', expect.objectContaining({ target: { kind: 'installation' } })))
    expect(replace).toHaveBeenCalledWith('/')
  })
  it('waits for the actual runtime/model save before advancing the receipt', async () => {
    vi.mocked(api.get).mockImplementation((url: string) => {
      if (url === '/api/onboarding') return Promise.resolve({ schema: 1, revision: 2, installation: { status: 'in_progress', step: 'runtime' }, workspaces: {} }) as never
      if (url === '/api/workspaces') return Promise.resolve({ workspaces: [{ name: 'personal', default_provider: 'claude' }] }) as never
      if (url === '/api/setup-status') return Promise.resolve({ workspace_root: '/private/app', vault_root: '/srv/ciaobot' }) as never
      if (url === '/api/settings/providers') return Promise.resolve({ connections: { opencode: { ok: true, auth: 'signed in' } } }) as never
      if (url.startsWith('/api/models')) return Promise.resolve({ provider_catalog_evidence: { opencode: { status: 'observed', models: [{ id: 'openai/chosen', label: 'Chosen' }] } } }) as never
      return Promise.resolve({}) as never
    })
    let finishSave!: () => void
    const saved = new Promise<void>(resolve => { finishSave = resolve })
    vi.mocked(api.patch).mockImplementation((url: string) => url === '/api/workspaces/personal'
      ? saved.then(() => ({ workspaces: [{ name: 'personal' }] })) as never
      : Promise.resolve({ schema: 1, revision: 3, installation: { status: 'in_progress', step: 'access_memory' }, workspaces: {} }) as never)
    const wrapper = mount(OnboardingView)
    await vi.waitFor(() => expect(wrapper.find('input[value="opencode"]').exists()).toBe(true))
    await wrapper.get('input[value="opencode"]').setValue()
    // The models list itself, with no Load or Check button in between.
    await vi.waitFor(() => expect(wrapper.find('input[name="model"]').exists()).toBe(true))
    await wrapper.get('input[name="model"]').setValue()
    await vi.waitFor(() => expect(api.patch).toHaveBeenCalledWith('/api/workspaces/personal', {
      default_provider: 'opencode', provider_overrides: { opencode: { model: 'openai/chosen' } },
    }))
    // Continue waits for that write; the receipt does not move yet.
    expect(wrapper.get('footer button.continue').attributes('disabled')).toBeDefined()
    expect(api.patch).not.toHaveBeenCalledWith('/api/onboarding', expect.anything())
    finishSave()
    await vi.waitFor(() => expect(wrapper.get('footer button.continue').attributes('disabled')).toBeUndefined())
    await wrapper.get('footer button.continue').trigger('click')
    await vi.waitFor(() => expect(api.patch).toHaveBeenCalledWith('/api/onboarding', expect.objectContaining({ step: 'access_memory' })))
    expect(vi.mocked(api.patch).mock.calls.filter(([url]) => url === '/api/workspaces/personal')).toHaveLength(1)
    await vi.waitFor(() => expect(wrapper.get('h1').text()).toBe('Access'))
  })
  it('advances from the access screen once access is ready', async () => {
    vi.mocked(api.get).mockImplementation((url: string) => {
      if (url === '/api/onboarding') return Promise.resolve({ schema: 1, revision: 2, installation: { status: 'in_progress', step: 'access_memory' }, workspaces: {} }) as never
      if (url === '/api/workspaces') return Promise.resolve({ workspaces: [{ name: 'personal' }] }) as never
      if (url === '/api/setup-status') return Promise.resolve({ workspace_root: '/private/app', vault_root: '/srv/ciaobot' }) as never
      if (url === '/api/schedules') return Promise.resolve([]) as never
      return Promise.resolve({}) as never
    })
    vi.mocked(api.patch).mockResolvedValue({ schema: 1, revision: 3, installation: { status: 'in_progress', step: 'care' }, workspaces: {} } as never)

    const AccessStub = {
      name: 'OnboardingAccessStage',
      emits: ['state'],
      template: '<div />',
      mounted(this: { $emit: (event: string, payload: unknown) => void }) {
        this.$emit('state', { dirty: false, pending: false, canContinue: true, error: null })
      },
    }
    const wrapper = mount(OnboardingView, {
      global: { stubs: { OnboardingAccessStage: AccessStub } },
    })
    await vi.waitFor(() => expect((wrapper.get('footer button.continue').element as HTMLButtonElement).disabled).toBe(false))
    await wrapper.get('footer button.continue').trigger('click')
    await vi.waitFor(() => expect(api.patch).toHaveBeenCalledWith('/api/onboarding', expect.objectContaining({ step: 'care' })))
    // The journey moved on, so the care screen is what the operator sees.
    await vi.waitFor(() => expect(wrapper.text()).toContain('When should Workspace care run?'))
  })
})

describe('OnboardingView failed save', () => {
  it('keeps the step and writes nothing when the save fails', async () => {
    vi.mocked(api.get).mockImplementation((url: string) => {
      if (url === '/api/onboarding') return Promise.resolve({ schema: 1, revision: 2, installation: { status: 'in_progress', step: 'access_memory' }, workspaces: {} }) as never
      if (url === '/api/workspaces') return Promise.resolve({ workspaces: [{ name: 'personal' }] }) as never
      if (url === '/api/setup-status') return Promise.resolve({ workspace_root: '/private/app', vault_root: '/srv/ciaobot' }) as never
      return Promise.resolve({}) as never
    })
    vi.mocked(api.patch).mockRejectedValue(new Error('offline'))

    const AccessStub = {
      name: 'OnboardingAccessStage',
      emits: ['state'],
      template: '<div />',
      mounted(this: { $emit: (event: string, payload: unknown) => void }) {
        this.$emit('state', { dirty: false, pending: false, canContinue: true, error: null })
      },
    }
    const wrapper = mount(OnboardingView, {
      global: { stubs: { OnboardingAccessStage: AccessStub } },
    })
    await vi.waitFor(() => expect((wrapper.get('footer button.continue').element as HTMLButtonElement).disabled).toBe(false))
    await wrapper.get('footer button.continue').trigger('click')
    await vi.waitFor(() => expect(api.patch).toHaveBeenCalledWith('/api/onboarding', expect.objectContaining({ step: 'care' })))
    // The step write failed: the journey did not move, and the failure is shown.
    await vi.waitFor(() => expect(wrapper.get('[role="alert"]').text()).toContain('offline'))
    expect(wrapper.text()).not.toContain('When should Workspace care run?')
  })
})

describe('OnboardingView care step unchanged schedule', () => {
  it('advances without writing a schedule the person did not change', async () => {
    const routine = { schedule_id: 'system-memory-curation@personal', revision: 'care-1', title: 'Workspace care', prompt: 'p', frequency: 'weekly', enabled: true, timezone_name: 'UTC', daily_time_utc: '06:00', scope: 'system' }
    vi.mocked(api.get).mockImplementation((url: string) => {
      if (url === '/api/onboarding') return Promise.resolve({ schema: 1, revision: 2, installation: { status: 'in_progress', step: 'care' }, workspaces: {} }) as never
      if (url === '/api/workspaces') return Promise.resolve({ workspaces: [{ name: 'personal' }] }) as never
      if (url === '/api/setup-status') return Promise.resolve({ workspace_root: '/private/app', vault_root: '/srv/ciaobot' }) as never
      if (url === '/api/schedules') return Promise.resolve([routine]) as never
      return Promise.resolve({}) as never
    })
    vi.mocked(api.patch).mockResolvedValue({ schema: 1, revision: 3, installation: { status: 'in_progress', step: 'finish' }, workspaces: {} } as never)

    const wrapper = mount(OnboardingView)
    await vi.waitFor(() => expect(wrapper.text()).toContain('Daily at 06:00 UTC'))
    expect((wrapper.get('input[type="time"]').element as HTMLInputElement).value).toBe('06:00')
    await wrapper.get('footer button.continue').trigger('click')

    await vi.waitFor(() => expect(api.patch).toHaveBeenCalledWith('/api/onboarding', expect.objectContaining({ step: 'finish' })))
    expect(vi.mocked(api.patch).mock.calls.filter(([url]) => url === '/api/schedules/system-memory-curation@personal')).toHaveLength(0)
  })
})

describe('OnboardingView care step failed save', () => {
  it('keeps Continue enabled after a failed commit and the retry succeeds', async () => {
    const routine = { schedule_id: 'system-memory-curation@personal', revision: 'care-1', title: 'Workspace care', prompt: 'p', frequency: 'weekly', enabled: true, timezone_name: 'Europe/Zurich', daily_time_utc: '08:00', scope: 'system' }
    vi.mocked(api.get).mockImplementation((url: string) => {
      if (url === '/api/onboarding') return Promise.resolve({ schema: 1, revision: 2, installation: { status: 'in_progress', step: 'care' }, workspaces: {} }) as never
      if (url === '/api/workspaces') return Promise.resolve({ workspaces: [{ name: 'personal' }] }) as never
      if (url === '/api/setup-status') return Promise.resolve({ workspace_root: '/private/app', vault_root: '/srv/ciaobot' }) as never
      if (url === '/api/schedules') return Promise.resolve([routine]) as never
      return Promise.resolve({}) as never
    })
    vi.mocked(api.patch).mockImplementation((url: string) => {
      if (url === '/api/schedules/system-memory-curation@personal') {
        return (vi.mocked(api.patch).mock.calls.filter(([u]) => u === url).length === 1
          ? Promise.reject(new Error('offline'))
          : Promise.resolve({ ...routine, daily_time_utc: '09:15' })) as never
      }
      return Promise.resolve({ schema: 1, revision: 3, installation: { status: 'in_progress', step: 'finish' }, workspaces: {} }) as never
    })
    const wrapper = mount(OnboardingView)
    await vi.waitFor(() => expect(wrapper.find('input[type="time"]').exists()).toBe(true))
    await wrapper.get('input[type="time"]').setValue('09:15')
    const continueButton = () => wrapper.get('footer button.continue')
    await continueButton().trigger('click')
    await vi.waitFor(() => expect(wrapper.text()).toContain('offline'))
    expect(api.patch).not.toHaveBeenCalledWith('/api/onboarding', expect.anything())
    expect(continueButton().attributes('disabled')).toBeUndefined()

    await continueButton().trigger('click')
    await vi.waitFor(() => expect(api.patch).toHaveBeenCalledWith('/api/onboarding', expect.objectContaining({ step: 'finish' })))
    expect(vi.mocked(api.patch).mock.calls.filter(([u]) => u === '/api/schedules/system-memory-curation@personal')).toHaveLength(2)
  })
})

describe('OnboardingView short journey', () => {
  function stubShort(step: string) {
    vi.mocked(api.get).mockImplementation((url: string) => {
      if (url === '/api/onboarding') {
        return Promise.resolve({ schema: 1, revision: 4, installation: { status: 'in_progress', step, journey: 'short' }, workspaces: {} }) as never
      }
      if (url === '/api/workspaces') return Promise.resolve({ workspaces: [{ name: 'personal', default_provider: 'claude' }] }) as never
      if (url === '/api/setup-status') return Promise.resolve({ workspace_root: '/private/app', vault_root: '/srv/ciaobot' }) as never
      if (url === '/api/host/terminal') return Promise.resolve({ platform: 'darwin' }) as never
      if (url === '/api/settings/routines') return Promise.resolve({ provider_default_modes: { claude: 'auto' } }) as never
      if (url === '/api/settings/providers') return Promise.resolve({ connections: { claude: { ok: true, auth: 'signed in', label: 'Claude Code' } } }) as never
      if (url === '/api/schedules') return Promise.resolve([]) as never
      return Promise.resolve({ provider_catalog_evidence: {}, provider_models: {} }) as never
    })
  }

  it('numbers only runtime, access and finish, and Back stops at runtime', async () => {
    stubShort('runtime')
    const wrapper = mount(OnboardingView)
    await vi.waitFor(() => expect(wrapper.get('h1').text()).toBe('Your assistant'))
    const steps = wrapper.findAll('nav[aria-label="Setup steps"] li').map(item => item.text())
    expect(steps).toHaveLength(3)
    expect(steps.join(' ')).toContain('Access')
    expect(steps.join(' ')).toContain('Finish')
    expect(steps.join(' ')).not.toContain('Your folder')
    expect(steps.join(' ')).not.toContain('Care')
    // Runtime opens the short journey; there is no Location behind it.
    expect(wrapper.find('footer button.back').exists()).toBe(false)
  })

  it('goes from access straight to finish, skipping care', async () => {
    stubShort('access_memory')
    vi.mocked(api.patch).mockResolvedValue({ schema: 1, revision: 5, installation: { status: 'in_progress', step: 'finish', journey: 'short' }, workspaces: {} } as never)
    const wrapper = mount(OnboardingView, { global: { stubs: { transition: false } } })
    await vi.waitFor(() => expect(wrapper.get('h1').text()).toBe('Access'))
    const track = wrapper.get('.onboarding-steps').element
    expect(wrapper.get('.onboarding-content').attributes('data-direction')).toBeUndefined()
    await vi.waitFor(() => expect(wrapper.get('footer button.continue').attributes('disabled')).toBeUndefined())
    await wrapper.get('footer button.continue').trigger('click')
    await vi.waitFor(() => expect(api.patch).toHaveBeenCalledWith('/api/onboarding', {
      expected_revision: 4,
      target: { kind: 'installation' },
      step: 'finish',
    }))
    await vi.waitFor(() => expect(wrapper.get('h1').text()).toBe('Finish'))
    expect(wrapper.get('.onboarding-content').attributes('data-direction')).toBe('forward')
    // An adopted folder already has its own work: no first task here.
    expect(wrapper.find('#first-task').exists()).toBe(false)
    await wrapper.get('footer button.back').trigger('click')
    expect(wrapper.get('.onboarding-content').attributes('data-direction')).toBe('back')
    expect(wrapper.get('.setup-step-leave-active').attributes('inert')).toBeDefined()
    expect(wrapper.findAll('.onboarding-stage:not([inert])')).toHaveLength(1)
    expect(wrapper.get('.onboarding-steps').element).toBe(track)
    expect(wrapper.get('h1').text()).toBe('Access')
  })
})
