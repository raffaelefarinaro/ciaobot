// @vitest-environment jsdom

import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { effectScope } from 'vue'
import { beforeEach, expect, it, vi } from 'vitest'
import ManagedMemoryQueue from '../ManagedMemoryQueue.vue'
import { api } from '../../lib/api'
import { useProjectStore } from '../../stores/projects'
import { useHomeQueueStore } from '../../stores/homeQueue'
import { useMemoryQueueQuestions } from '../../composables/useMemoryQueueQuestions'

vi.mock('../../lib/api', () => ({ api: { get: vi.fn(), post: vi.fn() } }))
beforeEach(() => { vi.resetAllMocks() })

const managed = {
  id: 'proposal-a', group_id: 'group-a', kind: 'task_completion', statement: 'Confirm delivery.',
  status: 'pending', revision: 3, evidence_ids: ['source-a'],
}
const queue = { workspace: 'work', captures: [], proposals: [managed], next_after: null, note_creation_on_host: true }
const summary = { workspace: 'work', actionable_proposals: 0, questions: [] }

function mountUnified() {
  const pinia = createPinia()
  setActivePinia(pinia)
  useProjectStore().activeWorkspace = 'work'
  return mount(ManagedMemoryQueue, { props: { unified: true, active: false }, global: { plugins: [pinia] } })
}

it('shares the first page with questions and refreshes the visible count on return', async () => {
  vi.mocked(api.get).mockResolvedValueOnce({ ...queue, questions: [{ id: 'q' }] })
    .mockImplementation(async path => path.includes('summary=1') ? summary : { ...queue, proposals: [] })
  const wrapper = mountUnified()
  const scope = effectScope()
  const questions = scope.run(() => useMemoryQueueQuestions(() => 'work'))!
  await flushPromises()
  expect(api.get).toHaveBeenCalledTimes(1)
  expect(questions.questions.value[0].id).toBe('q')
  expect(wrapper.find('article').exists()).toBe(true)
  document.dispatchEvent(new Event('visibilitychange'))
  await flushPromises()
  expect(wrapper.emitted('summary')?.at(-1)).toEqual([{ count: 0, ready: true, partial: false }])
  expect(wrapper.find('article').exists()).toBe(false)
  scope.stop()
  wrapper.unmount()
})

it('rechecks rows after a pending initial read settles', async () => {
  let finish!: (page: typeof queue) => void
  vi.mocked(api.get).mockReturnValueOnce(new Promise<typeof queue>(resolve => { finish = resolve }))
    .mockResolvedValueOnce(summary).mockResolvedValueOnce({ ...queue, proposals: [] })
  const wrapper = mountUnified()
  useHomeQueueStore().invalidate('work')
  expect(api.get).toHaveBeenCalledTimes(2)
  finish(queue)
  await flushPromises()
  expect(api.get).toHaveBeenCalledTimes(3)
  expect(wrapper.emitted('summary')?.at(-1)).toEqual([{ count: 0, ready: true, partial: false }])
  wrapper.unmount()
})

it.each(['work', 'other'])('checks the current workspace after a delayed decision with %s active', async active => {
  let finish!: () => void
  vi.mocked(api.post).mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve }))
  vi.mocked(api.get).mockResolvedValueOnce(queue).mockResolvedValueOnce(summary)
  const wrapper = mountUnified()
  await flushPromises()
  await wrapper.get('.rq-row').trigger('click')
  await wrapper.findAll('.mq-detail button').find(button => button.text() === 'Dismiss')!.trigger('click')
  wrapper.unmount()
  useProjectStore().activeWorkspace = active
  finish()
  await flushPromises()
  expect(api.get).toHaveBeenCalledTimes(active === 'work' ? 2 : 1)
  if (active === 'work') expect(useHomeQueueStore().counts?.proposals).toBe(0)
})

