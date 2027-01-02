// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { flushPromises, mount, RouterLinkStub } from '@vue/test-utils'
import { nextTick, reactive } from 'vue'
import { routeLocationKey, routerKey } from 'vue-router'
import UsageView from '../UsageView.vue'
import { useProjectStore } from '../../stores/projects'
import { api } from '../../lib/api'
import { useOpenUsageStore } from '../../stores/openUsage'

vi.mock('../../lib/api', () => ({
  api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), del: vi.fn() },
}))

const get = vi.fn()
const prefs = { supported: true, installed: true, connected: false, dismissed: true, today: true, home: false, selected: null }

const SAMPLE = {
  range_days: 30,
  generated_at: '2026-11-09T10:00:00Z',
  totals: { chats_opened: 248, messages_sent: 4517, chats_archived: 171, tasks_completed: 37, projects_worked_on: 16, automation_runs: 180, tokens: 71500000 },
  previous: { chats_opened: 210, messages_sent: 3702, chats_archived: 157, tasks_completed: 31, projects_worked_on: 13, automation_runs: 173, tokens: null },
}

function deferred<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function mountView(range?: string) {
  const route = reactive({ query: { range } })
  const router = { replace: ({ query }: typeof route) => { route.query = query } }
  return mount(UsageView, { global: {
    stubs: { PaneHeader: true, RouterLink: RouterLinkStub },
    provide: { [routeLocationKey as symbol]: route, [routerKey as symbol]: router },
  } })
}

beforeEach(() => {
  get.mockReset()
  vi.mocked(api.get).mockImplementation(async path => path.startsWith('/api/openusage?') ? prefs : get(path))
  setActivePinia(createPinia())
  useProjectStore().activeWorkspace = 'personal'
})

