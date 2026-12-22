// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { RouterLinkStub, flushPromises, mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import HomeTodayStats from '../HomeTodayStats.vue'
import { useProjectStore } from '../../stores/projects'
import { api } from '../../lib/api'

vi.mock('../../lib/api', () => ({
  api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), del: vi.fn() },
}))

const get = vi.mocked(api.get)

const TODAY = {
  chats_opened: 14,
  messages_sent: 212,
  chats_archived: 5,
 
  projects_worked_on: 4,
  tasks_completed: 3,
  avg_chats_opened_30d: 10.4,
  avg_messages_sent_30d: 151,
  avg_chats_archived_30d: 4,
  avg_projects_worked_on_30d: 2.5,
  avg_tasks_completed_30d: 0.4,
}

function mountToday() {
  return mount(HomeTodayStats, { global: { stubs: { RouterLink: RouterLinkStub } } })
}

describe('HomeTodayStats', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    get.mockReset()
  })

  it('shows today\'s counts with a 30-day average on every row', async () => {
    get.mockResolvedValue({ today: TODAY })
    const wrapper = mountToday()
    await flushPromises()

    const rows = wrapper.findAll('.rail-kv')
    expect(rows).toHaveLength(5)
    expect(rows.map(row => row.get('dt').text())).toEqual([
      'Chats opened', 'Messages sent', 'Chats archived', 'Projects worked on', 'Tasks completed',
    ])
    expect(rows.map(row => row.get('strong').text())).toEqual(['14', '212', '5', '4', '3'])
    expect(rows.map(row => row.get('.home-today-avg').text())).toEqual([
      'avg 10', 'avg 151', 'avg 4', 'avg 2.5', 'avg 0.4',
    ])
    wrapper.unmount()
  })

  it('asks for the 30-day stats once, for the active workspace', async () => {
    get.mockResolvedValue({ today: TODAY })
    const wrapper = mountToday()
    await flushPromises()

    expect(get).toHaveBeenCalledTimes(1)
    expect(get).toHaveBeenCalledWith('/api/stats?workspace=personal&range=30')
    wrapper.unmount()
  })

  it('keeps the labels and announces loading once for five decorative count skeletons', () => {
    get.mockReturnValue(new Promise(() => {}))
    const wrapper = mountToday()

    expect(wrapper.findAll('[role="status"]')).toHaveLength(1)
    expect(wrapper.get('[role="status"]').text()).toBe('Loading usage')
    expect(wrapper.findAll('dt + dd .sk-line[aria-hidden="true"]')).toHaveLength(5)
    expect(wrapper.text()).not.toContain('—')
    expect(wrapper.find('.home-today-avg').exists()).toBe(false)
    expect(wrapper.find('.spinner, [role="progressbar"], [aria-busy="true"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('shows a dash when the stats fail, and a dash for a null value', async () => {
    get.mockRejectedValue(new Error('engine offline'))
    const failed = mountToday()
    await flushPromises()
    expect(failed.findAll('strong').map(node => node.text())).toEqual(Array(5).fill('—'))
    expect(failed.find('.home-today-avg').exists()).toBe(false)
    expect(failed.text()).not.toContain('engine offline')
    failed.unmount()

    get.mockResolvedValue({ today: { ...TODAY, projects_worked_on: null, avg_messages_sent_30d: null } })
    const partial = mountToday()
    await flushPromises()
    expect(partial.findAll('.rail-kv')[3].get('strong').text()).toBe('—')
    expect(partial.findAll('.home-today-avg')).toHaveLength(4)
    expect(partial.findAll('.rail-kv')[1].find('.home-today-avg').exists()).toBe(false)
    partial.unmount()
  })

  it('links to the Usage page', () => {
    get.mockReturnValue(new Promise(() => {}))
    const wrapper = mountToday()
    const link = wrapper.findComponent(RouterLinkStub)
    expect(link.props('to')).toBe('/stats')
    expect(link.text()).toBe('Usage')
    expect(wrapper.get('#home-today-title').text()).toBe('Today')
    wrapper.unmount()
  })

  it('keeps the averaging period available only to screen readers', () => {
    get.mockReturnValue(new Promise(() => {}))
    const wrapper = mountToday()
    expect(wrapper.get('p.sr-only').text()).toBe('Averages over the last 30 days.')
    wrapper.unmount()
  })

  it('replaces old counts with skeletons until the new workspace answers', async () => {
    get
      .mockResolvedValueOnce({ today: TODAY })
      .mockReturnValueOnce(new Promise(() => {}))
    const wrapper = mountToday()
    await flushPromises()
    expect(wrapper.findAll('strong')[0].text()).toBe('14')

    useProjectStore().activeWorkspace = 'work'
    await nextTick()
    await flushPromises()

    expect(get).toHaveBeenLastCalledWith('/api/stats?workspace=work&range=30')
    expect(wrapper.findAll('dd .sk-line')).toHaveLength(5)
    expect(wrapper.find('strong').exists()).toBe(false)
    wrapper.unmount()
  })
})
