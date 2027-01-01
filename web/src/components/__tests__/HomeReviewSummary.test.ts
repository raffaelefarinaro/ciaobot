// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { RouterLinkStub, flushPromises, mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import HomeReviewSummary from '../HomeReviewSummary.vue'
import { useTaskStore } from '../../stores/tasks'
import { useProjectStore } from '../../stores/projects'
import { useOpenUsageStore } from '../../stores/openUsage'
import { usagePayload } from '../../lib/usageToday'
import { useUnsureStore } from '../../stores/unsure'
import { useTaskSignalsStore } from '../../stores/taskSignals'
import { api } from '../../lib/api'
import type { Schedule, Task } from '../../lib/types'
import type { CareReport } from '../../lib/careReport'
import { careReports } from '../../lib/careReportFixture'

const router = {
  push: vi.fn(() => Promise.resolve()),
}

vi.mock('vue-router', () => ({ useRouter: () => router, useRoute: () => ({ fullPath: '/' }) }))
vi.mock('../../lib/api', () => ({
  api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), del: vi.fn() },
}))
vi.mock('../../lib/usageToday', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/usageToday')>()),
  usagePayload: vi.fn(() => new Promise(() => {})),
}))

const get = vi.mocked(api.get)
const defaults = { supported: true, installed: true, connected: false, dismissed: true, today: true, home: false, selected: null }

function mountSummary(options: Parameters<typeof mount>[1] = {}) {
  return mount(HomeReviewSummary, {
    ...options,
    global: {
      ...options?.global,
      stubs: { RouterLink: RouterLinkStub, ...options?.global?.stubs },
    },
  })
}

function schedule(id: string, workspace: string, overrides: Partial<Schedule> = {}): Schedule {
  return {
    schedule_id: id,
    title: `${workspace} briefing`,
    prompt: 'Write the briefing',
    frequency: 'daily',
    enabled: true,
    workspace,
    next_run: '2026-09-25T08:00:00Z',
    ...overrides,
  } as Schedule
}

