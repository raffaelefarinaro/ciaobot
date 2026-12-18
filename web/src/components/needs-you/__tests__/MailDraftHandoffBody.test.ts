// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { flushPromises, mount } from '@vue/test-utils'
import NeedsYouCard from '../../NeedsYouCard.vue'
import { useProjectStore } from '../../../stores/projects'
import type { ChatAction } from '../../../lib/types'

const mocks = vi.hoisted(() => ({ copy: vi.fn(), post: vi.fn() }))
vi.mock('../../../lib/codeCopy', () => ({ writeClipboard: mocks.copy }))
vi.mock('../../../lib/api', () => ({ api: { post: mocks.post, get: vi.fn() } }))

function action(revision = 'r1'): ChatAction {
  return { id: 'a', kind: 'mail_draft_handoff', origin: 'agent', state: 'open', params: {}, error: '', created_at: 1, revision,
    draft: { from_account: 'sender@example.test', to: ['to@example.test'], cc: [], bcc: [], subject: 'Hello', body: 'Body', attachments: ['report.txt'] } }
}
function card() {
  const pinia = createPinia()
  setActivePinia(pinia)
  const item = action()
  useProjectStore().chatActions.chat = [item]
  return mount(NeedsYouCard, { attachTo: document.body, props: { chatId: 'chat', action: item }, global: { plugins: [pinia] } })
}
const button = (wrapper: ReturnType<typeof card>, name: string) =>
  wrapper.findAll('button').find(b => b.text() === name)!

describe('mail draft card', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.resetAllMocks(); document.body.innerHTML = '' })
  it('offers native dictation only for the subject and body and waits for final text before copying', async () => {
    vi.stubGlobal('webkit', { messageHandlers: { ciaoVoice: { postMessage: vi.fn() } } })
    const wrapper = card()
    expect(wrapper.findAll('.dictation-field :is(input, textarea)').map(field => field.element.id))
      .toEqual(['a-subject', 'a-body'])
    const body = wrapper.findAllComponents({ name: 'DictationField' })[1]!
    body.vm.$emit('recording', true)
    await wrapper.get('form').trigger('submit')
    expect(mocks.copy).not.toHaveBeenCalled()
    await wrapper.get('#a-body').setValue('Final words')
    body.vm.$emit('recording', false)
    await wrapper.get('form').trigger('submit')
    expect(mocks.copy.mock.calls[0]![0]).toContain('Final words')
    wrapper.unmount()
  })
  it('copies edited text locally without sending or acknowledging', async () => {
    mocks.copy.mockResolvedValue(true)
    const wrapper = card()
    await wrapper.get('#a-subject').setValue('Edited subject')
    await button(wrapper, 'Copy draft').trigger('click')
    await flushPromises()
    expect(mocks.copy.mock.calls[0]![0]).toContain('Subject: Edited subject')
    expect(mocks.copy.mock.calls[0]![0]).toContain('[ ] report.txt')
    expect(mocks.post).not.toHaveBeenCalled()
    expect(wrapper.text()).toContain('Draft copied')
    expect(wrapper.findAll('button').some(b => /^send$/i.test(b.text()))).toBe(false)
    wrapper.unmount()
  })
  it('focuses an invalid field and allows keyboard correction', async () => {
    const wrapper = card()
    await wrapper.get('#a-subject').setValue('')
    await button(wrapper, 'Copy draft').trigger('click')
    expect(document.activeElement?.id).toBe('a-subject')
    expect(wrapper.text()).toContain('Enter a subject')
    await wrapper.get('#a-subject').setValue('Fixed')
    mocks.copy.mockResolvedValue(false)
    await button(wrapper, 'Copy draft').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('Could not copy')
    expect(mocks.post).not.toHaveBeenCalled()
    wrapper.unmount()
  })
  it('preserves local edits when the same action revision is refreshed', async () => {
    const wrapper = card()
    await wrapper.get('#a-subject').setValue('Local subject')
    await wrapper.get('#a-body').setValue('Local body')
    const refreshed = action()
    useProjectStore().chatActions.chat = [refreshed]
    await wrapper.setProps({ action: refreshed })
    expect((wrapper.get('#a-subject').element as HTMLInputElement).value).toBe('Local subject')
    expect((wrapper.get('#a-body').element as HTMLTextAreaElement).value).toBe('Local body')
    wrapper.unmount()
  })
  it('drops local edits when a revision replaces the card', async () => {
    const wrapper = card()
    await wrapper.get('#a-subject').setValue('Local edit')
    const newer = action('r2')
    useProjectStore().chatActions.chat = [newer]
    await wrapper.setProps({ action: newer })
    expect((wrapper.get('#a-subject').element as HTMLInputElement).value).toBe('Hello')
    wrapper.unmount()
  })
  it('dismisses without copying or continuing', async () => {
    const wrapper = card()
    const store = useProjectStore()
    const dismiss = vi.spyOn(store, 'dismissChatAction').mockResolvedValue('dismissed')
    const continuation = vi.spyOn(store, 'continueChatAction')
    await button(wrapper, 'Not now').trigger('click')
    expect(dismiss).toHaveBeenCalledWith('chat', 'a')
    expect(continuation).not.toHaveBeenCalled()
    expect(mocks.copy).not.toHaveBeenCalled()
    wrapper.unmount()
  })
  it('ignores an old clipboard completion after replacement', async () => {
    let resolve!: (value: boolean) => void
    mocks.copy.mockReturnValue(new Promise<boolean>(r => { resolve = r }))
    const wrapper = card()
    await button(wrapper, 'Copy draft').trigger('click')
    const newer = action('r2')
    useProjectStore().chatActions.chat = [newer]
    await wrapper.setProps({ action: newer })
    resolve(true)
    await flushPromises()
    expect(wrapper.text()).not.toContain('Draft copied')
    wrapper.unmount()
  })
})
