import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope } from 'vue'

const run = vi.hoisted(() => vi.fn())
vi.mock('../useRunInTerminal', () => ({ useRunInTerminal: () => ({ run }) }))
vi.mock('../../lib/api', () => ({ api: { post: vi.fn(), get: vi.fn() } }))

import { api } from '../../lib/api'
import { isProviderConnected, safeShellCommand, useProviderSignIn } from '../useProviderSignIn'

const post = vi.mocked(api.post)

function connectResponse(value: unknown) {
  return post.mockResolvedValueOnce(value as never)
}

function apiFailure(payload: Record<string, unknown>, message = 'failed') {
  return Object.assign(new Error(message), { payload })
}

describe('useProviderSignIn', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    run.mockReset()
    post.mockReset()
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('opens the native terminal on the host and detects sign-in automatically', async () => {
    connectResponse({ ok: true, launched: 'Terminal', command: 'codex login' })
    post.mockImplementation(async (path: string) => {
      if (path.endsWith('/sign-in-status')) return { ok: true, state: 'ready', label: 'Codex' } as never
      throw new Error(`unexpected ${path}`)
    })
    const verified = vi.fn()
    const signIn = useProviderSignIn({
      provider: () => 'codex',
      workspace: () => 'work',
      pollIntervalMs: 100,
      onVerified: verified,
    })
    await signIn.start()
    expect(run).not.toHaveBeenCalled()
    expect(signIn.phase.value).toBe('waiting')
    expect(signIn.message.value).toContain('terminal that opened')
    expect(post).toHaveBeenCalledWith('/api/settings/providers/codex/connect', {})

    await vi.advanceTimersByTimeAsync(100)
    expect(signIn.phase.value).toBe('connected')
    expect(signIn.message.value).toBe('Signed in to Codex.')
    expect(verified).toHaveBeenCalledWith(expect.objectContaining({ ok: true }))
    expect(signIn.polling.value).toBe(false)
  })

  it('runs remote Codex device authentication in the workspace terminal and verifies it', async () => {
    post.mockResolvedValueOnce({
      ok: true, launched: 'browser_terminal', mode: 'device_auth', device_auth: true,
      command: '/opt/tools/codex login --device-auth', fallback_command: 'codex login',
    } as never).mockResolvedValueOnce({ ok: false, state: 'failed', auth: 'logged_out' } as never)
      .mockResolvedValueOnce({ ok: true, state: 'ready', label: 'Codex' } as never)
    run.mockResolvedValueOnce('typed')
    const signIn = useProviderSignIn({
      provider: () => 'codex',
      workspace: () => 'work',
      pollIntervalMs: 100,
    })
    await signIn.start()
    expect(run).toHaveBeenCalledWith('/opt/tools/codex login --device-auth', {
      workspace: 'work', isCurrent: expect.any(Function), copyFallback: true,
    })
    expect(signIn.deviceAuth.value).toBe(true)
    expect(signIn.phase.value).toBe('waiting')
    expect(signIn.message.value).toContain('Follow the link')
    expect(signIn.command.value).toBe('/opt/tools/codex login --device-auth')
    expect(api.post).toHaveBeenLastCalledWith('/api/settings/providers/codex/connect', {})

    await vi.advanceTimersByTimeAsync(100)
    expect(signIn.phase.value).toBe('waiting')
    await vi.advanceTimersByTimeAsync(100)
    expect(signIn.phase.value).toBe('connected')
    expect(post).toHaveBeenCalledWith('/api/settings/providers/codex/sign-in-status')
  })

  it('keeps the terminal fallback when a remote provider has no device authentication', async () => {
    post.mockRejectedValueOnce(apiFailure({
      reason: 'not_on_host', command: 'claude auth login', error: 'Use the terminal',
    }))
    run.mockResolvedValueOnce('typed')
    const signIn = useProviderSignIn({
      provider: () => 'claude',
      chatId: () => 'chat-1',
      pollIntervalMs: 100,
    })
    await signIn.start()
    expect(run).toHaveBeenCalledWith('claude auth login', {
      chatId: 'chat-1', isCurrent: expect.any(Function), copyFallback: true,
    })
    expect(signIn.deviceAuth.value).toBe(false)
    expect(signIn.phase.value).toBe('waiting')
  })

  it('uses the browser terminal fallback when native launch is headless', async () => {
    post.mockRejectedValueOnce(apiFailure({
      reason: 'unavailable_headless',
      command: 'codex login --device-auth',
      device_auth: true,
      mode: 'device_auth',
      error: 'headless',
    }))
    run.mockResolvedValueOnce('typed')
    const signIn = useProviderSignIn({ provider: () => 'codex', workspace: () => 'work' })
    await signIn.start()
    expect(signIn.deviceAuth.value).toBe(true)
    expect(run).toHaveBeenCalledWith('codex login --device-auth', expect.objectContaining({ workspace: 'work' }))
  })

  it('copies the fallback command when the terminal is not ready', async () => {
    post.mockRejectedValueOnce(apiFailure({
      reason: 'not_on_host', command: 'claude auth login', error: 'Use the terminal',
    }))
    run.mockResolvedValueOnce('copied')
    const signIn = useProviderSignIn({ provider: () => 'claude', workspace: () => 'work' })
    await signIn.start()
    expect(signIn.phase.value).toBe('waiting')
    expect(signIn.message.value).toContain('was copied')
  })

  it('reports a missing CLI and never runs a command', async () => {
    post.mockRejectedValueOnce(apiFailure({
      reason: 'not_installed', error: 'codex was not found on PATH.',
    }))
    const signIn = useProviderSignIn({ provider: () => 'codex', workspace: () => 'work' })
    await signIn.start()
    expect(signIn.phase.value).toBe('failed')
    expect(signIn.error.value).toContain('codex was not found')
    expect(run).not.toHaveBeenCalled()
  })

  it('refuses control bytes in an engine command and requires a target', async () => {
    connectResponse({ ok: true, launched: 'browser_terminal', device_auth: true, command: 'codex login\nrm -rf ~' })
    const signIn = useProviderSignIn({ provider: () => 'codex', workspace: () => 'work' })
    await signIn.start()
    expect(signIn.phase.value).toBe('failed')
    expect(run).not.toHaveBeenCalled()

    const noTarget = useProviderSignIn({ provider: () => 'codex' })
    await noTarget.start()
    expect(noTarget.phase.value).toBe('failed')
    expect(noTarget.error.value).toContain('Select a workspace')
  })

  it('stops polling after the deadline and when disposed', async () => {
    post.mockResolvedValue({ ok: false, state: 'failed' } as never)
    const signIn = useProviderSignIn({
      provider: () => 'codex',
      workspace: () => 'work',
      pollIntervalMs: 100,
      pollTimeoutMs: 250,
    })
    post.mockResolvedValueOnce({ ok: true, launched: 'Terminal', command: 'codex login' } as never)
    await signIn.start()
    await vi.advanceTimersByTimeAsync(400)
    expect(signIn.phase.value).toBe('waiting')
    expect(signIn.polling.value).toBe(false)
    expect(signIn.message.value).toContain('Still waiting')

    const scope = effectScope()
    const scoped = scope.run(() => useProviderSignIn({
      provider: () => 'codex', workspace: () => 'work', pollIntervalMs: 100,
    }))!
    post.mockResolvedValueOnce({ ok: true, launched: 'Terminal', command: 'codex login' } as never)
    await scoped.start()
    const calls = post.mock.calls.length
    scope.stop()
    await vi.advanceTimersByTimeAsync(1000)
    expect(post.mock.calls.length).toBe(calls)
    expect(scoped.polling.value).toBe(false)
  })

  it('checks status manually and rejects unsafe shell commands', async () => {
    post.mockResolvedValue({ ok: true, state: 'ready', label: 'Codex' } as never)
    const signIn = useProviderSignIn({ provider: () => 'codex', workspace: () => 'work' })
    await signIn.checkNow()
    expect(signIn.phase.value).toBe('connected')
    expect(signIn.message.value).toBe('Signed in to Codex.')
    expect(safeShellCommand('ok command')).toBe('ok command')
    expect(safeShellCommand('bad\x1b[31m')).toBe('')
    expect(safeShellCommand('bad\x7f')).toBe('')
    expect(safeShellCommand('')).toBe('')
    expect(isProviderConnected({ ok: true, state: 'disabled' } as never)).toBe(false)
    expect(isProviderConnected({ ok: true, state: 'ready', auth: 'free' } as never)).toBe(false)
    expect(isProviderConnected({ ok: true, state: 'ready', auth: 'unknown' } as never)).toBe(false)
  })
})
