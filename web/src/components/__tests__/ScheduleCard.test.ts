// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createMemoryHistory, createRouter } from 'vue-router'
import ScheduleCard from '../ScheduleCard.vue'
import ChatTurnActivity from '../ChatTurnActivity.vue'
import { useTaskStore } from '../../stores/tasks'
import type { ChatMessage, Schedule } from '../../lib/types'

const live = (overrides: Partial<Schedule> = {}): Schedule => ({
  schedule_id: 'sch_1', title: 'Morning digest', prompt: 'Digest the inbox', daily_time_utc: '08:30',
  timezone_name: 'UTC', frequency: 'daily', workspace: 'personal', enabled: true, next_run: '2099-01-01T08:30:00Z',
  web_project_id: 'p1', web_chat_id: null, days_of_week: [], archive_policy: 'manual', chat_id: 0,
  created_at: '2026-01-01T00:00:00Z', last_triggered_on: '', thread_id: null, context_label: 'General',
  day_of_month: null, run_at_date: null, model: '', last_expected_run: null, missed: false, interval_minutes: 0,
  ...overrides,
}) as Schedule

const card = { id: 'sch_1', action: 'create' as const, title: 'Digest from result' }

function mountCard() {
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/:p(.*)*', component: { render: () => null } }] })
  return mount(ScheduleCard, { props: { card }, global: { plugins: [router] } })
}

describe('ScheduleCard', () => {
  let tasks: ReturnType<typeof useTaskStore>
  beforeEach(() => {
    setActivePinia(createPinia())
    tasks = useTaskStore()
  })

  it('shows the live title, cadence, next run, a link and an On switch', async () => {
    tasks.schedules = [live()]
    const fetch = vi.spyOn(tasks, 'fetchSchedules')
    const wrapper = mountCard()
    await flushPromises()
    expect(fetch).not.toHaveBeenCalled()
    expect(wrapper.classes()).toContain('schedule-card--active')
    expect(wrapper.get('.schedule-card-title').text()).toBe('Morning digest')
    const meta = wrapper.findAll('.schedule-card-meta').map(m => m.text())
    expect(meta[0]).toMatch(/^Created · Every day at \d\d:\d\d$/)
    expect(meta[1]).toMatch(/^Next /)
    expect(wrapper.get('a.schedule-card-main').attributes('href')).toBe('/schedules/sch_1')
    const toggle = wrapper.get('[role="switch"]')
    expect(toggle.attributes('aria-checked')).toBe('true')
  })

  it('pauses through the store and never runs anything', async () => {
    tasks.schedules = [live()]
    const update = vi.spyOn(tasks, 'updateSchedule').mockImplementation(async (_id, body) => {
      tasks.schedules = [live({ enabled: body.enabled as boolean })]
      return tasks.schedules[0]
    })
    const run = vi.spyOn(tasks, 'runScheduleNow')
    const wrapper = mountCard()
    await wrapper.get('[role="switch"]').trigger('click')
    await flushPromises()
    expect(update).toHaveBeenCalledWith('sch_1', { enabled: false })
    expect(run).not.toHaveBeenCalled()
    expect(wrapper.classes()).toContain('schedule-card--paused')
    expect(wrapper.findAll('.schedule-card-meta').map(m => m.text())).toContain('Paused')
    expect(wrapper.get('[role="switch"]').attributes('aria-checked')).toBe('false')
  })

  it('offers no pause switch on a chat-owned loop', async () => {
    tasks.schedules = [live({ frequency: 'interval', interval_minutes: 5, owner_chat_id: 'chat-1', web_chat_id: 'chat-1' } as Partial<Schedule>)]
    const wrapper = mountCard()
    await flushPromises()
    expect(wrapper.classes()).toContain('schedule-card--active')
    expect(wrapper.find('[role="switch"]').exists()).toBe(false)
    expect(wrapper.get('a.schedule-card-main').attributes('href')).toBe('/schedules/sch_1')
  })

  it('reports a failed toggle in place', async () => {
    tasks.schedules = [live()]
    vi.spyOn(tasks, 'updateSchedule').mockRejectedValue(new Error('schedule store is unreadable'))
    const wrapper = mountCard()
    await wrapper.get('[role="switch"]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[role="alert"]').text()).toBe('Could not pause: schedule store is unreadable')
  })

  it('says it is checking until a read settles, then Removed with no switch or link', async () => {
    let settle!: () => void
    vi.spyOn(tasks, 'fetchSchedules').mockImplementation(() => new Promise<void>(resolve => { settle = resolve }))
    const wrapper = mountCard()
    await flushPromises()
    expect(wrapper.classes()).toContain('schedule-card--loading')
    expect(wrapper.get('.schedule-card-meta').text()).toBe('Created · Checking schedule…')
    expect(wrapper.find('[role="switch"]').exists()).toBe(false)

    settle()
    await flushPromises()
    expect(wrapper.classes()).toContain('schedule-card--removed')
    expect(wrapper.get('.schedule-card-title').text()).toBe('Digest from result')
    expect(wrapper.get('.schedule-card-meta').text()).toBe('Created · Removed')
    expect(wrapper.find('[role="switch"]').exists()).toBe(false)
    expect(wrapper.find('a').exists()).toBe(false)
  })

  it('does not call it removed when the read failed', async () => {
    vi.spyOn(tasks, 'fetchSchedules').mockImplementation(async () => {
      tasks.scheduleLoadError = 'offline'
      throw new Error('offline')
    })
    const wrapper = mountCard()
    await flushPromises()
    expect(wrapper.classes()).toContain('schedule-card--unavailable')
    expect(wrapper.get('.schedule-card-meta').text()).toBe('Created · Could not load automations')
  })

  it('stays visible under a closed Activity line', async () => {
    tasks.schedules = [live()]
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/:p(.*)*', component: { render: () => null } }] })
    const steps: ChatMessage[] = [
      { role: 'system', content: '⚙ mcp__ciaobot__schedule', tool_name: '_activity', timestamp: '' },
      { role: 'system', content: 'Digest', tool_name: '_schedule', timestamp: '', schedule: card },
    ]
    const wrapper = mount(ChatTurnActivity, {
      props: { steps, open: false, outputsId: 'o', thinkingExpanded: false, renderMarkdown: t => t, renderActivityLine: l => l },
      global: { plugins: [router] },
    })
    expect(wrapper.find('.trace-body').exists()).toBe(false)
    await vi.dynamicImportSettled()
    expect(wrapper.findAll('.schedule-card')).toHaveLength(1)
  })
})
