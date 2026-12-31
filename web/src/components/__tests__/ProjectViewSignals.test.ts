// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { useProjectStore } from '../../stores/projects'
import { useTaskStore } from '../../stores/tasks'

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  onBeforeRouteLeave: vi.fn(),
  onBeforeRouteUpdate: vi.fn(),
}))

function seed() {
  const store = useProjectStore()
  store.projects = [{
    project_id: 'project-1',
    name: 'Upwordo',
    workspace: 'personal',
    is_auto: false,
  }] as unknown as typeof store.projects
  store.chats = [
    {
      chat_id: 'chat-read',
      project_id: 'project-1',
      title: 'Read chat',
      model: 'opus',
      archived: false,
      local: true,
      created_at: '2026-08-01T00:00:00Z',
      last_activity_at: '2026-08-01T00:00:00Z',
      last_read_at: '2026-08-02T00:00:00Z',
    },
    {
      chat_id: 'chat-unread',
      project_id: 'project-1',
      title: 'Unread chat',
      model: 'opus',
      archived: false,
      local: true,
      created_at: '2026-08-01T00:00:00Z',
      last_activity_at: '2026-08-03T00:00:00Z',
      last_read_at: '2026-08-01T00:00:00Z',
    },
  ] as unknown as typeof store.chats
  store.workspaces = [{ name: 'personal', color: 'emerald' }] as unknown as typeof store.workspaces
  store.projectStreaming = {}
  store.bootstrapped = true
  const taskStore = useTaskStore()
  taskStore.schedules = [] as unknown as typeof taskStore.schedules
  // ProjectView fetches these itself so it can tell "none" from "not loaded".
  // Stub them so the tests drive the store directly and stay deterministic.
  vi.spyOn(taskStore, 'fetchSchedules').mockResolvedValue()
  return store
}

async function mountView(options: { attach?: boolean } = {}) {
  const { default: ProjectView } = await import('../ProjectView.vue')
  const wrapper = mount(ProjectView, {
    props: { projectId: 'project-1' },
    // Focus assertions need the tabs in the real document.
    ...(options.attach ? { attachTo: document.body } : {}),
    global: { stubs: {
      RouterLink: { props: ['to'], template: '<a :href="to.path + `?project_id=` + to.query.project_id"><slot /></a>' },
      PaneHeader: { template: '<div><slot name="title" /><slot name="actions" /></div>' },
      NewScheduleForm: { props: ['initialProjectId'], template: '<form :data-project="initialProjectId" />' },
    } },
  })
  // Let onMounted's reloadAll settle so the automations load state resolves.
  await flush()
  return wrapper
}

async function flush() {
  await nextTick()
  await Promise.resolve()
  await new Promise(resolve => setTimeout(resolve, 0))
  await nextTick()
}

