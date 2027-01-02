// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import { flushPromises, mount } from '@vue/test-utils'

const run = vi.hoisted(() => vi.fn())
const writeClipboard = vi.hoisted(() => vi.fn())
const openWorkspaceForSettings = vi.hoisted(() => vi.fn())
const projectState = vi.hoisted(() => ({ activeWorkspace: 'work' }))
const loopback = vi.hoisted(() => ({ value: true }))

vi.mock('../../composables/useRunInTerminal', () => ({
  useRunInTerminal: () => ({ run, busy: ref(false) }),
}))
vi.mock('../../lib/codeCopy', () => ({ writeClipboard }))
vi.mock('../../lib/loopback', () => ({ isLoopbackPage: () => loopback.value }))
vi.mock('../../stores/terminal', () => ({
  useTerminalStore: () => ({ openWorkspaceForSettings, visible: false }),
}))
vi.mock('../../stores/projects', () => ({
  useProjectStore: () => ({ get activeWorkspace() { return projectState.activeWorkspace } }),
}))
vi.mock('../../lib/api', () => ({ api: { get: vi.fn(), post: vi.fn() } }))

import { api } from '../../lib/api'
import { resetHostTerminalForTests } from '../../composables/useHostTerminal'
import ProviderSignInGuidance from '../settings/ProviderSignInGuidance.vue'
import ProviderInstallBlock from '../settings/ProviderInstallBlock.vue'
import type { ProviderConnection } from '../../lib/types'

const get = vi.mocked(api.get)
const post = vi.mocked(api.post)

function hostCaps(available: boolean, actions: string[] = []) {
  return available
    ? { available: true, platform: 'macos', reason: '', terminal: 'Terminal', actions }
    : { available: false, platform: 'linux', reason: 'unavailable_headless', terminal: '', actions: [] }
}

function row(overrides: Record<string, unknown> = {}): ProviderConnection {
  return {
    name: 'codex', label: 'Codex', ok: false, auth: 'logged_out', state: 'failed',
    command: 'codex login', terminal_action: 'codex-install',
    ...overrides,
  } as ProviderConnection
}

