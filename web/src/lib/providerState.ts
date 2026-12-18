import type { ProviderState } from './types'

/** Whether the CLI itself is missing or lacks its adapter, so chats cannot run yet. */
export function isMissingInstall(state: ProviderState): boolean {
  return state === 'not_installed' || state === 'adapter_missing'
}

export interface ProviderStateView {
  /** Visible words for the state. Colour is never the only signal. */
  label: string
  /** `neutral` is a choice (not installed), not a fault: no red. */
  tone: 'ok' | 'error' | 'neutral'
}

/**
 * The card, rail and onboarding wording for one provider row, in plain words.
 * opencode works without an account, so a failed opencode CLI is "not ready"
 * rather than "not signed in".
 */
export function providerStateView(connKey: string, state: ProviderState): ProviderStateView {
  switch (state) {
    case 'disabled':
      return { label: 'Disabled', tone: 'neutral' }
    case 'ready':
      return { label: 'Ready', tone: 'ok' }
    case 'not_installed':
      return { label: 'Not installed', tone: 'neutral' }
    case 'adapter_missing':
      return { label: 'Installed, needs setup', tone: 'error' }
    default:
      // The model probe cannot distinguish a network failure from missing credentials.
      if (connKey === 'agy') return { label: 'Installed, not ready', tone: 'error' }
      // failed, and any row without a known state: installed but not usable,
      // in the error tone, so nothing reads as ready by accident.
      return { label: connKey === 'opencode' ? 'Installed, can\'t connect' : 'Installed, not signed in', tone: 'error' }
  }
}
