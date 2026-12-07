interface Notice {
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
export function notificationOnScreen(notice: Notice): boolean {
  if (!notice || typeof notice.chat_id !== 'string' || !notice.chat_id ||
      typeof notice.body !== 'string' || !notice.body || document.visibilityState !== 'visible' || !document.hasFocus()) return false
  for (const toast of document.querySelectorAll<HTMLElement>('.toast-stack > .toast')) {
    if (toast.dataset.notificationKind && toast.dataset.notificationKind === notice.kind &&
        toast.dataset.chatId === notice.chat_id && toast.querySelector('.toast-title')?.textContent === notice.title &&
        toast.querySelector('.toast-body')?.textContent === notice.body && onScreen(toast)) return true
  }
  if (notice.kind !== 'result') return false
  for (const panel of document.querySelectorAll<HTMLElement>('.chat-panel')) {
    if (panel.dataset.chatId !== notice.chat_id) continue
    const replies = panel.querySelectorAll<HTMLElement>('.message.assistant > .message-content')
    const reply = replies[replies.length - 1]
    if (reply && onScreen(reply) && reply.innerText.replace(/\s+/g, ' ').trim() === notice.body) return true
  }
  return false
}
