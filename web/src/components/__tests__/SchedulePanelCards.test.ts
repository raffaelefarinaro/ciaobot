// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createMemoryHistory, createRouter } from 'vue-router'
import { defineComponent, h } from 'vue'
import type { Schedule } from '../../lib/types'
import { api } from '../../lib/api'
import { useTaskStore } from '../../stores/tasks'
import { useProjectStore } from '../../stores/projects'
import { useWebhookStore } from '../../stores/webhooks'
import SwipeRow from '../SwipeRow.vue'

const confirmMock = vi.fn(async (_message: string) => true)
vi.mock('../../lib/confirm', () => ({ askConfirm: (message: string) => confirmMock(message), pendingConfirm: { value: null } }))

const Stub = defineComponent({ render: () => h('div') })
const ModelSelectorStub = defineComponent({
  props: ['modelValue', 'sections', 'placeholder', 'emptyPlaceholder'],
  render() { return h('div') },
})

function makeSchedule(overrides: Partial<Schedule> = {}): Schedule {
  return {
    schedule_id: 'sched-1',
    daily_time_utc: '00:30',
    prompt: 'Sprint review and planning.',
    chat_id: 0,
    created_at: '2026-01-01T00:00:00Z',
    timezone_name: 'Europe/Zurich',
    last_triggered_on: '',
    days_of_week: ['sat'],
    thread_id: null,
    context_label: 'General',
    frequency: 'weekly',
    day_of_month: null,
    run_at_date: null,
    web_chat_id: null,
    web_project_id: 'proj-1',
    workspace: 'work',
    model: 'opus',
    provider: 'claude',
    next_run: '2026-08-15T00:30:00Z',
    last_expected_run: null,
    missed: false,
    enabled: true,
    archive_policy: 'auto',
    title: 'Sprint review and planning',
    ...overrides,
  } as Schedule
}

/** A chat-owned loop: interval cadence bound to, and owned by, one chat. */
function loopSchedule(overrides: Partial<Schedule> = {}): Schedule {
  return makeSchedule({
    title: 'Watch the build',
    frequency: 'interval',
    interval_minutes: 5,
    daily_time_utc: '',
    web_project_id: null,
    web_chat_id: 'chat-a',
    owner_chat_id: 'chat-a',
    expires_at: '2099-01-01T00:00:00Z',
    max_runs: 10,
    run_count: 3,
    context_label: 'Build chat',
    ...overrides,
  })
}

/** Cards are addressed by their uppercase heading, e.g. "Schedule". */
function card(wrapper: VueWrapper, name: string) {
  const found = wrapper.findAll('.prop-card').find(
    section => section.find('.prop-card-name').text() === name,
  )
  if (!found) throw new Error(`no "${name}" card rendered`)
  return found
}

// The panel listens for Escape on `document`, so a wrapper left mounted would
// keep reacting to key events fired by later tests.
const mounted: VueWrapper[] = []

async function mountPanel(
  schedule = makeSchedule(),
  peek = false,
  prepare?: (store: ReturnType<typeof useTaskStore>) => void,
): Promise<VueWrapper> {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', component: Stub },
      { path: '/chat/:chatId?', name: 'chat-detail', component: Stub },
      { path: '/schedules/:scheduleId?', name: 'schedules', component: Stub },
      { path: '/artifacts/:artifactId', component: Stub },
    ],
  })
  await router.push(`/schedules/${schedule.schedule_id}`)
  await router.isReady()

  const store = useTaskStore()
  store.schedules = [schedule]
  store.schedulesLoaded = true
  store.scheduleLoadError = ''
  store.fetchSchedules = vi.fn(async () => {})
  store.fetchModels = vi.fn(async () => ({ status: 'success' as const, workspace: 'work', generation: 0 }))
  store.updateSchedule = vi.fn(async () => schedule)
  prepare?.(store)

  const projectStore = useProjectStore()
  projectStore.activeWorkspace = 'work'

  const { default: SchedulePanel } = await import('../SchedulePanel.vue')
  const wrapper = mount(SchedulePanel, {
    props: peek ? { peekTarget: { id: schedule.schedule_id, workspace: 'work' } } : {},
    global: { plugins: [router], stubs: { ModelSelector: ModelSelectorStub, PaneHeader: false } },
  })
  await flushPromises()
  mounted.push(wrapper)
  return wrapper
}

