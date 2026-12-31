// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { rememberMention, restoreMention } from './mentionReturn'

const original = history.state
afterEach(() => {
  history.replaceState(original, '')
  document.body.replaceChildren()
})

function fixture() {
  history.replaceState({ position: 7 }, '')
  const root = document.createElement('div')
  document.body.append(root)
  root.innerHTML = `<div class="message user" data-msg-id="msg-1">
    <a class="chat-link" href="/chat/chat-0123abcd">First</a>
    <a class="chat-link" href="/chat/chat-0123abcd"><span>Again</span></a></div>`
  rememberMention(root, 'source', root.querySelector('span'))
  return root
}

it('restores the exact occurrence on Back after a delayed transcript, only once', async () => {
  const root = fixture()
  const restored = vi.fn()
  const content = root.innerHTML
  root.replaceChildren()
  history.replaceState({ position: 8 }, '')
  expect(restoreMention(root, 'source', restored)).toBeUndefined()
  history.replaceState({ position: 7 }, '')
  restoreMention(root, 'source', restored)
  root.innerHTML = content
  await Promise.resolve()
  expect(document.activeElement?.textContent).toBe('Again')
  expect(restored).toHaveBeenCalledOnce()
  expect(restoreMention(root, 'source', restored)).toBeUndefined()
})

it('yields to the reader before an archived mention resolves', async () => {
  const root = fixture()
  const restored = vi.fn()
  const row = root.firstChild!
  root.replaceChildren()
  restoreMention(root, 'source', restored)
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab' }))
  root.append(row)
  await Promise.resolve()
  expect(restored).not.toHaveBeenCalled()
})
