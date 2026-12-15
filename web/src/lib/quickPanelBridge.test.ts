// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  hasQuickPanel,
  isQuickEntryPage,
  postQuickClose,
  postQuickCreated,
  postQuickHello,
  postQuickNeedsSignIn,
  postQuickResize,
  postQuickSendFailed,
  postQuickSending,
} from './quickPanelBridge'

const g = globalThis as Record<string, unknown>

function install(impl?: (message: unknown) => void) {
  const postMessage = vi.fn(impl)
  g.webkit = { messageHandlers: { ciaobotQuickPanel: { postMessage } } }
  return postMessage
}

function postEverything() {
  postQuickHello('ready')
  postQuickResize(120.2)
  postQuickClose()
  postQuickSending()
  postQuickSendFailed()
  postQuickCreated('c-1')
  postQuickCreated('c-2', { voice: true })
  postQuickNeedsSignIn()
}

afterEach(() => {
  delete g.webkit
  history.replaceState(null, '', '/')
})

describe('quickPanelBridge', () => {
  it('reads as absent and posts nothing without the handler', () => {
    expect(hasQuickPanel()).toBe(false)
    expect(postEverything).not.toThrow()
  })

  it('posts the eight message shapes exactly', () => {
    const postMessage = install()
    expect(hasQuickPanel()).toBe(true)
    postEverything()
    expect(postMessage.mock.calls.map(call => call[0])).toEqual([
      { type: 'hello', v: 1, state: 'ready' },
      { type: 'resize', height: 121 },
      { type: 'close' },
      { type: 'sending' },
      { type: 'sendFailed' },
      { type: 'created', chatId: 'c-1' },
      { type: 'created', chatId: 'c-2', voice: true },
      { type: 'needsSignIn' },
    ])
  })

  it('ignores a non-finite or non-positive height', () => {
    const postMessage = install()
    for (const height of [Number.NaN, Number.POSITIVE_INFINITY, 0, -5]) postQuickResize(height)
    expect(postMessage).not.toHaveBeenCalled()
  })

  it('swallows a throwing handler', () => {
    const postMessage = install(() => { throw new Error('gone') })
    expect(postEverything).not.toThrow()
    expect(postMessage).toHaveBeenCalledTimes(8)
  })

  it('recognises only the exact quick path', () => {
    history.replaceState(null, '', '/quick')
    expect(isQuickEntryPage()).toBe(true)
    history.replaceState(null, '', '/quick/x')
    expect(isQuickEntryPage()).toBe(false)
    history.replaceState(null, '', '/')
    expect(isQuickEntryPage()).toBe(false)
  })
})
