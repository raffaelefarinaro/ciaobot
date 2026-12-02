// The task landing's temporary landmark focus is not a new user interaction.
// Scope the exemption to the synchronous focus event, not to later user focus.
let landingFocusTarget: HTMLElement | null = null

export function focusLandingLandmark(target: HTMLElement): void {
  landingFocusTarget = target
  try {
    target.focus({ preventScroll: true })
  } finally {
    landingFocusTarget = null
  }
}

export function isLandingLandmarkFocus(event: Event): boolean {
  return event.type === 'focusin' && landingFocusTarget !== null && event.target === landingFocusTarget
}