it('shows actionable proposals only and coordinates expansion with the parent', async () => {
  vi.mocked(api.get).mockResolvedValueOnce({
    ...queue, captures: [{ id: 'c', kind: 'chat_archive', evidence: 'Raw capture' }],
    questions: [{ id: 'q', status: 'open', question: 'From Unsure?' }], next_questions_after: 'skip',
    proposals: [
      managed, { ...managed, id: 'b', status: 'approved_unapplied', statement: 'Approved statement.' },
      { ...managed, id: 'c', status: 'approved_unapplied', kind: 'external_care' },
      ...['archived', 'reviewed', 'snoozed'].map(status => ({ ...managed, id: status, status })),
    ],
  })
  const wrapper = mountUnified()
  expect(wrapper.findAll('.rq-skeleton-row')).toHaveLength(3)
  await flushPromises()
  expect(wrapper.emitted('summary')?.at(-1)).toEqual([{ count: 2, ready: true, partial: false }])
  expect(wrapper.find('header, h3, details, .mq-detail').exists()).toBe(false)
  expect(wrapper.text()).not.toContain('From Unsure?')
  expect(wrapper.text()).not.toContain('Raw capture')
  const rows = wrapper.findAll('article > button.rq-row')
  expect(rows).toHaveLength(2)
  expect(rows[0].get('.rq-kind').text()).toBe('Proposal')
  expect(rows[0].get('.rq-row-sub').text()).toBe('Completed task')
  await rows[1].trigger('click')
  expect(wrapper.emitted('activate')).toHaveLength(1)
  await wrapper.setProps({ active: true })
  expect(wrapper.get('.mq-detail').text()).toContain('Review note to create')
  await wrapper.setProps({ active: false })
  expect(wrapper.find('.mq-detail').exists()).toBe(false)
  wrapper.vm.first()
  await wrapper.setProps({ active: true })
  expect(rows[0].attributes('aria-expanded')).toBe('true')
  await rows[0].trigger('click')
  expect(wrapper.emitted('collapse')).toHaveLength(1)
  wrapper.unmount()
})

it('preserves loaded rows on a failed continuation and retries the cursor', async () => {
  vi.mocked(api.get)
    .mockResolvedValueOnce({ ...queue, proposals: [], next_after: 'first' })
    .mockResolvedValueOnce({ ...queue, next_after: 'second' })
    .mockRejectedValueOnce(new Error('Queue busy'))
    .mockResolvedValueOnce({ ...queue, proposals: [managed, { ...managed, id: 'second' }] })
  const wrapper = mountUnified()
  await flushPromises()
  expect(wrapper.emitted('summary')?.at(-1)).toEqual([{ count: 1, ready: true, partial: true }])
  expect(wrapper.get('[role="alert"]').text()).toContain('Queue busy')
  expect(wrapper.get('.rq-row').text()).toContain(managed.statement)
  await wrapper.get('.rq-btn').trigger('click')
  await flushPromises()
  expect(api.get).toHaveBeenLastCalledWith('/api/memory/managed-queue?workspace=work&after=second&actionable=1')
  expect(wrapper.emitted('summary')?.at(-1)).toEqual([{ count: 2, ready: true, partial: false }])
  expect(wrapper.find('[role="alert"]').exists()).toBe(false)
  wrapper.unmount()
})

it('keeps scanning past old receipts until it finds a proposal', async () => {
  const pages = ['a', 'b', 'c', 'd', 'e']
  vi.mocked(api.get).mockImplementation(async path => {
    const after = new URLSearchParams(path.split('?')[1]).get('after')
    const index = after ? pages.indexOf(after) + 1 : 0
    return index < pages.length ? { ...queue, proposals: [], next_after: pages[index] } : queue
  })
  const wrapper = mountUnified()
  await flushPromises()
  expect(vi.mocked(api.get).mock.calls.every(([path]) => path.includes('actionable=1'))).toBe(true)
  expect(wrapper.findAll('.rq-row')).toHaveLength(1)
  expect(wrapper.emitted('summary')?.at(-1)).toEqual([{ count: 1, ready: true, partial: false }])
  wrapper.unmount()
})

it('opens the first active proposal and keeps approval separate from note publication', async () => {
  const approved = { ...managed, revision: 4, status: 'approved_unapplied' }
  vi.mocked(api.get).mockResolvedValueOnce(queue)
    .mockResolvedValueOnce({ ...summary, actionable_proposals: 1 })
    .mockResolvedValueOnce({ ...queue, proposals: [approved] })
    .mockResolvedValueOnce(summary)
    .mockResolvedValueOnce({ ...queue, proposals: [] })
  vi.mocked(api.post).mockResolvedValue({})
  const wrapper = mountUnified()
  await flushPromises()
  await wrapper.setProps({ active: true })
  await wrapper.get('.mq-detail button').trigger('click')
  await flushPromises()
  expect(api.post).toHaveBeenCalledExactlyOnceWith('/api/memory/managed-queue?workspace=work', {
    action: 'approve', proposal_id: managed.id, revision: 3,
  })
  expect(wrapper.get('.mq-detail').text()).toContain('Review note to create')
  await wrapper.get('.mq-detail button').trigger('click')
  await wrapper.get('input').setValue('Delivery')
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  expect(api.post).toHaveBeenLastCalledWith('/api/memory/managed-queue?workspace=work', {
    action: 'create_note', proposal_id: managed.id, revision: 4, title: 'Delivery', body: managed.statement,
  })
  expect(useHomeQueueStore().verifiedWaiting).toBe(0)
  expect(wrapper.find('article').exists()).toBe(false)
  wrapper.unmount()
})

