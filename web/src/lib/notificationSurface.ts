export interface ForegroundNotice {
  event_id?: unknown
  kind?: unknown
  chat_id?: unknown
  title?: unknown
  body?: unknown
}

function onScreen(element: Element): boolean {
  const rect = element.getBoundingClientRect()
  const left = Math.max(0, rect.left), right = Math.min(innerWidth, rect.right)
  const top = Math.max(0, rect.top), bottom = Math.min(innerHeight, rect.bottom)
  return left < right && top < bottom && element.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2))
}

/** Only rendered content can attest to a notification. In particular, the
 * store can contain chats and pending toasts from a different workspace. */
export function notificationOnScreen(notice: ForegroundNotice): boolean {
  if (!notice || !notice.event_id || !notice.chat_id || document.visibilityState !== 'visible' || !document.hasFocus()) return false
  return Array.from(document.querySelectorAll<HTMLElement>('.toast-stack > .toast')).some(toast =>
    toast.dataset.notificationEventId === notice.event_id && toast.dataset.notificationKind === notice.kind &&
    toast.dataset.chatId === notice.chat_id && onScreen(toast))
}
