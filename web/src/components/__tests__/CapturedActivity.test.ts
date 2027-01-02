// @vitest-environment jsdom

import { flushPromises, mount, RouterLinkStub, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import CapturedActivity from '../CapturedActivity.vue'
import { api } from '../../lib/api'
import { useHomeQueueStore } from '../../stores/homeQueue'
import { useProjectStore } from '../../stores/projects'

vi.mock('../../lib/api', () => ({ api: { get: vi.fn(), post: vi.fn() } }))

const path = '/api/memory/managed-queue?workspace=work'
const chat = {
  id: 'chat', kind: 'chat_archive', evidence: 'Plan it.\n\nyes', title: 'Plan the letter', project: 'Garden Club', chat_id: 'chat-1',
  captured_at: '2027-01-02T10:00:00+00:00', check: 'automatic', check_reason: null, provider: 'claude',
  messages: [
    { reply: '', text: 'Plan it.' }, { reply: 'Always on Tuesday?', text: 'yes' },
    { reply: 'Noted.', text: 'shorter' }, { reply: 'Cut.', text: 'send it' },
  ],
}
const codex = { ...chat, id: 'codex', title: 'Codex chat', check: 'manual', check_reason: 'unsupported', provider: 'codex' }
const linked = {
  ...chat, id: 'linked', kind: 'external_care', evidence: 'Choose Read linked evidence.', title: null, project: null, chat_id: null,
  messages: null, check: 'manual', check_reason: 'linked', provider: null,
}
const base = {
  workspace: 'work', next_after: null as string | null, manual: 0, waiting: 1, history: 0, care_paused: false,
  last_check: { at: '2027-01-01T06:04:00+00:00', checked: 30, with_suggestions: 4 }, captures: [chat] as unknown[],
}
const summary = { workspace: 'work', actionable_proposals: 0, questions: [] }
let pages: unknown[] = []
let wrapper: VueWrapper

beforeEach(() => {
  vi.resetAllMocks()
  pages = []
  vi.mocked(api.get).mockImplementation(async url => {
    if (url.includes('summary=1')) return summary
    const next = pages.length > 1 ? pages.shift() : pages[0]
    if (next instanceof Error) throw next
    return next
  })
})
afterEach(() => wrapper.unmount())

async function show(...responses: unknown[]) {
  pages = responses
  const pinia = createPinia()
  setActivePinia(pinia)
  const store = useProjectStore()
  store.activeWorkspace = 'work'
  store.workspaces = [{ name: 'work', vault_root: 'work', default_provider: 'claude' }]
  store.workspaceRegistryStatus = 'ready'
  wrapper = mount(CapturedActivity, { attachTo: document.body, global: { plugins: [pinia], stubs: { RouterLink: RouterLinkStub } } })
  await flushPromises()
  return store
}
const button = (label: string) => wrapper.findAll('button').find(item => item.text() === label)!

it('explains that nothing needs reading and names each excerpt', async () => {
  await show(base)
  expect(api.get).toHaveBeenCalledWith(`${path}&activity=1`)
  expect(wrapper.text()).toContain('You don’t need to read them.')
  expect(wrapper.get('.captured-status').text()).toMatch(/1 waiting for Ciaobot\. Last check .+: 30 excerpts read, 4 led to suggestions\./)
  const row = wrapper.get('summary')
  expect(row.text()).toContain('Plan the letter')
  expect(row.text()).toMatch(/Garden Club · .+ · 4 messages/)
  expect(wrapper.text()).not.toContain('Evidence')
  expect(wrapper.text()).not.toContain('Not checked automatically')
  expect(button('Draft proposal').classes()).not.toContain('rq-btn--primary')
})

it('shows each message under the reply it answered and opens the chat', async () => {
  await show(base)
  const rows = () => wrapper.findAll('.captured-messages li')
  expect(rows()).toHaveLength(3)
  expect(rows()[0].text()).toBe('YouPlan it.')
  expect(rows()[1].text()).toBe('CiaobotAlways on Tuesday?Youyes')
  await button('Show all 4 messages').trigger('click')
  expect(rows()).toHaveLength(4)
  expect(wrapper.find('.captured-clamp').exists()).toBe(false)
  await button('Show less').trigger('click')
  expect(rows()).toHaveLength(3)
  expect(wrapper.findAllComponents(RouterLinkStub).find(link => link.text() === 'Open chat')!.props('to')).toBe('/chat/chat-1')
})

it('falls back to one block, offering the full text only when some is hidden', async () => {
  await show({ ...base, captures: [{ ...chat, messages: null, chat_id: null }] })
  expect(wrapper.get('.captured-block').text()).toBe(chat.evidence)
  expect(wrapper.text()).toContain('only your messages are shown')
  expect(wrapper.text()).not.toContain('Open chat')
  expect(wrapper.get('summary').text()).not.toContain('messages')
  expect(button('Show full excerpt')).toBeUndefined()
  vi.spyOn(wrapper.get('.captured-clamp').element, 'scrollHeight', 'get').mockReturnValue(400)
  const details = wrapper.get('details')
  ;(details.element as HTMLDetailsElement).open = true
  await details.trigger('toggle')
  await button('Show full excerpt').trigger('click')
  expect(wrapper.find('.captured-clamp').exists()).toBe(false)
})

it('puts excerpts that need the person first, with the reason', async () => {
  await show({ ...base, manual: 2, captures: [codex, linked, { ...chat, check: 'retrying' }] })
  expect(wrapper.findAll('h3').map(item => item.text())).toEqual(['Not checked automatically 2', 'Waiting for Ciaobot 1'])
  const rows = wrapper.findAll('summary')
  expect(rows[0].text()).toContain('Codex isn’t supported for automatic checks')
  expect(rows[1].text()).toContain('Linked note · Workspace Care')
  expect(rows[1].text()).toContain('Linked notes are always yours to review')
  expect(rows[2].get('.rq-kind').text()).toBe('Check failed, will retry')
  expect(wrapper.findAll('.rq-btn--primary')).toHaveLength(2)
  vi.mocked(api.post).mockResolvedValueOnce({ id: 'linked', excerpt: 'Exact revision.' })
  ;(wrapper.findAll('details')[1].element as HTMLDetailsElement).open = true
  await button('Read linked evidence').trigger('click')
  await flushPromises()
  expect(wrapper.text()).toContain('Exact revision.')
})

it('promises no check while Workspace care is paused', async () => {
  await show({ ...base, care_paused: true, last_check: null, captures: [{ ...chat, check: 'retrying' }] })
  expect(wrapper.text()).toContain('Automatic checks are paused')
  expect(wrapper.text()).not.toContain('will retry')
  expect(wrapper.text()).not.toContain('Last check')
  expect(wrapper.getComponent(RouterLinkStub).props('to')).toBe('/memory/care')
})

it('keeps the typed statement when saving fails, then removes the row', async () => {
  const other = { ...chat, id: 'other', title: 'Other' }
  await show({ ...base, waiting: 2, captures: [chat, other] }, { ...base, captures: [other], history: 1 })
  vi.mocked(api.post).mockRejectedValueOnce(new Error('Busy')).mockResolvedValueOnce({})
  await button('Draft proposal').trigger('click')
  await flushPromises()
  const field = wrapper.get('textarea')
  expect(document.activeElement).toBe(field.element)
  expect(field.element.value).toBe('')
  await wrapper.get('form').trigger('submit')
  expect(api.post).not.toHaveBeenCalled()
  await field.setValue('Letters go out on Tuesdays.')
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  expect(wrapper.get('[role="alert"]').text()).toBe('Busy')
  expect(wrapper.get('textarea').element.value).toBe('Letters go out on Tuesdays.')
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  expect(api.post).toHaveBeenLastCalledWith(path, { action: 'stage', capture_id: 'chat', statement: 'Letters go out on Tuesdays.' })
  const notice = wrapper.get('.captured-message')
  expect(notice.text()).toContain('Proposal saved for review.')
  expect(document.activeElement).toBe(notice.element)
  expect(wrapper.findAll('summary').map(item => item.text()).join()).not.toContain('Plan the letter')
  expect(wrapper.text()).toContain('Review history')
})

it('discards an excerpt and returns focus when a draft is cancelled', async () => {
  await show(base, { ...base, waiting: 0, captures: [] })
  await button('Draft proposal').trigger('click')
  await button('Cancel').trigger('click')
  await flushPromises()
  expect(document.activeElement?.textContent).toBe('Draft proposal')
  vi.mocked(api.post).mockResolvedValue({})
  await button('Discard excerpt').trigger('click')
  await flushPromises()
  expect(api.post).toHaveBeenCalledWith(path, { action: 'discard', capture_id: 'chat' })
  expect(wrapper.text()).toContain('Excerpt discarded.')
  expect(wrapper.text()).toContain('Nothing is waiting.')
})

it('shows a skeleton first, then recovers from a failed read', async () => {
  await show(new Error('Offline'), base)
  expect(wrapper.find('.captured-skeleton').exists()).toBe(false)
  expect(wrapper.get('[role="alert"]').text()).toContain('Offline')
  let finish!: (page: typeof base) => void
  vi.mocked(api.get).mockReturnValueOnce(new Promise<typeof base>(resolve => { finish = resolve }))
  await button('Try again').trigger('click')
  expect(wrapper.findAll('.captured-skeleton')).toHaveLength(4)
  finish(base)
  await flushPromises()
  expect(wrapper.find('[role="alert"]').exists()).toBe(false)
  expect(wrapper.text()).toContain('Plan the letter')
})

it('keeps loaded pages through a refresh, even one that fails', async () => {
  const second = { ...chat, id: 'second', title: 'Second page' }
  await show({ ...base, waiting: 2, next_after: '1.5.a' }, { ...base, waiting: 2, captures: [second] },
    { ...base, waiting: 2, next_after: '1.5.a' }, { ...base, waiting: 2, captures: [second] }, new Error('Offline'))
  await button('Load more').trigger('click')
  await flushPromises()
  expect(api.get).toHaveBeenLastCalledWith(`${path}&activity=1&after=1.5.a`)
  for (let n = 0; n < 2; n++) {
    useHomeQueueStore().invalidate('work')
    await flushPromises()
    expect(wrapper.findAll('details .rq-row-title').map(item => item.text())).toEqual(['Plan the letter', 'Second page'])
  }
  expect(wrapper.get('[role="alert"]').text()).toContain('Offline')
})

it('loads review history only when opened', async () => {
  await show({ ...base, history: 2 })
  const history = wrapper.get('.captured-history')
  expect(vi.mocked(api.get).mock.calls.some(([url]) => url.includes('history=1'))).toBe(false)
  pages = [{ workspace: 'work', proposals: [], next_after: null, note_creation_on_host: true }]
  ;(history.element as HTMLDetailsElement).open = true
  await history.trigger('toggle')
  await flushPromises()
  expect(api.get).toHaveBeenCalledWith(`${path}&history=1`)
  expect(history.text()).toContain('No decisions yet.')
})

it('opens an unsent draft in the excerpt workspace without staging a proposal', async () => {
  const store = await show(base)
  vi.spyOn(store, 'generalProject').mockReturnValue({ project_id: 'work-general' } as ReturnType<typeof store.generalProject>)
  const create = vi.spyOn(store, 'createChat').mockResolvedValue({} as Awaited<ReturnType<typeof store.createChat>>)
  await button('Draft in chat').trigger('click')
  await flushPromises()
  expect(create).toHaveBeenCalledWith('work-general', 'Draft a memory proposal', undefined, undefined,
    expect.objectContaining({ requireNew: true, memoryCaptureId: 'chat' }))
  expect(api.post).not.toHaveBeenCalled()
  const shouldOpen = create.mock.calls[0][4]?.shouldOpen
  expect(shouldOpen?.()).toBe(true)
  store.activeWorkspace = 'other'
  expect(shouldOpen?.()).toBe(false)
})
