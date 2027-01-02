import type { Directive } from 'vue'
import { prefersReducedMotion } from './motion'

const easing = 'cubic-bezier(0.2, 0.8, 0.2, 1)'

// Measure once, leaving the contents at their natural size. Vue keeps the
// outgoing subtree intact until done; it must no longer accept focus or taps.
function fold(element: Element, done: () => void, closing: boolean) {
  const el = element as HTMLElement
  if (closing) el.inert = true
  if (!el.animate || prefersReducedMotion()) return done()
  const height = el.offsetHeight
  if (!height) return done()
  const style = getComputedStyle(el)
  const animation = el.animate([
    { height: '0px', minHeight: '0px', paddingBlock: '0px', marginBlock: '0px', opacity: 0, overflow: 'hidden' },
    { height: `${height}px`, minHeight: '0px', paddingBlock: style.paddingBlock, marginBlock: style.marginBlock, opacity: 1, overflow: 'hidden' },
  ], { easing, duration: closing ? 145 : 190, direction: closing ? 'reverse' : 'normal' })
  running.set(el, animation)
  void animation.finished.then(done, done)
}

const running = new WeakMap<Element, Animation>()
export const disclosure = {
  css: false,
  onEnter: (el: Element, done: () => void) => fold(el, done, false),
  onEnterCancelled: (el: Element) => running.get(el)?.cancel(),
  onLeave: (el: Element, done: () => void) => fold(el, done, true),
}

// Compare the rendered value, including caps like "99+". Mounting a rail
// or switching workspaces establishes a baseline, never a new notification.
export const vAttention: Directive<HTMLElement, [string, string | number | undefined]> = {
  updated(el, { value: [scope, count], oldValue }) {
    if (!count || !oldValue || oldValue[0] !== scope || oldValue[1] === count || prefersReducedMotion()) return
    const badge = el.querySelector<HTMLElement>('.notif-bell-count, .nav-item-alert')
    if (badge) {
      badge.animate?.([{ opacity: 0.45, scale: '0.82' }, { opacity: 1, scale: '1' }], { duration: 150, easing })
    } else if (el.hasAttribute('data-count')) {
      // The numeral is generated content. Never scale its parent link.
      el.classList.toggle('count-phase')
      el.classList.add('count-changed')
    }
  },
}
