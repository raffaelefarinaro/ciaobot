// @vitest-environment jsdom
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, expect, it, vi } from 'vitest'
import { api } from '../../lib/api'
import ChatProviderLogin from '../ChatProviderLogin.vue'

const run = vi.hoisted(() => vi.fn())
vi.mock('../../composables/useRunInTerminal', () => ({ useRunInTerminal: () => ({ run }) }))
vi.mock('../../lib/loopback', () => ({ isLoopbackPage: () => false }))

afterEach(() => {
  vi.restoreAllMocks()
  run.mockReset()
})

it.each([
  ['opencode', 'openai/gpt; echo bad', 'opencode auth login', 'opencode auth login openai'],
  ['opencode', 'openai\nwhoami/model', 'opencode auth login', 'opencode auth login'],
  ['opencode', 'https://example.test', 'opencode auth login', 'opencode auth login'],
  ['claude', 'sonnet', "'/opt/My App/claude' auth login", "'/opt/My App/claude' auth login"],
  ['codex', 'gpt', 'codex login', 'codex login --device-auth'],
  ['agy', 'gemini', 'agy acp --login', 'agy acp --login'],
])('only prefills the %s login on request for %s', async (provider, model, command, expected) => {
  const get = vi.spyOn(api, 'get').mockResolvedValue({ connections: {
    [provider]: { command, device_auth_command: provider === 'codex' ? 'codex login --device-auth' : undefined },
  } })
  run.mockResolvedValue('typed')
  const view = mount(ChatProviderLogin, { props: { chatId: 'one', provider, model } })
  expect(get).not.toHaveBeenCalled()
  expect(run).not.toHaveBeenCalled()
  await view.get('button').trigger('click')
  await flushPromises()
  expect(run).toHaveBeenCalledExactlyOnceWith(expected, {
    chatId: 'one', freshSession: true, paste: true, enter: false, isCurrent: expect.any(Function),
  })
  expect(view.text()).toContain('press Enter')
  view.unmount()
  expect(run.mock.calls[0][1].isCurrent()).toBe(false)
})

it('rejects terminal control bytes and lets the user try again', async () => {
  vi.spyOn(api, 'get').mockResolvedValue({ connections: { claude: { command: 'claude auth login\nwhoami' } } })
  const view = mount(ChatProviderLogin, { props: { chatId: 'one', provider: 'claude', model: 'sonnet' } })
  await view.get('button').trigger('click')
  await flushPromises()
  expect(run).not.toHaveBeenCalled()
  expect(view.get('[role=status]').text()).toContain('Could not find')
  expect(view.get('button').attributes('disabled')).toBeUndefined()
  view.unmount()
})
