// A Back navigation can remount the panel. Keep a small, in-memory bookmark
// per source history entry; a fresh visit to the same chat still opens at end.
interface Bookmark {
  queued: boolean
  chatId: string
  message: string
  href: string
  occurrence: number
  offset: number
}
const bookmarks = new Map<number, Bookmark>()
const selector = '.message.user a.chat-link[href], .queued-text a.chat-link[href]'

export function rememberMention(root: HTMLElement, chatId: string, target: EventTarget | null) {
  const position = history.state?.position
  const link = target instanceof Element ? target.closest<HTMLAnchorElement>(selector) : null
  const message = link?.closest<HTMLElement>('[data-msg-id],[data-queue-id]')
  const id = message?.dataset.queueId || message?.dataset.msgId
  if (!Number.isInteger(position) || !link || !message || !id || !root.contains(link)) return
  const peers = [...message.querySelectorAll<HTMLAnchorElement>(selector)].filter(a => a.href === link.href)
  bookmarks.set(position, {
    chatId, queued: !!message.dataset.queueId, message: id, href: link.href, occurrence: peers.indexOf(link),
    offset: link.getBoundingClientRect().top - (link.closest('.messages') || root).getBoundingClientRect().top,
  })
  if (bookmarks.size > 32) bookmarks.delete(bookmarks.keys().next().value!)
}

export function restoreMention(root: HTMLElement, chatId: string, restored: () => void, openQueue?: () => void) {
  const position = history.state?.position
  const mark = bookmarks.get(position)
  if (!mark || mark.chatId !== chatId) return
  bookmarks.delete(position)
  if (mark.queued) openQueue?.()
  // The transcript and an archived reference can finish loading separately.
  // Stop as soon as the reader interacts or the pane changes.
  const controller = new AbortController()
  const observer = new MutationObserver(attempt)
  const timeout = window.setTimeout(stop, 10000)
  function stop() {
    observer.disconnect()
    controller.abort()
    window.clearTimeout(timeout)
  }
  function attempt() {
    if (position !== history.state?.position) return stop()
    const link = [...root.querySelectorAll<HTMLAnchorElement>(selector)].filter(a =>
      a.href === mark!.href && (mark!.queued ? a.closest<HTMLElement>('[data-queue-id]')?.dataset.queueId
        : a.closest<HTMLElement>('[data-msg-id]')?.dataset.msgId) === mark!.message,
    )[mark!.occurrence]
    if (!link) return
    stop()
    const list = link.closest<HTMLElement>('.messages') || root
    if (!mark!.queued) list.scrollTop += link.getBoundingClientRect().top - list.getBoundingClientRect().top - mark!.offset
    link.focus({ preventScroll: true })
    if (mark!.queued) link.scrollIntoView({ block: 'nearest' })
    restored()
  }
  for (const type of ['pointerdown', 'wheel', 'keydown', 'touchstart']) {
    document.addEventListener(type, stop, { capture: true, passive: true, signal: controller.signal })
  }
  observer.observe(root, { childList: true, subtree: true })
  attempt()
  return stop
}
