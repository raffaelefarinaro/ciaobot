// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { flushPromises, mount } from '@vue/test-utils'
import NeedsYouCard from '../../NeedsYouCard.vue'
import { useProjectStore } from '../../../stores/projects'
import type { ChatAction } from '../../../lib/types'
import { isChatAction } from '../../../lib/chatActions'

const mocks = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), run: vi.fn() }))
vi.mock('../../../lib/api', () => ({ api: { get: mocks.get, post: mocks.post } }))
vi.mock('../../../composables/useRunInTerminal', () => ({
  useRunInTerminal: () => ({ run: mocks.run, busy: ref(false) }),
}))

function action(provider: string): ChatAction {
  return { id: 'action', kind: 'provider_settings', origin: 'agent', state: 'open',
    params: { destination: 'cli_mcp', provider, workspace: 'registered-workspace' }, error: '', created_at: 1 }
}

function card(provider: string) {
  const pinia = createPinia()
  setActivePinia(pinia)
  const item = action(provider)
  useProjectStore().chatActions.chat = [item]
  return mount(NeedsYouCard, { props: { chatId: 'chat', action: item }, global: { plugins: [pinia] } })
}

describe('provider handoff', () => {
  afterEach(() => vi.resetAllMocks())

  it.each([['claude', '/mcp'], ['codex', '/mcp'], ['opencode', '/mcps'], ['agy', '/mcp']])(
    'authorizes before running only the %s row in its registered workspace', async (provider, slash) => {
      const item = action(provider)
      expect(isChatAction(item)).toBe(true)
      mocks.get.mockImplementation((url: string) => Promise.resolve(url === '/api/host/terminal'
        ? { available: true, reason: '' }
        : { connections: { [provider]: { name: provider, label: provider, mcp_command: `${provider}-owned`, mcp_slash: slash },
          other: { mcp_command: 'wrong' } } }))
      mocks.post.mockResolvedValue({ action: item })
      mocks.run.mockResolvedValue('typed')
      const wrapper = card(provider)
      await flushPromises()
      await wrapper.get('.mcp-open button').trigger('click')
      await flushPromises()
      expect(mocks.post).toHaveBeenCalledWith('/api/chats/chat/actions/action/start', { step: 'authorize_launch' })
      expect(mocks.post.mock.invocationCallOrder[0]).toBeLessThan(mocks.run.mock.invocationCallOrder[0]!)
      expect(mocks.run).toHaveBeenCalledWith(`${provider}-owned`,
        expect.objectContaining({ workspace: 'registered-workspace', followUp: slash, isCurrent: expect.any(Function) }))
      wrapper.unmount()
    },
  )

  it('never launches after authorization is refused', async () => {
    mocks.get.mockImplementation((url: string) => Promise.resolve(url === '/api/host/terminal'
      ? { available: true, reason: '' }
      : { connections: { claude: { label: 'Claude', mcp_command: 'claude', mcp_slash: '/mcp' } } }))
    mocks.post.mockRejectedValue(new Error('denied'))
    const wrapper = card('claude')
    await flushPromises()
    await wrapper.get('.mcp-open button').trigger('click')
    await flushPromises()
    expect(mocks.run).not.toHaveBeenCalled()
    expect(wrapper.text()).toContain('could not be authorized')
    wrapper.unmount()
  })

  it('offers no launch when the calling provider row is missing', async () => {
    mocks.get.mockImplementation((url: string) => Promise.resolve(url === '/api/host/terminal'
      ? { available: true, reason: '' }
      : { connections: { codex: { label: 'Other', mcp_command: 'codex' } } }))
    const wrapper = card('claude')
    await flushPromises()
    expect(wrapper.find('.mcp-open button').exists()).toBe(false)
    expect(wrapper.text()).toContain('Provider MCP settings are unavailable')
    expect(mocks.post).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('does not authorize or launch a stale card', async () => {
    mocks.get.mockImplementation((url: string) => Promise.resolve(url === '/api/host/terminal'
      ? { available: true, reason: '' }
      : { connections: { claude: { label: 'Claude', mcp_command: 'claude' } } }))
    const wrapper = card('claude')
    await flushPromises()
    useProjectStore().chatActions.chat = []
    await wrapper.get('.mcp-open button').trigger('click')
    await flushPromises()
    expect(mocks.post).not.toHaveBeenCalled()
    expect(mocks.run).not.toHaveBeenCalled()
    wrapper.unmount()
  })
})
