import { ref } from 'vue'

/**
 * Start voice mode from a composer that has no chat yet (Home, /quick): the
 * composer creates the chat and arms it here; the chat's panel opens in voice
 * mode when it mounts, or at once when it is already showing. An arm that no
 * panel claims expires, so a chat opened much later never starts listening.
 */
/** The native voice bridge (Ciaobot for Mac and iPhone) that `useChatVoice` drives. */
export function hasNativeVoice(): boolean {
  return !!(window as Window & { webkit?: { messageHandlers?: { ciaoVoice?: unknown } } })
    .webkit?.messageHandlers?.ciaoVoice
}

const ARM_TTL_MS = 60_000
const armed = new Map<string, number>()
/** Bumped on every arm so a mounted chat panel re-checks. */
export const armedVoice = ref(0)

export function armVoiceMode(chatId: string, now = Date.now()): void {
  armed.set(chatId, now + ARM_TTL_MS)
  armedVoice.value++
}

/** Claim the arm for `chatId`, once. */
export function takeArmedVoice(chatId: string, now = Date.now()): boolean {
  const expires = armed.get(chatId)
  armed.delete(chatId)
  return expires !== undefined && now <= expires
}

/**
 * Dispatched on `window` by Ciaobot for Mac in its main window after opening
 * the chat that the New Chat panel (`/quick`) created with Start voice mode
 * (`created` with `voice: true`). Detail: `{ chatId }`.
 */
export const VOICE_START_EVENT = 'ciaobot-voice-start'

function onVoiceStart(event: Event): void {
  const chatId = (event as CustomEvent<{ chatId?: unknown } | null>).detail?.chatId
  if (typeof chatId === 'string' && chatId) armVoiceMode(chatId)
}

export function listenForVoiceHandoff(): () => void {
  window.addEventListener(VOICE_START_EVENT, onVoiceStart)
  return () => window.removeEventListener(VOICE_START_EVENT, onVoiceStart)
}