describe('UsageView', () => {
  it('preserves the existing bars and their caption until a new range is confirmed', async () => {
    const projects = [{ project_id: 'a', name: 'A', messages: 20 }, { project_id: 'b', name: 'B', messages: 10 }]
    get.mockResolvedValueOnce({ ...SAMPLE, projects })
    const wrapper = mountView()
    await flushPromises()
    const bars = wrapper.get('.usage-breakdown')
    const bar = bars.findAll('.usage-bar-fill')[1].element
    expect(bars.classes()).not.toContain('changing-range')
    expect(bar.getAttribute('style')).toContain('50%')
    const next = deferred<unknown>()
    get.mockReturnValueOnce(next.promise)
    await wrapper.findAll('.usage-range-btn')[0].trigger('click')
    expect(bars.findAll('.usage-bar-fill')[1].element).toBe(bar)
    expect(bars.text()).toContain('30 days')
    next.resolve({ ...SAMPLE, projects: [projects[0], { ...projects[1], messages: 5 }] })
    await flushPromises()
    expect(bars.classes()).toContain('changing-range')
    expect(bars.findAll('.usage-bar-fill')[1].element).toBe(bar)
    expect(bar.getAttribute('style')).toContain('25%')
    useProjectStore().activeWorkspace = 'other'
    await nextTick()
    expect(bars.classes()).not.toContain('changing-range')
    expect(bars.find('.usage-bar-fill').exists()).toBe(false)
    wrapper.unmount()
  })

  it('retries failed preferences and empty readings without reloading history', async () => {
    const history = vi.fn().mockResolvedValue(SAMPLE)
    const settings = vi.fn().mockRejectedValueOnce(new Error()).mockResolvedValue({ ...prefs, connected: true })
    const limits = vi.fn().mockResolvedValueOnce({ accounts: [], selected: null })
      .mockResolvedValue({ accounts: [{ key: 'a' }], selected: [] })
    vi.mocked(api.get).mockImplementation(async path => path.includes('/limits') ? limits()
      : path.startsWith('/api/openusage?') ? settings() : history())
    const wrapper = mountView()
    await flushPromises()
    const panel = wrapper.get('.open-usage')
    expect(panel.text()).toContain('Could not load usage settings.')
    await panel.get('.notice button').trigger('click')
    await flushPromises()
    expect(panel.text()).toContain('No readings yet.')
    await panel.get('.notice button').trigger('click')
    await flushPromises()
    expect(panel.text()).toContain('Choose accounts in Settings')
    expect(panel.find('.notice button').exists()).toBe(false)
    expect(history).toHaveBeenCalledTimes(1)
    wrapper.unmount()
  })

  it('keeps selected limits above history across range changes, refresh failures and retries', async () => {
    const first = deferred<unknown>()
    const account = {
      label: 'Claude 2', provider: 'claude', key: 'second', stale: false,
      fetched_at: new Date().toISOString(), session: null,
      weekly: { remaining: 10, resets_at: '2027-01-04T10:00:00Z' },
    }
    const limits = { accounts: [account], selected: ['second'] }
    const read = vi.fn().mockReturnValueOnce(first.promise).mockRejectedValueOnce(new Error()).mockResolvedValue(limits)
    vi.mocked(api.get).mockImplementation(async path => path.includes('/limits') ? read(path)
      : path.startsWith('/api/openusage?') ? { ...prefs, connected: true, selected: ['second'] } : SAMPLE)
    const wrapper = mountView('today')
    await flushPromises()
    const panel = wrapper.get('.open-usage')
    expect(panel.find('.skeleton').exists()).toBe(true)
    expect(wrapper.findAll('.usage-kpi')).toHaveLength(8)
    first.resolve(limits)
    await flushPromises()
    expect(panel.getComponent(RouterLinkStub).props('to')).toBe('/settings#home-usage')
    expect(panel.text()).toContain('Claude 2')
    expect(panel.text()).toContain('Not reported')
    expect(panel.get('.low').text()).toContain('Low 10%')
    expect(panel.get('.track span').attributes('style')).toContain('10%')
    expect(panel.text()).toContain('Resets ')
    expect(wrapper.html().indexOf('open-usage')).toBeLessThan(wrapper.html().indexOf('usage-range'))
    await wrapper.findAll('.usage-range-btn')[1].trigger('click')
    await flushPromises()
    expect(read).toHaveBeenCalledTimes(1)
    await useOpenUsageStore().retry()
    expect(panel.text()).toContain('Out of date')
    expect(panel.text()).toContain('Low 10%')
    await panel.get('.notice button').trigger('click')
    await flushPromises()
    expect(read).toHaveBeenLastCalledWith('/api/openusage/limits?workspace=personal&retry=1')
    expect(panel.find('.notice').exists()).toBe(false)
    wrapper.unmount()
  })

  it('offers setup on Usage even after Home dismissal', async () => {
    get.mockResolvedValue(SAMPLE)
    const wrapper = mountView()
    await flushPromises()
    expect(wrapper.text()).toContain('Use on Usage only')
    expect(wrapper.find('.open-usage').exists()).toBe(false)
    wrapper.unmount()
  })
  it('opens the Home link on Today with exact values, task completions and 30-day averages', async () => {
    get.mockResolvedValue({ ...SAMPLE, today: { avg_tokens_30d: 842300.4, avg_tasks_completed_30d: 0, avg_tasks_created_30d: 1.6 } })
    const wrapper = mountView('today')
    await flushPromises()
    expect(get).toHaveBeenCalledWith('/api/stats?workspace=personal&range=today')
    expect(wrapper.findAll('.usage-kpi-value')[6].text()).toBe('71,500,000')
    expect(wrapper.findAll('.usage-kpi-average').map(el => el.text())).toEqual([
      '30-day average: 0', '30-day average: 842,300.4', '30-day average: 1.6',
    ])
    expect(wrapper.text()).toContain('Tasks completed')
    expect(wrapper.text()).toContain('vs yesterday')
    await wrapper.findAll('.usage-range-btn')[1].trigger('click')
    await flushPromises()
    expect(wrapper.find('.usage-kpi-average').exists()).toBe(false)
  })

  it('shows the separate count of user-confirmed memory notes when known', async () => {
    get.mockResolvedValue({ ...SAMPLE, managed_notes: { user: 3 } })
    const wrapper = mountView()
    await flushPromises()
    expect(wrapper.text()).toContain('User-confirmed memory notes: 3')
  })

  it('shows the eight totals with deltas against the previous period', async () => {
    get.mockResolvedValue({
      ...SAMPLE,
      totals: { ...SAMPLE.totals, tasks_created: 45 },
      previous: { ...SAMPLE.previous, tasks_created: 36 },
    })
    const wrapper = mountView()
    await flushPromises()

    const tiles = wrapper.findAll('.usage-kpi')
    expect(tiles).toHaveLength(8)
    expect(wrapper.findAll('.usage-kpi-label').map(l => l.text())).toEqual([
      'Chats opened', 'Messages sent', 'Chats archived',
      'Tasks completed', 'Projects worked on', 'Scheduled runs', 'Tokens processed', 'Tasks created',
    ])
    expect(tiles[0].find('.usage-kpi-value').text()).toBe('248')
    expect(tiles[0].find('.usage-kpi-delta').text()).toBe('+18% vs previous 30 days')

    const tokens = tiles[6]
    expect(tokens.find('.usage-kpi-value').text()).toBe('71.5M')
    expect(tokens.find('.usage-kpi-delta').exists()).toBe(false)
    expect(tiles[7].find('.usage-kpi-value').text()).toBe('45')
    expect(tiles[7].find('.usage-kpi-delta').text()).toBe('+25% vs previous 30 days')
  })

  it('draws the shared skeleton on the first load, not a grid of dashes', async () => {
    get.mockReturnValue(new Promise(() => {}))
    const wrapper = mountView()
    await nextTick()

    const skeleton = wrapper.find('.skeleton[role="status"]')
    expect(skeleton.exists()).toBe(true)
    expect(skeleton.attributes('aria-label')).toBe('Loading usage')
    // The page's own grid and four panels, not three generic cards or dashes.
    expect(skeleton.findAll('.usage-kpi')).toHaveLength(8)
    expect(skeleton.findAll('.usage-card')).toHaveLength(4)
    expect(wrapper.find('.usage-kpi-value').exists()).toBe(false)
    expect(wrapper.find('.usage-breakdown').exists()).toBe(false)
    // The range picker stays usable while the numbers load.
    expect(wrapper.findAll('[role="group"][aria-label="Range"] button')).toHaveLength(6)
    expect(wrapper.find('.page-main').attributes('aria-busy')).toBe('true')
    expect(wrapper.find('.spinner, [role="progressbar"]').exists()).toBe(false)
  })

  it('keeps the grid with dashes, not the skeleton, while a new range loads', async () => {
    get.mockResolvedValueOnce(SAMPLE)
    const wrapper = mountView()
    await flushPromises()
    get.mockReturnValueOnce(new Promise(() => {}))
    await wrapper.findAll('[role="group"][aria-label="Range"] button')[0].trigger('click')

    expect(wrapper.find('.skeleton').exists()).toBe(false)
    expect(wrapper.findAll('.usage-kpi-value').every(v => v.text() === '—')).toBe(true)
    expect(wrapper.find('.usage-kpi-delta').exists()).toBe(false)
  })

  it('offers calendar and rolling ranges and reloads on a new range', async () => {
    get.mockResolvedValueOnce(SAMPLE)
    const wrapper = mountView()
    await flushPromises()

    const buttons = wrapper.findAll('[role="group"][aria-label="Range"] button')
    expect(buttons.map(b => b.text())).toEqual(['Today', 'Yesterday', '7 days', '30 days', '90 days', 'Year'])
    expect(buttons.map(b => b.attributes('aria-pressed'))).toEqual(['false', 'false', 'false', 'true', 'false', 'false'])

    const second = deferred<typeof SAMPLE>()
    get.mockReturnValueOnce(second.promise)
    await buttons[4].trigger('click')
    expect(get).toHaveBeenLastCalledWith('/api/stats?workspace=personal&range=90')
    expect(buttons[4].attributes('aria-pressed')).toBe('true')
    expect(buttons[3].attributes('aria-pressed')).toBe('false')
    expect(wrapper.findAll('.usage-kpi-value').every(v => v.text() === '—')).toBe(true)
  })

  it('requests calendar days and labels each comparison and chart', async () => {
    get.mockResolvedValue(SAMPLE)
    const wrapper = mountView()
    await flushPromises()
    const buttons = wrapper.findAll('[role="group"][aria-label="Range"] button')
    await buttons[0].trigger('click')
    await flushPromises()
    expect(get).toHaveBeenLastCalledWith('/api/stats?workspace=personal&range=today')
    expect(wrapper.text()).toContain('vs yesterday')
    expect(wrapper.text()).toContain('Messages sent, today.')
    await buttons[1].trigger('click')
    await flushPromises()
    expect(get).toHaveBeenLastCalledWith('/api/stats?workspace=personal&range=yesterday')
    expect(wrapper.text()).toContain('vs the day before yesterday')
    expect(wrapper.text()).toContain('Messages sent, yesterday.')
  })

  it('ignores a response for a range that is no longer selected', async () => {
    const first = deferred<typeof SAMPLE>()
    get.mockReturnValueOnce(first.promise)
    const wrapper = mountView()
    await nextTick()

    get.mockResolvedValueOnce({ ...SAMPLE, totals: { ...SAMPLE.totals, chats_opened: 61 } })
    const buttons = wrapper.findAll('[role="group"][aria-label="Range"] button')
    await buttons[0].trigger('click')
    await flushPromises()

    first.resolve({ ...SAMPLE, totals: { ...SAMPLE.totals, chats_opened: 248 } })
    await flushPromises()

    expect(wrapper.findAll('.usage-kpi-value')[0].text()).toBe('61')
  })

  it('says when the load failed and retries', async () => {
    get.mockRejectedValueOnce(new Error('boom'))
    const wrapper = mountView()
    await flushPromises()

    expect(wrapper.find('.usage-error[role="alert"]').text()).toContain('Could not load usage. boom')
    expect(wrapper.findAll('.usage-kpi-value').every(v => v.text() === '—')).toBe(true)

    get.mockResolvedValueOnce(SAMPLE)
    await wrapper.find('.usage-retry').trigger('click')
    await flushPromises()

    expect(get).toHaveBeenCalledTimes(2)
    expect(wrapper.find('.usage-error').exists()).toBe(false)
    expect(wrapper.findAll('.usage-kpi-value')[0].text()).toBe('248')
  })

  it('reloads when the workspace changes', async () => {
    get.mockResolvedValue(SAMPLE)
    mountView()
    await flushPromises()

    useProjectStore().activeWorkspace = 'work'
    await nextTick()
    await flushPromises()

    expect(get).toHaveBeenLastCalledWith('/api/stats?workspace=work&range=30')
  })

  it('shows the breakdown under the totals', async () => {
    get.mockResolvedValue(SAMPLE)
    const wrapper = mountView()
    await flushPromises()

    const html = wrapper.html()
    expect(wrapper.find('.usage-breakdown').exists()).toBe(true)
    expect(html.indexOf('usage-breakdown')).toBeGreaterThan(html.indexOf('usage-totals'))
  })
})