describe('HomeReviewSummary', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    // The rail is docked beside the request column unless a test drops it.
    router.push.mockClear()
    get.mockReset()
    get.mockImplementation(async path => path.startsWith('/api/openusage?') ? defaults : {})

    const projects = useProjectStore()
    projects.activeWorkspace = 'personal'
    useOpenUsageStore().prefs = { ...defaults }
    projects.chats = []
    projects.projects = [
      { project_id: 'personal-general', name: 'General', workspace: 'personal' },
      { project_id: 'work-general', name: 'General', workspace: 'work' },
    ] as unknown as typeof projects.projects

    const tasks = useTaskStore()
    tasks.schedulesLoaded = true
    tasks.schedules = [schedule('personal-briefing', 'personal')]
  })

  it.each([[true, true], [true, false], [false, true], [false, false]])(
    'loads only visible sections with Today=%s and limits=%s', async (today, home) => {
      const prefs = { ...defaults, connected: true, today, home }
      useOpenUsageStore().prefs = null
      vi.mocked(usagePayload).mockClear()
      get.mockImplementation(async path => path.includes('/limits') ? { accounts: [], selected: [] } :
        path.startsWith('/api/openusage?') ? prefs : {})
      const wrapper = mountSummary()
      expect(wrapper.find('.home-today.skeleton').exists()).toBe(true)
      expect(usagePayload).not.toHaveBeenCalled()
      await flushPromises()
      await vi.dynamicImportSettled()
      expect(wrapper.find('.home-memory').exists()).toBe(true)
      expect(wrapper.find('.home-today').exists()).toBe(today)
      expect(vi.mocked(usagePayload).mock.calls.length > 0).toBe(today)
      expect(wrapper.find('.open-usage').exists()).toBe(home)
      expect(get.mock.calls.some(([url]) => url.includes('/limits'))).toBe(home)
      wrapper.unmount()
    },
  )

  it('waits for expansion and opens Today from selected accounts including duplicates', async () => {
    const prefs = { ...defaults, connected: true, home: true }
    const accounts = ['Claude', 'Claude 2', 'Codex', 'Ollama', 'Ollama 2'].map((label, i) => ({
      label, key: `id-${i}`, provider: label.split(' ')[0].toLowerCase(),
      session: i === 2 ? null : { remaining: 0, resets_at: null }, weekly: { remaining: 73.7, resets_at: null },
      stale: i === 1, fetched_at: new Date(Date.now() - 43 * 60_000).toISOString(),
    }))
    get.mockImplementation(async path => path.includes('/limits')
      ? { accounts, selected: accounts.slice(0, 4).map(a => a.key) }
      : path.startsWith('/api/openusage?') ? prefs : {})
    const wrapper = mountSummary({ props: { collapsible: true } })
    await flushPromises()
    expect(get.mock.calls.some(([url]) => url.includes('/limits'))).toBe(false)
    await wrapper.get('.home-sidebar-toggle').trigger('click')
    await flushPromises()
    await vi.dynamicImportSettled()
    const readings = wrapper.get('.open-usage [role="img"]')
    expect(readings.findAll('.mark')).toHaveLength(4)
    expect(readings.findAll('.mini')).toHaveLength(2)
    expect(readings.findAll('.low')).toHaveLength(3)
    expect(readings.attributes('aria-label')).toContain('Claude 2: Session: 0% (Low), Weekly: 74%')
    expect(readings.attributes('aria-label')).toContain('Codex: Session: Not reported')
    expect(readings.attributes('aria-label')).not.toContain('Ollama 2')
    expect(wrapper.get('.notice').text()).toContain('Claude 2: Out of date · 43 minutes ago')
    expect(wrapper.findAllComponents(RouterLinkStub).some(link =>
      link.text() === 'Details' && link.props('to') === '/stats?range=today')).toBe(true)
    wrapper.unmount()
  })

  it('counts only the active workspace and refreshes on scope changes', async () => {
    const wrapper = mountSummary()
    expect(wrapper.get('.home-review-summary').attributes('aria-label')).toBe('At a glance')
    // A healthy workspace drops out; only what needs a look is listed.
    let titles = wrapper.findAll('.home-review-title').map(node => node.text())
    expect(titles).toEqual([])

    const projects = useProjectStore()
    const tasks = useTaskStore()
    tasks.schedules.push(
      schedule('work-one', 'work', { last_status: 'error' }),
      schedule('work-two', 'work', { last_status: 'error' }),
    )
    projects.activeWorkspace = 'work'
    await nextTick()
    await flushPromises()

    titles = wrapper.findAll('.home-review-title').map(node => node.text())
    expect(titles).toContain('2 automations need a look')

    projects.activeWorkspace = 'personal'
    await nextTick()
    titles = wrapper.findAll('.home-review-title').map(node => node.text())
    expect(titles.some(title => /automation/.test(title))).toBe(false)
    wrapper.unmount()
  })

  it('omits the review group without making an all-clear claim', () => {
    useTaskStore().schedules = []
    const wrapper = mountSummary()
    expect(wrapper.find('.home-review-list').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('Nothing to review.')
    wrapper.unmount()
  })

  it('keeps Memory and Today in the always-open desktop summary without a collapse toggle', async () => {
    useTaskStore().schedules = []
    const wrapper = mountSummary()
    const root = wrapper.get('.home-review-summary')
    expect(root.find('h2').exists()).toBe(false)
    expect(root.find('.dock-toggle').exists()).toBe(false)
    expect(root.find('.home-memory').exists()).toBe(true)
    expect(root.find('.home-today').exists()).toBe(true)
    const html = wrapper.html()
    expect(html.indexOf('home-memory')).toBeLessThan(html.indexOf('home-today'))
    wrapper.unmount()
  })

  it('collapses a stacked summary by default and expands from its chevron', async () => {
    useTaskStore().schedules = []
    const wrapper = mountSummary({ props: { collapsible: true } })
    const root = wrapper.get('.home-review-summary')
    const toggle = root.get('.home-sidebar-toggle')
    const body = root.get('.home-review-body')
    expect(toggle.attributes('aria-expanded')).toBe('false')
    expect(toggle.attributes('aria-controls')).toBe(body.attributes('id'))
    expect(body.attributes('hidden')).toBeDefined()
    await toggle.trigger('click')
    expect(toggle.attributes('aria-expanded')).toBe('true')
    expect(body.attributes('hidden')).toBeUndefined()
    await wrapper.setProps({ collapsible: false })
    expect(root.find('.home-sidebar-toggle').exists()).toBe(false)
    expect(body.attributes('hidden')).toBeUndefined()
    await wrapper.setProps({ collapsible: true })
    expect(root.get('.home-sidebar-toggle').attributes('aria-expanded')).toBe('false')
    expect(root.get('.home-review-body').attributes('hidden')).toBeDefined()
    wrapper.unmount()
  })

  it('marks retained rows as stale and shows loading before a snapshot exists', async () => {
    const tasks = useTaskStore()
    tasks.scheduleLoadError = 'schedule refresh failed'

    const stale = mountSummary()
    expect(stale.text()).toContain('Showing the last successful load')
    expect(stale.findAll('.home-review-item--stale')).toHaveLength(1)
    stale.unmount()

    tasks.schedulesLoaded = false
    tasks.schedules = []
    tasks.scheduleLoadError = ''
    get.mockReturnValue(new Promise(() => {}))

    const loading = mountSummary()
    expect(loading.findAll('.home-review-item').map(card => card.text())).toEqual([
      expect.stringContaining('Checking'),
    ])
    loading.unmount()
  })

  it('reads engine error status and the workspace-scoped sources it shows', async () => {
    const wrapper = mountSummary()
    await flushPromises()
    expect(get.mock.calls.map(call => call[0])).toEqual([
      '/api/openusage?workspace=personal',
      '/api/care-report?workspace=personal',
      '/api/memory/unsure?workspace=personal',
      '/api/memory/changes?workspace=personal',
      '/api/memory/proposals?workspace=personal',
      '/api/memory/managed-queue?workspace=personal&summary=1',
      '/api/runtime-issues',
    ])
    wrapper.unmount()
  })


  describe('workspace care', () => {
    function serveCare(report: CareReport) {
      get.mockImplementation((path: string) => Promise.resolve(
        path.startsWith('/api/care-report') ? { ...report, workspace: 'personal' }
          : path.startsWith('/api/memory/unsure') ? { workspace: 'personal', counts: { waiting: 1, ticked: 0 }, items: [] } : {},
      ) as never)
    }

    it.each([
      ['complete', 'done', 'Workspace care', /^Done .* · 5 of 5 steps · 4 notes reviewed$/],
      ['needsYou', 'blocked', 'Care needs you', /^4 things need you$/],
      ['blocked', 'blocked', 'Care did not finish', /^4 of 6 steps · 2 blocked$/],
      ['interrupted', 'blocked', /^Care was cut off/, /^Interrupted · 2 of 6 steps$/],
      ['running', 'running', 'Care is running', /^Running now · step 3 of 6: Learnings$/],
      // The previous run's blocked step and open item are not shown while the new run starts.
      ['runningStale', 'running', 'Care is running', /^Running now$/],
      ['never', 'open', 'Workspace care', /^Not run yet\. It runs every day\.$/],
    ] as const)('shows one line for %s with its glyph, title and words', async (state, glyph, title, detail) => {
      serveCare(careReports[state])
      useTaskStore().schedules = []
      const wrapper = mountSummary()
      await flushPromises()
      const line = wrapper.get('.home-review-item--care')
      const shown = line.get('.home-review-care-title').text()
      if (typeof title === 'string') expect(shown).toBe(title)
      else expect(shown).toMatch(title)
      expect(line.find(`.care-glyph--${glyph}`).exists()).toBe(true)
      expect(line.get('.home-review-detail').text()).toMatch(detail)
      // The care line has its own attention class, never the automations' one.
      expect(line.classes()).not.toContain('home-review-item--attention')
      // Warning tone for needs you and cut off, error tone for did not finish, none otherwise.
      expect(line.classes().includes('home-review-item--care-attention')).toBe(['needsYou', 'interrupted'].includes(state))
      expect(line.classes().includes('home-review-item--care-error')).toBe(state === 'blocked')
      wrapper.unmount()
    })

    it('opens Memory → Workspace care', async () => {
      serveCare(careReports.blocked)
      const wrapper = mountSummary()
      await flushPromises()
      await wrapper.get('.home-review-item--care').trigger('click')
      expect(router.push).toHaveBeenCalledWith('/memory/care')
      wrapper.unmount()
    })

    it('clears the care attention signal when Unsure is empty in this workspace', async () => {
      const report = {
        ...careReports.needsYou,
        needs_you: careReports.needsYou.needs_you.filter(item => item.path === 'Workspace/Unsure.md'),
      }
      const empty = { workspace: 'work', path: 'Workspace/Unsure.md', found: true, items: [], counts: { waiting: 0, ticked: 0 } }
      get.mockImplementation(async path => {
        if (path.startsWith('/api/care-report')) return { ...report, workspace: 'personal' }
        if (path.startsWith('/api/memory/unsure')) return empty
        return {}
      })
      const wrapper = mountSummary()
      await flushPromises()
      const line = wrapper.get('.home-review-item--care')
      expect(line.text()).toContain('1 thing needs you')
      get.mockResolvedValueOnce({ ...empty, workspace: 'personal' })
      expect(await useUnsureStore().refresh()).toBe(true)
      await nextTick()
      expect(line.text()).toContain('Workspace care')
      expect(line.text()).not.toContain('needs you')
      expect(line.classes()).not.toContain('home-review-item--care-attention')
      wrapper.unmount()
    })

    it.each([
      ['needsYou', /^Care needs you\. 4 things need you\. Open the care report\.$/],
      ['blocked', /^Care did not finish\. 4 of 6 steps · 2 blocked\. Open the care report\.$/],
      ['complete', /^Workspace care\. Done .* · 5 of 5 steps · 4 notes reviewed\. Open the care report\.$/],
    ] as const)('names the %s state once, in the visible words, on a keyboard-reachable row', async (state, label) => {
      serveCare(careReports[state])
      const wrapper = mountSummary({ attachTo: document.body })
      await flushPromises()
      const line = wrapper.get('.home-review-item--care')
      expect(line.element.tagName).toBe('BUTTON')
      expect(line.attributes('type')).toBe('button')
      expect(line.attributes('tabindex')).toBeUndefined()
      expect(line.attributes('aria-label')).toMatch(label)
      ;(line.element as HTMLElement).focus()
      expect(document.activeElement).toBe(line.element)
      wrapper.unmount()
    })

    it('keeps a single Care row alongside a populated Queue', async () => {
      serveCare(careReports.blocked)
      useTaskStore().schedules = []
      const wrapper = mountSummary()
      await flushPromises()
      expect(wrapper.findAll('.home-review-item--care')).toHaveLength(1)
      expect(wrapper.get('[data-glance="queue"]').text()).toContain('1 waiting in Unsure.')
      wrapper.unmount()
    })

    it('shows no care line before the report is read', async () => {
      get.mockImplementation(() => new Promise(() => {}))
      useTaskStore().schedules = []
      const wrapper = mountSummary()
      await flushPromises()
      expect(wrapper.find('.home-review-item--care').exists()).toBe(false)
      expect(wrapper.find('.home-review-list').exists()).toBe(false)
      wrapper.unmount()
    })
  })

  describe('automations', () => {
    function mountWith(schedules: Schedule[]) {
      useTaskStore().schedules = schedules
      return mountSummary()
    }

    it('flags one failed automation by name and opens it', async () => {
      const wrapper = mountWith([schedule('personal-briefing', 'personal', { last_status: 'error' })])
      const rows = wrapper.findAll('.home-review-item')
      expect(rows).toHaveLength(1)
      expect(rows[0].get('.home-review-title').text()).toBe('1 automation needs a look')
      expect(rows[0].get('.home-review-detail').text()).toBe('personal briefing · the last run failed.')
      expect(rows[0].classes()).toContain('home-review-item--attention')
      await rows[0].trigger('click')
      expect(router.push).toHaveBeenCalledWith('/schedules/personal-briefing')
      wrapper.unmount()
    })

    it('flags an automation whose chat is gone even though it is turned off', () => {
      const wrapper = mountWith([
        schedule('personal-briefing', 'personal', { enabled: false, last_status: 'missing-chat' }),
      ])
      expect(wrapper.get('.home-review-detail').text()).toBe(
        'personal briefing · its chat was deleted, so it is turned off.',
      )
      wrapper.unmount()
    })

    it('says a missed run in words', () => {
      const wrapper = mountWith([schedule('personal-briefing', 'personal', { missed: true })])
      expect(wrapper.get('.home-review-detail').text().endsWith('it did not run when expected.')).toBe(true)
      wrapper.unmount()
    })

    it('groups several failures and opens the list', async () => {
      const wrapper = mountWith([
        schedule('a', 'personal', { last_status: 'error' }),
        schedule('b', 'personal', { missed: true }),
      ])
      const row = wrapper.get('.home-review-item')
      expect(row.get('.home-review-title').text()).toBe('2 automations need a look')
      expect(row.get('.home-review-detail').text()).toBe(
        'Some automations failed or did not run. Open Automations to check them.',
      )
      await row.trigger('click')
      expect(router.push).toHaveBeenCalledWith('/schedules')
      wrapper.unmount()
    })

    it('leaves healthy, disabled, other-workspace and missed one-time automations out', () => {
      const wrapper = mountWith([
        schedule('healthy', 'personal'),
        schedule('off', 'personal', { enabled: false, last_status: 'error' }),
        schedule('other', 'personal', { workspace: 'work', last_status: 'error' }),
        schedule('once', 'personal', { frequency: 'once', missed: true }),
      ])
      expect(wrapper.findAll('.home-review-item')).toHaveLength(0)
      expect(wrapper.find('.home-review-list').exists()).toBe(false)
      wrapper.unmount()
    })

    it('shows a disabled one-time reminder whose chat is gone', () => {
      // The backend's missed-schedules notice covers only enabled reminders.
      const wrapper = mountWith([
        schedule('once', 'personal', {
          frequency: 'once', enabled: false, missed: true, last_status: 'missing-chat',
        }),
      ])
      expect(wrapper.get('.home-review-title').text()).toBe('1 automation needs a look')
      wrapper.unmount()
    })

    it('names an untitled automation by its prompt', () => {
      const wrapper = mountWith([
        schedule('x', 'personal', { title: '', prompt: 'Summarise the inbox\nmore', last_status: 'error' }),
      ])
      expect(wrapper.get('.home-review-detail').text().startsWith('Summarise the inbox · ')).toBe(true)
      wrapper.unmount()
    })
  })

  it('acknowledges fast archives even if Home opens after capture finishes', async () => {
    vi.useFakeTimers()
    const store = useProjectStore()
    store.chats = ['one', 'two'].map(chat_id => ({
      chat_id, project_id: 'personal-general', archived: false, created_at: '',
    })) as typeof store.chats
    try {
      await store.archiveChat('one')
      const wrapper = mountSummary()
      expect(wrapper.get('.home-archiving').text()).toBe('1 chat archived')
      let finish!: () => void
      vi.mocked(api.post).mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve }))
      const pending = store.archiveChat('two')
      await nextTick()
      expect(wrapper.get('.home-archiving').text()).toBe('Archiving 1 chat')
      finish()
      await pending
      await nextTick()
      expect(wrapper.get('.home-archiving').text()).toBe('2 chats archived')
      store.activeWorkspace = 'work'
      await nextTick()
      expect(wrapper.find('.home-archiving').exists()).toBe(false)
      store.activeWorkspace = 'personal'
      await vi.advanceTimersByTimeAsync(5000)
      expect(wrapper.find('.home-archiving').exists()).toBe(false)
      wrapper.unmount()
    } finally {
      vi.useRealTimers()
    }
  })

  it('counts each archive once through extraction, scoped to the current workspace', async () => {
    const store = useProjectStore()
    const pass = (id: string, state: string) => ({
      chat_id: `pass-${id}`, project_id: 'personal-general', archived: false,
      helper: { kind: 'memory_pass', source_chat_id: id, state, source_title: id },
    })
    store.chats = [
      { chat_id: 'one', project_id: 'personal-general', archived: true },
      { chat_id: 'other', project_id: 'work-general', archived: true },
      pass('one', 'running'), pass('two', 'queued'), pass('three', 'done'), pass('four', 'attention'),
    ].map(chat => ({ ...chat, created_at: '2026-09-21T10:00:00Z' })) as unknown as typeof store.chats
    store.archivingChats = { one: true, other: true }
    const wrapper = mountSummary()
    expect(wrapper.get('.home-archiving').text()).toBe('Archiving 2 chats')
    expect(wrapper.get('.home-today').element.nextElementSibling?.getAttribute('role')).toBe('status')
    store.activeWorkspace = 'work'
    await nextTick()
    expect(wrapper.get('.home-archiving').text()).toBe('Archiving 1 chat')
    store.archivingChats = {}
    await nextTick()
    expect(wrapper.find('.home-archiving').exists()).toBe(false)
    wrapper.unmount()
  })

  it('never links a memory pass from this rail', async () => {
    // The pass is a chat, and Home lists every open pass as one row under
    // *memory insights* (HomeRecentChats) — an entry that opens the pass and
    // says what state it is in. A shortcut to "the newest one" here was a
    // second way into one row out of many, and it was the only place on the
    // surface that could name a pass at all.
    const projects = useProjectStore()
    projects.projects = [
      ...projects.projects,
      { project_id: 'personal-memory', name: 'Memory', workspace: 'personal', kind: 'memory' },
    ] as unknown as typeof projects.projects
    projects.chats = [
      { chat_id: 'pass-1', project_id: 'personal-memory', title: 'Memory pass · earlier', archived: true, last_activity_at: '2026-09-20T10:00:00Z' },
      { chat_id: 'pass-2', project_id: 'personal-memory', title: 'Memory pass · current', archived: false, last_activity_at: '2026-09-21T10:00:00Z' },
    ] as unknown as typeof projects.chats

    const switchChat = vi.spyOn(projects, 'switchChat').mockResolvedValue(undefined)
    const wrapper = mountSummary()
    expect(wrapper.text()).not.toContain('Open Memory')
    expect(wrapper.text()).not.toContain('memory pass')
    expect(switchChat).not.toHaveBeenCalled()
    wrapper.unmount()
  })
  it('lists tasks the agent reported done and opens the one card directly', async () => {
    const signals = useTaskSignalsStore()
    const reviewTask = (id: string, title: string) => ({
      id, title, status: 'in_review', attempt_state: 'ready_for_review', live_attempt_id: `a-${id}`,
    }) as unknown as Task
    signals.loadedWorkspace = 'personal'
    signals.tasks = [
      reviewTask('t1', 'Check the Q4 status'),
      // Moved to In review by hand: no attempt, so nothing for the agent to approve.
      { id: 't2', title: 'Manual', status: 'in_review', attempt_state: '', live_attempt_id: '' } as unknown as Task,
    ]
    const wrapper = mountSummary()
    const first = wrapper.findAll('.home-review-item')[0]
    expect(first.get('.home-review-title').text()).toBe('1 task in review')
    expect(first.get('.home-review-detail').text()).toContain('Check the Q4 status')
    await first.trigger('click')
    expect(router.push).toHaveBeenCalledWith({ name: 'task-detail', params: { taskId: 't1' } })

    signals.tasks = [reviewTask('t1', 'One'), reviewTask('t3', 'Two')]
    await nextTick()
    const row = wrapper.findAll('.home-review-item')[0]
    expect(row.get('.home-review-title').text()).toBe('2 tasks in review')
    await row.trigger('click')
    expect(router.push).toHaveBeenLastCalledWith('/tasks')

    // Another workspace's snapshot never counts here.
    signals.loadedWorkspace = 'work'
    await nextTick()
    expect(wrapper.text()).not.toContain('in review')
  })
})