describe('ProjectView chat rows', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.restoreAllMocks()
  })

  // The old markup printed `chatUnread()` as a badge digit. That getter is
  // binary, so the badge could only ever read "1" — unread is title weight now.
  it('carries chat-level unread as title weight, not a digit', async () => {
    seed()
    const wrapper = await mountView()

    const names = wrapper.findAll('.chat-name')
    const unread = names.find(n => n.text() === 'Unread chat')
    const read = names.find(n => n.text() === 'Read chat')

    expect(unread?.classes()).toContain('chat-name--unread')
    expect(read?.classes()).not.toContain('chat-name--unread')
    expect(wrapper.find('.badge').exists()).toBe(false)
  })

  it('renders state through ChatSignals rather than its own marks', async () => {
    const store = seed()
    store.projectStreaming = { 'chat-read': true }
    const wrapper = await mountView()

    expect(wrapper.find('.chat-signals').exists()).toBe(true)
    expect(wrapper.find('.chat-signal--working').exists()).toBe(true)
    // The retired local markup must not come back.
    expect(wrapper.find('.needs-input-badge').exists()).toBe(false)
    expect(wrapper.find('.spinner-dot').exists()).toBe(false)
  })

  it('marks a chat whose background shells run after its turn, and says how many', async () => {
    const store = seed()
    store.runningShells = { 'chat-read': 1 }
    const wrapper = await mountView()

    expect(wrapper.find('.chat-signal--shells').attributes('aria-label')).toBe('1 shell running')
    const subs = wrapper.findAll('.chat-row-sub').map(sub => sub.text())
    expect(subs).toContain('1 shell running')
  })

  it('says new reply before shells running, as Home files it under Unread', async () => {
    const store = seed()
    store.runningShells = { 'chat-unread': 2 }
    const wrapper = await mountView()
    const row = wrapper.findAll('.chat-row-sub').map(sub => sub.text())
    expect(row).toContain('new reply')
    expect(row).not.toContain('2 shells running')
    // The mark is still the shells glyph: the unread eye sits beside it.
    expect(wrapper.find('.chat-signal--shells').attributes('aria-label')).toBe('2 shells running')
  })

  it('hues the marks from the project workspace, not the active accent', async () => {
    const store = seed()
    store.activeWorkspace = 'personal'
    const wrapper = await mountView()
    expect(wrapper.find('.chat-signals').attributes('data-workspace-color')).toBe('emerald')
  })

  it('lists only the automations associated with the project', async () => {
    seed()
    const taskStore = useTaskStore()
    taskStore.schedules = [{
      schedule_id: 'interval-project',
      daily_time_utc: '',
      prompt: 'Check the project PRs',
      chat_id: 0,
      created_at: '2026-08-01T00:00:00Z',
      timezone_name: 'Europe/Zurich',
      last_triggered_on: '',
      days_of_week: null,
      thread_id: null,
      context_label: 'Read chat',
      frequency: 'interval',
      interval_minutes: 10,
      title: 'PR watcher',
      day_of_month: null,
      run_at_date: null,
      web_chat_id: 'chat-read',
      web_project_id: null,
      workspace: 'personal',
      model: '',
      next_run: null,
      last_expected_run: null,
      missed: false,
      enabled: true,
      archive_policy: 'manual',
    }, {
      schedule_id: 'interval-other',
      daily_time_utc: '',
      prompt: 'Check another project',
      chat_id: 0,
      created_at: '2026-08-01T00:00:00Z',
      timezone_name: 'Europe/Zurich',
      last_triggered_on: '',
      days_of_week: null,
      thread_id: null,
      context_label: 'Other chat',
      frequency: 'interval',
      interval_minutes: 20,
      title: 'Other watcher',
      day_of_month: null,
      run_at_date: null,
      web_chat_id: 'chat-missing',
      web_project_id: null,
      workspace: 'personal',
      model: '',
      next_run: null,
      last_expected_run: null,
      missed: false,
      enabled: false,
      archive_policy: 'manual',
    }, {
      schedule_id: 'schedule-project',
      daily_time_utc: '09:00',
      prompt: 'Send the daily brief',
      chat_id: 0,
      created_at: '2026-08-01T00:00:00Z',
      timezone_name: 'Europe/Zurich',
      last_triggered_on: '',
      days_of_week: null,
      thread_id: null,
      context_label: '',
      frequency: 'daily',
      day_of_month: null,
      run_at_date: null,
      web_chat_id: null,
      web_project_id: 'project-1',
      workspace: 'personal',
      model: '',
      next_run: null,
      last_expected_run: null,
      missed: false,
      enabled: true,
      archive_policy: 'manual',
    }, {
      schedule_id: 'schedule-chat',
      daily_time_utc: '10:00',
      prompt: 'Send the chat brief',
      chat_id: 0,
      created_at: '2026-08-01T00:00:00Z',
      timezone_name: 'Europe/Zurich',
      last_triggered_on: '',
      days_of_week: null,
      thread_id: null,
      context_label: '',
      frequency: 'weekly',
      day_of_month: null,
      run_at_date: null,
      web_chat_id: 'chat-read',
      web_project_id: null,
      workspace: 'personal',
      model: '',
      next_run: null,
      last_expected_run: null,
      missed: false,
      enabled: false,
      archive_policy: 'manual',
    }, {
      schedule_id: 'schedule-other',
      daily_time_utc: '11:00',
      prompt: 'Send another brief',
      chat_id: 0,
      created_at: '2026-08-01T00:00:00Z',
      timezone_name: 'Europe/Zurich',
      last_triggered_on: '',
      days_of_week: null,
      thread_id: null,
      context_label: '',
      frequency: 'daily',
      day_of_month: null,
      run_at_date: null,
      web_chat_id: 'chat-missing',
      web_project_id: null,
      workspace: 'personal',
      model: '',
      next_run: null,
      last_expected_run: null,
      missed: false,
      enabled: true,
      archive_policy: 'manual',
    }] as unknown as typeof taskStore.schedules

    const wrapper = await mountView()

    await wrapper.get('.project-automations .text-action').trigger('click')
    const text = wrapper.get('.project-automations').text()
    expect(text).toContain('PR watcher')
    expect(text).toContain('every 10 min')
    expect(text).toContain('Send the daily brief')
    expect(text).toContain('Send the chat brief')
    // Bound to a chat outside this project.
    expect(text).not.toContain('Other watcher')
    expect(text).not.toContain('Send another brief')
    expect(wrapper.findAll('.automation-row')).toHaveLength(3)
    expect(wrapper.get('#project-automations-title').text()).toBe('Automations for Upwordo')
    expect(text).toContain('Paused')
    await wrapper.get('.project-automations .text-action').trigger('click')
    expect(wrapper.get('.project-create form').attributes('data-project')).toBe('project-1')
  })
})

