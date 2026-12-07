// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import ProviderUpdateButton from '../ProviderUpdateButton.vue'
import { useProjectStore } from '../../stores/projects'
import { api } from '../../lib/api'
import { useTerminalStore } from '../../stores/terminal'

const run = vi.hoisted(() => vi.fn())
vi.mock('../../composables/useRunInTerminal', () => ({ useRunInTerminal: () => ({ run }) }))
enableAutoUnmount(afterEach)

describe('the provider update click', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    run.mockReset()
  })
  afterEach(() => vi.restoreAllMocks())

  it.each([
    { state: 'current' },
    { state: 'unsupported' },
    { state: 'untested' },
    { state: 'below_tested', terminal_action: 'claude-login', command: 'claude auth login' },
    { state: 'below_tested', terminal_action: 'claude-update', command: 'claude\nupdate' },
  ])('never sends an inapplicable or unusable release check: %o', async release_check => {
    vi.spyOn(api, 'post').mockResolvedValue({ release_check })
    const button = mount(ProviderUpdateButton, { props: { provider: 'claude' } })
    await button.trigger('click')
    await flushPromises()
    expect(api.post).toHaveBeenCalledWith('/api/settings/providers/claude/verify')
    expect(run).not.toHaveBeenCalled()
  })

  it('does not displace a terminal already in view', async () => {
    useTerminalStore().visible = true
    vi.spyOn(api, 'post').mockResolvedValue({ release_check: {
      state: 'below_tested', terminal_action: 'claude-update', command: 'claude update',
    } })
    const button = mount(ProviderUpdateButton, { props: { provider: 'claude' } })
    await button.trigger('click')
    await flushPromises()
    expect(run).not.toHaveBeenCalled()
  })

  it('requires a workspace and a supported provider', async () => {
    const verify = vi.spyOn(api, 'post')
    const button = mount(ProviderUpdateButton, { props: { provider: 'codex' } })
    await button.trigger('click')
    useProjectStore().activeWorkspace = ''
    await button.setProps({ provider: 'claude' })
    await button.trigger('click')
    await flushPromises()
    expect(verify).not.toHaveBeenCalled()
    expect(run).not.toHaveBeenCalled()
  })

  it('coalesces clicks and abandons verification when the workspace changes', async () => {
    let finish!: (value: unknown) => void
    const verify = vi.spyOn(api, 'post').mockImplementation(() => new Promise(resolve => { finish = resolve }))
    const button = mount(ProviderUpdateButton, { props: { provider: 'opencode' } })
    await button.trigger('click')
    await button.trigger('click')
    await flushPromises()
    expect(verify).toHaveBeenCalledTimes(1)
    useProjectStore().activeWorkspace = 'work'
    finish({ release_check: { state: 'below_tested', terminal_action: 'opencode-update', command: 'opencode upgrade 2.4.5' } })
    await flushPromises()
    expect(run).not.toHaveBeenCalled()
  })
})
