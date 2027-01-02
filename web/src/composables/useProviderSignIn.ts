import { getCurrentScope, onScopeDispose, ref } from 'vue'
import { t } from '../i18n'
import { api } from '../lib/api'
import { apiErrorMessage, errorPayload } from '../lib/errorMessage'
import { invalidateProviderReads } from '../lib/providerOperations'
import { useRunInTerminal } from './useRunInTerminal'
import type { ProviderActionResult, ProviderConnection } from '../lib/types'

export type ProviderSignInPhase = 'idle' | 'starting' | 'waiting' | 'connected' | 'failed'

export interface ProviderSignInOptions {
  provider: () => string
  workspace?: () => string
  chatId?: () => string
  isCurrent?: () => boolean
  pollIntervalMs?: number
  pollTimeoutMs?: number
  copyFallback?: boolean
  onVerified?: (connection: ProviderConnection) => void
}

const DEFAULT_POLL_INTERVAL_MS = 2500
const DEFAULT_POLL_TIMEOUT_MS = 300_000

/**
 * A shell line is sent to a terminal as keystrokes. A control byte in a
 * path or argument would be interpreted by the terminal, even when quoted.
 */
export function safeShellCommand(command: unknown): string {
  if (typeof command !== 'string' || !command.trim()) return ''
  if (Array.from(command).some(code => code.charCodeAt(0) < 32 || code.charCodeAt(0) === 127)) return ''
  return command
}

export function isProviderConnected(row: ProviderConnection | null | undefined): boolean {
  return !!row && row.ok === true && row.state !== 'disabled' && row.auth !== 'free' && row.auth !== 'unknown'
}

/**
 * Provider sign-in from any browser:
 *
 * - host browsers keep the native terminal launched by the engine;
 * - remote browsers run the engine's server-built login command in the
 *   existing Ciaobot terminal (Codex uses its supported device-auth flag);
 * - every provider keeps the terminal/copy fallback when native launch is
 *   unavailable;
 * - the provider status is verified automatically until the CLI reports
 *   signed in, then provider reads are refreshed.
 *
 * The browser never builds a provider command or sees credentials; the
 * command is the engine's own response and control bytes are refused.
 */
