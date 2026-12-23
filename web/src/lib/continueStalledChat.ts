import { t } from '../i18n'
import type { useProjectStore } from '../stores/projects'
import { api } from './api'
import { errorMessage } from './errorMessage'

/**
 * End a silent turn, then ask the agent to pick the work up. The prompt goes out
 * only after the engine confirms the stop, so it can never queue behind the dead turn,
 * and over HTTP, so it works for chats that are not open. False when the stop failed.
 * Kept out of the store so it loads with the cards that use it.
 */
export async function continueStalledChat(store: ReturnType<typeof useProjectStore>, chatId: string): Promise<boolean> {
  try {
    const { stopped } = await api.post<{ stopped: boolean }>(`/api/chats/${chatId}/stop`, {})
    if (!stopped) throw new Error(t('The chat is still running. Try again in a moment.'))
    delete store.stalledTurns[chatId]
    await api.post(`/api/chats/${chatId}/prompt`, {
      prompt: t('This turn stopped responding, so I stopped it. Check what your last steps completed, do not repeat finished ones, then continue.'),
    })
    return true
  } catch (e) {
    store.pushErrorToast(t('Could not restart this chat'), errorMessage(e))
    return false
  }
}
