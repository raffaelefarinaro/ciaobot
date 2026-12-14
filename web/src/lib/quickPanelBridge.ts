/**
 * Bridge from the quick entry page (`/quick`) to Ciaobot for Mac's New Chat
 * panel. The Mac app registers the `ciaobotQuickPanel` script message handler
 * only on its New Chat panel's web view, so the handler is absent in a
 * browser, an installed PWA, the Mac app's main window and an older Mac app.
 * This module is the only reader of that handler name; nothing else may touch
 * `webkit.messageHandlers` for it.
 *
 * Messages are one-way (`postMessage`, no reply). Every post is a no-op
 * without the handler and swallows a throwing `postMessage`.
 *
 * `hello` means "this page is alive": the page posts it with its current state
 * on mount and after every state change and settled check, in every state. The
 * Mac app treats the absence of any `hello` as an older server.
 *
 * This module imports nothing from the app: `lib/api.ts` imports it.
 */

export const QUICK_ENTRY_PATH = '/quick'
/** Dispatched on `window` by the Mac app each time it shows the panel. No data. */
export const QUICK_PANEL_SHOWN_EVENT = 'ciaobot-quick-show'
/** Dispatched on `window` by `lib/api.ts` on a 401 while on `/quick`. No data. */
export const QUICK_SIGN_IN_REQUIRED_EVENT = 'ciao:quick-sign-in-required'
/** CSS px the page requests while a picker, sheet or dialog is open. */
export const QUICK_PANEL_LAYER_HEIGHT = 460

export type QuickPageState = 'checking' | 'ready' | 'unreachable' | 'loadFailed' | 'signIn'

const HANDLER = 'ciaobotQuickPanel'

interface Handler {
  postMessage(message: unknown): void
}

function handler(): Handler | null {
  const webkit = (globalThis as { webkit?: { messageHandlers?: Record<string, Handler | undefined> } }).webkit
  return webkit?.messageHandlers?.[HANDLER] ?? null
}

function post(message: unknown): void {
  try {
    handler()?.postMessage(message)
  } catch {
    // The native side is gone or refused the message: the page carries on.
  }
}

export function isQuickEntryPage(): boolean {
  return window.location.pathname === QUICK_ENTRY_PATH
}

export function hasQuickPanel(): boolean {
  return handler() !== null
}

export function postQuickHello(state: QuickPageState): void {
  post({ type: 'hello', v: 1, state })
}

export function postQuickResize(height: number): void {
  if (!(Number.isFinite(height) && height > 0)) return
  post({ type: 'resize', height: Math.ceil(height) })
}

export function postQuickClose(): void {
  post({ type: 'close' })
}

export function postQuickSending(): void {
  post({ type: 'sending' })
}

export function postQuickSendFailed(): void {
  post({ type: 'sendFailed' })
}

/** `voice`: Start voice mode created the chat. The main window opens it and
 *  then dispatches `ciaobot-voice-start` (`lib/voiceHandoff.ts`) there. */
export function postQuickCreated(chatId: string, options: { voice?: boolean } = {}): void {
  post(options.voice ? { type: 'created', chatId, voice: true } : { type: 'created', chatId })
}

export function postQuickNeedsSignIn(): void {
  post({ type: 'needsSignIn' })
}
