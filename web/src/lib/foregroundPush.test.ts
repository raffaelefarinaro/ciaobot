import { describe, expect, it } from 'vitest'
import { foregroundPushDecision } from './foregroundPush'

const front = { visible: true, focused: true, viewed: false, matchingToast: false }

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
    expect(foregroundPushDecision({ ...front, matchingToast: true })).toBe('covered')
  })

  it('toasts when nothing on screen announced the event', () => {
    expect(foregroundPushDecision(front)).toBe('toast')
  })
})