export function useProviderSignIn(options: ProviderSignInOptions) {
  const phase = ref<ProviderSignInPhase>('idle')
  const message = ref('')
  const command = ref('')
  const deviceAuth = ref(false)
  const connection = ref<ProviderConnection | null>(null)
  const error = ref('')
  const polling = ref(false)

  const interval = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
  const timeout = options.pollTimeoutMs ?? DEFAULT_POLL_TIMEOUT_MS
  let generation = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let pollStartedAt = 0
  let disposed = false

  function clearTimer(): void {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
  }

  function current(gen: number): boolean {
    return !disposed && gen === generation && (options.isCurrent?.() ?? true)
  }

  function stop(): void {
    generation += 1
    clearTimer()
    polling.value = false
  }

  function reset(): void {
    stop()
    phase.value = 'idle'
    message.value = ''
    command.value = ''
    deviceAuth.value = false
    connection.value = null
    error.value = ''
  }

  function verified(row: ProviderConnection, gen: number): void {
    if (!current(gen)) return
    connection.value = row
    phase.value = 'connected'
    error.value = ''
    message.value = row.label
      ? t('Signed in to {provider}.').replace('{provider}', () => row.label || '')
      : t('Signed in.')
    clearTimer()
    polling.value = false
    invalidateProviderReads()
    options.onVerified?.(row)
  }

  async function verifyOnce(gen: number): Promise<ProviderConnection | null> {
    const provider = options.provider()
    if (!provider || !current(gen)) return null
    try {
      const row = await api.post<ProviderConnection>(`/api/settings/providers/${provider}/sign-in-status`)
      if (!current(gen) || provider !== options.provider()) return null
      connection.value = row
      if (isProviderConnected(row)) {
        verified(row, gen)
        return row
      }
      return row
    } catch {
      return null
    }
  }

  function schedulePoll(gen: number): void {
    if (!current(gen)) return
    clearTimer()
    if (Date.now() - pollStartedAt >= timeout) {
      polling.value = false
      if (phase.value === 'waiting') {
        message.value = t('Still waiting for sign-in. Check the terminal, then check status.')
      }
      return
    }
    timer = setTimeout(() => { void pollTick(gen) }, interval)
  }

  async function pollTick(gen: number): Promise<void> {
    if (!current(gen)) return
    const row = await verifyOnce(gen)
    if (!current(gen)) return
    if (row && isProviderConnected(row)) return
    schedulePoll(gen)
  }

  function startPolling(gen: number): void {
    clearTimer()
    polling.value = true
    pollStartedAt = Date.now()
    schedulePoll(gen)
  }

  async function start(): Promise<void> {
    if (phase.value === 'starting') return
    const provider = options.provider()
    if (!provider) return
    stop()
    const gen = generation
    phase.value = 'starting'
    message.value = ''
    error.value = ''
    connection.value = null
    const workspace = options.workspace?.() || ''
    const chatId = options.chatId?.() || ''
    if (!workspace && !chatId) {
      phase.value = 'failed'
      error.value = t('Select a workspace before starting sign-in.')
      return
    }
    try {
      let response: ProviderActionResult
      try {
        response = await api.post<ProviderActionResult>(`/api/settings/providers/${provider}/connect`, {})
        if (!current(gen)) return
      } catch (caught) {
        if (!current(gen)) return
        const payload = errorPayload(caught)
        const reason = typeof payload?.reason === 'string' ? payload.reason : ''
        const payloadCommand = safeShellCommand(payload?.command)
        if (reason === 'disabled') {
          phase.value = 'failed'
          error.value = typeof payload?.error === 'string' && payload.error
            ? payload.error
            : t('This provider is disabled.')
          return
        }
        if (reason === 'not_installed') {
          phase.value = 'failed'
          error.value = typeof payload?.error === 'string' && payload.error
            ? payload.error
            : t('This provider CLI is not installed on the computer running Ciaobot.')
          return
        }
        if (!payloadCommand) {
          phase.value = 'failed'
          error.value = apiErrorMessage(caught, t('Could not start sign-in.'))
          return
        }
        // not_on_host, unavailable_headless, no_terminal_found or launch_failed:
        // keep the terminal fallback with the engine's command.
        response = {
          ok: false,
          reason,
          command: payloadCommand,
          device_auth: payload?.device_auth === true || payload?.mode === 'device_auth',
        }
      }
      const cmd = safeShellCommand(response.command)
      if (!cmd) {
        if (response.ok && response.launched && response.launched !== 'browser_terminal') {
          command.value = ''
          deviceAuth.value = false
          phase.value = 'waiting'
          message.value = t('Finish signing in in the terminal that opened. This page checks automatically.')
          startPolling(gen)
          return
        }
        phase.value = 'failed'
        error.value = t('The engine did not return a runnable sign-in command.')
        return
      }
      command.value = cmd
      deviceAuth.value = response.device_auth === true || response.mode === 'device_auth'
      const launched = response.launched || ''
      if (response.ok && launched && launched !== 'browser_terminal' && !deviceAuth.value) {
        phase.value = 'waiting'
        message.value = t('Finish signing in in the terminal that opened. This page checks automatically.')
        startPolling(gen)
        return
      }
      const result = await useRunInTerminal().run(cmd, {
        ...(workspace ? { workspace } : { chatId }),
        isCurrent: () => current(gen),
        copyFallback: options.copyFallback !== false,
      })
      if (!current(gen)) return
      if (result === 'typed') {
        phase.value = 'waiting'
        message.value = deviceAuth.value
          ? t('Follow the link shown in the Ciaobot terminal and enter its code. Sign-in is checked automatically.')
          : t('Finish signing in in the Ciaobot terminal. Sign-in is checked automatically.')
        startPolling(gen)
        return
      }
      if (result === 'copied' || result === 'copied_multiline') {
        phase.value = 'waiting'
        message.value = t('The terminal was not ready, so the command was copied. Paste it into a terminal on the computer running Ciaobot; sign-in is checked automatically.')
        startPolling(gen)
        return
      }
      if (result === 'stale') return
      phase.value = 'failed'
      error.value = t('Could not start sign-in in the terminal. Copy the command and run it on the computer running Ciaobot.')
    } catch (caught) {
      if (!current(gen)) return
      phase.value = 'failed'
      error.value = apiErrorMessage(caught, t('Could not start sign-in.'))
    }
  }

  /** Re-check provider status now; while polling, the next check is rescheduled. */
  async function checkNow(): Promise<void> {
    if (phase.value === 'starting') return
    const gen = generation
    if (!current(gen)) return
    const row = await verifyOnce(gen)
    if (!current(gen) || (row && isProviderConnected(row))) return
    if (phase.value === 'idle') phase.value = 'waiting'
    message.value = t('Not signed in yet. Finish signing in in the terminal.')
    if (polling.value) schedulePoll(gen)
  }

  /** Start automatic status verification (for a sign-in already running elsewhere). */
  function watchStatus(): void {
    stop()
    const gen = generation
    if (phase.value !== 'connected') phase.value = 'waiting'
    startPolling(gen)
  }

  if (getCurrentScope()) {
    onScopeDispose(() => {
      disposed = true
      stop()
    })
  }

  return {
    phase,
    message,
    command,
    deviceAuth,
    connection,
    error,
    polling,
    start,
    checkNow,
    watchStatus,
    stop,
    reset,
  }
}
