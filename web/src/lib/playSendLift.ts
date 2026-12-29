import type { Lift } from './sendLift'

// The transcript clips at the composer. Fly a non-interactive copy across
// that boundary without moving Vue's nodes or changing the scroll height.
export function playSendLift({ x, y, draft, width, font, whiteSpace, fontSize, chips }: Lift, bubble: HTMLElement) {
  const duration = 230
  const easing = 'cubic-bezier(.2,.8,.2,1)'
  const panel = bubble.closest<HTMLElement>('.chat-panel')
  if (!panel) return
  const bounds = bubble.getBoundingClientRect()
  const viewport = bubble.closest('.messages')?.getBoundingClientRect()
  if (!viewport || !bounds.width || bounds.top < viewport.top || bounds.bottom > viewport.bottom + 1) return
  const host = panel.getBoundingClientRect()
  const content = bubble.querySelector<HTMLElement>('.message-content')
  if (!content) return
  const area = content.getBoundingClientRect()
  const copy = content.cloneNode(true) as HTMLElement
  copy.inert = true
  copy.setAttribute('aria-hidden', 'true')
  copy.classList.add('send-lift')
  Object.assign(copy.style, {
    position: 'absolute', pointerEvents: 'none', zIndex: '6',
    top: `${area.top - host.top}px`, left: `${area.left - host.left}px`,
    width: `${area.width}px`, font: getComputedStyle(content).font, display: 'flow-root',
  })
  const parts = Array.from(copy.querySelectorAll<HTMLElement>('.message-image-link, .message-file'))
  const text = copy.querySelector<HTMLElement>('.message-body')
  const flights = parts.map((el, i) => ({ el, from: chips[i], scale: 1 }))
  if (text && draft.trim()) {
    const scale = parseFloat(getComputedStyle(content).fontSize) / fontSize
    // Preserve whitespace and line breaks until the rendered Markdown takes over.
    text.textContent = draft
    Object.assign(text.style, { font, width: `${width}px`, whiteSpace, overflowWrap: 'break-word' })
    flights.push({ el: text, from: new DOMRect(x, y), scale })
  } else {
    text?.remove()
  }
  panel.append(copy)
  // A wide multiline draft can wrap into very different lines inside the
  // capped bubble. Prefer the settled message to text crossing the pane edge.
  if (text?.isConnected) {
    const range = document.createRange()
    range.selectNodeContents(text)
    const scale = parseFloat(getComputedStyle(content).fontSize) / fontSize
    if (range.getBoundingClientRect().width * scale > area.width + 2) {
      copy.remove()
      return
    }
  }
  // Read all final positions before transforming any part of the copy.
  const destinations = flights.map(({ el }) => el.getBoundingClientRect())
  flights.forEach(({ el, from, scale }, i) => {
    if (!from) return
    const to = destinations[i]
    el.style.transformOrigin = 'top left'
    el.animate([
      { transform: `translate(${from.left - to.left}px, ${from.top - to.top}px)` },
      { transform: `scale(${scale})` },
    ], { duration, easing })
  })
  const shell = bubble.animate([{ opacity: 0 }, { opacity: 0, offset: .28 }, { opacity: 1 }], duration)
  // Keep the timestamp and Copy control clear of the incoming text.
  const footer = bubble.parentElement?.querySelector('.message-actions')?.animate(
    [{ opacity: 0 }, { opacity: 0, offset: .6 }, { opacity: 1 }], duration,
  )
  const arrival = content.animate([{ opacity: 0 }, { opacity: 0, offset: .72 }, { opacity: 1 }], duration)
  const flight = copy.animate([{ opacity: 1 }, { opacity: 1, offset: .72 }, { opacity: 0 }], duration)
  // The live reply, keyboard or reader may move the target mid-flight.
  // Watch only while the copy is on screen; never pin the reader to it.
  const checkPosition = () => {
    const now = content.getBoundingClientRect()
    if (flight.playState === 'running' && content.isConnected
      && Math.abs(now.top - area.top) < 2 && Math.abs(now.left - area.left) < 2) {
      requestAnimationFrame(checkPosition)
      return
    }
    copy.remove()
    shell.cancel()
    footer?.cancel()
    arrival.cancel()
  }
  requestAnimationFrame(checkPosition)
  return true
}
