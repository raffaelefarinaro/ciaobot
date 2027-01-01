// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import { flushPromises, mount } from '@vue/test-utils'
import { api } from '../../lib/api'
import ProviderSignInHint from '../ProviderSignInHint.vue'

const runMock = vi.hoisted(() => vi.fn())
const loopback = vi.hoisted(() => ({ value: true }))
vi.mock('../../composables/useRunInTerminal', () => ({ useRunInTerminal: () => ({ run: runMock, busy: ref(false) }) }))
vi.mock('../../lib/loopback', () => ({ isLoopbackPage: () => loopback.value }))

async function open(wrapper: ReturnType<typeof mount>) {
  const details = wrapper.find('details').element as HTMLDetailsElement
  details.open = true
  await wrapper.find('details').trigger('toggle')
  await flushPromises()
}

describe('ProviderSignInHint', () => {
  beforeEach(() => { loopback.value = true })
  afterEach(() => {
    vi.restoreAllMocks()
    runMock.mockReset()
  })

  it('shows the engine-reported command for the chat provider, fetched on open', async () => {
    const get = vi.spyOn(api, 'get').mockResolvedValue({
      connections: {
        claude: { name: 'claude', label: 'Claude Code', ok: false, auth: 'missing', state: 'failed', command: "'/Applications/Ciaobot.app/claude' auth login" },
        opencode: { name: 'opencode', ok: true, auth: 'oauth', state: 'ready', command: 'opencode auth login' },
      },
    } as never)
    const wrapper = mount(ProviderSignInHint, { props: { provider: 'claude', actionLabel: 'Try now' } })
    expect(get).not.toHaveBeenCalled()

    await open(wrapper)
    expect(get).toHaveBeenCalledWith('/api/settings/providers')
    expect(wrapper.find('code').text()).toBe("'/Applications/Ciaobot.app/claude' auth login")
    expect(wrapper.text()).toContain('to Claude Code')
    expect(wrapper.text()).toContain('click Try now')

    await wrapper.find('.signin-hint-action').trigger('click')
    expect(wrapper.emitted('action')).toHaveLength(1)
  })

  it('copies the command', async () => {
    vi.spyOn(api, 'get').mockResolvedValue({
      connections: { claude: { name: 'claude', ok: false, auth: 'missing', state: 'failed', command: 'claude auth login' } },
    } as never)
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    const wrapper = mount(ProviderSignInHint, { props: { provider: 'claude', actionLabel: 'Retry' } })
    await open(wrapper)

    const copyBtn = wrapper.findAll('button').find(b => b.text() === 'Copy')!
    await copyBtn.trigger('click')
    await flushPromises()
    expect(writeText).toHaveBeenCalledWith('claude auth login')
    expect(copyBtn.text()).toBe('Copied')
  })

  it('points at Settings when the command cannot be looked up', async () => {
    vi.spyOn(api, 'get').mockRejectedValue(new Error('offline'))
    const wrapper = mount(ProviderSignInHint, { props: { provider: 'claude', actionLabel: 'Retry' } })
    await open(wrapper)
    expect(wrapper.find('[role="alert"]').text()).toContain('offline')
    expect(wrapper.find('[role="alert"]').text()).toContain('Settings → Providers')
    expect(wrapper.find('code').exists()).toBe(false)
  })

  it('runs the sign-in command in this chat\'s terminal', async () => {
    vi.spyOn(api, 'get').mockResolvedValue({
      connections: { claude: { name: 'claude', ok: false, auth: 'missing', state: 'failed', command: "'/Applications/Ciaobot.app/claude' auth login" } },
    } as never)
    runMock.mockResolvedValue('typed')
    const wrapper = mount(ProviderSignInHint, { props: { provider: 'claude', actionLabel: 'Try now', chatId: 'chat-1' } })
    await open(wrapper)
    expect(wrapper.find('li').text()).toContain('From any device')

    await wrapper.find('.signin-hint-run').trigger('click')
    await flushPromises()
    expect(runMock).toHaveBeenCalledWith("'/Applications/Ciaobot.app/claude' auth login", { chatId: 'chat-1', freshSession: true, paste: true, enter: false })
    expect(wrapper.find('[role="status"]').text()).toContain('press Enter')
  })

  it('copies when the terminal is not ready', async () => {
    vi.spyOn(api, 'get').mockResolvedValue({
      connections: { claude: { name: 'claude', ok: false, auth: 'missing', state: 'failed', command: 'claude auth login' } },
    } as never)
    runMock.mockResolvedValue('copied')
    const wrapper = mount(ProviderSignInHint, { props: { provider: 'claude', actionLabel: 'Retry', chatId: 'chat-1' } })
    await open(wrapper)

    await wrapper.find('.signin-hint-run').trigger('click')
    await flushPromises()
    expect(wrapper.find('[role="status"]').text()).toContain('was copied')
  })

  it('offers no terminal run without a chat', async () => {
    vi.spyOn(api, 'get').mockResolvedValue({
      connections: { claude: { name: 'claude', ok: false, auth: 'missing', state: 'failed', command: 'claude auth login' } },
    } as never)
    const wrapper = mount(ProviderSignInHint, { props: { provider: 'claude', actionLabel: 'Retry' } })
    await open(wrapper)
    expect(wrapper.find('.signin-hint-run').exists()).toBe(false)
    expect(wrapper.find('li').text()).toContain('Terminal on a Mac')
  })

  it('uses Codex device authentication on a remote browser and auto-verifies sign-in', async () => {
    vi.useFakeTimers()
    loopback.value = false
    vi.spyOn(api, 'get').mockResolvedValue({
      connections: { codex: {
        name: 'codex', label: 'Codex', ok: false, auth: 'logged_out', state: 'failed',
        command: 'codex login', device_auth_command: '/opt/codex login --device-auth',
      } },
    } as never)
    const verify = vi.spyOn(api, 'post').mockResolvedValue({
      name: 'codex', label: 'Codex', ok: true, auth: 'signed_in', state: 'ready',
      command: 'codex login',
    } as never)
    runMock.mockResolvedValue('typed')
    const wrapper = mount(ProviderSignInHint, { props: { provider: 'codex', actionLabel: 'Retry', chatId: 'chat-1' } })
    await open(wrapper)
    expect(wrapper.find('code').text()).toBe('/opt/codex login --device-auth')
    expect(wrapper.text()).toContain('device authorization')

    await wrapper.find('.signin-hint-run').trigger('click')
    await flushPromises()
    expect(runMock).toHaveBeenCalledWith('/opt/codex login --device-auth', { chatId: 'chat-1', freshSession: true, paste: true, enter: false })
    expect(wrapper.find('[role="status"]').text()).toContain('press Enter')

    await vi.advanceTimersByTimeAsync(2500)
    await flushPromises()
    expect(verify).toHaveBeenCalledWith('/api/settings/providers/codex/sign-in-status')
    expect(wrapper.find('[role="status"]').text()).toContain('Signed in to Codex')
    wrapper.unmount()
    vi.useRealTimers()
  })
})
