// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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
  tokens: 1234600,
  avg_tokens_30d: 842300,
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
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    vi.setSystemTime(new Date(2026, 4, 1, 12))
  })

  afterEach(() => { vi.useRealTimers() })

  it('reuses fresh rows and shares a background refresh across remounts at two minutes', async () => {
    let finish!: (payload: unknown) => void
    get.mockResolvedValueOnce({ today: TODAY })
      .mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    const first = mountToday()
    await flushPromises()
    first.unmount()

    vi.advanceTimersByTime(119_999)
    const fresh = mountToday()
    expect(fresh.get('strong').text()).toBe('14')
    expect(get).toHaveBeenCalledTimes(1)
    fresh.unmount()

    vi.advanceTimersByTime(1)
    mountToday().unmount()
    const stale = mountToday()
    expect(get).toHaveBeenCalledTimes(2)
    expect(stale.get('strong').text()).toBe('14')
    expect(stale.get('.home-today-avg').text()).toBe('avg 10.4')
    expect(stale.find('.sk-line, [role="status"]').exists()).toBe(false)
    finish({ today: { ...TODAY, chats_opened: 18 } })
    await flushPromises()
    expect(stale.get('strong').text()).toBe('18')
    stale.unmount()
  })

  it('keeps stale counts on error and retries on the next mount', async () => {
    get.mockResolvedValueOnce({ today: TODAY })
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ today: { ...TODAY, chats_opened: 0 } })
    const first = mountToday()
    await flushPromises()
    first.unmount()
    vi.advanceTimersByTime(120_000)
    const failed = mountToday()
    await flushPromises()
    expect(failed.get('strong').text()).toBe('14')
    failed.unmount()
    const retry = mountToday()
    await flushPromises()
    expect(retry.get('strong').text()).toBe('0')
    retry.unmount()
  })

  it('shares a cold read across remounts and isolates late results by workspace', async () => {
    let finish!: (payload: unknown) => void
    get.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
      .mockResolvedValueOnce({ today: { ...TODAY, chats_opened: 7 } })
    mountToday().unmount()
    const wrapper = mountToday()
    expect(wrapper.findAll('.sk-line')).toHaveLength(5)
    useProjectStore().activeWorkspace = 'work'
    await flushPromises()
    expect(wrapper.get('strong').text()).toBe('7')
    finish({ today: TODAY })
    await flushPromises()
    expect(wrapper.get('strong').text()).toBe('7')
    useProjectStore().activeWorkspace = 'personal'
    await nextTick()
    expect(wrapper.get('strong').text()).toBe('14')
    expect(get).toHaveBeenCalledTimes(2)
    wrapper.unmount()
  })

  it('drops even fresh counts at local midnight and clears the timer on unmount', async () => {
    vi.setSystemTime(new Date(2026, 4, 1, 23, 59, 59))
    get.mockResolvedValueOnce({ today: TODAY }).mockReturnValueOnce(new Promise(() => {}))
    const wrapper = mountToday()
    await flushPromises()
    expect(wrapper.get('strong').text()).toBe('14')
    vi.advanceTimersByTime(1000)
    await nextTick()
    expect(wrapper.findAll('.sk-line')).toHaveLength(5)
    expect(wrapper.find('strong').exists()).toBe(false)
    wrapper.unmount()
    vi.advanceTimersByTime(86_400_000)
    expect(get).toHaveBeenCalledTimes(2)
  })

  it('ignores a previous-day request that finishes after today’s read', async () => {
    vi.setSystemTime(new Date(2026, 4, 1, 23, 59, 59))
    let finish!: (payload: unknown) => void
    get.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
      .mockResolvedValueOnce({ today: { ...TODAY, chats_opened: 1 } })
    mountToday().unmount()
    vi.advanceTimersByTime(1000)
    const wrapper = mountToday()
    await flushPromises()
    finish({ today: TODAY })
    await flushPromises()
    expect(wrapper.get('strong').text()).toBe('1')
    wrapper.unmount()
  })

  it('shows today\'s counts with a 30-day average on every row', async () => {
    get.mockResolvedValue({ today: TODAY })
    const wrapper = mountToday()
    await flushPromises()

    const rows = wrapper.findAll('.rail-kv')
    expect(rows).toHaveLength(5)
    expect(rows.map(row => row.get('dt').text())).toEqual([
      'Chats opened', 'Messages sent', 'Chats archived', 'Projects worked on', 'Tokens used',
    ])
    expect(rows.map(row => row.get('strong').text())).toEqual(['14', '212', '5', '4', '1.2M'])
    expect(rows.map(row => row.get('.home-today-avg').text())).toEqual([
      'avg 10.4', 'avg 151', 'avg 4', 'avg 2.5', 'avg 842.3K',
    ])
    expect(rows[4].get('strong').attributes('title')).toBe('1,234,600')
    expect(rows[4].get('.home-today-avg').attributes('title')).toBe('30-day average: 842,300')
    expect(rows[4].get('.sr-only').text()).toBe('30-day average: 842,300')
    expect(wrapper.find('.average-period').exists()).toBe(false)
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
    expect(link.props('to')).toBe('/stats?range=today')
    expect(link.text()).toBe('Usage')
    expect(wrapper.get('#home-today-title').text()).toBe('Today')
    wrapper.unmount()
  })

  it('compares displayed counts with their 30-day averages, skipping unavailable values', async () => {
    get.mockResolvedValue({ today: { ...TODAY, chats_opened: null, messages_sent: 84, avg_tokens_30d: 1210000 } })
    const wrapper = mountToday()
    await flushPromises()
    expect(wrapper.findAll('.rail-kv')[4].get('.comparison').classes()).toContain('level')
    expect(wrapper.findAll('.comparison.level')).toHaveLength(1)
    expect(wrapper.findAll('.comparison.below')).toHaveLength(1)
    expect(wrapper.findAll('.comparison.above')).toHaveLength(2)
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
