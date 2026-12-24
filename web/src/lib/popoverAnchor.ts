/**
 * Viewport clamping for `position: fixed` popovers.
 *
 * Anything a fixed popover pushes past the viewport edge is unreachable — the
 * page cannot be scrolled to it. Every popover anchored to a selection or an
 * element clamps through here so the fix lives in one place.
 *
 * The bound is the *visual* viewport, not `window.innerHeight`: when the
 * on-screen keyboard is up, the visible area is shorter, and clamping against
 * the full window height puts the popover behind the keyboard. Callers that can
 * still be on screen when the keyboard opens should pass a reactive height (see
 * `composables/useViewportHeight.ts`) so they re-clamp instead of measuring the
 * viewport once at open time.
 */

import { viewportHeight, viewportWidth } from './viewport'

const ANCHOR_PAD = 8

/** Clamp a top offset so a `reserve`-tall popover stays fully on screen. */
export function clampAnchorTop(
  top: number,
  reserve: number,
  availableH: number = viewportHeight(),
  pad = ANCHOR_PAD,
): number {
  return Math.min(Math.max(pad, top), Math.max(pad, availableH - reserve))
}

/** Clamp a left offset so a `width`-wide popover stays fully on screen. */
export function clampAnchorLeft(
  left: number,
  width: number,
  availableW: number = viewportWidth(),
  pad = ANCHOR_PAD,
): number {
  return Math.min(Math.max(pad, left), Math.max(pad, availableW - width - pad))
}

/** A box in viewport coordinates. */
type Box = { top: number; bottom: number; left: number; right: number }

const DOCK_H = 44
const DOCK_GAP = 12
/** Room under a selection for its drag handle and the system's Copy menu. */
const SYSTEM_MENU_REACH = 88

/**
 * Where the floating Comment button goes on a touch screen, or undefined with a
 * mouse. The system draws its own Copy menu right above or below a touch
 * selection and nothing tells the page which, so the button keeps away from
 * both: centred at the bottom of the reading `area`, or at its top when the
 * selection ends too close to the bottom.
 */
export function commentTriggerDock(end: Box, area: Box): { top: number; left: number } | undefined {
  if (!window.matchMedia?.('(pointer: coarse)').matches) return undefined
  const bottom = Math.min(area.bottom, viewportHeight()) - DOCK_GAP - DOCK_H
  const clear = end.bottom + SYSTEM_MENU_REACH <= bottom
  return { top: clear ? bottom : Math.max(0, area.top) + DOCK_GAP, left: (area.left + area.right) / 2 }
}

/** Inline position of the Comment button: its dock on touch, else beside the selection. */
export function commentTriggerStyle(
  anchor: { top: number; left: number; dock?: { top: number; left: number } },
): Record<string, string> {
  const at = anchor.dock ?? anchor
  return { top: `${at.top}px`, left: `${at.left}px`, ...(anchor.dock && { transform: 'translateX(-50%)' }) }
}