it('reports an unavailable initial read and only signals successful decisions', async () => {
  vi.mocked(api.get).mockRejectedValueOnce(new Error('Unavailable')).mockResolvedValueOnce(queue)
    .mockResolvedValueOnce(summary)
    .mockResolvedValueOnce({ ...queue, proposals: [] })
  vi.mocked(api.post).mockRejectedValueOnce(new Error('Conflict')).mockResolvedValueOnce({})
  const wrapper = mountUnified()
  await flushPromises()
  expect(wrapper.emitted('summary')?.at(-1)).toEqual([{ count: 0, ready: true, partial: true }])
  await wrapper.get('[role="alert"] button').trigger('click')
  await flushPromises()
  await wrapper.get('.rq-row').trigger('click')
  const dismiss = wrapper.findAll('.mq-detail button').find(button => button.text() === 'Dismiss')!
  await dismiss.trigger('click')
  await flushPromises()
  expect(api.get).toHaveBeenCalledTimes(2)
  expect(wrapper.get('[role="alert"]').text()).toContain('Conflict')
  await dismiss.trigger('click')
  await flushPromises()
  expect(api.post).toHaveBeenLastCalledWith('/api/memory/managed-queue?workspace=work', {
    action: 'dismiss', proposal_id: managed.id, revision: 3,
  })
  expect(api.get).toHaveBeenCalledTimes(4)
  expect(wrapper.emitted('collapse')).toHaveLength(1)
  expect(wrapper.emitted('summary')?.at(-1)).toEqual([{ count: 0, ready: true, partial: false }])
  wrapper.unmount()
})

it('lists review history without an actionable filter and applies a decision', async () => {
  vi.mocked(api.get)
    .mockResolvedValueOnce({ ...queue, proposals: [
      { ...managed, care_review: 'keep', basis: 'inferred' },
      { ...managed, id: 'b', status: 'reviewed', outcome: 'dismissed', basis: 'user_said' },
      { ...managed, id: 'c', group_id: 'team', kind: 'external_care', status: 'approved_unapplied' },
    ] })
    .mockResolvedValueOnce(summary)
    .mockResolvedValueOnce({ ...queue, proposals: [{ ...managed, status: 'approved_unapplied' }] })
  vi.mocked(api.post).mockResolvedValue({})
  const pinia = createPinia()
  setActivePinia(pinia)
  useProjectStore().activeWorkspace = 'work'
  const wrapper = mount(ManagedMemoryQueue, { global: { plugins: [pinia] } })
  const loading = wrapper.get('[role="status"] .managed-queue-list')
  expect(loading.findAll('li .managed-queue-actions')).toHaveLength(3)
  await flushPromises()
  expect(api.get).toHaveBeenNthCalledWith(1, '/api/memory/managed-queue?workspace=work&history=1')
  expect(wrapper.findAll('.managed-queue-group')).toHaveLength(2)
  expect(wrapper.get('h3').text()).toContain('2 proposals')
  const entries = wrapper.findAll('li')
  expect(entries[0].text()).toContain('Kept by Care')
  expect(entries[0].get('.managed-queue-tag').text()).toBe('Inferred')
  expect(entries[1].get('.managed-queue-source').text()).toContain('Dismissed')
  expect(entries[1].find('button').exists()).toBe(false)
  expect(entries[2].text()).toContain('Approved · review only')
  expect(wrapper.text()).not.toContain('Review note to create')
  await entries[0].findAll('button').find(button => button.text() === 'Approve')!.trigger('click')
  await flushPromises()
  expect(api.post).toHaveBeenCalledWith('/api/memory/managed-queue?workspace=work', {
    action: 'approve', proposal_id: managed.id, revision: 3,
  })
  expect(wrapper.text()).toContain('Approved · not applied')
  wrapper.unmount()
})
