// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { flushPromises, mount } from '@vue/test-utils'
import HomeRuntimeErrors from '../HomeRuntimeErrors.vue'
import { api } from '../../lib/api'
import { useProjectStore } from '../../stores/projects'

vi.mock('vue-router', () => ({ useRoute: () => ({ fullPath: '/' }) }))
vi.mock('../../lib/api', () => ({
  api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), del: vi.fn() },
}))

const post = vi.mocked(api.post)

function mountNotice(count = 36) {
  useProjectStore().activeWorkspace = 'personal'
  return mount(HomeRuntimeErrors, { props: { initialSummary: { workspace: 'personal', count } } })
}

describe('HomeRuntimeErrors', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    post.mockReset()
  })

  it('dismisses the errors logged so far and hides the notice', async () => {
    post.mockResolvedValue({ workspace: 'personal', count: 0 } as never)
    const wrapper = mountNotice()
    expect(wrapper.text()).toContain('36 engine errors')

    await wrapper.findAll('button').find(button => button.text() === 'Dismiss')!.trigger('click')
    await flushPromises()

    expect(post).toHaveBeenCalledWith('/api/runtime-issues/dismiss')
    expect(wrapper.find('.runtime-errors').exists()).toBe(false)
  })

  it('keeps the notice and says so when the dismissal fails', async () => {
    post.mockRejectedValue(new Error('offline'))
    const wrapper = mountNotice(2)

    await wrapper.findAll('button').find(button => button.text() === 'Dismiss')!.trigger('click')
    await flushPromises()

    expect(wrapper.text()).toContain('2 engine errors')
    expect(wrapper.get('[role="alert"]').text()).toBe('Could not dismiss these errors. Try again.')
  })
})