describe('ProjectView layout', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.restoreAllMocks()
  })

  it('prioritizes chats that need a decision without repeating them in recent chats', async () => {
    const store = seed()
    vi.spyOn(store, 'chatNeedsYou').mockImplementation(id => id === 'chat-read')
    vi.spyOn(store, 'chatPendingQuestion').mockReturnValue('Which screen?')
    const wrapper = await mountView()
    expect(wrapper.get('.attention').text()).toContain('Which screen?')
    expect(wrapper.findAll('.chat-name').map(row => row.text())).toEqual(['Read chat', 'Unread chat'])
    expect(wrapper.get('.project-context').isVisible()).toBe(false)
    expect(wrapper.get('#project-automations-title').text()).toBe('Upcoming automations')
  })

  it('moves focus and selection together and preserves the context draft across tabs', async () => {
    seed()
    const wrapper = await mountView({ attach: true })
    try {
      expect(wrapper.findAll('[role="tab"]').map(node => node.text())).toEqual(['Overview', 'Chats', 'Project automations', 'Details'])
      const selected = () => wrapper.get('[role="tab"][aria-selected="true"]')
      await selected().trigger('keydown', { key: 'End' })
      expect(document.activeElement).toBe(selected().element)
      expect(wrapper.get('.project-context').isVisible()).toBe(true)
      await wrapper.get('.project-context button').trigger('click')
      await wrapper.get('textarea').setValue('Keep this')
      await selected().trigger('keydown', { key: 'ArrowRight' })
      expect(selected().text()).toBe('Overview')
      expect(wrapper.findAll('[role="tab"][tabindex="0"]')).toHaveLength(1)
      await selected().trigger('keydown', { key: 'ArrowLeft' })
      expect(wrapper.get<HTMLTextAreaElement>('textarea').element.value).toBe('Keep this')
      await selected().trigger('keydown', { key: 'Home' })
      expect(selected().text()).toBe('Overview')
    } finally {
      wrapper.unmount()
    }
  })

  it('names the project without repeating its workspace', async () => {
    seed()
    const wrapper = await mountView()
    expect(wrapper.get('.project-title').text()).toBe('Upwordo')
    expect(wrapper.find('.workspace-badge').exists()).toBe(false)
    expect(wrapper.text()).not.toMatch(/\bpersonal\b/i)
  })

  it('moves the activity counts to the rail, read from the store', async () => {
    const store = seed()
    store.projectStreaming = { 'chat-read': true }
    vi.spyOn(store, 'projectNeedsInput').mockReturnValue(2)
    vi.spyOn(store, 'projectUnread').mockReturnValue(1)
    const wrapper = await mountView()
    await wrapper.get('[data-tab="details"]').trigger('click')
    expect(wrapper.find('.project-stats').exists()).toBe(false)
    const rows = Object.fromEntries(
      wrapper.findAll('.project-rail .rail-kv').map(row => [
        row.get('span').text(),
        row.get('strong').text(),
      ]),
    )
    expect(rows['Need you']).toBe('2')
    expect(rows['Unread']).toBe('1')
    expect(rows['Active chats']).toBe(String(store.chats.filter(c => !c.archived && c.local !== false).length))
    expect(rows['Working']).toBe('1')
  })

  it('keeps the pending reply visible and counted between turns', async () => {
    const store = seed()
    vi.spyOn(store, 'chatReplyPending').mockImplementation(id => id === 'chat-read')
    const wrapper = await mountView()
    const pending = wrapper.findAll('.chat-row-sub').find(node => node.text() === 'Reply pending')
    expect(pending?.classes()).not.toContain('sr-only')
    await wrapper.get('[data-tab="details"]').trigger('click')
    const working = wrapper.findAll('.project-rail .rail-kv').find(row => row.get('span').text() === 'Working')
    expect(working?.get('strong').text()).toBe('1')
  })

  it('gives each chat row a status line from the same signals as Home', async () => {
    const store = seed()
    store.projectStreaming = { 'chat-read': true }
    const wrapper = await mountView()
    const subs = wrapper.findAll('.chat-row-sub').map(node => node.text())
    expect(subs).toContain('agent is working')
    expect(subs.every(text => ['waiting for you', 'agent is working', 'new reply', 'no new activity'].includes(text))).toBe(true)
  })

  it('starts a new chat from the header through the shared picker', async () => {
    seed()
    const wrapper = await mountView()
    expect(wrapper.get('.project-new-chat').attributes('aria-haspopup')).toBe('dialog')
  })
})

