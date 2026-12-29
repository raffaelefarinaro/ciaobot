import { nextTick, type ObjectDirective } from 'vue'

function motionAllowed(el: HTMLElement) {
  return typeof el.animate === 'function' && !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
}

function move(row: HTMLElement, dy: number, lead: boolean, fresh: boolean) {
  row.animate([
    { transform: `translateY(${dy}px)`, opacity: fresh ? 0 : 1 },
    { transform: 'none', opacity: 1 },
  ], { id: 'chat-rise', duration: lead ? 320 : 260, easing: 'cubic-bezier(.22,1,.36,1)' })
  if (lead) {
    const fill = 'color-mix(in srgb, var(--accent) 13%, var(--bg))'
    row.animate({
      backgroundColor: [fill, fill, 'transparent'],
      position: ['relative', 'relative'], zIndex: [1, 1],
    }, { id: 'chat-rise', duration: 650 })
  }
}

export function enterChat(row?: HTMLElement) {
  if (row && motionAllowed(row)) move(row, 10, true, true)
}

// Measure only on a promotion. A disappearing first row (archive, filter or
// tier change) must not make the next chat look like it just received activity.
export const vChatRise: ObjectDirective<HTMLElement, { chat_id: string }[] | false> = {
  beforeUpdate(list, { value, oldValue }) {
    const first = value && value[0]?.chat_id
    const previous = oldValue && oldValue[0]?.chat_id
    if (!first || !previous || first === previous || !value ||
        !value.some(c => c.chat_id === previous)) return

    // Moving an existing DOM node can blur it. A row displaced beyond the
    // visible three hands focus to the disclosure instead.
    const focus = document.activeElement
    if (focus instanceof HTMLElement && list.contains(focus)) {
      void nextTick(() => {
        if (document.activeElement === document.body && list.isConnected) {
          const target = focus.isConnected ? focus : list.querySelector<HTMLElement>('.recent-toggle')
          target?.focus({ preventScroll: true })
        }
      })
    }
    if (!motionAllowed(list)) return

    const rows = () => list.querySelectorAll<HTMLElement>(':scope > [data-chat-id]:not([inert])')
    const top = (row: HTMLElement) => row.getBoundingClientRect().top - list.getBoundingClientRect().top
    const before = new Map<HTMLElement, number>()
    rows().forEach(row => before.set(row, top(row)))
    void nextTick(() => {
      const current = rows()
      if (current[0]?.dataset.chatId !== first || !list.offsetWidth) return
      // Read the interrupted positions above, then measure the final layout
      // without transforms. Leave any unrelated archive animation alone.
      current.forEach(row => row.getAnimations().forEach(a => {
        if (a.id === 'chat-rise') a.cancel()
      }))
      const offsets = Array.from(current, row => before.has(row) ? before.get(row)! - top(row) : 10)
      current.forEach((row, index) => {
        const dy = offsets[index]
        if (dy) move(row, dy, !index, !before.has(row))
      })
    })
  },
}