describe('SchedulePanel property cards', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    confirmMock.mockClear()
    confirmMock.mockResolvedValue(true)
  })

  afterEach(() => {
    while (mounted.length) mounted.pop()?.unmount()
    vi.restoreAllMocks()
  })

  it('scopes the list and new weekly routine to one artifact, keeping paused siblings visible', async () => {
    const row = makeSchedule({ artifact_id: 'report', web_project_id: null, context_label: 'Revenue' })
    const get = vi.spyOn(api, 'get').mockResolvedValue({ artifacts: [
      { id: 'report', title: 'Revenue', archived: false },
      { id: 'old', title: 'Archived', archived: true },
    ] })
    const post = vi.spyOn(api, 'post').mockResolvedValue({ ...row, schedule_id: 'created' })
    const wrapper = await mountPanel(row, false, store => {
      store.schedules.push({ ...row, schedule_id: 'second', title: 'Month end', enabled: false },
        makeSchedule({ schedule_id: 'other', title: 'Unrelated', missed: true }))
    })
    await wrapper.vm.$router.push('/schedules?artifact_id=report')
    await flushPromises()
    expect(get).toHaveBeenCalledWith('/api/artifacts?workspace=work')
    expect(wrapper.findAll('.automation-row').map(r => r.attributes('href'))).toEqual([
      '/schedules/sched-1?artifact_id=report', '/schedules/second?artifact_id=report',
    ])
    expect(wrapper.text()).toContain('Month end')
    expect(wrapper.text()).not.toContain('Unrelated')
    expect(wrapper.find('.ov-run-all').exists()).toBe(false)
    await wrapper.get('.automations-new').trigger('click')
    expect(wrapper.emitted('new')).toHaveLength(1)
    await wrapper.setProps({ showNew: true })
    await flushPromises()
    expect(wrapper.get<HTMLSelectElement>('#nsf-target').element.value).toBe('artifact:report')
    expect(wrapper.get('#nsf-target').text()).not.toContain('Archived')
    expect(wrapper.get<HTMLTextAreaElement>('#nsf-prompt').element.value).toContain('Refresh this artifact')
    await wrapper.get('#nsf-time').setValue('08:00')
    await wrapper.get('.nsf-day[aria-label="Monday"]').trigger('click')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(post).toHaveBeenCalledWith('/api/schedules', expect.objectContaining({
      artifact_id: 'report', workspace: 'work', frequency: 'weekly', days_of_week: ['mon'], time: '08:00',
    }))
    for (const key of ['web_project_id', 'web_chat_id', 'chat_id', 'thread_id']) {
      expect(post.mock.calls[0]?.[1]).not.toHaveProperty(key)
    }
    await wrapper.setProps({ showNew: false })
    await flushPromises()
    expect(wrapper.findAll('.automation-row')).toHaveLength(3)
  })

  it('keeps the artifact when editing time and exclusively targets the new artifact when retargeting', async () => {
    vi.spyOn(api, 'get').mockResolvedValue({ artifacts: [
      { id: 'report', title: 'Revenue' }, { id: 'other', title: 'Forecast' },
    ] })
    const wrapper = await mountPanel(makeSchedule({ artifact_id: 'report', web_project_id: null, context_label: 'Revenue' }))
    expect(card(wrapper, 'Where it runs').get('a').attributes('href')).toBe('/schedules?artifact_id=report')
    await card(wrapper, 'When').get('.card-edit').trigger('click')
    await card(wrapper, 'When').get('input[type="time"]').setValue('09:15')
    await card(wrapper, 'When').get('.btn-primary').trigger('click')
    await flushPromises()
    await card(wrapper, 'Where it runs').get('.card-edit').trigger('click')
    await flushPromises()
    const select = card(wrapper, 'Where it runs').get<HTMLSelectElement>('select[aria-label="Deliver to"]')
    expect(select.element.value).toBe('artifact:report')
    await select.setValue('artifact:other')
    await card(wrapper, 'Where it runs').get('.btn-primary').trigger('click')
    await flushPromises()
    const calls = vi.mocked(useTaskStore().updateSchedule).mock.calls
    expect(calls[0]?.[1]).toMatchObject({ artifact_id: 'report', time: '09:15' })
    expect(calls[1]?.[1]).toMatchObject({ artifact_id: 'other' })
    for (const [, body] of calls) {
      for (const key of ['web_project_id', 'web_chat_id', 'chat_id', 'thread_id']) expect(body).not.toHaveProperty(key)
    }
  })

  it.each([
    ['artifact:other', 'other', '?artifact_id=other'],
    ['proj:general', '', ''],
  ])('returns to the correct list after retargeting a filtered routine to %s', async (target, artifactId, query) => {
    vi.spyOn(api, 'get').mockResolvedValue({ artifacts: [
      { id: 'report', title: 'Revenue' }, { id: 'other', title: 'Forecast' },
    ] })
    const row = makeSchedule({ artifact_id: 'report', web_project_id: null })
    const wrapper = await mountPanel(row)
    const router = wrapper.vm.$router
    await router.replace('/schedules/sched-1?artifact_id=report')
    const projects = useProjectStore()
    projects.projects = [{ project_id: 'general', name: 'General', workspace: 'work' }] as typeof projects.projects
    const store = useTaskStore()
    vi.mocked(store.updateSchedule).mockRejectedValueOnce(new Error('offline')).mockImplementationOnce(async () => {
      const saved = { ...row, artifact_id: artifactId, web_project_id: artifactId ? null : 'general' }
      store.schedules = [saved]
      return saved
    })
    await card(wrapper, 'Where it runs').get('.card-edit').trigger('click')
    await flushPromises()
    const delivery = card(wrapper, 'Where it runs')
    await delivery.get('select[aria-label="Deliver to"]').setValue(target)
    await delivery.get('.btn-primary').trigger('click')
    await flushPromises()
    expect(router.currentRoute.value.fullPath).toBe('/schedules/sched-1?artifact_id=report')
    await delivery.get('.btn-primary').trigger('click')
    await flushPromises()
    expect(router.currentRoute.value.fullPath).toBe(`/schedules/sched-1${query}`)
    await wrapper.get('.close-btn').trigger('click')
    await flushPromises()
    expect(router.currentRoute.value.fullPath).toBe(`/schedules${query}`)
    expect(wrapper.findAll('.automation-row')).toHaveLength(1)
  })

  it('joins a schedule read already in flight instead of starting another on mount', async () => {
    await mountPanel(makeSchedule(), false, store => {
      store.schedulesLoaded = false
      store.scheduleLoading = true
    })
    expect(useTaskStore().fetchSchedules).not.toHaveBeenCalled()
  })

  it('polls schedules every 30 s only while the tab is visible', async () => {
    vi.useFakeTimers()
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    try {
      await mountPanel()
      const fetchSchedules = vi.mocked(useTaskStore().fetchSchedules)
      fetchSchedules.mockClear()
      vi.advanceTimersByTime(30_000)
      expect(fetchSchedules).toHaveBeenCalledTimes(1)

      visibility.mockReturnValue('hidden')
      vi.advanceTimersByTime(90_000)
      expect(fetchSchedules).toHaveBeenCalledTimes(1)

      visibility.mockReturnValue('visible')
      document.dispatchEvent(new Event('visibilitychange'))
      expect(fetchSchedules).toHaveBeenCalledTimes(2)
    } finally {
      visibility.mockRestore()
      vi.useRealTimers()
    }
  })

  it('uses the revision at edit start even after a refresh', async () => {
    const wrapper = await mountPanel(makeSchedule({ revision: 'r1' }))
    await card(wrapper, 'When').find('.card-edit').trigger('click')
    useTaskStore().schedules = [makeSchedule({ revision: 'r2' })]
    await card(wrapper, 'When').find('input[type="time"]').setValue('10:00')
    await card(wrapper, 'When').find('.btn-primary').trigger('click')
    await flushPromises()
    expect(useTaskStore().updateSchedule).toHaveBeenCalledWith('sched-1', expect.objectContaining({ revision: 'r1' }))
  })

  it('edits a one-off date in the When card', async () => {
    const wrapper = await mountPanel()
    await card(wrapper, 'When').find('.card-edit').trigger('click')
    await card(wrapper, 'When').find('select').setValue('once')
    await card(wrapper, 'When').find('input[type="date"]').setValue('2999-01-01')
    await card(wrapper, 'When').find('.btn-primary').trigger('click')
    await flushPromises()
    expect(useTaskStore().updateSchedule).toHaveBeenCalledWith('sched-1', expect.objectContaining({ frequency: 'once', run_at_date: '2999-01-01' }))
  })

  it('keeps a conflicting draft and requires restarting the edit', async () => {
    const wrapper = await mountPanel(makeSchedule({ revision: 'r1' }), true)
    const store = useTaskStore()
    vi.mocked(store.updateSchedule).mockRejectedValueOnce({ status: 409 })
    await card(wrapper, 'When').find('.card-edit').trigger('click')
    await card(wrapper, 'When').find('input[type="time"]').setValue('10:00')
    await card(wrapper, 'When').find('.btn-primary').trigger('click')
    await flushPromises()
    expect(card(wrapper, 'When').find<HTMLInputElement>('input[type="time"]').element.value).toBe('10:00')
    expect(wrapper.text()).toContain('This automation changed')
    expect(card(wrapper, 'When').find('.btn-primary').attributes('disabled')).toBeDefined()
  })

  it('refuses to close a dirty peek and does not switch workspaces for a foreign row', async () => {
    const wrapper = await mountPanel(makeSchedule(), true)
    await card(wrapper, 'When').find('.card-edit').trigger('click')
    await card(wrapper, 'When').find('input[type="time"]').setValue('10:00')
    confirmMock.mockResolvedValueOnce(false)
    expect(await (wrapper.vm as unknown as { requestClose(): Promise<boolean> }).requestClose()).toBe(false)
    expect(wrapper.emitted('close')).toBeUndefined()
    expect(useProjectStore().activeWorkspace).toBe('work')
    useTaskStore().schedules = [makeSchedule({ workspace: 'other' })]
    await flushPromises()
    expect(wrapper.text()).toContain('unavailable in this workspace')
    expect(useProjectStore().activeWorkspace).toBe('work')
  })

  it('moves delivery from a peek without switching the chat workspace', async () => {
    const wrapper = await mountPanel(makeSchedule({ revision: 'r1', model: '', provider: '' }), true)
    const projects = useProjectStore()
    projects.workspaces = [{ name: 'work' }, { name: 'personal' }] as typeof projects.workspaces
    projects.workspaceRegistryStatus = 'ready'
    const store = useTaskStore()
    vi.mocked(store.updateSchedule).mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(makeSchedule({ workspace: 'personal', revision: 'r2' }))
    await card(wrapper, 'Where it runs').find('.card-edit').trigger('click')
    await card(wrapper, 'Where it runs').find('select').setValue('personal')
    await card(wrapper, 'Where it runs').find('.btn-primary').trigger('click')
    await flushPromises()
    expect(wrapper.emitted('close')).toBeUndefined()
    expect(projects.activeWorkspace).toBe('work')
    await card(wrapper, 'Where it runs').find('.btn-primary').trigger('click')
    await flushPromises()
    expect(store.updateSchedule).toHaveBeenLastCalledWith('sched-1', expect.objectContaining({ workspace: 'personal', revision: 'r1' }), expect.any(Symbol))
    expect(wrapper.emitted('close')).toHaveLength(1)
    expect(projects.activeWorkspace).toBe('work')
  })

  it('shows the schedule command in the read view', async () => {
    const wrapper = await mountPanel(makeSchedule({ command: './scripts/sync.sh | tee log' }))
    expect(wrapper.find('.full-command').text()).toBe('./scripts/sync.sh | tee log')
  })

  it('shows no command block when the schedule has none', async () => {
    const wrapper = await mountPanel()
    expect(wrapper.find('.full-command').exists()).toBe(false)
    await wrapper.get('.prompt-actions button:last-child').trigger('click')
    expect(wrapper.get<HTMLInputElement>('.schedule-command').element.value).toBe('')
    await wrapper.get('.content-form textarea[id$="-prompt"]').setValue('Review pull requests.')
    await wrapper.get('.content-form .btn-primary').trigger('click')
    const changes = vi.mocked(useTaskStore().updateSchedule).mock.calls[0]?.[1]
    expect(changes).toMatchObject({ prompt: 'Review pull requests.' })
    expect(changes).not.toHaveProperty('command')
  })

  it('adds a command to an automation that had none', async () => {
    const wrapper = await mountPanel()
    await wrapper.get('.prompt-actions button:last-child').trigger('click')
    await wrapper.get('.schedule-command').setValue('./scripts/check.sh')
    await wrapper.get('.content-form .btn-primary').trigger('click')
    expect(useTaskStore().updateSchedule).toHaveBeenCalledWith('sched-1', expect.objectContaining({ command: './scripts/check.sh' }))
  })

  it.each(['./scripts/check.sh', ''])('lets the operator change or clear an existing command to "%s"', async command => {
    const wrapper = await mountPanel(makeSchedule({ command: './scripts/sync.sh' }))
    await wrapper.get('.prompt-actions button:last-child').trigger('click')
    const field = wrapper.get<HTMLInputElement>('.schedule-command')
    expect(field.element.value).toBe('./scripts/sync.sh')
    await field.setValue(command)
    await wrapper.get('.content-form .btn-primary').trigger('click')
    expect(useTaskStore().updateSchedule).toHaveBeenCalledWith('sched-1', expect.objectContaining({ command }))
  })

  it('groups the properties into When, Where it runs, Model and Results sections', async () => {
    const wrapper = await mountPanel()
    const names = wrapper.findAll('.prop-card-name').map(n => n.text())
    expect(names).toEqual(['When', 'Where it runs', 'Model', 'Results'])
  })

  it('keeps the other cards readable while one card is being edited', async () => {
    const wrapper = await mountPanel()
    await card(wrapper, 'When').find('.card-edit').trigger('click')

    expect(card(wrapper, 'When').find('.card-form').exists()).toBe(true)
    // The untouched cards still render their values, not inputs.
    expect(card(wrapper, 'Where it runs').find('.card-form').exists()).toBe(false)
    expect(card(wrapper, 'Where it runs').find('.prop-rows').exists()).toBe(true)
    expect(card(wrapper, 'Model').find('.prop-rows').exists()).toBe(true)
  })

  it('always offers a visible Cancel inside the card being edited', async () => {
    const wrapper = await mountPanel()
    await card(wrapper, 'Model').find('.card-edit').trigger('click')

    const actions = card(wrapper, 'Model').find('.card-actions')
    expect(actions.exists()).toBe(true)
    expect(actions.text()).toContain('Cancel')
  })

  it('keeps archive behavior editable in the Advanced card', async () => {
    const wrapper = await mountPanel()
    await card(wrapper, 'Results').find('.card-edit').trigger('click')

    await card(wrapper, 'Results').find('select').setValue('manual')
    expect(card(wrapper, 'Results').find('.card-actions .btn-primary').attributes('disabled')).toBeUndefined()
    await card(wrapper, 'Results').find('.card-actions .btn-primary').trigger('click')
    await flushPromises()

    expect(useTaskStore().updateSchedule).toHaveBeenCalledWith(
      'sched-1',
      expect.objectContaining({ archive_policy: 'manual' }),
    )
  })

  it('keeps the header actions in place while editing', async () => {
    const wrapper = await mountPanel()
    const headerText = () => wrapper.findAll('.btn-small').map(b => b.text()).join(' ')
    expect(headerText()).toContain('Run now')

    await card(wrapper, 'When').find('.card-edit').trigger('click')
    expect(headerText()).toContain('Run now')
    expect(headerText()).toContain('Pause')
  })

  it('disables Save until something actually changes, then enables it', async () => {
    const wrapper = await mountPanel()
    await card(wrapper, 'When').find('.card-edit').trigger('click')

    const save = () => card(wrapper, 'When').find('.card-actions .btn-primary')
    expect(save().attributes('disabled')).toBeDefined()
    expect(card(wrapper, 'When').find('.dirty-flag').exists()).toBe(false)

    await card(wrapper, 'When').find('input[type="time"]').setValue('07:45')
    expect(save().attributes('disabled')).toBeUndefined()
    expect(card(wrapper, 'When').find('.dirty-flag').exists()).toBe(true)
  })

  it('leaves edit mode on Escape without confirming when nothing changed', async () => {
    const wrapper = await mountPanel()
    await card(wrapper, 'Where it runs').find('.card-edit').trigger('click')
    expect(card(wrapper, 'Where it runs').find('.card-form').exists()).toBe(true)

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    await flushPromises()

    expect(confirmMock).not.toHaveBeenCalled()
    expect(card(wrapper, 'Where it runs').find('.card-form').exists()).toBe(false)
  })

  it('confirms before discarding unsaved changes on Escape', async () => {
    const wrapper = await mountPanel()
    await card(wrapper, 'When').find('.card-edit').trigger('click')
    await card(wrapper, 'When').find('input[type="time"]').setValue('07:45')

    confirmMock.mockResolvedValue(false)
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    await flushPromises()

    expect(confirmMock).toHaveBeenCalled()
    // Declining the confirm keeps the user in the form with their edit intact.
    expect(card(wrapper, 'When').find('.card-form').exists()).toBe(true)

    confirmMock.mockResolvedValue(true)
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    await flushPromises()
    expect(card(wrapper, 'When').find('.card-form').exists()).toBe(false)
  })

  it('saves only through the edited card and closes it', async () => {
    const wrapper = await mountPanel()
    const store = useTaskStore()

    await card(wrapper, 'When').find('.card-edit').trigger('click')
    await card(wrapper, 'When').find('input[type="time"]').setValue('07:45')
    await card(wrapper, 'When').find('.card-actions .btn-primary').trigger('click')
    await flushPromises()

    expect(store.updateSchedule).toHaveBeenCalledWith(
      'sched-1',
      expect.objectContaining({ time: '07:45', prompt: 'Sprint review and planning.' }),
    )
    expect(card(wrapper, 'When').find('.card-form').exists()).toBe(false)
  })

  it('withdraws the other edit entry points while one card is open', async () => {
    const wrapper = await mountPanel()
    expect(wrapper.findAll('.card-edit')).toHaveLength(4)

    await card(wrapper, 'When').find('.card-edit').trigger('click')

    // Opening another card would re-seed editData and silently drop the edits
    // in progress, so no other card offers an entry point until this one closes.
    expect(wrapper.findAll('.card-edit')).toHaveLength(0)
    expect(wrapper.find('.prompt-actions').text()).not.toContain('Edit')

    await card(wrapper, 'When').find('.card-actions .btn-chip').trigger('click')
    await flushPromises()
    expect(wrapper.findAll('.card-edit')).toHaveLength(4)
  })

  it('limits system routines to the Engine and Advanced edit cards', async () => {
    const wrapper = await mountPanel(makeSchedule({ scope: 'system' }))
    // Title, cadence, and delivery target are fixed for a system routine;
    // only the engine override and archive behavior are editable.
    expect(card(wrapper, 'When').find('.card-edit').exists()).toBe(false)
    expect(card(wrapper, 'Where it runs').find('.card-edit').exists()).toBe(false)
    expect(card(wrapper, 'Model').find('.card-edit').exists()).toBe(true)
    expect(card(wrapper, 'Results').find('.card-edit').exists()).toBe(true)
    // …but the system workspace switcher is still reachable.
    expect(card(wrapper, 'Where it runs').find('.system-workspace-control').exists()).toBe(true)
  })

  it('does not save a system routine move when the workspace guard declines', async () => {
    const wrapper = await mountPanel(makeSchedule({ scope: 'system', workspace: 'work' }))
    const projects = useProjectStore()
    projects.workspaces = [{ name: 'work' }, { name: 'personal' }] as typeof projects.workspaces
    projects.workspaceRegistryStatus = 'ready'
    projects.registerWorkspaceSwitchGuard(async () => false)
    const select = wrapper.get<HTMLSelectElement>('.system-workspace-control select')
    await select.setValue('personal')
    await flushPromises()
    expect(useTaskStore().updateSchedule).not.toHaveBeenCalled()
    expect(projects.activeWorkspace).toBe('work')
    expect(select.element.value).toBe('work')
    expect(useTaskStore().schedules[0]).toMatchObject({ workspace: 'work', model: 'opus', provider: 'claude' })
  })

  it('does not save a system routine without an override when the workspace guard declines', async () => {
    const wrapper = await mountPanel(makeSchedule({ scope: 'system', model: '', provider: '' }))
    const projects = useProjectStore()
    projects.workspaces = [{ name: 'work' }, { name: 'personal' }] as typeof projects.workspaces
    projects.workspaceRegistryStatus = 'ready'
    projects.registerWorkspaceSwitchGuard(async () => false)
    const select = wrapper.get<HTMLSelectElement>('.system-workspace-control select')
    await select.setValue('personal')
    await flushPromises()
    expect(useTaskStore().updateSchedule).not.toHaveBeenCalled()
    expect(select.element.value).toBe('work')
    expect(projects.activeWorkspace).toBe('work')
    expect(confirmMock).not.toHaveBeenCalled()
  })

  it('reports a failed system routine save after switching without changing the saved routine', async () => {
    const wrapper = await mountPanel(makeSchedule({ scope: 'system', workspace: 'work' }))
    const projects = useProjectStore()
    projects.workspaces = [{ name: 'work' }, { name: 'personal' }] as typeof projects.workspaces
    projects.workspaceRegistryStatus = 'ready'
    let reject!: (error: Error) => void
    vi.mocked(useTaskStore().updateSchedule).mockReturnValueOnce(new Promise((_, fail) => { reject = fail }))
    const select = wrapper.get<HTMLSelectElement>('.system-workspace-control select')
    await select.setValue('personal')
    await flushPromises()
    expect(projects.activeWorkspace).toBe('personal')
    expect(select.attributes('disabled')).toBeDefined()
    expect(wrapper.get('[role="status"]').text()).toContain('Moving routine')
    expect(useTaskStore().updateSchedule).toHaveBeenCalledWith('sched-1', { workspace: 'personal', model: '', provider: '' }, expect.any(Symbol))
    reject(new Error('offline'))
    await flushPromises()
    expect(wrapper.get('[role="alert"]').text()).toContain('offline')
    expect(select.element.value).toBe('work')
    expect(useTaskStore().schedules[0]).toMatchObject({ workspace: 'work', model: 'opus', provider: 'claude' })
  })

  it('switches before saving a system routine without a model override', async () => {
    const schedule = makeSchedule({ scope: 'system', workspace: 'work', model: '', provider: '' })
    const wrapper = await mountPanel(schedule)
    const projects = useProjectStore()
    projects.workspaces = [{ name: 'work' }, { name: 'personal' }] as typeof projects.workspaces
    projects.workspaceRegistryStatus = 'ready'
    const store = useTaskStore()
    vi.mocked(store.updateSchedule).mockImplementationOnce(async (_id, updates) => {
      expect(projects.activeWorkspace).toBe('personal')
      const saved = { ...schedule, ...updates } as Schedule
      store.schedules = [saved]
      return saved
    })
    await wrapper.get('.system-workspace-control select').setValue('personal')
    await flushPromises()
    expect(store.updateSchedule).toHaveBeenCalledWith('sched-1', { workspace: 'personal' }, expect.any(Symbol))
    expect(projects.activeWorkspace).toBe('personal')
    expect(confirmMock).not.toHaveBeenCalled()
  })

  it('does not save if the workspace changes while a system routine guard is pending', async () => {
    const wrapper = await mountPanel(makeSchedule({ scope: 'system', workspace: 'work' }))
    const projects = useProjectStore()
    projects.workspaces = [{ name: 'work' }, { name: 'personal' }] as typeof projects.workspaces
    projects.workspaceRegistryStatus = 'ready'
    let allow!: (value: boolean) => void
    projects.registerWorkspaceSwitchGuard(() => new Promise(resolve => { allow = resolve }))
    const select = wrapper.get<HTMLSelectElement>('.system-workspace-control select')
    await select.setValue('personal')
    await flushPromises()
    expect(select.attributes('disabled')).toBeDefined()
    projects.activeWorkspace = 'personal'
    projects.activeWorkspace = 'work'
    allow(true)
    await flushPromises()
    expect(useTaskStore().updateSchedule).not.toHaveBeenCalled()
    expect(select.element.value).toBe('work')
  })

  it.each(['system', 'user'] as const)('does not force the workspace back when the same %s schedule is refreshed', async scope => {
    const wrapper = await mountPanel(makeSchedule({ scope, workspace: 'work' }))
    const projects = useProjectStore()
    projects.activeWorkspace = 'personal'
    const store = useTaskStore()
    store.schedules = [{ ...store.schedules[0], title: 'Refreshed' }]
    await flushPromises()
    expect(projects.activeWorkspace).toBe('personal')
    expect(wrapper.text()).toContain('Refreshed')
  })

  it('loads a cold model catalog when editing a system routine and gives it to the picker', async () => {
    const wrapper = await mountPanel(makeSchedule({ scope: 'system' }))
    const store = useTaskStore()
    const models = {
      models: ['claude-sonnet-4-5'],
      default: 'claude-sonnet-4-5',
      provider_models: { claude: ['claude-sonnet-4-5'] },
      provider_defaults: { claude: 'claude-sonnet-4-5' },
    }
    store.fetchModels = vi.fn(async () => {
      store.models = models
      return { status: 'success' as const, workspace: 'work', generation: 0 }
    })

    await card(wrapper, 'Model').find('.card-edit').trigger('click')
    await flushPromises()

    expect(store.fetchModels).toHaveBeenCalledOnce()
    const selector = wrapper.findComponent(ModelSelectorStub)
    expect(selector.exists()).toBe(true)
    expect(selector.props('sections')).toEqual([
      expect.objectContaining({ models: ['claude-sonnet-4-5'] }),
    ])
  })

  it('fetches a cold model catalog for an ordinary schedule Model edit', async () => {
    const wrapper = await mountPanel()
    const store = useTaskStore()
    store.fetchModels = vi.fn(async () => ({ status: 'success' as const, workspace: 'work', generation: 0 }))

    await card(wrapper, 'Model').find('.card-edit').trigger('click')

    expect(store.fetchModels).toHaveBeenCalledOnce()
  })

  it('reuses a cached model catalog for a Model edit', async () => {
    const wrapper = await mountPanel()
    const store = useTaskStore()
    store.models = {
      models: ['claude-sonnet-4-5'],
      default: 'claude-sonnet-4-5',
      provider_models: { claude: ['claude-sonnet-4-5'] },
      provider_defaults: { claude: 'claude-sonnet-4-5' },
    }
    store.fetchModels = vi.fn(async () => ({ status: 'success' as const, workspace: 'work', generation: 0 }))

    await card(wrapper, 'Model').find('.card-edit').trigger('click')

    expect(store.fetchModels).not.toHaveBeenCalled()
  })

  it('does not fetch models for a chat-bound interval Model edit', async () => {
    const wrapper = await mountPanel(makeSchedule({
      frequency: 'interval',
      interval_minutes: 10,
      web_chat_id: 'chat-1',
      web_project_id: null,
    }))
    const store = useTaskStore()
    store.fetchModels = vi.fn(async () => ({ status: 'success' as const, workspace: 'work', generation: 0 }))

    await card(wrapper, 'Model').find('.card-edit').trigger('click')

    expect(store.fetchModels).not.toHaveBeenCalled()
  })
  // ── Interval cadence (the primitive that replaced loops) ──

  it('shows the cadence and a status row instead of a time of day', async () => {
    const wrapper = await mountPanel(makeSchedule({
      frequency: 'interval',
      interval_minutes: 15,
      daily_time_utc: '',
      web_chat_id: 'chat-1',
      web_project_id: null,
      last_status: 'busy',
      next_run: '2020-01-01T00:00:00Z',
    }))
    const scheduleCard = card(wrapper, 'When')
    const rows = scheduleCard.findAll('.prop-row').map(r => r.text())
    expect(rows.some(r => r.includes('Every 15 min'))).toBe(true)
    // No time of day: interval cadence has none, and an empty "At" row read as
    // a schedule with a broken time.
    expect(rows.some(r => r.startsWith('At'))).toBe(false)
    // last_status is the health report; the missed-run check cannot speak for
    // a relative cadence.
    expect(rows.some(r => r.includes('waiting — chat busy'))).toBe(true)
    // An overdue interval is not rendered as an absolute past time.
    expect(rows.some(r => r.includes('when the chat is free'))).toBe(true)
  })

  it.each(['error', 'retrying'] as const)('opens the existing %s run without dispatching, including from the phone menu', async last_status => {
    useProjectStore().chats = [{ chat_id: 'result' }] as never
    const wrapper = await mountPanel(makeSchedule({
      last_status, last_run_chat_id: 'result', scope: 'system',
    }))
    const run = vi.spyOn(useTaskStore(), 'runScheduleNow').mockResolvedValue({ schedule_id: 'sched-1' })
    const push = vi.spyOn(wrapper.vm.$router, 'push').mockResolvedValue()
    expect(wrapper.get('.header-run').text()).toBe('Open run chat')
    await wrapper.get('.header-run').trigger('click')
    expect(push).toHaveBeenCalledWith('/chat/result')
    const menu = async () => {
      await wrapper.get('[aria-label^="More automation actions"]').trigger('click')
      await flushPromises()
      return Array.from(document.body.querySelectorAll<HTMLButtonElement>('.item-header-menu button'))
    }
    const primary = (await menu()).find(b => b.textContent === 'Open run chat')!
    primary.click()
    await flushPromises()
    expect(push).toHaveBeenCalledTimes(2)
    expect(run).not.toHaveBeenCalled()
    const fresh = (await menu()).find(b => b.textContent === 'Start new run')!
    if (last_status === 'retrying') {
      expect(fresh).toBeUndefined()
      return
    }
    fresh.click()
    await flushPromises()
    expect(run).toHaveBeenCalledExactlyOnceWith('sched-1')
  })

  it.each(['interval', 'weekly'] as const)('uses Run now for a failed fixed %s target but opens its pending retry', async frequency => {
    useProjectStore().chats = [{ chat_id: 'fixed' }] as never
    const wrapper = await mountPanel(makeSchedule({
      frequency, web_chat_id: 'fixed', web_project_id: null, last_run_chat_id: 'fixed',
      last_status: 'error', missed: frequency === 'weekly', missed_reason: frequency === 'weekly' ? 'failed' : null,
    }))
    const store = useTaskStore()
    const run = vi.spyOn(store, 'runScheduleNow').mockResolvedValue({ schedule_id: 'sched-1' })
    expect(wrapper.get('.header-run').text()).toBe('Run now')
    expect(wrapper.text()).not.toContain('retry in the same chat')
    await wrapper.get('.header-run').trigger('click')
    await flushPromises()
    expect(run).toHaveBeenCalledExactlyOnceWith('sched-1')

    Object.assign(store.schedules[0], { last_status: 'retrying', missed: false, missed_reason: null })
    await flushPromises()
    expect(wrapper.get('.header-run').text()).toBe('Open run chat')
    await wrapper.get('.header-run').trigger('click')
    await flushPromises()
    expect(wrapper.vm.$route.path).toBe('/chat/fixed')
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('drops result links on archive and offers a confirmed fresh run from detail', async () => {
    const projects = useProjectStore()
    projects.chats = [{ chat_id: 'result', archived: false }] as never
    const wrapper = await mountPanel(makeSchedule({ last_status: 'error', last_run_chat_id: 'result' }))
    expect(wrapper.get('.header-run').text()).toBe('Open run chat')
    projects.chats[0].archived = true
    await flushPromises()
    expect(wrapper.find('a[href="/chat/result"]').exists()).toBe(false)
    expect(wrapper.get('.header-run').text()).toBe('Run now')
    const run = vi.spyOn(useTaskStore(), 'runScheduleNow')
    confirmMock.mockResolvedValueOnce(false)
    await wrapper.get('.header-run').trigger('click')
    await flushPromises()
    expect(confirmMock).toHaveBeenCalledWith(expect.stringMatching(/may duplicate/i))
    expect(run).not.toHaveBeenCalled()
  })

  it('shows a status row for a wall-clock entry whose last dispatch failed', async () => {
    // A dispatch failure stamps last_status on the row (issue #407). The
    // missed badge says a slot went unserved; this row says why, and without
    // it the failure sat in the job log with nothing visible anywhere.
    const wrapper = await mountPanel(makeSchedule({
      frequency: 'daily',
      daily_time_utc: '08:00',
      last_status: 'error',
    }))
    const rows = card(wrapper, 'When').findAll('.prop-row').map(r => r.text())
    expect(rows.some(r => r.includes('last run failed'))).toBe(true)
    expect(wrapper.get('.header-run').text()).toBe('Run now')
  })

  it('shows a retrying status row and state for a wall-clock entry', async () => {
    const wrapper = await mountPanel(makeSchedule({
      frequency: 'daily',
      daily_time_utc: '08:00',
      last_status: 'retrying',
    }))
    const rows = card(wrapper, 'When').findAll('.prop-row').map(r => r.text())
    expect(rows.some(r => r.includes('retrying automatically'))).toBe(true)
    expect(wrapper.text()).toContain('Retrying')
  })

  it('hides the status row for a healthy wall-clock entry', async () => {
    const wrapper = await mountPanel(makeSchedule({
      frequency: 'daily',
      daily_time_utc: '08:00',
      last_status: '',
    }))
    const rows = card(wrapper, 'When').findAll('.prop-row').map(r => r.text())
    expect(rows.some(r => r.includes('last run failed'))).toBe(false)
  })

  it('reads the model off the target chat for a chat-bound interval entry', async () => {
    const wrapper = await mountPanel(makeSchedule({
      frequency: 'interval',
      interval_minutes: 10,
      web_chat_id: 'chat-1',
      web_project_id: null,
      model: 'opus',
      effective_model: 'sonnet',
    }))
    // A stored model is ignored at dispatch, so it must not be presented as
    // the active override.
    expect(card(wrapper, 'Model').text()).toContain('sonnet (from the target chat)')
    expect(card(wrapper, 'Model').text()).not.toContain('override')
  })

  it('uses Pause for an interval entry without a loop owner', async () => {
    const wrapper = await mountPanel(makeSchedule({
      frequency: 'interval',
      interval_minutes: 10,
      web_chat_id: 'chat-1',
      web_project_id: null,
    }))
    expect(wrapper.text()).toContain('Pause')
    expect(wrapper.text()).not.toContain('Disable')
  })

  it('saves an edited cadence and clears the time of day', async () => {
    const wrapper = await mountPanel(makeSchedule({
      frequency: 'interval',
      interval_minutes: 10,
      daily_time_utc: '',
      web_chat_id: 'chat-1',
      web_project_id: null,
    }))
    const store = useTaskStore()
    await card(wrapper, 'When').find('.card-edit').trigger('click')
    const minutes = card(wrapper, 'When').find('input[type="number"]')
    await minutes.setValue(45)
    await card(wrapper, 'When').find('.card-actions .btn-primary').trigger('click')
    await flushPromises()

    expect(store.updateSchedule).toHaveBeenCalledWith(
      'sched-1',
      expect.objectContaining({
        frequency: 'interval',
        interval_minutes: 45,
        time: '',
      }),
    )
  })

  // An interval entry has no daily_time_utc, so switching one to a wall-clock
  // cadence arrives with the time field empty. Saving that stored an
  // automation that reads as enabled and can never fire.
  it('blocks Save when an interval entry is switched to a cadence needing a time', async () => {
    const wrapper = await mountPanel(makeSchedule({
      frequency: 'interval', interval_minutes: 5, daily_time_utc: '',
      days_of_week: null, web_chat_id: 'chat-1', web_project_id: null,
    }))
    await card(wrapper, 'When').find('.card-edit').trigger('click')

    await card(wrapper, 'When').find('select').setValue('daily')

    const save = card(wrapper, 'When').find('.card-actions .btn-primary')
    expect(save.attributes('disabled')).toBeDefined()
    expect(card(wrapper, 'When').text()).toContain('Pick a time')
    expect(useTaskStore().updateSchedule).not.toHaveBeenCalled()
  })

  it('re-enables Save once a time is supplied', async () => {
    const wrapper = await mountPanel(makeSchedule({
      frequency: 'interval', interval_minutes: 5, daily_time_utc: '',
      days_of_week: null, web_chat_id: 'chat-1', web_project_id: null,
    }))
    await card(wrapper, 'When').find('.card-edit').trigger('click')
    await card(wrapper, 'When').find('select').setValue('daily')
    await card(wrapper, 'When').find('input[type="time"]').setValue('09:30')

    const save = card(wrapper, 'When').find('.card-actions .btn-primary')
    expect(save.attributes('disabled')).toBeUndefined()
    await save.trigger('click')
    await flushPromises()

    expect(useTaskStore().updateSchedule).toHaveBeenCalledWith(
      'sched-1',
      expect.objectContaining({ frequency: 'daily', time: '09:30' }),
    )
  })

  it('keeps Delete out of the header and behind the actions menu', async () => {
    const wrapper = await mountPanel(makeSchedule({ revision: 'r1' }))
    const store = useTaskStore()
    const push = vi.spyOn(wrapper.vm.$router, 'push')
    store.deleteSchedule = vi.fn(async () => {})
    const headerText = wrapper.findAll('.btn-small').map(b => b.text()).join(' ')
    expect(headerText).not.toContain('Delete')

    await wrapper.get('button[aria-label="More automation actions"]').trigger('click')
    await flushPromises()
    const del = Array.from(document.body.querySelectorAll<HTMLButtonElement>('.item-header-menu button'))
      .find(button => button.textContent?.includes('Delete'))
    expect(del).toBeTruthy()
    del!.click()
    await flushPromises()

    expect(confirmMock).not.toHaveBeenCalled()
    expect(store.deleteSchedule).not.toHaveBeenCalled()
    expect(push).toHaveBeenCalledWith('/schedules')
    expect(wrapper.find('.automation-row').exists()).toBe(false)
    const projects = useProjectStore()
    const toast = projects.toasts[0]
    expect(toast.undo?.duration).toBe(8000)
    toast.onAction?.()
    projects.dismissToast(toast.id)
    await flushPromises()
    expect(store.deleteSchedule).not.toHaveBeenCalled()
    expect(wrapper.get('.automation-row').attributes('href')).toBe('/schedules/sched-1')
  })

  it('deletes a clean peek and closes it without routing away', async () => {
    const wrapper = await mountPanel(makeSchedule({ revision: 'r1' }), true)
    const store = useTaskStore()
    store.deleteSchedule = vi.fn(async () => {})
    const push = vi.spyOn(wrapper.vm.$router, 'push')
    await wrapper.get('button[aria-label="More automation actions"]').trigger('click')
    await flushPromises()
    const del = Array.from(document.body.querySelectorAll<HTMLButtonElement>('.item-header-menu button'))
      .find(button => button.textContent?.includes('Delete'))!
    del.click()
    await flushPromises()
    expect(store.deleteSchedule).not.toHaveBeenCalled()
    const projects = useProjectStore()
    projects.dismissToast(projects.toasts[0].id)
    await flushPromises()
    expect(store.deleteSchedule).toHaveBeenCalledWith('sched-1', 'r1')
    expect(wrapper.emitted('close')).toHaveLength(1)
    expect(push).not.toHaveBeenCalled()
  })

  it('does not delete a dirty peek when discard is refused', async () => {
    const wrapper = await mountPanel(makeSchedule({ revision: 'r1' }), true)
    const store = useTaskStore()
    store.deleteSchedule = vi.fn(async () => {})
    const push = vi.spyOn(wrapper.vm.$router, 'push')
    await card(wrapper, 'When').find('.card-edit').trigger('click')
    await card(wrapper, 'When').find('input[type="time"]').setValue('10:00')
    confirmMock.mockResolvedValueOnce(false)
    await wrapper.get('button[aria-label="More automation actions"]').trigger('click')
    await flushPromises()
    Array.from(document.body.querySelectorAll<HTMLButtonElement>('.item-header-menu button'))
      .find(button => button.textContent?.includes('Delete'))!.click()
    await flushPromises()
    expect(confirmMock).toHaveBeenCalledWith('Discard your unsaved changes?')
    expect(useProjectStore().toasts).toHaveLength(0)
    expect(store.deleteSchedule).not.toHaveBeenCalled()
    expect(wrapper.emitted('close')).toBeUndefined()
    expect(card(wrapper, 'When').find<HTMLInputElement>('input[type="time"]').element.value).toBe('10:00')
    expect(push).not.toHaveBeenCalled()
  })

  it('deletes a dirty peek only after discard is accepted', async () => {
    const wrapper = await mountPanel(makeSchedule({ revision: 'r1' }), true)
    const store = useTaskStore()
    store.deleteSchedule = vi.fn(async () => {})
    const push = vi.spyOn(wrapper.vm.$router, 'push')
    await card(wrapper, 'When').find('.card-edit').trigger('click')
    await card(wrapper, 'When').find('input[type="time"]').setValue('10:00')
    await wrapper.get('button[aria-label="More automation actions"]').trigger('click')
    await flushPromises()
    Array.from(document.body.querySelectorAll<HTMLButtonElement>('.item-header-menu button'))
      .find(button => button.textContent?.includes('Delete'))!.click()
    await flushPromises()
    expect(confirmMock).toHaveBeenCalledWith('Discard your unsaved changes?')
    expect(store.deleteSchedule).not.toHaveBeenCalled()
    const projects = useProjectStore()
    projects.dismissToast(projects.toasts[0].id)
    await flushPromises()
    expect(store.deleteSchedule).toHaveBeenCalledOnce()
    expect(wrapper.emitted('close')).toHaveLength(1)
    expect(push).not.toHaveBeenCalled()
  })

  it('undoes a detail pause against the saved revision', async () => {
    const wrapper = await mountPanel(makeSchedule({ revision: 'r1' }))
    const store = useTaskStore()
    const saved = makeSchedule({ revision: 'r2', enabled: false })
    vi.mocked(store.updateSchedule).mockImplementationOnce(async () => {
      store.schedules = [saved]
      return saved
    })
    await wrapper.get('button.desktop-only').trigger('click')
    await flushPromises()
    expect(store.updateSchedule).toHaveBeenCalledWith('sched-1', { enabled: false, revision: 'r1' })
    expect(wrapper.get('button.desktop-only').text()).toBe('Resume')
    useProjectStore().toasts[0].onAction?.()
    await flushPromises()
    expect(store.updateSchedule).toHaveBeenLastCalledWith('sched-1', { enabled: true, revision: 'r2' })
  })

  it('keeps a dirty peek on a stale delete and retries only after review', async () => {
    const wrapper = await mountPanel(makeSchedule({ revision: 'r1' }), true)
    const store = useTaskStore()
    const push = vi.spyOn(wrapper.vm.$router, 'push')
    let confirmDelete!: (answer: boolean) => void
    confirmMock.mockImplementationOnce(() => new Promise(resolve => { confirmDelete = resolve }))
    store.deleteSchedule = vi.fn(async () => {})
    await card(wrapper, 'When').find('.card-edit').trigger('click')
    await card(wrapper, 'When').find('input[type="time"]').setValue('10:00')
    await wrapper.get('button[aria-label="More automation actions"]').trigger('click')
    await flushPromises()
    Array.from(document.body.querySelectorAll<HTMLButtonElement>('.item-header-menu button'))
      .find(button => button.textContent?.includes('Delete'))!.click()
    await flushPromises()
    store.schedules = [makeSchedule({ revision: 'r2', daily_time_utc: '11:00' })]
    confirmDelete(true)
    await flushPromises()
    expect(store.deleteSchedule).not.toHaveBeenCalled()
    const projects = useProjectStore()
    expect(projects.toasts[0].body).toContain('changed')
    expect(card(wrapper, 'When').find<HTMLInputElement>('input[type="time"]').element.value).toBe('10:00')
    expect(wrapper.emitted('close')).toBeUndefined()
    expect(push).not.toHaveBeenCalled()
    await wrapper.get('button[aria-label="More automation actions"]').trigger('click')
    await flushPromises()
    Array.from(document.body.querySelectorAll<HTMLButtonElement>('.item-header-menu button'))
      .find(button => button.textContent?.includes('Delete'))!.click()
    await flushPromises()
    projects.dismissToast(projects.toasts[1].id)
    await flushPromises()
    expect(store.deleteSchedule).toHaveBeenLastCalledWith('sched-1', 'r2')
    expect(wrapper.emitted('close')).toHaveLength(1)
    expect(push).not.toHaveBeenCalled()
  })

  it('draws a chat loop with its own rows, no edit, run or pause controls, and one Stop', async () => {
    const wrapper = await mountPanel(loopSchedule())
    for (const name of ['When', 'Where it runs', 'Model']) {
      expect(card(wrapper, name).find('.card-edit').exists()).toBe(false)
    }
    expect(wrapper.find('.header-run').exists()).toBe(false)
    expect(wrapper.find('.desktop-only').exists()).toBe(false)
    expect(wrapper.get('a[href="/chat/chat-a"]').text()).toContain('Build chat')
    const when = card(wrapper, 'When').text()
    expect(when).toContain('Runs left')
    expect(when).toContain('7')
    expect(when).toContain('Ends')

    // The prompt is still editable: a loop's prompt is not fixed like its lifetime.
    expect(wrapper.findAll('.text-link').some(b => b.text() === 'Edit')).toBe(true)

    // No ⋯ menu for a loop: its only actions are Stop and the prompt. Delete is Stop.
    expect(wrapper.find('button[aria-label="More automation actions"]').exists()).toBe(false)

    const stop = wrapper.findAll('button').find(b => b.text() === 'Stop loop')
    expect(stop).toBeTruthy()
    const store = useTaskStore()
    store.deleteSchedule = vi.fn(async () => {})
    await stop!.trigger('click')
    await flushPromises()
    expect(confirmMock).toHaveBeenCalledWith('Stop this loop? It won\'t run again.')
    expect(store.deleteSchedule).toHaveBeenCalledTimes(1)
    expect(store.deleteSchedule).toHaveBeenCalledWith('sched-1')
  })

  it('keeps a superseded loop failure in history without flagging the current status', async () => {
    const wrapper = await mountPanel(loopSchedule({
      last_status: 'error', last_run_chat_id: 'chat-a', loop_error_superseded: true,
    }))
    expect(wrapper.text()).toContain('last run failed')
    const rail = wrapper.get('.page-rail .docked-window')
    expect(rail.find('.docked-attention').exists()).toBe(false)
    expect(rail.text()).toContain('Scheduled')
  })

  it('does not delete a loop when the Stop confirm is declined', async () => {
    confirmMock.mockResolvedValue(false)
    const wrapper = await mountPanel(loopSchedule())
    const store = useTaskStore()
    store.deleteSchedule = vi.fn(async () => {})
    await wrapper.findAll('button').find(b => b.text() === 'Stop loop')!.trigger('click')
    await flushPromises()
    expect(store.deleteSchedule).not.toHaveBeenCalled()
  })

  it('shows the automation\'s own state in a docked status window, and flags a failed run', async () => {
    useProjectStore().chats = [{ chat_id: 'chat-9' }] as never
    const wrapper = await mountPanel(makeSchedule({
      last_status: 'error',
      last_dispatched_at: '2026-08-14T00:30:00Z',
      last_run_chat_id: 'chat-9',
    }))
    const rail = wrapper.get('.page-rail .docked-window')
    expect(rail.get('.docked-window-head .rail-title').text()).toBe('Status')
    expect(rail.get('.docked-attention').text()).toBe('Last run failed')
    const result = rail.get('a[href="/chat/chat-9"]')
    expect(result.classes()).toContain('docked-row')
    expect(result.get('.docked-row-title').text()).toBe('Open last result')
    expect(rail.findAll('.docked-fact')).toHaveLength(3)
    // No per-routine totals: the run log does not record routine runs.
    expect(rail.text()).not.toContain('Success rate')
  })

  it('says a missed slot whose run failed ran and failed, not that it never ran', async () => {
    useProjectStore().chats = [{ chat_id: 'chat-9' }] as never
    const failed = await mountPanel(makeSchedule({
      missed: true,
      missed_reason: 'failed',
      last_status: 'error',
      last_expected_run: '2026-08-14T00:30:00Z',
      last_dispatched_at: '2026-08-14T09:00:00Z',
      last_run_chat_id: 'chat-9',
    }))
    const failedRail = failed.get('.page-rail .docked-window')
    expect(failedRail.text()).toContain('Last run failed')
    expect(failedRail.text()).toContain('started but failed')
    expect(failedRail.text()).toContain('retry in the same chat')
    expect(failedRail.text()).not.toContain('Run now')
    expect(failedRail.text()).not.toContain("didn't happen")
    expect(failedRail.text()).not.toContain('Missed a run')
    failed.unmount()
    mounted.length = 0

    setActivePinia(createPinia())
    const notRun = await mountPanel(makeSchedule({
      missed: true,
      missed_reason: 'not_run',
      last_expected_run: '2026-08-14T00:30:00Z',
    }))
    const notRunRail = notRun.get('.page-rail .docked-window')
    expect(notRunRail.text()).toContain('Missed a run')
    expect(notRunRail.text()).toContain("didn't happen")
  })

  it('marks paused and never-run states without an ambiguous dash or a result link', async () => {
    const wrapper = await mountPanel(makeSchedule({
      enabled: false,
      next_run: null,
      last_dispatched_at: undefined,
      last_triggered_on: '',
      last_run_chat_id: undefined,
    }))
    const rail = wrapper.get('.page-rail .docked-window')
    expect(rail.text()).toContain('Paused')
    expect(rail.text()).toContain('Never')
    expect(rail.text()).toContain('No runs yet')
    expect(rail.text()).not.toContain('Next run')
    expect(rail.text()).not.toContain('—')
    expect(rail.find('.docked-row').exists()).toBe(false)
  })
})