describe('ProjectView progressive actions', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.restoreAllMocks()
  })

  it('uses a complete keyboard menu contract and restores its trigger', async () => {
    seed()
    const wrapper = await mountView({ attach: true })
    try {
      const trigger = wrapper.get<HTMLButtonElement>('[aria-label="Project actions"]')
      trigger.element.focus()
      await trigger.trigger('click')
      await nextTick()

      const item = wrapper.get<HTMLButtonElement>('[role="menuitem"]')
      expect(document.activeElement).toBe(item.element)
      await item.trigger('keydown', { key: 'Escape' })
      await nextTick()
      expect(wrapper.find('[role="menu"]').exists()).toBe(false)
      expect(document.activeElement).toBe(trigger.element)
    } finally {
      wrapper.unmount()
    }
  })

  it('resets context editing when two projects have the same context', async () => {
    const store = seed()
    store.projects[0].context = 'Shared context'
    store.projects.push({
      project_id: 'project-2',
      name: 'Second project',
      workspace: 'personal',
      context: 'Shared context',
      is_auto: false,
    } as typeof store.projects[number])
    const wrapper = await mountView()

    await wrapper.get('[data-tab="details"]').trigger('click')
    await wrapper.get('.project-context').get('button').trigger('click')
    await wrapper.get('textarea').setValue('Draft for the first project')
    await wrapper.setProps({ projectId: 'project-2' })
    await nextTick()

    expect(wrapper.find('textarea').exists()).toBe(false)
    expect(wrapper.get('[aria-selected="true"]').text()).toBe('Overview')
    await wrapper.get('[data-tab="details"]').trigger('click')
    expect(wrapper.get('.context-display').text()).toContain('Shared context')
    await wrapper.get('.project-context').get('button').trigger('click')
    expect(wrapper.get<HTMLTextAreaElement>('textarea').element.value).toBe('Shared context')
  })
})