describe('remote provider lifecycle components', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.resetAllMocks()
    loopback.value = true
    projectState.activeWorkspace = 'work'
    resetHostTerminalForTests()
    get.mockImplementation(async (path: string) => {
      if (path === '/api/host/terminal') return hostCaps(false) as never
      throw new Error(`unexpected GET ${path}`)
    })
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('drives remote Codex device sign-in from Settings guidance and auto-verifies', async () => {
    post.mockResolvedValueOnce({
      ok: true, launched: 'browser_terminal', mode: 'device_auth', device_auth: true,
      command: '/opt/codex login --device-auth', fallback_command: 'codex login',
    } as never).mockResolvedValueOnce({ ok: true, state: 'ready', label: 'Codex' } as never)
    run.mockResolvedValueOnce('typed')
    const view = mount(ProviderSignInGuidance, {
      props: { workspace: 'work', context: 'Codex', command: 'codex login', provider: 'codex' },
    })
    expect(view.find('.signin-start').text()).toBe('Start sign-in')
    await view.find('.signin-start').trigger('click')
    await flushPromises()
    expect(run).toHaveBeenCalledWith('/opt/codex login --device-auth', {
      workspace: 'work', isCurrent: expect.any(Function), copyFallback: true,
    })
    expect(view.text()).toContain('Follow the link')
    expect(view.find('code').text()).toBe('/opt/codex login --device-auth')

    await vi.advanceTimersByTimeAsync(2500)
    await flushPromises()
    expect(post).toHaveBeenCalledWith('/api/settings/providers/codex/sign-in-status')
    expect(view.text()).toContain('Signed in to Codex.')
    expect(view.emitted('verified')).toHaveLength(1)
    expect(view.find('.signin-start').text()).toBe('Sign in again')
    view.unmount()
  })

  it('shows sign-in errors from the connect flow', async () => {
    post.mockRejectedValueOnce(Object.assign(new Error('codex was not found on PATH.'), {
      payload: { reason: 'not_installed', error: 'codex was not found on PATH.' },
    }))
    const view = mount(ProviderSignInGuidance, {
      props: { workspace: 'work', context: 'Codex', command: 'codex login', provider: 'codex' },
    })
    await view.find('.signin-start').trigger('click')
    await flushPromises()
    expect(view.get('[role="alert"]').text()).toContain('codex was not found')
    view.unmount()
  })

  it('keeps copy/open terminal guidance without a provider and never starts sign-in', async () => {
    const view = mount(ProviderSignInGuidance, {
      props: { workspace: 'work', context: 'Storybook', command: 'storybook login' },
    })
    expect(view.find('.signin-start').exists()).toBe(false)
    expect(view.findAll('button').map(button => button.text())).toEqual(['Copy', 'Open browser terminal'])
    expect(post).not.toHaveBeenCalled()
    view.unmount()
  })

  it('runs the exact install/repair command in the Ciaobot terminal when native terminal is unavailable', async () => {
    run.mockResolvedValueOnce('typed')
    const view = mount(ProviderInstallBlock, {
      props: { connKey: 'codex', conn: row({ state: 'not_installed', auth: 'not_installed', terminal_command: 'npm install -g full-repair' }) },
    })
    await flushPromises()
    const install = view.find('.provider-terminal-fallback')
    expect(install.text()).toBe('Install in Ciaobot terminal')
    await install.trigger('click')
    await flushPromises()
    expect(run).toHaveBeenCalledWith('npm install -g full-repair', { workspace: 'work', copyFallback: false })
    expect(view.text()).toContain('Running in the Ciaobot terminal')
    view.unmount()
  })

  it('labels adapter repair and unsupported-version update flows', async () => {
    run.mockResolvedValueOnce('typed').mockResolvedValueOnce('typed')
    const repair = mount(ProviderInstallBlock, {
      props: {
        connKey: 'codex',
        conn: row({ state: 'adapter_missing', auth: 'unknown', terminal_command: 'repair-adapter' }),
      },
    })
    await flushPromises()
    expect(repair.find('.provider-terminal-fallback').text()).toBe('Repair in Ciaobot terminal')
    await repair.find('.provider-terminal-fallback').trigger('click')
    await flushPromises()
    expect(run).toHaveBeenLastCalledWith('repair-adapter', { workspace: 'work', copyFallback: false })
    repair.unmount()

    const update = mount(ProviderInstallBlock, {
      props: {
        connKey: 'agy',
        conn: row({
          name: 'agy', label: 'agy', auth: 'unsupported_version', state: 'failed',
          command: 'agy update', terminal_action: undefined,
        }),
      },
    })
    await flushPromises()
    expect(update.find('.provider-terminal-fallback').text()).toBe('Update in Ciaobot terminal')
    await update.find('.provider-terminal-fallback').trigger('click')
    await flushPromises()
    expect(run).toHaveBeenLastCalledWith('agy update', { workspace: 'work', copyFallback: false })
    update.unmount()
  })

  it('prefers the native host terminal and hides the browser fallback when it is available', async () => {
    get.mockImplementation(async (path: string) => {
      if (path === '/api/host/terminal') return hostCaps(true, ['codex-install']) as never
      throw new Error(`unexpected GET ${path}`)
    })
    const view = mount(ProviderInstallBlock, {
      props: { connKey: 'codex', conn: row({ state: 'not_installed', auth: 'not_installed', terminal_command: 'repair-adapter' }) },
    })
    await flushPromises()
    expect(view.find('.provider-terminal-fallback').exists()).toBe(false)
    expect(view.text()).toContain('Install in Terminal')
    view.unmount()
  })

  it('requires a workspace and refuses control bytes before typing install commands', async () => {
    projectState.activeWorkspace = ''
    const noWorkspace = mount(ProviderInstallBlock, {
      props: { connKey: 'codex', conn: row({ state: 'not_installed', auth: 'not_installed', terminal_command: 'repair-adapter' }) },
    })
    await flushPromises()
    await noWorkspace.find('.provider-terminal-fallback').trigger('click')
    await flushPromises()
    expect(noWorkspace.get('[role="alert"]').text()).toContain('Select a workspace')
    expect(run).not.toHaveBeenCalled()
    noWorkspace.unmount()

    projectState.activeWorkspace = 'work'
    const unsafe = mount(ProviderInstallBlock, {
      props: { connKey: 'codex', conn: row({ state: 'not_installed', auth: 'not_installed', terminal_command: 'npm install\nrm -rf ~' }) },
    })
    await flushPromises()
    expect(unsafe.find('.provider-terminal-fallback').exists()).toBe(false)
    unsafe.unmount()
  })
})
