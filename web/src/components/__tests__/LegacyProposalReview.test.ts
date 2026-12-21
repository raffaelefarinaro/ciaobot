// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createMemoryHistory, createRouter } from 'vue-router'
import LegacyProposalReview from '../LegacyProposalReview.vue'
import { api } from '../../lib/api'

vi.mock('../../lib/api', () => ({ api: { get: vi.fn() } }))

describe('released proposal links', () => {
  it('shows only the exact read-only entry returned for the named workspace', async () => {
    vi.mocked(api.get).mockResolvedValue({ workspace: 'work', item: {
      kind: 'people', target: 'Mo', text: 'Mo likes tea.', source: 'Chat',
      decider: '', reason: '', withheld: false,
    } })
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/:p(.*)*', component: LegacyProposalReview }] })
    await router.push(`/memory/review?show=suggested&workspace=work&proposal=prv_${'a'.repeat(64)}`)
    const wrapper = mount(LegacyProposalReview, { global: { plugins: [router] } })
    const loading = wrapper.get('[role="status"] .skeleton-shapes')
    expect(loading.find('.sk-pill').exists()).toBe(true)
    expect(loading.findAll('p .sk-line')).toHaveLength(4)
    await flushPromises()
    expect(wrapper.find('.skeleton').exists()).toBe(false)
    expect(wrapper.text()).toContain('Mo likes tea.')
    expect(wrapper.text()).toContain('read-only')
    expect(wrapper.findAll('button')).toHaveLength(0)
  })

  it('does not present a missing or mismatched workspace as a decision', async () => {
    vi.mocked(api.get).mockResolvedValue({ workspace: 'other', item: { text: 'wrong workspace' } })
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/:p(.*)*', component: LegacyProposalReview }] })
    await router.push(`/memory/review?show=suggested&workspace=work&proposal=prv_${'a'.repeat(64)}`)
    const wrapper = mount(LegacyProposalReview, { global: { plugins: [router] } })
    await flushPromises()
    expect(wrapper.text()).not.toContain('wrong workspace')
    expect(wrapper.text()).toContain('No approval or rejection was made')
  })
})
