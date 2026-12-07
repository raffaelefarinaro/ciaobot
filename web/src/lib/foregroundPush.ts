/**
 * What a page does when the service worker hands it a push instead of raising
 * a system notification (`push-foreground-typed`, see `public/sw.js`).
 *
 * The rule shared with the Mac and iOS apps: a device that is already showing
 * an event in-app must not also show a system notification for it. Only a
 * visible, focused page can show anything, so every other page declines and
 * the service worker falls back to the notification.
 */
export type ForegroundPushDecision =
  /** Not in front of the user: the service worker shows the notification. */
  | 'decline'
  /** Already on screen (the open chat, or a toast raised moments ago). */
  | 'covered'
  /** Nothing on screen yet for this event: raise a toast now. */
  | 'toast'

export interface ForegroundPushState {
  visible: boolean
  focused: boolean
  /** The push's chat is the one on screen. */
  viewed: boolean
  /** A matching toast is still in the stack; delivery also checks its DOM. */
  matchingToast: boolean
}

export function foregroundPushDecision(state: ForegroundPushState): ForegroundPushDecision {
  if (!state.visible || !state.focused) return 'decline'
  if (state.viewed) return 'covered'
  if (state.matchingToast) return 'covered'
  return 'toast'
}
