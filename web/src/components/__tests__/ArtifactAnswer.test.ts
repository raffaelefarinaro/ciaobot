// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { nextTick, reactive } from 'vue'
import ArtifactAnswer from '../ArtifactAnswer.vue'
import { artifactAnswers } from '../../lib/artifactAnswer'
import type { ChatAction, InputRequest } from '../../lib/types'

const choices = [{ id: 'a', label: 'Alpha' }, { id: 'b', label: 'Beta' }]
const single = { id: 'pick', label: 'Pick one', kind: 'single', required: true, choices } as const
const input: InputRequest = { question: 'What next?', fields: [
  single,
  { id: 'note', label: 'Note', kind: 'text', required: true },
  { id: 'tags', label: 'Tags', kind: 'multi', required: false, min: 1, max: 2, choices },
] }
const answers = { pick: 'a', note: 'Hello', tags: ['b', 'a'] }
const message = { type: 'ciao:answer', actionId: 'id', revision: 'r1', answers }
const direct = { type: 'ciao:choices', actionId: 'id', revision: 'r1' }

vi.mock('../../stores/projects', () => ({ useProjectStore: () => store }))
const setup = () => reactive({
  activeChatId: 'chat', chatById: vi.fn(() => ({ local: true, archived: false })),
  chatActions: { chat: [{ id: 'id', kind: 'request_input', state: 'open', revision: 'r1', input } as ChatAction] },
  pendingChatModeWrites: { chat: false }, chatNeedsInput: vi.fn(() => false),
  isChatStreaming: vi.fn(() => false), answerChatAction: vi.fn(),
})
let store: ReturnType<typeof setup>
function render(quick = false) {
  store = setup()
  if (quick) store.chatActions.chat[0]!.input = { question: input.question, fields: [single] }
  const frame = document.body.appendChild(document.createElement('iframe'))
  const wrapper = mount(ArtifactAnswer, { props: { chatId: 'chat', frame } })
  afterEachCleanup = () => { wrapper.unmount(); frame.remove() }
  async function post(data: unknown, origin = 'null', source: Window | null = frame.contentWindow) {
    window.dispatchEvent(new MessageEvent('message', { data, origin, source }))
    await nextTick()
  }
  // jsdom cannot produce trusted clicks. Exercise the handler separately from
  // the DOM test that verifies dispatchEvent and .click() cannot submit.
  function trusted(choice?: string) {
    const vm = wrapper.vm as unknown as { send: (event: { isTrusted: boolean }, choice?: string) => Promise<void> }
    return vm.send({ isTrusted: true }, choice)
  }
  return { wrapper, post, trusted }
}
let afterEachCleanup: (() => void) | undefined
afterEach(() => { afterEachCleanup?.(); afterEachCleanup = undefined })

describe('artifact answers', () => {
  it('accepts only exact field ids, printable text, unique choices and valid counts', () => {
    for (const bad of [null, [], new Map(), {}]) expect(artifactAnswers(input, bad)).toBeNull()
    for (const bad of [{ extra: 'x' }, { note: '\u202e' }, { note: 'x'.repeat(2001) },
      { note: 1 }, { pick: 'Alpha' }, { tags: [] }, { tags: ['a', 'a'] }, { tags: ['unknown'] },
      { tags: new Array(2) }, { tags: [1] }]) {
      expect(artifactAnswers(input, { ...answers, ...bad })).toBeNull()
    }
    expect(artifactAnswers(input, { ...answers, note: ' 😀 ' })).toEqual({ ...answers, note: '😀', tags: ['a', 'b'] })
  })

  it('ignores wrong sources, origins, actions, stale revisions, permissions and invalid prefills', async () => {
    const { wrapper, post } = render()
    await post(message, 'https://example.org')
    await post(message, 'null', window)
    await post({ ...message, actionId: 'other' })
    await post({ ...message, revision: 'r2' })
    await post({ ...message, answers: { ...answers, pick: 'z' } })
    await post(direct)
    store.chatActions.chat[0]!.kind = 'permission_mode'
    await post(message)
    expect(wrapper.text()).toBe('')
    expect(store.answerChatAction).not.toHaveBeenCalled()
  })

  it('reviews host labels, preserves edits, blocks synthetic clicks and sends once', async () => {
    const { wrapper, post, trusted } = render()
    await post(message)
    expect(wrapper.text()).toContain('What next?')
    expect(wrapper.text()).toContain('Alpha')
    await wrapper.get('textarea').setValue('Edited')
    await post(message)
    await wrapper.get('.btn-primary').trigger('click')
    expect(store.answerChatAction).not.toHaveBeenCalled()
    await Promise.all([trusted(), trusted()])
    expect(store.answerChatAction).toHaveBeenCalledWith('chat', 'id', 'r1', { ...answers, tags: ['a', 'b'], note: 'Edited' })
    await post(message)
    expect(wrapper.text()).toBe('')
    expect(store.answerChatAction).toHaveBeenCalledTimes(1)
  })

  it('uses only host choices and gates on mode writes, streaming and live permissions', async () => {
    const { wrapper, post, trusted } = render(true)
    await post({ ...direct, choices: ['Forged'], answers: { pick: 'b' } })
    expect(wrapper.findAll('.btn-primary').map(b => b.text())).toEqual(['Send: Alpha', 'Send: Beta'])
    await wrapper.get('.btn-primary').trigger('click')
    await trusted('forged')
    store.pendingChatModeWrites.chat = true
    await trusted('a')
    store.pendingChatModeWrites.chat = false
    store.isChatStreaming = vi.fn(() => true)
    await trusted('a')
    expect(store.answerChatAction).not.toHaveBeenCalled()
    store.isChatStreaming = vi.fn(() => false)
    await trusted('a')
    expect(store.answerChatAction).toHaveBeenCalledWith('chat', 'id', 'r1', { pick: 'a' })
  })

  it('keeps user edits after a refused submission and waits for explicit retry', async () => {
    const { wrapper, post, trusted } = render()
    await post(message)
    await wrapper.get('textarea').setValue('My note')
    store.answerChatAction.mockRejectedValueOnce({ status: 409 })
    await trusted()
    expect(wrapper.get('[role=alert]').text()).toContain('request may have changed')
    expect(wrapper.get('textarea').element.value).toBe('My note')
    expect(store.answerChatAction).toHaveBeenCalledTimes(1)
    await trusted()
    expect(wrapper.emitted('progress')).toEqual([['review'], ['error'], ['accepted']])
  })

  it.each(['revision', 'chat', 'permission', 'frame'])('invalidates the review on %s change', async change => {
    const { wrapper, post, trusted } = render()
    await post(message)
    if (change === 'revision') store.chatActions.chat[0]!.revision = 'r2'
    if (change === 'chat') store.activeChatId = 'other'
    if (change === 'permission') store.chatNeedsInput = vi.fn(() => true)
    if (change === 'frame') await wrapper.setProps({ frame: undefined })
    await trusted()
    await flushPromises()
    expect(wrapper.text()).toBe('')
    expect(store.answerChatAction).not.toHaveBeenCalled()
  })
})