// Rule S6: an empty list must not claim absence when the fetch never resolved.
describe('ProjectView automations load state', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.restoreAllMocks()
  })

  it('says it is loading rather than claiming there are none', async () => {
    seed()
    const taskStore = useTaskStore()
    taskStore.scheduleLoading = true
    taskStore.schedulesLoaded = false
    vi.spyOn(taskStore, 'fetchSchedules').mockReturnValue(new Promise(() => {}))

    const wrapper = await mountView()

    expect(wrapper.get('.project-automations').text()).toContain('Loading automations')
    expect(wrapper.get('.project-automations').text()).not.toContain('No automations deliver')
    // A count it cannot vouch for is omitted, not printed as 0.
    expect(wrapper.get('#project-automations-title').text()).not.toContain('0')
  })

  it('reports a failed load rather than claiming there are none', async () => {
    seed()
    const taskStore = useTaskStore()
    taskStore.scheduleLoading = false
    taskStore.schedulesLoaded = false
    taskStore.scheduleLoadError = 'offline'
    vi.spyOn(taskStore, 'fetchSchedules').mockRejectedValue(new Error('offline'))

    const wrapper = await mountView()

    expect(wrapper.get('.project-automations').text()).toContain('Could not load automations')
    expect(wrapper.get('#project-automations-title').text()).not.toContain('0')
  })

  it('reports a real zero once the load resolves', async () => {
    seed()
    const taskStore = useTaskStore()
    taskStore.scheduleLoading = false
    taskStore.schedulesLoaded = true
    taskStore.scheduleLoadError = ''
    const wrapper = await mountView()

    // A resolved zero is stated in words; the heading carries no "0" count.
    expect(wrapper.get('.project-automations').text()).toContain('No automations deliver prompts to this project')
  })

  it('lists no files on the page; Browse files opens the project folder', async () => {
    const store = seed()
    store.projects = [{
      project_id: 'project-1', name: 'Upwordo', workspace: 'personal', is_auto: false, vault_folder: 'upwordo',
    }] as unknown as typeof store.projects
    const folder = '/vault/projects/active/upwordo'
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ path: folder, root: { name: 'vault', path: '/vault' }, roots: [], parent: '/vault/projects/active', entries: [], truncated: false }),
    })
    vi.stubGlobal('fetch', fetchMock)
    const wrapper = await mountView()

    expect(wrapper.find('.project-files').exists()).toBe(false)
    expect(fetchMock).not.toHaveBeenCalledWith('/api/projects/project-1/files', expect.anything())

    await wrapper.get('.project-shortcuts .browse-files').trigger('click')
    await flush()
    expect(fetchMock).toHaveBeenCalledWith('/api/workspace-dir?project_id=project-1', expect.anything())
    const { useFileViewerStore } = await import('../../stores/fileViewer')
    const viewer = useFileViewerStore()
    expect(viewer.isOpen).toBe(true)
    expect(viewer.kind).toBe('folder')
    expect(viewer.path).toBe(folder)
    vi.unstubAllGlobals()
  })

  it('says why when the project folder cannot be browsed', async () => {
    const store = seed()
    store.projects = [{
      project_id: 'project-1', name: 'Upwordo', workspace: 'personal', is_auto: false, vault_folder: 'upwordo',
    }] as unknown as typeof store.projects
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 403, json: async () => ({ error: 'outside_roots' }) }))
    const wrapper = await mountView()

    await wrapper.get('[data-tab="details"]').trigger('click')
    await wrapper.get('.rail-browse').trigger('click')
    await flush()
    expect(wrapper.get('.rail-browse-error').text()).toContain('outside the folders Ciaobot can browse')
    vi.unstubAllGlobals()
  })

  it('offers no Browse files for a project without a folder', async () => {
    seed()
    const wrapper = await mountView()
    expect(wrapper.find('.rail-browse').exists()).toBe(false)
    expect(wrapper.get('.rail-artifacts').attributes('href')).toBe('/artifacts?project_id=project-1')
  })
})