describe('SchedulePanel Automations pages', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  afterEach(() => {
    while (mounted.length) mounted.pop()?.unmount()
  })

  async function mountPage(schedules: Schedule[], path = '/schedules', opts: { loaded?: boolean } = {}) {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', component: Stub },
        { path: '/chat/:chatId?', component: Stub },
        { path: '/schedules/:scheduleId?', component: Stub },
        { path: '/automations/drafts/:draftId', name: 'schedule-draft', component: Stub },
        { path: '/automations/loops', component: Stub },
        { path: '/automations/webhooks', component: Stub },
      ],
    })
    await router.push(path)
    await router.isReady()
    const store = useTaskStore()
    store.schedules = schedules
    store.schedulesLoaded = opts.loaded ?? true
    store.scheduleLoadError = ''
    store.fetchSchedules = vi.fn(async () => {})
    store.fetchModels = vi.fn(async () => ({ status: 'success' as const, workspace: 'work', generation: 0 }))
    useProjectStore().activeWorkspace = 'work'
    // The webhook section reads its own store on mount. Seeded as already read so
    // this file never reaches the network for it: the section's five load states
    // are pinned in `WebhookTriggers.test.ts`.
    const webhooks = useWebhookStore()
    webhooks.loadedWorkspace = 'work'
    webhooks.triggers = []
    const { default: SchedulePanel } = await import('../SchedulePanel.vue')
    const wrapper = mount(SchedulePanel, {
      attachTo: document.body,
      global: { plugins: [router], stubs: { ModelSelector: Stub, PaneHeader: false } },
    })
    await flushPromises()
    mounted.push(wrapper)
    return { wrapper, router }
  }

  const rowTitles = (section: ReturnType<VueWrapper['get']>) =>
    section.findAll('.automation-row .list-row-title').map(t => t.text())

  it('resumes from the list, keeps actions outside the link and refuses stale Undo', async () => {
    const row = makeSchedule({ revision: 'r1', enabled: false })
    const { wrapper, router } = await mountPage([row])
    const store = useTaskStore()
    store.updateSchedule = vi.fn(async () => {
      const saved = { ...row, revision: 'r2', enabled: true }
      store.schedules = [saved]
      return saved
    })
    const swipe = wrapper.getComponent(SwipeRow)
    expect(swipe.props('rightLabel')).toBe('Resume')
    expect(swipe.find('a button').exists()).toBe(false)
    expect(wrapper.find('[aria-label="Search automations"]').exists()).toBe(true)
    swipe.vm.$emit('right')
    await flushPromises()
    expect(router.currentRoute.value.path).toBe('/schedules')
    expect(store.updateSchedule).toHaveBeenCalledWith('sched-1', { revision: 'r1', enabled: true })
    store.schedules = [{ ...row, revision: 'r3', enabled: true }]
    const projects = useProjectStore()
    projects.toasts[0].onAction?.()
    await flushPromises()
    expect(store.updateSchedule).toHaveBeenCalledOnce()
    expect(projects.toasts.at(-1)?.variant).toBe('error')
  })

  it.each(['workspace', 'conflict'])('restores pending rows after a %s failure', async reason => {
    const row = makeSchedule({ revision: 'r1' })
    const { wrapper } = await mountPage([row])
    const projects = useProjectStore()
    const store = useTaskStore()
    store.deleteSchedule = vi.fn().mockRejectedValue(Object.assign(new Error('changed'), { status: 409 }))
    wrapper.getComponent(SwipeRow).vm.$emit('left')
    store.schedules = [{ ...row }]
    await flushPromises()
    expect(wrapper.find('.automation-row').exists()).toBe(false)
    expect(store.deleteSchedule).not.toHaveBeenCalled()
    if (reason === 'workspace') projects.activeWorkspace = 'personal'
    projects.dismissToast(projects.toasts[0].id)
    await flushPromises()
    if (reason === 'workspace') expect(store.deleteSchedule).not.toHaveBeenCalled()
    else expect(store.deleteSchedule).toHaveBeenCalledWith('sched-1', 'r1')
    projects.activeWorkspace = 'work'
    await flushPromises()
    expect(wrapper.find('.automation-row').exists()).toBe(true)
    expect(store.updatingSchedules.size).toBe(0)
    expect(projects.toasts[0].variant).toBe('error')
  })

  it('never offers system deletion or unguarded writes', async () => {
    const { wrapper } = await mountPage([
      makeSchedule({ scope: 'system', editable: false, revision: 'r1' }),
      makeSchedule({ schedule_id: 'legacy' }),
    ])
    const [system, legacy] = wrapper.findAllComponents(SwipeRow)
    expect(system.props('leftLabel')).toBe('')
    expect(system.props('disabled')).toBe(false)
    expect(legacy.props('disabled')).toBe(true)
    system.vm.$emit('left')
    legacy.vm.$emit('left')
    await flushPromises()
    expect(useProjectStore().toasts).toHaveLength(0)
  })

  it('lists system routines first, then the user\'s by next run with one-offs among them and paused ones last; loops elsewhere', async () => {
    useProjectStore().chats = [{ chat_id: 'chat-a', title: 'Build chat' }] as never
    const { wrapper } = await mountPage([
      makeSchedule({ schedule_id: 'late', title: 'Late brief', next_run: '2026-08-15T10:00:00Z' }),
      makeSchedule({ schedule_id: 'old', title: 'Old sweep', enabled: false, next_run: null }),
      makeSchedule({ schedule_id: 'care', title: 'Workspace care', scope: 'system' }),
      makeSchedule({ schedule_id: 'once', title: 'Call the bank', frequency: 'once', run_at_date: '2026-08-15', next_run: '2026-08-15T08:00:00Z' }),
      makeSchedule({ schedule_id: 'soon', title: 'Morning brief', next_run: '2026-08-15T07:00:00Z' }),
      loopSchedule({ schedule_id: 'l' }),
    ])
    const sections = wrapper.findAll('section.ov-section').map(s => s.attributes('aria-labelledby'))
    expect(sections).toEqual(['ov-system-title', 'ov-routines-title'])
    expect(wrapper.get('#ov-system-title').text()).toBe('System routines')
    const system = wrapper.get('[aria-labelledby="ov-system-title"]')
    expect(system.text()).toContain("Ciaobot's own upkeep.")
    expect(rowTitles(system)).toEqual(['Workspace care'])
    const yours = wrapper.get('[aria-labelledby="ov-routines-title"]')
    expect(rowTitles(yours)).toEqual(['Morning brief', 'Call the bank', 'Late brief', 'Old sweep'])
    const rows = yours.findAll('.automation-row')
    expect(rows[1].get('.automation-tag').text()).toBe('once')
    expect(rows[3].classes()).toContain('automation-row--paused')
    expect(rows[3].get('.list-row-end').text()).toBe('paused')
    expect(rows[0].attributes('href')).toBe('/schedules/soon')
    // No loop on this page, and none of the old overview's sections or counts.
    expect(wrapper.text()).not.toContain('Watch the build')
    expect(wrapper.text()).not.toContain('In this workspace')
    expect(wrapper.text()).not.toContain('Next up')
  })

  it('marks a missed routine on its row and keeps a short Missed notice with Run all', async () => {
    const { wrapper } = await mountPage([
      makeSchedule({ schedule_id: 'm', title: 'Morning brief', missed: true, last_expected_run: '2026-08-14T07:00:00Z' }),
      makeSchedule({ schedule_id: 'ok', title: 'Quiet one', last_status: 'ok', last_dispatched_at: '2026-08-14T06:00:00Z' }),
    ])
    const notice = wrapper.get('[aria-labelledby="ov-missed-title"]')
    expect(notice.get('#ov-missed-title').text()).toBe('Needs a rerun')
    expect(notice.text()).toContain('Morning brief did not run when it was due.')
    expect(notice.get('button').text()).toBe('Run all')
    const row = wrapper.findAll('.automation-row').find(r => r.text().includes('Morning brief'))!
    expect(row.find('.activity-glyph--alert').exists()).toBe(true)
    expect(row.get('.automation-state-word').text()).toBe('missed')
    expect(row.get('.automation-state .sr-only').text()).toBe('Missed a run.')
    const quiet = wrapper.findAll('.automation-row').find(r => r.text().includes('Quiet one'))!
    expect(quiet.find('.care-glyph--done').exists()).toBe(true)
    expect(quiet.find('.automation-state-word').exists()).toBe(false)
  })

  it('keeps failed runs with a chat out of bulk dispatch', async () => {
    useProjectStore().chats = [{ chat_id: 'result' }] as never
    const { wrapper } = await mountPage([
      makeSchedule({ schedule_id: 'failed', missed: true, missed_reason: 'failed', last_status: 'error', last_run_chat_id: 'result' }),
      makeSchedule({ schedule_id: 'missed', missed: true, missed_reason: 'not_run' }),
    ])
    const store = useTaskStore()
    const run = vi.spyOn(store, 'runScheduleNow').mockResolvedValue({ schedule_id: 'missed' })
    vi.spyOn(useProjectStore(), 'fetchAll').mockResolvedValue()
    const notice = wrapper.get('[aria-labelledby="ov-missed-title"]')
    expect(notice.get('button').text()).toBe('Run missed')
    await notice.get('button').trigger('click')
    await flushPromises()
    expect(run).toHaveBeenCalledExactlyOnceWith('missed')
    store.schedules = [store.schedules[0]]
    await flushPromises()
    expect(notice.get('button').text()).toBe('Run again')
    expect(notice.get('a').attributes('href')).toBe('/chat/result')
  })

  it('keeps failed slots without a chat out of bulk starts too', async () => {
    const { wrapper } = await mountPage([
      makeSchedule({
        schedule_id: 'care', title: 'Workspace care (Personal)', missed: true, missed_reason: 'failed',
        last_status: 'error', last_expected_run: '2026-08-14T07:07:00Z', last_dispatched_at: '2026-08-14T18:01:00Z',
      }),
      makeSchedule({ schedule_id: 'm', title: 'Morning brief', missed: true, missed_reason: 'not_run', last_expected_run: '2026-08-14T07:00:00Z' }),
    ])
    const notice = wrapper.get('[aria-labelledby="ov-missed-title"]')
    expect(notice.text()).toContain('Morning brief did not run when it was due.')
    expect(notice.text()).toContain('Last run failed')
    expect(notice.findAll('button').map(b => b.text())).toEqual(['Run missed', 'Run again'])
    const row = wrapper.findAll('.automation-row').find(r => r.text().includes('Workspace care'))!
    expect(row.get('.automation-state-word').text()).toBe('failed')
  })

  it.each(['archived', 'deleted'])('confirms one fresh run with a %s result and clears attention on refresh', async state => {
    const projects = useProjectStore()
    if (state === 'archived') projects.chats = [{ chat_id: 'gone', archived: true }] as never
    const { wrapper } = await mountPage([makeSchedule({
      missed: true, missed_reason: 'failed', last_status: 'error', last_run_chat_id: 'gone',
      last_dispatched_at: '2026-08-14T07:00:00Z',
    })])
    const store = useTaskStore()
    const run = vi.spyOn(store, 'runScheduleNow').mockResolvedValue({ schedule_id: 'sched-1' })
    store.fetchSchedules = vi.fn(async () => {
      if (run.mock.calls.length) store.schedules = [makeSchedule({ last_status: 'ok' })]
    })
    expect(wrapper.find('a[href="/chat/gone"]').exists()).toBe(false)
    const button = wrapper.get('.automations-missed button')
    expect(button.text()).toBe('Run again')
    confirmMock.mockResolvedValueOnce(false)
    await button.trigger('click')
    await flushPromises()
    expect(confirmMock).toHaveBeenCalledWith(expect.stringMatching(/may duplicate/i))
    expect(run).not.toHaveBeenCalled()
    confirmMock.mockResolvedValueOnce(true)
    await Promise.all([button.trigger('click'), button.trigger('click')])
    await flushPromises()
    expect(run).toHaveBeenCalledExactlyOnceWith('sched-1')
    expect(wrapper.find('.automations-missed').exists()).toBe(false)
  })

  it.each(['archived', 'deleted'])('allows re-homing when the fixed chat is %s and context is available', async state => {
    if (state === 'archived') useProjectStore().chats = [{ chat_id: 'gone', archived: true }] as never
    const { wrapper } = await mountPage([
      makeSchedule({
        web_project_id: null, web_chat_id: 'gone', last_run_chat_id: 'gone',
        last_status: 'error', context_available: true,
      }),
      loopSchedule({ schedule_id: 'loop', last_status: 'error', context_available: true }),
    ])
    const store = useTaskStore()
    const run = vi.spyOn(store, 'runScheduleNow').mockResolvedValue({ schedule_id: 'sched-1' })
    const buttons = wrapper.findAll('.automations-missed button')
    expect(buttons).toHaveLength(1)
    expect(buttons[0].attributes('disabled')).toBeUndefined()
    confirmMock.mockResolvedValueOnce(true)
    await buttons[0].trigger('click')
    await flushPromises()
    expect(run).toHaveBeenCalledExactlyOnceWith('sched-1')
    store.schedules[0].context_available = false
    await flushPromises()
    expect(buttons[0].attributes('disabled')).toBeDefined()
  })

  it('blocks busy runs and rechecks the failed dispatch after confirmation', async () => {
    const { wrapper } = await mountPage([makeSchedule({
      last_status: 'error', last_run_chat_id: 'result', last_dispatch_id: 'first',
    })])
    const store = useTaskStore()
    const run = vi.spyOn(store, 'runScheduleNow')
    const button = wrapper.get('.automations-missed button')
    const projects = useProjectStore()
    projects.streaming.result = true
    await flushPromises()
    expect(button.attributes('disabled')).toBeDefined()
    projects.streaming.result = false
    await flushPromises()
    expect(button.attributes('disabled')).toBeUndefined()
    confirmMock.mockImplementationOnce(async () => {
      store.schedules[0].last_dispatch_id = 'second'
      return true
    })
    await button.trigger('click')
    await flushPromises()
    expect(run).not.toHaveBeenCalled()
    store.schedules[0].last_status = 'running'
    await flushPromises()
    expect(wrapper.find('.automations-missed button:not(:disabled)').exists()).toBe(false)
  })

  it('keeps the failed row actionable if the engine refuses the rerun', async () => {
    const { wrapper } = await mountPage([makeSchedule({ last_status: 'error', last_run_chat_id: 'result' })])
    const store = useTaskStore()
    const toast = vi.spyOn(useProjectStore(), 'pushErrorToast')
    vi.spyOn(store, 'runScheduleNow').mockRejectedValue(new Error('Already running'))
    confirmMock.mockResolvedValueOnce(true)
    await wrapper.get('.automations-missed button').trigger('click')
    await flushPromises()
    expect(toast).toHaveBeenCalledWith('Run not started', 'Already running', { source: { scheduleId: 'sched-1', workspace: 'work' } })
    expect(wrapper.get('.automations-missed button').attributes('disabled')).toBeUndefined()
  })

  it('distinguishes a pending retry from a successful or failed run', async () => {
    const { wrapper } = await mountPage([makeSchedule({ last_status: 'retrying', last_run_chat_id: 'result' })])
    const row = wrapper.get('.automation-row')
    expect(row.get('.automation-state-word').text()).toBe('retrying')
    expect(row.find('.care-glyph--done').exists()).toBe(false)
    expect(row.find('.activity-glyph--alert').exists()).toBe(false)
  })

  it('shows a run in progress as the working glyph, and a failed run as the alert and a word', async () => {
    const { wrapper } = await mountPage([
      makeSchedule({ schedule_id: 'r', title: 'Running one', last_status: 'running', last_dispatched_at: '2026-08-14T06:00:00Z', last_run_chat_id: 'chat-run' }),
      makeSchedule({ schedule_id: 'e', title: 'Flaky one', last_status: 'error', last_dispatched_at: '2026-08-14T05:00:00Z' }),
    ])
    const row = (title: string) => wrapper.findAll('.automation-row').find(r => r.text().includes(title))!
    expect(row('Running one').find('.activity-glyph--working').exists()).toBe(true)
    expect(row('Running one').get('.automation-state').attributes('title')).toBe('Running now')
    expect(row('Flaky one').find('.activity-glyph--alert').exists()).toBe(true)
    expect(row('Flaky one').get('.automation-state-word').text()).toBe('failed')
  })

  it('shows a routine whose chat was deleted as paused and "chat deleted", above the plain paused ones', async () => {
    const { wrapper } = await mountPage([
      makeSchedule({ schedule_id: 'p', title: 'Old sweep', enabled: false, next_run: null }),
      makeSchedule({ schedule_id: 'o', title: 'Orphaned brief', enabled: false, next_run: null, last_status: 'missing-chat', last_dispatched_at: '2026-08-14T06:00:00Z' }),
      makeSchedule({ schedule_id: 'q', title: 'Asks first', last_status: 'skipped', last_dispatched_at: '2026-08-14T06:00:00Z' }),
    ])
    const yours = wrapper.get('[aria-labelledby="ov-routines-title"]')
    expect(rowTitles(yours)).toEqual(['Asks first', 'Orphaned brief', 'Old sweep'])
    const orphan = yours.findAll('.automation-row')[1]
    expect(orphan.get('.automation-tag').text()).toBe('paused')
    expect(orphan.find('.activity-glyph--alert').exists()).toBe(true)
    expect(orphan.get('.automation-state-word').text()).toBe('chat deleted')
    // A plain paused row is the tag alone.
    expect(yours.findAll('.automation-row')[2].get('.list-row-end').text()).toBe('paused')
    // A run that stopped on a question is not an alert here (its chat says so).
    expect(yours.findAll('.automation-row')[0].find('.activity-glyph--alert').exists()).toBe(false)
  })

  it('says a loop whose next run has passed is due', async () => {
    const { wrapper } = await mountPage([loopSchedule({ schedule_id: 'l', next_run: '2020-01-01T00:00:00Z' })], '/automations/loops')
    expect(wrapper.get('.automation-row .list-row-end').text()).toContain('next run due')
  })

  it('docks Recent runs on the right: newest first, five at most, each opening its chat', async () => {
    const runs = Array.from({ length: 6 }, (_, i) => makeSchedule({
      schedule_id: `s${i}`,
      title: `Routine ${i}`,
      last_dispatched_at: `2026-08-1${i}T08:00:00Z`,
      last_run_chat_id: `chat-${i}`,
    }))
    useProjectStore().chats = runs.map(r => ({ chat_id: r.last_run_chat_id })) as never
    const { wrapper } = await mountPage(runs)
    const rail = wrapper.get('.page-rail .docked-window')
    expect(rail.get('.docked-window-head h2').text()).toBe('Recent runs')
    const links = rail.findAll('a.docked-row')
    expect(links.map(l => l.get('.docked-row-title').text())).toEqual(['Routine 5', 'Routine 4', 'Routine 3', 'Routine 2', 'Routine 1'])
    expect(links[0].attributes('href')).toBe('/chat/chat-5')
  })

  it('shows the last run in the browser zone, not the automation\'s UTC clock', async () => {
    // Pinned so the expected clock is the same on every machine: 00:01 UTC on a
    // Saturday is 09:01 in Tokyo, which has no DST.
    const previousTz = process.env.TZ
    process.env.TZ = 'Asia/Tokyo'
    try {
      const { wrapper } = await mountPage([
        makeSchedule({
          schedule_id: 'utc',
          title: 'Early sweep',
          timezone_name: 'UTC',
          daily_time_utc: '00:01',
          last_dispatched_at: '2026-12-05T00:01:00Z',
          next_run: '2026-12-06T00:01:00Z',
        }),
      ])
      const end = wrapper.get('.automation-row .list-row-end').text()
      expect(end).toContain('Sat 09:01')
      expect(end).not.toContain('00:01')
    } finally {
      if (previousTz === undefined) delete process.env.TZ
      else process.env.TZ = previousTz
    }
  })

  it('states the cadence in browser time, and where it runs', async () => {
    const previousTz = process.env.TZ
    process.env.TZ = 'Europe/Rome'
    try {
      const { wrapper } = await mountPage([
        makeSchedule({
          schedule_id: 'utc',
          title: 'Early sweep',
          timezone_name: 'UTC',
          daily_time_utc: '00:01',
          frequency: 'daily',
          days_of_week: null,
          next_run: '2026-12-05T00:01:00Z',
        }),
      ])
      const sub = wrapper.get('.automation-row .list-row-sub').text()
      expect(sub).toContain('Every day at 01:01')
      expect(sub).not.toContain('00:01')
      expect(sub).toContain('new chat in General')
    } finally {
      if (previousTz === undefined) delete process.env.TZ
      else process.env.TZ = previousTz
    }
  })

  it('teaches with an empty state and asks ChatLayout for the form from New routine', async () => {
    const { wrapper } = await mountPage([
      makeSchedule({ schedule_id: 'care', title: 'Workspace care', scope: 'system' }),
    ])
    const yours = wrapper.get('[aria-labelledby="ov-routines-title"]')
    expect(yours.text()).toContain('No routines yet')
    await yours.get('button.automations-new').trigger('click')
    expect(wrapper.emitted('new')).toHaveLength(1)
  })

  it('draws the Loops page with each loop\'s chat, cadence, end and next run, and teaches when empty', async () => {
    useProjectStore().chats = [{ chat_id: 'chat-a', title: 'Build chat' }] as never
    const { wrapper } = await mountPage([
      makeSchedule({ schedule_id: 'a', title: 'Morning brief' }),
      loopSchedule({ schedule_id: 'l', next_run: new Date(Date.now() + 2.5 * 60_000).toISOString() }),
    ], '/automations/loops')
    const section = wrapper.get('[aria-labelledby="ov-loops-title"]')
    expect(section.text()).toContain('A loop runs inside one chat and ends on its own.')
    expect(rowTitles(section)).toEqual(['Watch the build'])
    const row = section.get('.automation-row')
    expect(row.get('.list-row-sub').text()).toMatch(/^In “Build chat” · every 5 min · ends /)
    expect(row.get('.list-row-end').text()).toContain('next in 2m')
    expect(wrapper.text()).not.toContain('Morning brief')

    const empty = await mountPage([makeSchedule({ schedule_id: 'a' })], '/automations/loops')
    expect(empty.wrapper.text()).toContain('No loops running')
  })

  it('draws the Webhooks page without waiting on the automation list', async () => {
    const { wrapper } = await mountPage([], '/automations/webhooks', { loaded: false })
    const webhooks = wrapper.get('[aria-labelledby="wh-section-title"]')
    expect(webhooks.get('h2').text()).toBe('Webhooks')
    expect(webhooks.text()).toContain('New trigger')
    expect(wrapper.find('[aria-label="Loading automations"]').exists()).toBe(false)
  })

  it('starts each page with the three-segment switcher, the current one marked', async () => {
    const { wrapper } = await mountPage([], '/automations/loops')
    const links = wrapper.findAll('.automations-switcher a')
    expect(links.map(l => l.text())).toEqual(['Schedules', 'Loops', 'Webhooks'])
    expect(links.map(l => l.attributes('href'))).toEqual(['/schedules', '/automations/loops', '/automations/webhooks'])
    expect(links.map(l => l.attributes('aria-current') ?? '')).toEqual(['', 'page', ''])
  })

  it('moves focus to the new page\'s heading on a page change, but leaves it on a switcher segment', async () => {
    const { wrapper, router } = await mountPage([makeSchedule({ schedule_id: 'a' })])
    await router.push('/automations/loops')
    await flushPromises()
    expect(document.activeElement?.id).toBe('ov-loops-title')

    wrapper.get<HTMLAnchorElement>('.automations-switcher a[href="/schedules"]').element.focus()
    await router.push('/schedules')
    await flushPromises()
    expect(document.activeElement?.getAttribute('href')).toBe('/schedules')
  })

  it('holds the automation detail and status rail until schedules arrive', async () => {
    const { wrapper } = await mountPage([], '/schedules/sched-1', { loaded: false })
    const loading = wrapper.get('[aria-label="Loading automations"] .schedule-grid')
    expect(loading.findAll('.page-rail .docked-fact')).toHaveLength(3)
    expect(loading.find('.page-main .sk-line--title').exists()).toBe(true)
    const store = useTaskStore()
    store.schedules = [makeSchedule()]
    store.schedulesLoaded = true
    await flushPromises()
    expect(wrapper.find('.skeleton').exists()).toBe(false)
    expect(wrapper.find('.schedule-status-rail').exists()).toBe(true)
  })

  it('holds the draft fields and preview rail while reading a draft', async () => {
    const get = vi.spyOn(api, 'get').mockReturnValueOnce(new Promise(() => {}))
    try {
      const { wrapper } = await mountPage([], `/automations/drafts/${'a'.repeat(32)}`)
      const loading = wrapper.get('[aria-label="Loading draft"] .schedule-grid')
      expect(loading.find('.page-main .sk-block').exists()).toBe(true)
      expect(loading.find('.page-rail').exists()).toBe(true)
      expect(loading.find('button, input, textarea').exists()).toBe(false)
    } finally {
      get.mockRestore()
    }
  })

  it('shows the rows\' own list skeleton, not cards, while the list first loads, with the switcher', async () => {
    const { wrapper } = await mountPage([], '/schedules', { loaded: false })
    expect(wrapper.find('.skeleton--custom').exists()).toBe(true)
    expect(wrapper.findAll('[data-sk-automation-row]')).toHaveLength(5)
    expect(wrapper.find('.automations-switcher').exists()).toBe(true)
  })
})
