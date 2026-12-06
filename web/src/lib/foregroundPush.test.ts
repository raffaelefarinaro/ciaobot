import { describe, expect, it } from 'vitest'
import { FOREGROUND_TOAST_WINDOW_MS, foregroundPushDecision } from './foregroundPush'

const front = { visible: true, focused: true, viewed: false, lastToastAt: 0, now: 1_000_000 }

describe('foregroundPushDecision', () => {
  it('declines unless the page is both visible and focused', () => {
    expect(foregroundPushDecision({ ...front, visible: false })).toBe('decline')
    expect(foregroundPushDecision({ ...front, focused: false })).toBe('decline')
    // Even for the chat on screen: a window behind another app shows nothing.
    expect(foregroundPushDecision({ ...front, focused: false, viewed: true })).toBe('decline')
  })

  it('needs no toast for the chat on screen', () => {
    expect(foregroundPushDecision({ ...front, viewed: true })).toBe('covered')
  })

  it('does not toast twice for one event', () => {
    expect(foregroundPushDecision({ ...front, lastToastAt: front.now - 30_000 })).toBe('covered')
  })

  it('toasts when nothing on screen announced the event', () => {
    expect(foregroundPushDecision(front)).toBe('toast')
    expect(foregroundPushDecision({ ...front, lastToastAt: front.now - FOREGROUND_TOAST_WINDOW_MS })).toBe('toast')
  })
})
