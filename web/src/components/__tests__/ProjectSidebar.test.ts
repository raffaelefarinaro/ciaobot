// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { createMemoryHistory, createRouter } from 'vue-router'
import { flushPromises, mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import ProjectSidebar from '../ProjectSidebar.vue'
import NotificationBell from '../NotificationBell.vue'
import SidebarRow from '../SidebarRow.vue'
import { useProjectStore } from '../../stores/projects'
import { useTaskStore } from '../../stores/tasks'
import { useHousekeepingStore } from '../../stores/housekeeping'
import { useTaskSignalsStore } from '../../stores/taskSignals'
import type { Task } from '../../lib/types'
import { pendingPrompt } from '../../lib/prompt'
import { api } from '../../lib/api'
import { pendingConfirm } from '../../lib/confirm'

const chatId = 'chat-1234-abcd'

function delegatedTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 'task-1', title: 'Ship it', status: 'in_review', project_id: '', due: '',
    assignee: 'agent', chat_id: '', attempt_id: 'attempt-1', linked_chats: [],
    created_at: '', updated_at: '',
    revision: 'r1', relative_path: 'tasks/ship-it.md', attempt_state: 'ready_for_review',
    attempt_outcome: 'done', attempt_summary: '', attempt_detail: '', live_attempt_id: 'attempt-1',
    ...overrides,
  } as Task
}

async function mountSidebar(realTransitions = false, path = '/') {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/', component: { template: '<div />' } }, { path: '/chat/:chatId', component: { template: '<div />' } }],
  })
  await router.push(path)
  await router.isReady()
  return mount(ProjectSidebar, {
    attachTo: document.body,
    props: { collapsed: false, mode: 'chat' },
    global: { plugins: [router], stubs: realTransitions ? { TransitionGroup: false } : {} },
  })
}

describe('ProjectSidebar chat actions', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    const store = useProjectStore()
    store.unread = {}
    store.workspaces = [{
      name: 'personal',
      vault_root: '/tmp/vault',
      default_provider: 'claude',
    }]
    store.projects = [{
      project_id: 'project-1',
      name: 'General',
      workspace: 'personal',
      context: '',
      created_at: '2026-07-29T00:00:00Z',
      order: 0,
      vault_folder: 'general',
      is_auto: true,
    }]
    store.chats = [{
      chat_id: chatId,
      project_id: 'project-1',
      title: 'Copy me',
      model: 'sonnet',
      provider: 'claude',
      mode: 'default',
      session_id: 'session-1',
      created_at: '2026-07-29T00:00:00Z',
      archived: false,
    }]
  })

  afterEach(() => {
    document.body.innerHTML = ''
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('lets an opening chat load its messages before the sidebar counts', async () => {
    const reads: string[] = []
    vi.spyOn(api, 'get').mockImplementation(async (path: string) => { reads.push(path); return {} as never })
    const side = () => reads.filter(path => /memory\/|housekeeping|workspace-health/.test(path))
    const store = useProjectStore()
    store.activeWorkspace = 'personal'
    store.activeChatId = chatId
    let answer!: (value: unknown) => void
    vi.mocked(api.get).mockImplementationOnce(() => new Promise(resolve => { answer = resolve }) as never)
    const opening = store.loadMessages(chatId)
    const wrapper = await mountSidebar(false, `/chat/${chatId}`)
    store.bootstrapped = true
    await flushPromises()
    expect(side()).toEqual([])
    answer([])
    await opening
    await flushPromises()
    expect(side().some(path => path.includes('/memory/unsure'))).toBe(true)
    expect(side()).toContain('/api/housekeeping')
    wrapper.unmount()
  })

  it.each(['archive', 'rollback', 'reduced', 'move', 'delete'] as const)(
    'reserves the collapsing row only for archive motion: %s',
    async scenario => {
      const store = useProjectStore()
      store.chats.push({ ...store.chats[0], chat_id: 'following', title: 'Following' })
      const wrapper = await mountSidebar(true)
      const row = wrapper.get<HTMLElement>(`[data-chat-id="${chatId}"]`).element
      const following = wrapper.get('[data-chat-id="following"]').element
      let finish!: () => void
      const finished = new Promise<void>(resolve => { finish = resolve })
      const animate = vi.fn(() => ({ finished }))
      Object.defineProperty(row, 'animate', { value: animate })
      Object.defineProperty(row, 'offsetHeight', { value: 36 })
      vi.stubGlobal('matchMedia', () => ({ matches: scenario === 'reduced' }))

      if (scenario === 'delete') store.chats.shift()
      else if (scenario === 'move') store.chats[0].project_id = 'other'
      else store.chats[0].archived = true
      await nextTick()

      if (scenario === 'archive' || scenario === 'rollback') {
        expect(row.inert).toBe(true)
        expect(row.nextElementSibling).toBe(following)
        expect(animate).toHaveBeenCalledWith([
          expect.objectContaining({ height: '36px', opacity: 1 }),
          expect.objectContaining({ height: '36px', opacity: .15 }),
          expect.objectContaining({ height: '0px', opacity: 0, transform: 'translateX(-10px)' }),
        ], expect.objectContaining({ duration: 210 }))
        if (scenario === 'rollback') {
          store.chats[0].archived = false
          await nextTick()
          expect(wrapper.findAll(`[data-chat-id="${chatId}"]`)).toHaveLength(1)
        }
        finish()
        await flushPromises()
      } else {
        expect(animate).not.toHaveBeenCalled()
      }
      expect(row.isConnected).toBe(false)
      expect(following.isConnected).toBe(true)
      expect(wrapper.find(`[data-chat-id="${chatId}"]`).exists()).toBe(scenario === 'rollback')
      wrapper.unmount()
    },
  )

  it('uses the workspace accent for Delete chat while still requiring confirmation', async () => {
    const store = useProjectStore()
    const deleteChat = vi.spyOn(store, 'deleteChat')
    const wrapper = await mountSidebar()
    await wrapper.get('[aria-label="Chat actions"]').trigger('click')
    await flushPromises()
    const deleteButton = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button'))
      .find(button => button.textContent?.trim() === 'Delete')!
    deleteButton.click()
    await flushPromises()

    const request = pendingConfirm.value
    request?.resolve(false)
    expect(request?.confirmLabel).toBe('Delete chat')
    expect(request?.destructive).toBe(false)
    expect(request?.message).toContain('It cannot be recovered.')
    expect(deleteChat).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('does not replace a retry created while confirmation and history loading are pending', async () => {
    const store = useProjectStore()
    const wrapper = await mountSidebar()
    let finishHistory!: () => void
    vi.spyOn(store, 'loadMessages').mockImplementation(() => new Promise<void>(resolve => { finishHistory = resolve }))
    store.messages[chatId] = [{ role: 'user', content: 'Original task', images: ['original.png'] }] as never
    const post = vi.spyOn(api, 'post').mockRejectedValue(Object.assign(new Error('slot occupied'), { status: 409 }))
    const replacement = { status: 'pending', mode: 'literal', schedule_id: 'other', next_at: '', last_error: '', attempts: 0, interval_seconds: 3600 } as const
    vi.spyOn(api, 'get').mockResolvedValue({ ...store.chats[0], retry: replacement } as never)
    const action = (wrapper.vm as unknown as { setRetry: (id: string) => Promise<void> }).setRetry(chatId)
    expect(pendingConfirm.value?.title).toBe('Schedule literal rerun?')
    pendingConfirm.value!.resolve(true)
    await flushPromises()
    store.chats[0].retry = replacement
    finishHistory()
    await action
    expect(post).toHaveBeenCalledExactlyOnceWith(`/api/chats/${chatId}/retry`, {
      action: 'set', prompt: 'Original task', images: ['original.png'], require_empty: true,
    })
    expect(store.chats[0].retry?.schedule_id).toBe('other')
    wrapper.unmount()
  })

  it('shows a notification dot beside an unread chat', async () => {
    const store = useProjectStore()
    store.chats[0].last_activity_at = '2026-08-12T10:00:00Z'
    store.chats[0].last_read_at = '2026-08-12T09:00:00Z'
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/', component: { template: '<div />' } }],
    })
    await router.push('/')
    await router.isReady()

    const wrapper = mount(ProjectSidebar, {
      attachTo: document.body,
      props: { collapsed: false, mode: 'chat' },
      global: {
        plugins: [router],
      },
    })

    const unread = wrapper.get('.chat-item .chat-signal--unread')
    expect(unread.attributes('aria-label')).toBe('Unread chat')
    expect(unread.attributes('title')).toBe('Unread chat')

    wrapper.unmount()
  })

  it('marks a chat row whose background shells run after its turn', async () => {
    const store = useProjectStore()
    store.runningShells = { [chatId]: 3 }
    const wrapper = await mountSidebar()
    const shells = wrapper.get('.chat-item .chat-signal--shells')
    expect(shells.find('.activity-glyph--run').exists()).toBe(true)
    expect(shells.attributes('aria-label')).toBe('3 shells running')
    // The Home item's count is attention only: running shells add nothing to it.
    expect(wrapper.get('a[href="/"]').attributes('data-count')).toBeUndefined()
    store.runningShells = {}
    await nextTick()
    expect(wrapper.find('.chat-signal--shells').exists()).toBe(false)
    wrapper.unmount()
  })

  it('marks the owning row while its subagents run and clears on completion', async () => {
    const store = useProjectStore()
    store.runningAgents = { [chatId]: 2 }
    const wrapper = await mountSidebar()
    expect(wrapper.get('.chat-item .chat-signal--working').attributes('aria-label')).toBe('2 subagents running')
    store.runningAgents = { [chatId]: 1 }
    await nextTick()
    expect(wrapper.get('.chat-item .chat-signal--working').attributes('aria-label')).toBe('1 subagent running')
    store.runningAgents = {}
    await nextTick()
    expect(wrapper.find('.chat-signal--working').exists()).toBe(false)
    wrapper.unmount()
  })

  it('shows the workspace attention count on the Home item', async () => {
    const store = useProjectStore()
    store.chats[0].last_activity_at = '2026-08-12T10:00:00Z'
    store.chats[0].last_read_at = '2026-08-12T09:00:00Z'
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/', component: { template: '<div />' } }],
    })
    await router.push('/')
    await router.isReady()

    const wrapper = mount(ProjectSidebar, {
      attachTo: document.body,
      props: { collapsed: false, mode: 'chat' },
      global: { plugins: [router] },
    })

    const chatsLink = wrapper.get('a[href="/"]')
    // A subtle number from a data attribute, not a dot or a pill.
    expect(chatsLink.attributes('data-count')).toBe('1')
    expect(chatsLink.attributes('aria-label')).toBe('Home — 1 chat needs attention')
    store.chats[0].schedule_id = 'system-memory-curation@personal'
    store.chats[0].last_error = 'Care failed'
    await nextTick()
    expect(chatsLink.attributes('data-count')).toBeUndefined()

    wrapper.unmount()
  })

  it('shows the working grid only for visible chats in the selected workspace', async () => {
    const store = useProjectStore()
    store.chats[0].last_activity_at = '2026-08-12T10:00:00Z'
    store.chats[0].last_read_at = '2026-08-12T10:00:00Z'
    store.projects.push({ ...store.projects[0], project_id: 'other', workspace: 'other' })
    store.chats.push({ ...store.chats[0], chat_id: 'other-chat', project_id: 'other' })
    store.projectStreaming['other-chat'] = true
    const wrapper = await mountSidebar()
    const home = wrapper.get('a[href="/"]')
    expect(home.find('.activity-glyph--working').exists()).toBe(false)
    store.projectStreaming[chatId] = true
    await nextTick()
    expect(home.find('.activity-glyph--working').exists()).toBe(true)
    expect(home.attributes('aria-label')).toContain('chat activity running')
    store.chats[0].archived = true
    await nextTick()
    expect(home.find('.activity-glyph--working').exists()).toBe(false)
    wrapper.unmount()
  })

  it('puts Search above navigation and keeps project actions beside Projects', async () => {
    const wrapper = await mountSidebar()
    const heading = wrapper.get('.project-list-heading')
    expect(heading.text()).toBe('Projects')
    const buttons = heading.findAll('button')
    expect(buttons.map(button => button.attributes('aria-label'))).toEqual([
      'New project', 'Completed projects',
    ])
    for (const button of buttons) {
      expect(button.attributes('title')).toBe(button.attributes('aria-label'))
      expect(button.get('svg').attributes('aria-hidden')).toBe('true')
    }
    expect(wrapper.findAll('input.sidebar-search-item')).toHaveLength(1)
    expect(wrapper.findComponent({ name: 'ChatSearchDialog' }).exists()).toBe(false)
    const launch = wrapper.get('.sidebar-search-item')
    expect(launch.attributes('aria-label')).toBe('Search')
    expect(launch.attributes('placeholder')).toBe('Search')
    expect(wrapper.get('.sidebar-search-item + kbd').text()).toBe('Ctrl+K')
    expect(launch.element.compareDocumentPosition(wrapper.get('.nav-links').element) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    await launch.trigger('click')
    await vi.dynamicImportSettled()
    await flushPromises()
    await vi.waitFor(() => expect(wrapper.findComponent({ name: 'ChatSearchDialog' }).exists()).toBe(true))
    const dialog = wrapper.getComponent({ name: 'ChatSearchDialog' })
    expect(dialog.props('open')).toBe(true)
    expect(dialog.props('initialScope')).toBe('all')
    expect(dialog.props('recentChats')).toEqual(useProjectStore().recentChats)
    wrapper.unmount()
  })

  it('resets a scoped search before the next keyboard open', async () => {
    const { useEventBus } = await import('@vueuse/core')
    const { openListSearch } = await import('../../lib/listSearch')
    const wrapper = await mountSidebar()
    useEventBus(openListSearch).emit('artifacts')
    await vi.waitFor(() => expect(wrapper.getComponent({ name: 'ChatSearchDialog' }).props('initialScope')).toBe('artifacts'))
    const dialog = wrapper.getComponent({ name: 'ChatSearchDialog' })
    dialog.vm.$emit('close')
    await nextTick()
    await wrapper.setProps({ quickOpen: true })
    expect(dialog.props('open')).toBe(true)
    expect(dialog.props('initialScope')).toBe('all')
    wrapper.unmount()
  })

  it.each([
    ['settings', 'settings'], ['artifacts', 'artifacts'], ['schedules', 'automations'], ['memory', 'memory'], ['tasks', 'all'],
  ] as const)('opens search from %s on the %s tab', async (mode, scope) => {
    const wrapper = await mountSidebar()
    await wrapper.setProps({ mode })
    await wrapper.setProps({ quickOpen: true })
    await vi.waitFor(() => expect(wrapper.findComponent({ name: 'ChatSearchDialog' }).exists()).toBe(true))
    expect(wrapper.getComponent({ name: 'ChatSearchDialog' }).props()).toMatchObject({ initialScope: scope, project: undefined })
    wrapper.unmount()
  })

  it('keeps one search shortcut when the Projects heading collapses', async () => {
    const wrapper = await mountSidebar()
    await wrapper.setProps({ collapsed: true })
    expect(wrapper.find('.project-list-heading').exists()).toBe(false)
    expect(wrapper.findAll('button[aria-label="Search"]')).toHaveLength(1)
    const rail = wrapper.get('button[aria-label="Search"]')
    expect(rail.attributes('title')).toBe('Search · Ctrl+K')
    await rail.trigger('click')
    await vi.waitFor(() => expect(wrapper.getComponent({ name: 'ChatSearchDialog' }).props('open')).toBe(true))
    wrapper.unmount()
  })

  it('opens a separate unsent search draft in the owning workspace', async () => {
    const store = useProjectStore()
    store.activeWorkspace = 'personal'
    const create = vi.spyOn(store, 'createChat').mockResolvedValue({ chat_id: 'search-chat' } as never)
    const wrapper = await mountSidebar()
    await wrapper.get('input.sidebar-search-item').trigger('click')
    await flushPromises()
    await vi.waitFor(() => expect(wrapper.findComponent({ name: 'ChatSearchDialog' }).exists()).toBe(true))
    wrapper.getComponent({ name: 'ChatSearchDialog' }).vm.$emit('ask', 'launch "notes"', 'personal')
    await flushPromises()
    expect(create).toHaveBeenCalledOnce()
    expect(create.mock.calls[0][0]).toBe('project-1')
    expect(create.mock.calls[0][2]).toContain(JSON.stringify('launch "notes"'))
    expect(create.mock.calls[0][2]).toContain('`chats_list`')
    expect(create.mock.calls[0][2]).toContain('`chat_get`')
    expect(create.mock.calls[0][4]?.requireNew).toBe(true)
    wrapper.unmount()
  })

  it('invalidates a pending draft opening after a workspace change, even if switched back', async () => {
    const store = useProjectStore()
    store.activeWorkspace = 'personal'
    let finish!: (value: never) => void
    const create = vi.spyOn(store, 'createChat').mockImplementation(() => new Promise(resolve => { finish = resolve }))
    const wrapper = await mountSidebar()
    await wrapper.get('input.sidebar-search-item').trigger('click')
    await flushPromises()
    await vi.waitFor(() => expect(wrapper.findComponent({ name: 'ChatSearchDialog' }).exists()).toBe(true))
    wrapper.getComponent({ name: 'ChatSearchDialog' }).vm.$emit('ask', 'launch', 'personal')
    const shouldOpen = create.mock.calls[0][4]!.shouldOpen!
    expect(shouldOpen()).toBe(true)
    store.activeWorkspace = 'work'
    store.activeWorkspace = 'personal'
    expect(shouldOpen()).toBe(false)
    finish({ chat_id: 'saved' } as never)
    await flushPromises()
    expect(store.activeWorkspace).toBe('personal')
    wrapper.unmount()
  })

  it('keeps the search dialog open when draft creation fails', async () => {
    const store = useProjectStore()
    store.activeWorkspace = 'personal'
    vi.spyOn(store, 'createChat').mockRejectedValue(new Error('offline'))
    const wrapper = await mountSidebar()
    await wrapper.get('input.sidebar-search-item').trigger('click')
    await flushPromises()
    await vi.waitFor(() => expect(wrapper.findComponent({ name: 'ChatSearchDialog' }).exists()).toBe(true))
    wrapper.getComponent({ name: 'ChatSearchDialog' }).vm.$emit('ask', 'launch', 'personal')
    await flushPromises()
    expect(wrapper.getComponent({ name: 'ChatSearchDialog' }).props('open')).toBe(true)
    expect(wrapper.getComponent({ name: 'ChatSearchDialog' }).props('askBusy')).toBe(false)
    expect(wrapper.getComponent({ name: 'ChatSearchDialog' }).props('askError')).toContain('Try again')
    wrapper.unmount()
  })

  it('does not navigate away from a Home draft or staged attachments', async () => {
    const store = useProjectStore()
    store.activeWorkspace = 'personal'
    const unregister = store.registerHomeDraftGuard(() => true)
    const create = vi.spyOn(store, 'createChat').mockResolvedValue({ chat_id: 'search-chat' } as never)
    const wrapper = await mountSidebar()
    await wrapper.get('input.sidebar-search-item').trigger('click')
    await flushPromises()
    await vi.waitFor(() => expect(wrapper.findComponent({ name: 'ChatSearchDialog' }).exists()).toBe(true))
    wrapper.getComponent({ name: 'ChatSearchDialog' }).vm.$emit('ask', 'launch', 'personal')
    await flushPromises()
    expect(create).toHaveBeenCalledOnce()
    expect(create.mock.calls[0][4]!.shouldOpen!()).toBe(false)
    unregister()
    wrapper.unmount()
  })

  it('counts tasks waiting for review on the Tasks item, quietly, and hides zero', async () => {
    const signals = useTaskSignalsStore()
    signals.tasks = [
      delegatedTask(),
      delegatedTask({ id: 'task-2', live_attempt_id: 'attempt-2', attempt_id: 'attempt-2' }),
      delegatedTask({ id: 'task-3', status: 'in_progress', attempt_state: 'running', attempt_outcome: '' }),
    ]
    signals.loadedWorkspace = 'personal'
    const wrapper = await mountSidebar()

    const tasksLink = wrapper.get('a[href="/tasks"]')
    expect(tasksLink.attributes('data-count')).toBe('2')
    expect(tasksLink.attributes('aria-label')).toBe('tasks — 2 waiting for review')

    signals.tasks = []
    await nextTick()
    expect(tasksLink.attributes('data-count')).toBeUndefined()
    expect(tasksLink.attributes('aria-label')).toBe('tasks')
    wrapper.unmount()
  })

  it('tags a delegated task chat in words and keeps the full title in its tooltip', async () => {
    const store = useProjectStore()
    store.chats[0].helper = {
      kind: 'task_delegation', task_id: 'task-1', task_revision: 'r1', attempt_id: 'attempt-1',
    }
    store.chats.push({ ...store.chats[0], chat_id: 'plain', title: 'Plain chat', helper: undefined })
    const wrapper = await mountSidebar()

    const rows = wrapper.findAll('.chat-item')
    const delegated = rows.find(row => row.text().includes('Copy me'))!
    const plain = rows.find(row => row.text().includes('Plain chat'))!
    expect(delegated.get('.chat-task-tag').find('.task-glyph').exists()).toBe(true)
    // The row's accessible name comes from its content, so it says the relation too.
    expect(delegated.text()).toContain('Delegated board task')
    expect(plain.find('.chat-task-tag').exists()).toBe(false)
    expect(delegated.attributes('title'))
      .toBe('Copy me\nDrag to move to another project\nDelegated board task')
    wrapper.unmount()
  })

  it('names the delegated relation in the task badge\'s tooltip', async () => {
    const store = useProjectStore()
    store.chats[0].helper = {
      kind: 'task_delegation', task_id: 'task-1', task_revision: 'r1', attempt_id: 'attempt-1',
    }
    const wrapper = await mountSidebar()

    const tag = wrapper.get('.chat-item .chat-task-tag')
    expect(tag.find('.task-glyph').exists()).toBe(true)
    expect(tag.attributes('title')).toBe('Delegated board task')
    // The tag hides while the row is hovered or focused, so the qualifier is
    // also text: in the row's title for a pointer, in a hidden line for AT.
    expect(wrapper.get('.chat-item').attributes('title')).toContain('Delegated board task')
    expect(wrapper.get('.chat-item .sr-only').text()).toBe(', Delegated board task')
    wrapper.unmount()
  })

  it('tags a chat linked to a board task and says it is only linked', async () => {
    const signals = useTaskSignalsStore()
    signals.tasks = [delegatedTask({ id: 'linked-task', chat_id: '', linked_chats: [chatId] })]
    signals.loadedWorkspace = 'personal'
    const wrapper = await mountSidebar()

    const tag = wrapper.get('.chat-item .chat-task-tag')
    // The same checkbox glyph as a delegated chat, so the row reads as one.
    expect(tag.find('.task-glyph').exists()).toBe(true)
    // The relation is what says delegation apart: a link is not an attempt.
    expect(tag.attributes('title')).toBe('Linked to a board task')
    expect(wrapper.get('.chat-item').attributes('title')).toContain('Linked to a board task')
    expect(wrapper.get('.chat-item .sr-only').text()).toBe(', Linked to a board task')
    wrapper.unmount()
  })

  it('leaves a chat with no task relation untagged', async () => {
    const signals = useTaskSignalsStore()
    signals.tasks = [delegatedTask({
      id: 'other-task', chat_id: 'other-chat', linked_chats: ['other-chat'],
    })]
    signals.loadedWorkspace = 'personal'
    const wrapper = await mountSidebar()

    expect(wrapper.find('.chat-task-tag').exists()).toBe(false)
    wrapper.unmount()
  })

  it('tags a chat a loaded task points at even before its stamp arrives', async () => {
    const signals = useTaskSignalsStore()
    signals.tasks = [delegatedTask({ chat_id: chatId })]
    signals.loadedWorkspace = 'personal'
    const wrapper = await mountSidebar()
    expect(wrapper.get('.chat-item .chat-task-tag').find('.task-glyph').exists()).toBe(true)
    wrapper.unmount()
  })

  it('summarises a project only while it is collapsed, with a dot and no count', async () => {
    const store = useProjectStore()
    store.chats[0].last_activity_at = '2026-08-12T10:00:00Z'
    store.chats[0].last_read_at = '2026-08-12T09:00:00Z'
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/', component: { template: '<div />' } }],
    })
    await router.push('/')
    await router.isReady()
    const wrapper = mount(ProjectSidebar, {
      attachTo: document.body,
      props: { collapsed: false, mode: 'chat' },
      global: { plugins: [router] },
    })
    await nextTick()

    const projectId = store.chats[0].project_id
    const group = () => wrapper.findAll('.project-group').find(g => g.find('.project-name').text().includes(
      store.projects.find(p => p.project_id === projectId)!.name,
    ))!
    const chevron = () => group().get('.project-icon')
    // Make sure the project is expanded, then collapsed, whatever it starts as.
    if (chevron().attributes('aria-expanded') !== 'true') await chevron().trigger('click')
    expect(group().find('.project-dot').exists()).toBe(false)
    await chevron().trigger('click')
    expect(chevron().attributes('aria-expanded')).toBe('false')
    const dot = group().get('.project-dot')
    expect(dot.text()).toBe('')
    expect(dot.attributes('aria-label')).toBe('1 unread')
    wrapper.unmount()
  })

  it('adds the run glyph to a collapsed project whose chat runs background shells', async () => {
    const store = useProjectStore()
    const wrapper = await mountSidebar()
    await nextTick()
    const group = () => wrapper.findAll('.project-group').find(g => g.find('.project-name').text().includes('General'))!
    const chevron = () => group().get('.project-icon')
    if (chevron().attributes('aria-expanded') === 'true') await chevron().trigger('click')
    expect(group().find('.project-shells').exists()).toBe(false)
    store.runningShells = { [chatId]: 2 }
    await nextTick()
    const mark = group().get('.project-shells')
    expect(mark.find('.activity-glyph--run').exists()).toBe(true)
    expect(mark.attributes('aria-label')).toBe('Background shells are running in this project')
    // Expanded, the chat row carries the mark instead of the project.
    await chevron().trigger('click')
    expect(group().find('.project-shells').exists()).toBe(false)
    expect(group().find('.chat-signal--shells').exists()).toBe(true)
    wrapper.unmount()
  })

  it('keeps a collapsed project marked for a tracked child', async () => {
    const store = useProjectStore()
    store.runningAgents = { [chatId]: 1 }
    const wrapper = await mountSidebar()
    const group = () => wrapper.findAll('.project-group').find(g => g.find('.project-name').text().includes('General'))!
    const chevron = () => group().get('.project-icon')
    if (chevron().attributes('aria-expanded') === 'true') await chevron().trigger('click')
    expect(group().find('.project-working').exists()).toBe(true)
    store.runningAgents = {}
    await nextTick()
    expect(group().find('.project-working').exists()).toBe(false)
    wrapper.unmount()
  })

  it('copies the selected chat ID from the action menu', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    })
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/', component: { template: '<div />' } }],
    })
    await router.push('/')
    await router.isReady()

    const wrapper = mount(ProjectSidebar, {
      attachTo: document.body,
      props: { collapsed: false, mode: 'chat' },
      global: {
        plugins: [router],
      },
    })

    await wrapper.get('[aria-label="Chat actions"]').trigger('click')
    const copyButton = Array.from(document.body.querySelectorAll('button'))
      .find(button => button.textContent?.trim() === 'Copy chat ID')
    expect(copyButton).toBeTruthy()
    copyButton!.click()
    await flushPromises()

    expect(writeText).toHaveBeenCalledOnce()
    expect(writeText).toHaveBeenCalledWith(chatId)
    expect(useProjectStore().toasts.at(-1)).toMatchObject({
      chat_id: chatId,
      title: 'Chat ID copied',
      body: chatId,
    })

    wrapper.unmount()
  })

  function addOtherChat(): void {
    useProjectStore().chats.push({
      chat_id: 'chat-other',
      project_id: 'project-1',
      title: 'Other chat',
      model: 'sonnet',
      provider: 'claude',
      mode: 'default',
      session_id: 'session-2',
      created_at: '2026-07-29T00:00:00Z',
      archived: false,
    })
  }

  it('offers Open beside on other chats when the layout can show it', async () => {
    const store = useProjectStore()
    store.activeChatId = chatId
    addOtherChat()
    const switchChat = vi.spyOn(store, 'switchChat').mockResolvedValue(undefined as never)
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/', component: { template: '<div />' } }],
    })
    await router.push('/')
    await router.isReady()

    const wrapper = mount(ProjectSidebar, {
      attachTo: document.body,
      props: { collapsed: false, mode: 'chat', canOpenBeside: true },
      global: { plugins: [router] },
    })

    const otherRow = wrapper.findAll('.chat-item').find(row => row.text().includes('Other chat'))!
    const activeRow = wrapper.findAll('.chat-item').find(row => row.text().includes('Copy me'))!
    expect(otherRow.find('.chat-beside-btn').exists()).toBe(true)
    expect(activeRow.find('.chat-beside-btn').exists()).toBe(false)

    await otherRow.get('.chat-beside-btn').trigger('click')
    expect(wrapper.emitted('open-beside')).toEqual([['chat-other']])
    expect(switchChat).not.toHaveBeenCalled()

    wrapper.unmount()
  })

  it('sends a row click to the focused second pane of a split and marks its chat selected', async () => {
    const store = useProjectStore()
    store.activeChatId = chatId
    addOtherChat()
    const switchChat = vi.spyOn(store, 'switchChat').mockResolvedValue(undefined as never)
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/', component: { template: '<div />' } }],
    })
    await router.push('/')
    await router.isReady()

    const wrapper = mount(ProjectSidebar, {
      attachTo: document.body,
      props: { collapsed: false, mode: 'chat', canOpenBeside: true, focusedBesideChatId: 'chat-other' },
      global: { plugins: [router] },
    })

    const otherRow = () => wrapper.findAll('.chat-item').find(row => row.text().includes('Other chat'))!
    const activeRow = () => wrapper.findAll('.chat-item').find(row => row.text().includes('Copy me'))!
    expect(otherRow().classes()).toContain('active')
    expect(activeRow().classes()).not.toContain('active')

    await activeRow().trigger('click')
    expect(wrapper.emitted('select-beside')).toEqual([[chatId]])
    expect(switchChat).not.toHaveBeenCalled()

    // The main pane focused again: a click opens the chat there, as without a split.
    await wrapper.setProps({ focusedBesideChatId: '' })
    expect(activeRow().classes()).toContain('active')
    await otherRow().trigger('click')
    expect(switchChat).toHaveBeenCalledWith('chat-other')
    expect(wrapper.emitted('select-beside')).toHaveLength(1)

    wrapper.unmount()
  })

  it('lists Open beside in the row menu', async () => {
    const store = useProjectStore()
    store.activeChatId = chatId
    addOtherChat()
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/', component: { template: '<div />' } }],
    })
    await router.push('/')
    await router.isReady()

    const wrapper = mount(ProjectSidebar, {
      attachTo: document.body,
      props: { collapsed: false, mode: 'chat', canOpenBeside: true },
      global: { plugins: [router] },
    })

    const otherRow = wrapper.findAll('.chat-item').find(row => row.text().includes('Other chat'))!
    await otherRow.get('[aria-label="Chat actions"]').trigger('click')
    const openBeside = Array.from(document.body.querySelectorAll('button'))
      .find(button => button.textContent?.trim() === 'Open beside')
    expect(openBeside).toBeTruthy()
    openBeside!.click()
    await flushPromises()

    expect(wrapper.emitted('open-beside')).toEqual([['chat-other']])

    wrapper.unmount()
  })

  it('offers no Open beside when a split cannot be shown', async () => {
    const store = useProjectStore()
    store.activeChatId = chatId
    addOtherChat()
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/', component: { template: '<div />' } }],
    })
    await router.push('/')
    await router.isReady()

    const wrapper = mount(ProjectSidebar, {
      attachTo: document.body,
      props: { collapsed: false, mode: 'chat', canOpenBeside: false },
      global: { plugins: [router] },
    })

    expect(wrapper.find('.chat-beside-btn').exists()).toBe(false)
    const otherRow = wrapper.findAll('.chat-item').find(row => row.text().includes('Other chat'))!
    await otherRow.get('[aria-label="Chat actions"]').trigger('click')
    const openBeside = Array.from(document.body.querySelectorAll('button'))
      .find(button => button.textContent?.trim() === 'Open beside')
    expect(openBeside).toBeUndefined()

    wrapper.unmount()
  })

  it('moves a chat when it is dropped onto another project', async () => {
    const store = useProjectStore()
    store.projects.push({
      project_id: 'project-2',
      name: 'Second project',
      workspace: 'personal',
      context: '',
      created_at: '2026-07-29T00:00:00Z',
      order: 1,
      vault_folder: '',
      is_auto: false,
    })
    const moveChat = vi.spyOn(store, 'moveChat').mockResolvedValue({
      ...store.chats[0],
      project_id: 'project-2',
    })
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/', component: { template: '<div />' } }],
    })
    await router.push('/')
    await router.isReady()

    const wrapper = mount(ProjectSidebar, {
      attachTo: document.body,
      props: { collapsed: false, mode: 'chat' },
      global: {
        plugins: [router],
      },
    })

    const chat = wrapper.get('.chat-item')
    const dataTransfer = {
      effectAllowed: '',
      setData: vi.fn(),
    }
    const dragStart = new Event('dragstart', { bubbles: true })
    Object.defineProperty(dragStart, 'dataTransfer', { value: dataTransfer })
    chat.element.dispatchEvent(dragStart)

    const target = wrapper.findAll('.project-header')[1]
    await target.trigger('dragover')
    expect(target.classes()).toContain('drag-over')
    await target.trigger('drop')
    await flushPromises()

    expect(dataTransfer.setData).toHaveBeenCalledWith('application/x-ciaobot-chat', chatId)
    expect(moveChat).toHaveBeenCalledWith(chatId, 'project-2')

    wrapper.unmount()
  })

  async function mountWithProjectRoute() {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', component: { template: '<div />' } },
        { path: '/project/:projectId', component: { template: '<div />' } },
      ],
    })
    await router.push('/')
    await router.isReady()
    const wrapper = mount(ProjectSidebar, {
      attachTo: document.body,
      props: { collapsed: false, mode: 'chat' },
      global: { plugins: [router] },
    })
    return { router, wrapper }
  }

  it('opens the new project after creating it from the sidebar dialog', async () => {
    const store = useProjectStore()
    store.bootstrapped = true
    const create = vi.spyOn(store, 'createProject').mockResolvedValue({
      ...store.projects[0],
      project_id: 'project-9',
      name: 'Research',
      is_auto: false,
    })
    const { router, wrapper } = await mountWithProjectRoute()

    await wrapper.get('button[aria-label="New project"]').trigger('click')
    await flushPromises()
    expect(pendingPrompt.value?.title).toBe('New project')
    pendingPrompt.value!.resolve('Research')
    await flushPromises()

    expect(create).toHaveBeenCalledWith('Research')
    expect(router.currentRoute.value.path).toBe('/project/project-9')
    expect(wrapper.emitted('chat-selected')).toBeTruthy()

    wrapper.unmount()
  })

  it('stays put and shows a toast when creating the project fails', async () => {
    const store = useProjectStore()
    store.bootstrapped = true
    vi.spyOn(store, 'createProject').mockRejectedValue(new Error('boom'))
    const toast = vi.spyOn(store, 'pushErrorToast')
    const { router, wrapper } = await mountWithProjectRoute()

    await wrapper.get('button[aria-label="New project"]').trigger('click')
    await flushPromises()
    pendingPrompt.value!.resolve('Research')
    await flushPromises()

    expect(router.currentRoute.value.path).toBe('/')
    expect(toast).toHaveBeenCalledWith('Could not create project', expect.anything())

    wrapper.unmount()
  })

  it('does nothing when the dialog is cancelled', async () => {
    const store = useProjectStore()
    store.bootstrapped = true
    const create = vi.spyOn(store, 'createProject')
    const { router, wrapper } = await mountWithProjectRoute()

    await wrapper.get('button[aria-label="New project"]').trigger('click')
    await flushPromises()
    pendingPrompt.value!.resolve(null)
    await flushPromises()

    expect(create).not.toHaveBeenCalled()
    expect(router.currentRoute.value.path).toBe('/')

    wrapper.unmount()
  })

  it('shows the naming placeholder while a chat title is pending, then the title', async () => {
    const store = useProjectStore()
    store.chats[0].title = 'New Chat'
    store.chats[0].title_status = 'pending'
    const wrapper = await mountSidebar()
    await flushPromises()

    const shimmer = wrapper.get('.chat-item .title-shimmer')
    // A bare span is role=generic, which cannot be named: the bar is hidden
    // from assistive tech and the name travels as text beside it.
    expect(shimmer.attributes('aria-hidden')).toBe('true')
    expect(shimmer.attributes('aria-label')).toBeUndefined()
    expect(shimmer.attributes('title')).toBe('Naming conversation')
    const names = wrapper.findAll('.chat-item .sr-only')
      .filter(node => node.text() === 'Naming conversation')
    expect(names).toHaveLength(1)
    // Once, and only once, so a screen reader does not hear it twice.
    const row = wrapper.get('.chat-item')
    expect(row.text().split('Naming conversation').length - 1).toBe(1)
    // The placeholder stands in for the title, so the temporary one never shows.
    expect(row.text()).not.toContain('New Chat')

    store.chats[0].title = 'Deploy the API'
    store.chats[0].title_status = 'ready'
    await nextTick()

    expect(wrapper.find('.chat-item .title-shimmer').exists()).toBe(false)
    expect(wrapper.get('.chat-item .sidebar-row-title').text()).toBe('Deploy the API')

    wrapper.unmount()
  })

  it('pulls in the shared naming placeholder stylesheet', () => {
    // The sidebar's placeholder and the chat header's are the same bar: the
    // sidebar loads the shared file, so the two cannot drift apart.
    const here = join(__dirname, '..')
    const source = readFileSync(join(here, 'ProjectSidebar.vue'), 'utf8')
    expect(source).toContain('<style scoped src="./titleShimmer.css">')
    const css = readFileSync(join(here, 'titleShimmer.css'), 'utf8')
    expect(css).toMatch(/\.title-shimmer\s*\{[^}]*flex:\s*1/)
    expect(css).toMatch(/animation:\s*title-shimmer-sweep/)
    // The loading skeleton is the row's own placeholder (SidebarListSkeleton
    // over SidebarRow), which keeps its sweep beside its keyframes.
    expect(source).not.toMatch(/mm-shimmer/)
    const row = readFileSync(join(here, 'SidebarRow.vue'), 'utf8')
    expect(row).toMatch(/animation:\s*sidebar-row-sweep/)
    expect(row).toMatch(/@keyframes\s+sidebar-row-sweep/)
  })
})

describe('ProjectSidebar global new chat', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    const store = useProjectStore()
    store.workspaces = [{
      name: 'personal', vault_root: '/tmp/vault', default_provider: 'claude',
    }]
    store.activeWorkspace = 'personal'
    store.projects = [{
      project_id: 'project-1', name: 'General', workspace: 'personal', context: '',
      created_at: '2026-07-29T00:00:00Z', order: 0, vault_folder: 'general', is_auto: true,
    }]
    store.chats = []
  })

  afterEach(() => {
    document.body.innerHTML = ''
    vi.restoreAllMocks()
  })

  async function mountSidebar(mode: 'chat' | 'memory' | 'schedules' | 'tasks') {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/', component: { template: '<div />' } }],
    })
    await router.push('/')
    await router.isReady()
    return mount(ProjectSidebar, {
      attachTo: document.body,
      props: { collapsed: false, mode },
      global: { plugins: [router] },
    })
  }

  it('expanded_brand_row_has_bell_between_history_and_collapse', async () => {
    const wrapper = await mountSidebar('chat')
    const row = wrapper.get('.sidebar-brand-row').element
    expect(wrapper.find('.sidebar-brand-mark').exists()).toBe(false)
    expect(wrapper.get('button.sidebar-brand').attributes('aria-label')).toBe('Reload Ciaobot')
    expect(wrapper.get('.sidebar-brand svg path').attributes('stroke')).toBe('currentColor')
    const order = Array.from(row.children).map((el) =>
      el.classList.contains('sidebar-history') ? 'history'
        : el.classList.contains('history-divider') ? 'divider'
          : el.classList.contains('notif-bell') ? 'bell'
            : el.classList.contains('toggle-btn') ? 'toggle' : '',
    ).filter(Boolean)
    expect(order).toEqual(['history', 'divider', 'bell', 'divider', 'toggle'])
    wrapper.unmount()
  })

  it('expanded_bell_navigate_emits_chat_selected', async () => {
    const wrapper = await mountSidebar('chat')
    wrapper.findComponent(NotificationBell).vm.$emit('navigate')
    expect(wrapper.emitted('chat-selected')).toHaveLength(1)
    wrapper.unmount()
  })

  it('collapsed_bell_navigate_emits_chat_selected', async () => {
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/', component: { template: '<div />' } }] })
    await router.push('/')
    await router.isReady()
    const wrapper = mount(ProjectSidebar, {
      attachTo: document.body,
      props: { collapsed: true, mode: 'chat' },
      global: { plugins: [router] },
    })
    wrapper.findComponent(NotificationBell).vm.$emit('navigate')
    expect(wrapper.emitted('chat-selected')).toHaveLength(1)
    wrapper.unmount()
  })

  it('loads the automation list as sidebar rows, not a spinner and bars', async () => {
    // The sidebar waits on the automation list itself (not the store's combined load), as the panel does.
    useTaskStore().schedulesLoaded = false
    const wrapper = await mountSidebar('schedules')
    const skeleton = wrapper.get('.schedules-list .sidebar-skeleton')
    expect(skeleton.attributes('role')).toBe('status')
    // Announced once: the text, with no aria-label repeating it.
    expect(skeleton.text()).toBe('Loading automations…')
    expect(skeleton.attributes('aria-label')).toBeUndefined()
    expect(skeleton.findAll('.sidebar-row--placeholder')).toHaveLength(3)
    expect(skeleton.find('.sidebar-row--placeholder').attributes('aria-hidden')).toBe('true')
    expect(wrapper.find('.history-loading-spinner').exists()).toBe(false)
    wrapper.unmount()
  })

  it('loads the chat list in the same row shape, rows hung under their project', async () => {
    const store = useProjectStore()
    store.projects = []
    store.bootstrapped = false
    const wrapper = await mountSidebar('chat')
    const skeleton = wrapper.get('.chats-scroll-area .sidebar-skeleton')
    expect(skeleton.text()).toBe('Loading chats…')
    expect(skeleton.findAll('.sidebar-skeleton-rows--nested')).toHaveLength(3)
    expect(skeleton.findAll('.sidebar-row--placeholder')).toHaveLength(6)
    wrapper.unmount()
  })

  it('lists the board\'s lanes as sidebar rows, with New on the To do label', async () => {
    const { useTaskBoardStore } = await import('../../stores/taskBoard')
    const board = useTaskBoardStore()
    const row = (id: string, title: string, status: string, extra: Record<string, unknown> = {}) => ({
      id, title, status, project_id: '', due: '', assignee: 'user', chat_id: '', attempt_id: '', linked_chats: [],
      created_at: '2026-03-01T09:00:00+00:00', updated_at: '2026-03-01T09:00:00+00:00', revision: 'a'.repeat(64),
      relative_path: `Tasks/${id}.md`, attempt_state: '', attempt_outcome: '', attempt_summary: '', attempt_detail: '',
      live_attempt_id: '', completed_at: null, has_resolution: false, ...extra,
    })
    board.rows = [
      row('a', 'Plan the launch', 'backlog'),
      row('b', 'Wire the store', 'in_progress', { attempt_state: 'running' }),
      row('c', 'Check the copy', 'in_review', { attempt_state: 'ready_for_review' }),
    ] as never
    board.loadedWorkspace = 'personal'
    const wrapper = await mountSidebar('tasks')
    await vi.dynamicImportSettled()
    const list = wrapper.get('.task-sidebar-list')
    expect(list.findAll('.schedule-group-header').map(h => h.text())).toEqual(['To do', 'In progress', 'In review'])
    const rows = list.findAll('.task-sidebar-item')
    expect(rows.map(r => r.get('.sidebar-row-title').text())).toEqual(['Plan the launch', 'Wire the store', 'Check the copy'])
    expect(rows[0].classes()).toContain('sidebar-row')
    expect(rows[0].attributes('href')).toBe('/tasks/a')
    // The rail's marks: none, working, ready to review.
    expect(rows[0].find('.schedule-mark').exists()).toBe(false)
    expect(rows[1].find('.schedule-mark').attributes('title')).toBe('The agent is working on this task')
    expect(rows[2].find('.task-review-mark').exists()).toBe(true)

    // Arrows roam the rows top to bottom, across lanes.
    const vm = wrapper.vm as unknown as { onArrow: (key: string) => boolean }
    ;(rows[0].element as HTMLElement).focus()
    expect(vm.onArrow('ArrowDown')).toBe(true)
    expect(document.activeElement).toBe(rows[1].element)
    vm.onArrow('ArrowDown')
    expect(document.activeElement).toBe(rows[2].element)
    await list.get('[aria-label="New task"]').trigger('click')
    expect(wrapper.emitted('new-task')).toHaveLength(1)
    wrapper.unmount()
  })

  it('loads the task list in the sidebar row shape, and offers Retry when the first read fails', async () => {
    const wrapper = await mountSidebar('tasks')
    expect(wrapper.get('.task-sidebar-list .sidebar-skeleton').text()).toBe('Loading tasks…')
    await vi.dynamicImportSettled()

    const { useTaskBoardStore } = await import('../../stores/taskBoard')
    const board = useTaskBoardStore()
    const reload = vi.spyOn(board, 'reload').mockResolvedValue()
    board.loadError = 'The engine did not answer.'
    await nextTick()
    const error = wrapper.get('.task-sidebar-error')
    expect(error.attributes('role')).toBe('alert')
    expect(error.text()).toContain('The engine did not answer.')
    await error.get('button').trigger('click')
    expect(reload).toHaveBeenCalledWith('personal')
    wrapper.unmount()
  })

  it('roams schedules then current task rows after a mode switch with the same context root', async () => {
    const schedules = useTaskStore()
    schedules.schedulesLoaded = true
    schedules.schedules = ['a', 'b'].map((id, i) => ({
      schedule_id: id, title: id, prompt: id, workspace: 'personal',
      enabled: true, frequency: 'daily', daily_time_utc: '09:00', project_id: 'project-1',
      next_run: new Date(Date.now() + (i + 1) * 3_600_000).toISOString(),
    })) as never
    const wrapper = await mountSidebar('schedules')
    const context = wrapper.get('.sidebar-context').element
    // The three pages, then Next up's two runs: one list for the arrows.
    const rows = wrapper.findAll<HTMLElement>('.schedule-item')
    expect(rows).toHaveLength(5)
    const vm = wrapper.vm as unknown as { onArrow: (key: string) => boolean }
    rows[0].element.focus()
    expect(vm.onArrow('ArrowDown')).toBe(true)
    expect(document.activeElement).toBe(rows[1].element)
    const { useTaskBoardStore } = await import('../../stores/taskBoard')
    const board = useTaskBoardStore()
    board.loadedWorkspace = 'personal'
    board.rows = [
      delegatedTask({ id: 'task-a', title: 'First task', status: 'backlog' }),
      delegatedTask({ id: 'task-b', title: 'Second task', status: 'backlog' }),
    ]
    await wrapper.setProps({ mode: 'tasks' })
    await vi.dynamicImportSettled()
    expect(wrapper.get('.sidebar-context').element).toBe(context)
    expect(wrapper.findAll('.schedule-item')).toHaveLength(0)
    const tasks = wrapper.findAll<HTMLElement>('.task-sidebar-item')
    tasks[0].element.focus()
    expect(vm.onArrow('ArrowDown')).toBe(true)
    expect(document.activeElement).toBe(tasks[1].element)
    await wrapper.setProps({ collapsed: true })
    expect(vm.onArrow('ArrowDown')).toBe(false)
    wrapper.unmount()
  })

  it('agrees with the rail: a done task carries no working mark', async () => {
    const { useTaskBoardStore } = await import('../../stores/taskBoard')
    const board = useTaskBoardStore()
    board.rows = [{
      id: 'd', title: 'Shipped', status: 'done', project_id: '', due: '', assignee: 'agent', chat_id: '', attempt_id: '',
      linked_chats: [], created_at: '2026-03-01T09:00:00+00:00', updated_at: new Date().toISOString(), revision: 'a'.repeat(64),
      relative_path: 'Tasks/d.md', attempt_state: 'running', attempt_outcome: '', attempt_summary: '', attempt_detail: '',
      live_attempt_id: '', completed_at: new Date().toISOString(), has_resolution: false,
    }] as never
    board.loadedWorkspace = 'personal'
    const wrapper = await mountSidebar('tasks')
    await vi.dynamicImportSettled()
    const done = wrapper.get('.task-sidebar-item')
    expect(done.find('.schedule-mark').exists()).toBe(false)
    wrapper.unmount()
  })

  it('no_notifications_destination_row', async () => {
    const wrapper = await mountSidebar('chat')
    const hrefs = wrapper.findAll('.nav-links a').map((a) => a.attributes('href'))
    expect(hrefs).not.toContain('/notifications')
    expect(wrapper.find('.nav-links').text()).not.toContain('Notifications')
    wrapper.unmount()
  })

  it.each(['chat', 'memory'] as const)('has no global New chat in %s', async (mode) => {
    const wrapper = await mountSidebar(mode)
    expect(wrapper.find('.sidebar-new-chat').exists()).toBe(false)
    wrapper.unmount()
  })

  it.each(['chat', 'schedules', 'tasks', 'memory'] as const)('keeps the same destination order in %s', async (mode) => {
    const wrapper = await mountSidebar(mode)
    const links = wrapper.findAll('.nav-links a')
    expect(links.map(link => link.attributes('href'))).toEqual(['/', '/schedules', '/memory', '/tasks', '/artifacts', '/stats', '/settings'])
    expect(links.every(link => link.classes().includes('nav-item'))).toBe(true)
    wrapper.unmount()
  })

  it('creates a chat in the project selected by its plus', async () => {
    const store = useProjectStore()
    store.bootstrapped = true
    const createChat = vi.spyOn(store, 'newChatInProject').mockResolvedValue(undefined as never)
    const wrapper = await mountSidebar('chat')
    const project = store.projects.find(p => p.workspace === store.activeWorkspace)!
    expect(project).toBeTruthy()
    await wrapper.get(`.project-group[data-project-id="${project.project_id}"] .add-chat-btn`).trigger('click')
    expect(createChat).toHaveBeenCalledWith(project.project_id)
    wrapper.unmount()
  })

  it('keeps Home without fabricating a chat target when no eligible projects exist', async () => {
    const store = useProjectStore()
    store.projects = []
    store.bootstrapped = true
    const createChat = vi.spyOn(store, 'newChatInProject')
    const wrapper = await mountSidebar('chat')
    expect(wrapper.get('.nav-links a').attributes('href')).toBe('/')
    expect(wrapper.find('.sidebar-new-chat').exists()).toBe(false)
    expect(wrapper.find('.add-chat-btn').exists()).toBe(false)
    expect(createChat).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('puts New project and the archive on the Projects label, not in a footer', async () => {
    useProjectStore().bootstrapped = true
    const wrapper = await mountSidebar('chat')
    const row = wrapper.get('.sidebar-label-row')
    expect(row.text()).toContain('Projects')
    expect(row.get('button[aria-label="New project"]').text()).toBe('')
    expect(row.find('button[aria-label="Completed projects"]').exists()).toBe(true)
    expect(wrapper.find('.sidebar-footer').exists()).toBe(false)
    wrapper.unmount()
  })

  async function mountAutomations(path: string) {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', component: { template: '<div />' } },
        { path: '/schedules/:scheduleId?', component: { template: '<div />' } },
        { path: '/automations/loops', component: { template: '<div />' } },
        { path: '/automations/webhooks', component: { template: '<div />' } },
      ],
    })
    await router.push(path)
    await router.isReady()
    return mount(ProjectSidebar, {
      attachTo: document.body,
      props: { collapsed: false, mode: 'schedules' },
      global: { plugins: [router] },
    })
  }

  const automationBase = {
    prompt: 'p', daily_time_utc: '09:00', timezone_name: 'UTC', frequency: 'daily', enabled: true,
    scope: 'user', workspace: 'personal', web_project_id: 'project-1', next_run: '', last_triggered_on: '',
    days_of_week: null, interval_minutes: 0, day_of_month: null, run_at_date: null, web_chat_id: null,
    missed: false, model: '', archive_policy: 'manual',
  }
  const inHours = (h: number) => new Date(Date.now() + h * 3_600_000 + 60_000).toISOString()
  const loopEntry = {
    ...automationBase, schedule_id: 'loop', title: 'Watch the build', frequency: 'interval', interval_minutes: 5,
    daily_time_utc: '', web_chat_id: 'chat-a', owner_chat_id: 'chat-a', expires_at: '2099-01-01T00:00:00Z',
    max_runs: 10, run_count: 3, next_run: inHours(0),
  }

  it('lists Schedules, Loops and Webhooks as destination rows with counts, the current one marked', async () => {
    const tasks = useTaskStore()
    tasks.schedulesLoaded = true
    tasks.schedules = [
      { ...automationBase, schedule_id: 'r1', title: 'Routine one' },
      { ...automationBase, schedule_id: 's1', title: 'System job', scope: 'system' },
      loopEntry,
    ] as never
    const { useWebhookStore } = await import('../../stores/webhooks')
    const webhooks = useWebhookStore()
    webhooks.loadedWorkspace = 'personal'
    webhooks.triggers = [{ trigger_id: 't1' }, { trigger_id: 't2' }, { trigger_id: 't3' }] as never
    const wrapper = await mountAutomations('/automations/loops')
    // (A zero count is left off, like every destination's.)
    const header = wrapper.get('.sidebar-label-row')
    expect(header.text()).toContain('Automations')
    expect(header.get('button[aria-label="New automation"]').text()).toBe('New')
    const links = wrapper.findAll('.automations-subnav a')
    expect(links.map(l => l.attributes('href'))).toEqual(['/schedules', '/automations/loops', '/automations/webhooks'])
    expect(links.every(l => l.classes().includes('nav-item'))).toBe(true)
    await vi.waitFor(() => expect(links.map(l => l.attributes('data-count'))).toEqual(['2', '1', '3']))
    expect(links.map(l => l.attributes('aria-current') ?? '')).toEqual(['', 'page', ''])
    expect(links[1].classes()).toContain('nav-item--active')
    expect(links[0].attributes('aria-label')).toBe('Schedules, 2')
    // The old groups are gone from the sidebar.
    expect(wrapper.findAll('.schedule-group-header').map(h => h.text())).toEqual(['Automations', 'Next up'])
    wrapper.unmount()
  })

  it('marks Loops current while a loop is open, and Schedules for any other automation', async () => {
    const tasks = useTaskStore()
    tasks.schedulesLoaded = true
    tasks.schedules = [{ ...automationBase, schedule_id: 'r1', title: 'Routine one' }, loopEntry] as never
    const onLoop = await mountAutomations('/schedules/loop')
    expect(onLoop.get('.automations-subnav a.nav-item--active').attributes('href')).toBe('/automations/loops')
    onLoop.unmount()
    const onRoutine = await mountAutomations('/schedules/r1')
    expect(onRoutine.get('.automations-subnav a.nav-item--active').attributes('href')).toBe('/schedules')
    onRoutine.unmount()
  })

  it('withholds a count until its list has answered, and puts the alert on Schedules when a routine missed a run', async () => {
    const tasks = useTaskStore()
    tasks.schedulesLoaded = false
    tasks.schedules = []
    const wrapper = await mountAutomations('/schedules')
    expect(wrapper.findAll('.automations-subnav a').map(l => l.attributes('data-count'))).toEqual([undefined, undefined, undefined])
    expect(wrapper.text()).toContain('Loading automations')
    tasks.schedulesLoaded = true
    tasks.schedules = [{ ...automationBase, schedule_id: 'm', title: 'Missed one', missed: true }] as never
    await nextTick()
    // A zero count is left off, like every destination's.
    expect(wrapper.get('.automations-subnav a[href="/automations/loops"]').attributes('data-count')).toBeUndefined()
    const schedulesRow = wrapper.get('.automations-subnav a[href="/schedules"]')
    expect(schedulesRow.find('.nav-item-alert').exists()).toBe(true)
    expect(schedulesRow.attributes('aria-label')).toBe('Schedules, 1, attention required')
    wrapper.unmount()
  })

  it('lists Next up soonest first as sidebar rows: six at most, no paused or loop, with working and missed marks', async () => {
    const tasks = useTaskStore()
    tasks.schedulesLoaded = true
    tasks.schedules = [
      { ...automationBase, schedule_id: 'r9', title: 'Nine', next_run: inHours(9) },
      { ...automationBase, schedule_id: 'sys', title: 'Workspace care', scope: 'system', next_run: inHours(22) },
      { ...automationBase, schedule_id: 'once', title: 'Call the bank', frequency: 'once', run_at_date: '2099-01-01', next_run: inHours(2) },
      { ...automationBase, schedule_id: 'paused', title: 'Paused one', enabled: false, next_run: inHours(1) },
      loopEntry,
      { ...automationBase, schedule_id: 'missed', title: 'Missed one', missed: true, next_run: inHours(16) },
      { ...automationBase, schedule_id: 'run', title: 'Running one', last_status: 'running', next_run: inHours(17) },
      { ...automationBase, schedule_id: 'r19', title: 'Nineteen', next_run: inHours(19) },
      { ...automationBase, schedule_id: 'r23', title: 'Late', next_run: inHours(23) },
    ] as never
    const wrapper = await mountAutomations('/schedules/r9')
    const rows = wrapper.findAllComponents(SidebarRow)
    expect(rows.map(r => r.props('text'))).toEqual(['Call the bank', 'Nine', 'Missed one', 'Running one', 'Nineteen', 'Workspace care'])
    expect(rows.every(r => r.element.classList.contains('sidebar-row') && r.element.classList.contains('schedule-item'))).toBe(true)
    expect(rows.map(r => r.get('.sidebar-row-meta').text())).toEqual(['in 2h', 'in 9h', 'in 16h', 'in 17h', 'in 19h', 'in 22h'])
    expect(rows[0].attributes('href')).toBe('/schedules/once')
    expect(rows[1].attributes('aria-current')).toBe('page')
    // The open automation is the one current page: its Schedules row keeps the
    // fill, not a second aria-current.
    const schedulesRow = wrapper.get('.automations-subnav a[href="/schedules"]')
    expect(schedulesRow.classes()).toContain('nav-item--active')
    expect(schedulesRow.attributes('aria-current')).toBeUndefined()
    expect(rows[2].find('.missed-dot .activity-glyph--alert').exists()).toBe(true)
    expect(rows[3].find('.activity-glyph--working').exists()).toBe(true)
    wrapper.unmount()
  })

  it('marks a Next up routine whose slot ran and failed as failed, not as never run', async () => {
    const tasks = useTaskStore()
    tasks.schedulesLoaded = true
    tasks.schedules = [
      { ...automationBase, schedule_id: 'failed', title: 'Failed one', missed: true, missed_reason: 'failed', last_status: 'error', next_run: inHours(3) },
      { ...automationBase, schedule_id: 'never', title: 'Never ran', missed: true, missed_reason: 'not_run', next_run: inHours(4) },
    ] as never
    const wrapper = await mountAutomations('/schedules')
    const rows = wrapper.findAllComponents(SidebarRow)
    const failed = rows.find(r => r.props('text') === 'Failed one')!.get('.missed-dot')
    expect(failed.attributes('title')).toBe('The last run failed')
    expect(failed.get('.sr-only').text()).toBe('The last run failed')
    const never = rows.find(r => r.props('text') === 'Never ran')!.get('.missed-dot')
    expect(never.attributes('title')).toBe("Expected to run but didn't")
    expect(never.get('.sr-only').text()).toBe('Missed a run')
    wrapper.unmount()
  })

  it('closes the phone drawer when a page or a Next up row is followed', async () => {
    const tasks = useTaskStore()
    tasks.schedulesLoaded = true
    tasks.schedules = [{ ...automationBase, schedule_id: 'r1', title: 'Routine one', next_run: inHours(1) }] as never
    const wrapper = await mountAutomations('/schedules')
    await wrapper.get('.automations-subnav a[href="/automations/loops"]').trigger('click')
    expect(wrapper.emitted('chat-selected')).toHaveLength(1)
    await wrapper.get('.automations-next-item').trigger('click')
    expect(wrapper.emitted('chat-selected')).toHaveLength(2)
    wrapper.unmount()
  })

  it('says a next run whose time has passed is due', async () => {
    const tasks = useTaskStore()
    tasks.schedulesLoaded = true
    tasks.schedules = [{ ...automationBase, schedule_id: 'late', title: 'Late one', next_run: '2020-01-01T00:00:00Z' }] as never
    const wrapper = await mountAutomations('/schedules')
    expect(wrapper.get('.automations-next-item .sidebar-row-meta').text()).toBe('due')
    wrapper.unmount()
  })

  it('says so when nothing is scheduled', async () => {
    const tasks = useTaskStore()
    tasks.schedulesLoaded = true
    tasks.schedules = [{ ...automationBase, schedule_id: 'p', title: 'Paused', enabled: false, next_run: inHours(1) }] as never
    const wrapper = await mountAutomations('/schedules')
    expect(wrapper.text()).toContain('Nothing scheduled.')
    wrapper.unmount()
  })

  it('puts New automation on the Automations label', async () => {
    const wrapper = await mountSidebar('schedules')
    useTaskStore().schedulesLoaded = true
    await nextTick()
    const button = wrapper.get('button[aria-label="New automation"]')
    expect(button.text()).toBe('New')
    await button.trigger('click')
    expect(wrapper.emitted('new-schedule')).toHaveLength(1)
    expect(wrapper.find('.sidebar-footer').exists()).toBe(false)
    wrapper.unmount()
  })

  it('lists Artifacts and Usage between Tasks and Settings in the main nav', async () => {
    const wrapper = await mountSidebar('chat')
    const labels = wrapper.findAll('.nav-links .nav-item-label').map(l => l.text())
    expect(labels.slice(-4)).toEqual(['Tasks', 'Artifacts', 'Usage', 'Settings'])
    const usage = wrapper.get('.nav-links a[href="/stats"]')
    expect(usage.attributes('aria-label')).toBe('usage')
    expect(usage.classes()).not.toContain('nav-item--active')
    wrapper.unmount()
  })

  it('marks Usage active on the usage page', async () => {
    const wrapper = await mountSidebar('stats' as 'chat')
    expect(wrapper.get('.nav-links a[href="/stats"]').classes()).toContain('nav-item--active')
    wrapper.unmount()
  })

  it('leaves the vault lists to the map rail', async () => {
    const wrapper = await mountSidebar('memory')
    expect(wrapper.text()).not.toContain('Most connected')
    expect(wrapper.text()).not.toContain('Recently written')
    wrapper.unmount()
  })
})

describe('ProjectSidebar update badge', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  afterEach(() => {
    document.body.innerHTML = ''
    vi.restoreAllMocks()
  })

  function mountSidebar() {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/', component: { template: '<div />' } }],
    })
    return router.push('/').then(() => router.isReady()).then(() => mount(ProjectSidebar, {
      attachTo: document.body,
      props: { collapsed: false, mode: 'chat' },
      global: {
        plugins: [router],
      },
    }))
  }

  it('marks the settings nav item with a short note when an update is available', async () => {
    const store = useProjectStore()
    store.packageStatus = {
      current_version: '0.9.1',
      latest_version: '9.9.9',
      update_available: true,
      mode: 'bundled_app',
    }
    const wrapper = await mountSidebar()
    await nextTick()

    const settingsLink = wrapper.get('a[href="/settings"]')
    expect(settingsLink.attributes('data-note')).toBe('update')

    wrapper.unmount()
  })

  it('shows no badge when already up to date', async () => {
    const store = useProjectStore()
    store.packageStatus = {
      current_version: '0.9.1',
      latest_version: '0.9.1',
      update_available: false,
      mode: 'bundled_app',
    }
    const wrapper = await mountSidebar()
    await nextTick()

    const settingsLink = wrapper.get('a[href="/settings"]')
    expect(settingsLink.find('.nav-item-badge').exists()).toBe(false)

    wrapper.unmount()
  })

  it('marks the settings nav item for a blocking housekeeping action', async () => {
    const housekeeping = useHousekeepingStore()
    housekeeping.actions = [{
      id: 'update-login',
      kind: 'update',
      severity: 1,
      title: 'Sign in again',
      detail: 'The token needs attention.',
      glyph: '!',
      workspace: '',
      run_label: 'Open settings',
      chat_label: '',
      chat_prompt: '',
      view_label: 'Settings',
      view_route: '/settings',
      blocking: true,
    }]
    vi.spyOn(housekeeping, 'init').mockImplementation(() => {})

    const wrapper = await mountSidebar()
    const settingsLink = wrapper.get('a[href="/settings"]')

    expect(settingsLink.classes()).toContain('nav-item--warning')
    // A failure is the warning dot, never a coloured word.
    expect(settingsLink.find('.nav-item-alert').exists()).toBe(true)
    expect(settingsLink.attributes('data-note')).toBeUndefined()
    expect(settingsLink.attributes('aria-label')).toBe('settings — action required')

    wrapper.unmount()
  })

  function scheduleIn(workspace: string, patch: Record<string, unknown>) {
    return {
      schedule_id: `s-${workspace}-${Object.keys(patch).join('-')}`,
      title: 'Routine',
      prompt: 'go',
      frequency: 'daily',
      enabled: true,
      scope: 'user',
      workspace,
      missed: false,
      last_status: 'ok',
      ...patch,
    } as never
  }

  function seedWorkspaces() {
    const store = useProjectStore()
    store.workspaces = ['personal', 'work'].map(name => ({
      name, vault_root: `/tmp/${name}`, default_provider: 'claude',
    }))
    store.activeWorkspace = 'personal'
  }

  it('does not warn on Automations for a failure in another workspace', async () => {
    seedWorkspaces()
    useTaskStore().schedules = [
      scheduleIn('work', { last_status: 'error' }),
      scheduleIn('work', { missed: true }),
    ]
    const wrapper = await mountSidebar()
    await nextTick()
    expect(wrapper.get('a[href="/schedules"]').classes()).not.toContain('nav-item--warning')
    expect(wrapper.find('a[href="/schedules"] .nav-item-alert').exists()).toBe(false)
    wrapper.unmount()
  })

  it('warns on Automations for a failure in the active workspace', async () => {
    seedWorkspaces()
    useTaskStore().schedules = [scheduleIn('personal', { last_status: 'error' })]
    const wrapper = await mountSidebar()
    await nextTick()
    const link = wrapper.get('a[href="/schedules"]')
    expect(link.classes()).toContain('nav-item--warning')
    expect(link.find('.nav-item-alert').exists()).toBe(true)
    wrapper.unmount()
  })

  it('the Automations failure mark is the alert glyph', async () => {
    seedWorkspaces()
    useTaskStore().schedules = [scheduleIn('personal', { last_status: 'error' })]
    const wrapper = await mountSidebar()
    await nextTick()
    const alert = wrapper.get('a[href="/schedules"] .nav-item-alert')
    expect(alert.find('.activity-glyph--alert').exists()).toBe(true)
    wrapper.unmount()
  })

  it('warns for a missing-chat schedule in the active workspace even when disabled', async () => {
    seedWorkspaces()
    useTaskStore().schedules = [
      scheduleIn('personal', { enabled: false, last_status: 'missing-chat' }),
    ]
    const wrapper = await mountSidebar()
    await nextTick()
    expect(wrapper.get('a[href="/schedules"]').classes()).toContain('nav-item--warning')
    wrapper.unmount()
  })
})

describe('ProjectSidebar accessible context menus', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    const store = useProjectStore()
    store.workspaces = [{
      name: 'personal', vault_root: '/tmp/vault', default_provider: 'claude',
    }]
    store.projects = [{
      project_id: 'project-1', name: 'Notes', workspace: 'personal', context: '',
      created_at: '2026-07-29T00:00:00Z', order: 0, vault_folder: '', is_auto: false,
    }, {
      project_id: 'project-2', name: 'Archive', workspace: 'personal', context: '',
      created_at: '2026-07-29T00:00:00Z', order: 1, vault_folder: '', is_auto: false,
    }]
    store.chats = [{
      chat_id: 'chat-menu', project_id: 'project-1', title: 'Menu chat', model: 'sonnet',
      provider: 'claude', mode: 'default', session_id: 'session-menu',
      created_at: '2026-07-29T00:00:00Z', archived: false,
    }]
  })

  afterEach(() => {
    document.body.innerHTML = ''
    vi.restoreAllMocks()
  })

  async function mountSidebar() {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/', component: { template: '<div />' } }],
    })
    await router.push('/')
    await router.isReady()
    return mount(ProjectSidebar, {
      attachTo: document.body,
      props: { collapsed: false, mode: 'chat' },
      global: { plugins: [router] },
    })
  }

  it('opens a right-click chat menu at the pointer and dismisses outside', async () => {
    const wrapper = await mountSidebar()
    try {
      const row = wrapper.get('.chat-item')
      const event = new MouseEvent('contextmenu', {
        bubbles: true, cancelable: true, clientX: 140, clientY: 90, button: 2,
      })
      row.element.dispatchEvent(event)
      await flushPromises()

      const menu = document.body.querySelector<HTMLElement>('[data-reka-menu-content]')
      expect(menu).not.toBeNull()
      expect(['right', 'left']).toContain(menu?.getAttribute('data-side'))
      expect(menu?.textContent).toContain('Copy chat ID')
      expect(event.defaultPrevented).toBe(true)

      // Reka defers the outside listener by one timer turn so the opening
      // event cannot dismiss the menu. flushPromises alone can run first.
      await new Promise<void>(resolve => window.setTimeout(resolve, 0))
      document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }))
      await vi.waitFor(() => expect(document.body.querySelector('[data-reka-menu-content]')).toBeNull())
    } finally {
      wrapper.unmount()
    }
  })

  it('exposes the same menu through the 44px keyboard/touch action trigger', async () => {
    const wrapper = await mountSidebar()
    const trigger = wrapper.get<HTMLButtonElement>('[aria-label="Chat actions"]')
    ;(trigger.element as HTMLElement).focus()
    await trigger.trigger('click')
    await flushPromises()

    expect(document.body.querySelector('[data-reka-menu-content]')?.getAttribute('role')).toBe('menu')
    expect(document.body.textContent).toContain('Move to...')
    // The explicit trigger remains a native button with a touch-sized class;
    // unlike a hover-only affordance it is reachable on a phone.
    expect(trigger.element.tagName).toBe('BUTTON')
    expect(trigger.classes()).toContain('chat-actions-btn')
    wrapper.unmount()
  })

  it('waits for the final project name on Enter and blur, saving once', async () => {
    const postMessage = vi.fn()
    vi.stubGlobal('webkit', { messageHandlers: { ciaoVoice: { postMessage } } })
    const store = useProjectStore()
    const save = vi.spyOn(store, 'updateProject').mockResolvedValue({ ...store.projects[0], name: 'New project' })
    const wrapper = await mountSidebar()
    try {
      await wrapper.get('[aria-label="Project actions"]').trigger('click')
      await flushPromises()
      Array.from(document.body.querySelectorAll<HTMLButtonElement>('[data-reka-menu-content] button'))
        .find(button => button.textContent?.trim() === 'Rename')!.click()
      // FieldMicrophone is a lazy component; wait for its module, including on a cold build.
      await flushPromises()
      await vi.dynamicImportSettled()
      expect(wrapper.find('.edit-input ~ .field-mic button').exists()).toBe(true)
      const input = wrapper.get<HTMLInputElement>('.edit-input')
      input.element.focus()
      input.element.select()
      await wrapper.get('.edit-input ~ .field-mic button').trigger('click')
      const { id } = postMessage.mock.calls.find(([m]) => m.op === 'listen')![0]
      const speech = (type: string, text: string) =>
        window.dispatchEvent(new CustomEvent('ciao-voice', { detail: { id, type, text } }))
      speech('partial', 'New')
      await flushPromises()
      await input.trigger('keyup', { key: 'Enter' })
      await input.trigger('blur')
      expect(save).not.toHaveBeenCalled()
      await input.trigger('focusout')
      speech('final', 'New project')
      await flushPromises()
      expect(save).toHaveBeenCalledTimes(1)
      expect(save).toHaveBeenCalledWith(expect.any(String), { name: 'New project' })
    } finally {
      wrapper.unmount()
      vi.unstubAllGlobals()
    }
  })

  it('reveals the inline project rename row when the keyboard shrinks the drawer', async () => {
    const viewport = new EventTarget() as VisualViewport
    vi.stubGlobal('visualViewport', viewport)
    const removeViewportListener = vi.spyOn(viewport, 'removeEventListener')
    const wrapper = await mountSidebar()
    try {
      await wrapper.get('[aria-label="Project actions"]').trigger('click')
      await flushPromises()
      Array.from(document.body.querySelectorAll<HTMLButtonElement>('[data-reka-menu-content] button'))
        .find(button => button.textContent?.trim() === 'Rename')!.click()
      await vi.waitFor(() => expect(wrapper.find('.edit-input').exists()).toBe(true))
      await flushPromises()

      const scroller = wrapper.get('.sidebar-context').element as HTMLElement
      const row = wrapper.get('.edit-input').element.closest<HTMLElement>('.project-header')!
      scroller.scrollTop = 0
      scroller.getBoundingClientRect = () => new DOMRect(0, 100, 300, 400)
      row.getBoundingClientRect = () => new DOMRect(0, 470, 200, 60)
      viewport.dispatchEvent(new Event('resize'))
      await flushPromises()
      // View bottom is 500: keep the row above it with the 12px margin.
      expect(scroller.scrollTop).toBe(42)

      row.getBoundingClientRect = () => new DOMRect(0, 80, 200, 60)
      viewport.dispatchEvent(new Event('resize'))
      await flushPromises()
      expect(scroller.scrollTop).toBe(10)

      await wrapper.get('.edit-input').trigger('keyup', { key: 'Escape' })
      await flushPromises()
      expect(removeViewportListener).toHaveBeenCalledWith('resize', expect.any(Function))
    } finally {
      wrapper.unmount()
      vi.unstubAllGlobals()
    }
  })

  it('keeps project actions keyboard-reachable while retaining pointer context placement', async () => {
    const wrapper = await mountSidebar()
    const projectHeader = wrapper.findAll('.project-header')[0]
    const event = new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true, clientX: 220, clientY: 120, button: 2,
    })
    projectHeader.element.dispatchEvent(event)
    await flushPromises()
    expect(document.body.textContent).toContain('Rename')
    expect(document.body.textContent).toContain('Delete')

    document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }))
    await flushPromises()
    const action = wrapper.get<HTMLButtonElement>('[aria-label="Project actions"]')
    await action.trigger('click')
    await flushPromises()
    expect(document.body.querySelector('[data-reka-menu-content]')).not.toBeNull()
    expect(action.classes()).toContain('project-actions-btn')
    wrapper.unmount()
  })

  it('offers Delete on a vault-backed project and names the folder in the confirmation', async () => {
    // A vault-backed project used to have no Delete in its menu at all, so the
    // only way out was Complete. The confirmation names the folder that goes
    // from disk, so the user knows what is lost.
    const store = useProjectStore()
    store.projects = [{
      project_id: 'project-vault', name: 'Kitchen', workspace: 'personal', context: '',
      created_at: '2026-07-29T00:00:00Z', order: 0, vault_folder: 'kitchen', is_auto: false,
    }]
    store.chats = [{
      chat_id: 'chat-vault', project_id: 'project-vault', title: 'Kitchen chat', model: 'sonnet',
      provider: 'claude', mode: 'default', session_id: 'session-vault',
      created_at: '2026-07-29T00:00:00Z', archived: false,
    }]
    const { pendingConfirm } = await import('../../lib/confirm')
    const wrapper = await mountSidebar()

    await wrapper.get('[aria-label="Project actions"]').trigger('click')
    await flushPromises()
    const menu = document.body.querySelector<HTMLElement>('[data-reka-menu-content]')
    expect(menu?.textContent).toContain('Rename')
    expect(menu?.textContent).toContain('Delete')

    const deleteButton = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button'))
      .find(button => button.textContent?.trim() === 'Delete')!
    deleteButton.click()
    await flushPromises()

    const request = pendingConfirm.value
    expect(request).toBeTruthy()
    expect(request!.title).toBe('Delete project')
    expect(request!.confirmLabel).toBe('Delete project')
    expect(request!.destructive).toBe(true)
    expect(request!.message).toContain('projects/active/kitchen/')
    expect(request!.message).toContain('1')

    wrapper.unmount()
  })

  it('keeps the Move submenu mounted for keyboard opening and returns to its parent', async () => {
    const wrapper = await mountSidebar()
    await wrapper.get('[aria-label="Chat actions"]').trigger('click')
    await flushPromises()

    const move = Array.from(document.body.querySelectorAll<HTMLElement>('button'))
      .find(button => button.textContent?.trim() === 'Move to...')!
    move.focus()
    move.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }))
    await flushPromises()

    const menus = document.body.querySelectorAll('[data-reka-menu-content]')
    expect(menus.length).toBe(2)
    expect(menus[1].textContent).toContain('Archive')

    const back = Array.from(document.body.querySelectorAll<HTMLElement>('button'))
      .find(button => button.textContent?.includes('Back'))!
    back.click()
    await flushPromises()
    expect(document.body.querySelectorAll('[data-reka-menu-content]')).toHaveLength(1)
    wrapper.unmount()
  })

  it('does not tag the project row with its branch', async () => {
    const store = useProjectStore()
    store.projects[0].repo = { path: '/r/app', branch: 'main', dirty: true, missing: false }
    const wrapper = await mountSidebar()
    expect(wrapper.find('.project-repo-tag').exists()).toBe(false)
    expect(wrapper.get('.project-header').text()).not.toContain('main')
    wrapper.unmount()
  })

  it('marks the linked project, not its chats, with a quiet code glyph', async () => {
    const store = useProjectStore()
    store.projects[0].repo = { path: '/r/app', branch: 'main', dirty: false, missing: false }
    const wrapper = await mountSidebar()
    await flushPromises()
    const mark = wrapper.get('.project-name .code-mark')
    expect(mark.text()).toBe('›_')
    expect(mark.attributes('aria-hidden')).toBe('true')
    // The glyph is decorative: the repository is in the row's name and tooltip.
    expect(wrapper.get('.project-name').text()).toContain('Linked to a repository: app')
    expect(wrapper.get('.project-name').attributes('title')).toBe('Open project page\nLinked to a repository: app')
    expect(wrapper.find('.chat-item .code-mark').exists()).toBe(false)
    expect(wrapper.find('.chat-code-tag').exists()).toBe(false)
    wrapper.unmount()

    store.projects[0].repo = null
    const unlinked = await mountSidebar()
    await flushPromises()
    expect(unlinked.find('.code-mark').exists()).toBe(false)
    expect(unlinked.get('.project-name').attributes('title')).toBe('Open project page')
    unlinked.unmount()

    store.projects[0].repo = { path: '/r/app', branch: '', dirty: false, missing: true }
    const missing = await mountSidebar()
    await flushPromises()
    expect(missing.find('.code-mark').exists()).toBe(false)
    missing.unmount()
  })

  function worktreeChat() {
    const store = useProjectStore()
    store.projects[0].repo = { path: '/r/app', branch: 'main', dirty: false, missing: false }
    store.chats[0].repo_location = { path: '/r/app-wt', branch: 'feat-x', is_worktree: true, exists: true }
  }

  it('keeps a chat\'s worktree branch and folder in its row title, with no mark on the row', async () => {
    worktreeChat()
    const wrapper = await mountSidebar()
    await flushPromises()
    expect(wrapper.find('.chat-item .code-mark').exists()).toBe(false)
    expect(wrapper.get('.chat-item').attributes('title')).toBe(
      'Menu chat\nDrag to move to another project\n'
      + 'Code mode · app · branch feat-x · worktree: /r/app-wt',
    )
    wrapper.unmount()
  })
})

describe('ProjectSidebar project ordering', () => {
  const ROW = 40
  const base = {
    workspace: 'personal', context: '', created_at: '2026-07-29T00:00:00Z', vault_folder: '',
  }

  beforeEach(() => {
    vi.stubGlobal('requestAnimationFrame', () => 1)
    vi.stubGlobal('cancelAnimationFrame', () => undefined)
    Element.prototype.scrollIntoView = vi.fn()
    setActivePinia(createPinia())
    const store = useProjectStore()
    store.workspaces = [{
      name: 'personal', vault_root: '/tmp/vault', default_provider: 'claude',
    }]
    store.activeWorkspace = 'personal'
    store.projects = [
      { ...base, project_id: 'p-gen', name: 'General', order: 0, is_auto: true },
      { ...base, project_id: 'p-a', name: 'Alpha', order: 1, is_auto: false },
      { ...base, project_id: 'p-b', name: 'Bravo', order: 2, is_auto: false },
      { ...base, project_id: 'p-c', name: 'Charlie', order: 3, is_auto: false },
    ]
    store.chats = ['one', 'two'].map(n => ({
      chat_id: `chat-${n}`, project_id: 'p-a', title: `Chat ${n}`, model: 'sonnet',
      provider: 'claude', mode: 'default', session_id: `s-${n}`,
      created_at: '2026-07-29T00:00:00Z', archived: false,
    }))
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    document.body.innerHTML = ''
    vi.restoreAllMocks()
  })

  // jsdom has no layout: lay the list out from the DOM as it is right now
  // (collapsed source 0, placeholder one row, a group one row plus its chats).
  function layOut(wrapper: ReturnType<typeof mount>): HTMLElement {
    const list = wrapper.get('.project-list').element as HTMLElement
    list.setPointerCapture = vi.fn()
    list.releasePointerCapture = vi.fn()
    list.hasPointerCapture = vi.fn(() => true)
    list.getBoundingClientRect = () => new DOMRect(0, 0, 200, 1000)
    const rectOf = (el: HTMLElement) => {
      let top = 0
      for (const child of Array.from(list.children) as HTMLElement[]) {
        const height = child.classList.contains('drag-source')
          ? 0
          : ROW * (1 + child.querySelectorAll('.chat-item').length)
        if (child === el) return new DOMRect(0, top, 200, height)
        top += height
      }
      return new DOMRect(0, 0, 0, 0)
    }
    const patch = () => {
      list.querySelectorAll<HTMLElement>('.project-group, .drag-placeholder').forEach(el => {
        el.getBoundingClientRect = () => rectOf(el)
      })
    }
    patch()
    new MutationObserver(patch).observe(list, { childList: true })
    // jsdom has no hit testing. The pointer is over the group (or placeholder)
    // laid out at that row; in a browser its header or a chat row would be the
    // topmost element, which is still inside the same group. The list's own
    // empty foot is the list itself.
    document.elementsFromPoint = (x, y) => {
      const bounds = list.getBoundingClientRect()
      if (x < bounds.left || x > bounds.right || y < bounds.top || y > bounds.bottom) return []
      const hit = (Array.from(list.children) as HTMLElement[]).find((child) => {
        const rect = child.getBoundingClientRect()
        return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom
      })
      return hit ? [hit, list] : [list]
    }
    return list
  }

  function pointer(type: string, y: number): PointerEvent {
    return new PointerEvent(type, {
      clientX: 20, clientY: y, pointerId: 1, isPrimary: true, button: 0, bubbles: true,
    })
  }

  const order = () =>
    Array.from(document.body.querySelectorAll<HTMLElement>('.project-list > [data-project-id]'))
      .map(el => el.dataset.projectId)
  const live = () => document.body.querySelector('[role="status"][aria-live="polite"].sr-only')!.textContent

  async function dragFrom(from: HTMLElement, ys: number[], release = true) {
    from.dispatchEvent(pointer('pointerdown', 50))
    const list = document.body.querySelector('.project-list')!
    for (const y of ys) {
      list.dispatchEvent(pointer('pointermove', y))
      await nextTick()
    }
    if (release) list.dispatchEvent(pointer('pointerup', ys[ys.length - 1]))
  }

  async function drag(id: string, ys: number[], release = true) {
    const name = document.body.querySelector<HTMLElement>(
      `[data-project-id="${id}"] .project-name`,
    )!
    await dragFrom(name, ys, release)
  }

  async function setup() {
    const wrapper = await mountSidebar()
    const list = layOut(wrapper)
    return { wrapper, list }
  }

  it('drags a project by its header surface and commits one reorder call with expected_order', async () => {
    const store = useProjectStore()
    const reorder = vi.spyOn(store, 'reorderProjects').mockResolvedValue({ ok: true })
    const { wrapper } = await setup()
    const header = wrapper.get('[data-project-id="p-a"] .project-header')
    await dragFrom(header.element as HTMLElement, [60, 200])
    await flushPromises()
    expect(reorder).toHaveBeenCalledTimes(1)
    expect(reorder).toHaveBeenCalledWith(['p-b', 'p-c', 'p-a'], ['p-a', 'p-b', 'p-c'])
    wrapper.unmount()
  })

  it('drags a project by its header name and commits one reorder call', async () => {
    const store = useProjectStore()
    const reorder = vi.spyOn(store, 'reorderProjects').mockResolvedValue({ ok: true })
    const { wrapper } = await setup()
    const name = wrapper.get('[data-project-id="p-a"] .project-name')
    await dragFrom(name.element as HTMLElement, [60, 200])
    await flushPromises()
    expect(reorder).toHaveBeenCalledTimes(1)
    expect(reorder).toHaveBeenCalledWith(['p-b', 'p-c', 'p-a'], ['p-a', 'p-b', 'p-c'])
    // The press was a drag, not opening the project.
    expect(wrapper.emitted('chat-selected')).toBeUndefined()
    wrapper.unmount()
  })

  it('a short press on the project name is still a click that opens the project', async () => {
    const { wrapper, list } = await setup()
    const name = wrapper.get('[data-project-id="p-a"] .project-name')
    name.element.dispatchEvent(pointer('pointerdown', 50))
    // Below the engine's threshold: no overlay, and the release ends the press.
    list.dispatchEvent(pointer('pointermove', 52))
    await nextTick()
    expect(document.body.querySelector('.drag-overlay')).toBeNull()
    list.dispatchEvent(pointer('pointerup', 52))
    await name.trigger('click')
    expect(wrapper.emitted('chat-selected')).toHaveLength(1)
    wrapper.unmount()
  })

  it('General and auto project headers never start a reorder from their name', async () => {
    const store = useProjectStore()
    const reorder = vi.spyOn(store, 'reorderProjects').mockResolvedValue({ ok: true })
    const { wrapper } = await setup()
    const name = wrapper.get('[data-project-id="p-gen"] .project-name')
    expect(name.attributes('data-drag-primary')).toBeUndefined()
    await dragFrom(name.element as HTMLElement, [60, 200])
    await flushPromises()
    expect(reorder).not.toHaveBeenCalled()
    expect(order()).toEqual(['p-gen', 'p-a', 'p-b', 'p-c'])
    wrapper.unmount()
  })

  it('a released project drop shows the group at its target at once, without a gap', async () => {
    const store = useProjectStore()
    let answer!: (result: { ok: true }) => void
    const pending = new Promise<{ ok: true }>((resolve) => { answer = resolve })
    vi.spyOn(store, 'reorderProjects').mockImplementationOnce((ids) => {
      // The store applies the new slots before the write answers, as it does.
      ids.forEach((id, i) => {
        const project = store.projects.find((p) => p.project_id === id)
        if (project) project.order = i + 1
      })
      return pending
    })
    const { wrapper, list } = await setup()
    const name = wrapper.get('[data-project-id="p-a"] .project-name')
    await dragFrom(name.element as HTMLElement, [60, 200], false)
    expect(list.querySelector('.drag-placeholder')).not.toBeNull()
    expect(list.getAttribute('class')).not.toContain('drag-settling')

    list.dispatchEvent(pointer('pointerup', 200))
    await nextTick()
    await nextTick()

    // The write is still in flight: the group owns its slot, the dashed hole is
    // gone and the list is not allowed to animate a second move.
    expect(list.getAttribute('class')).toContain('drag-settling')
    expect(list.querySelector('.drag-placeholder')).toBeNull()
    expect(document.body.querySelector('.drag-overlay')).toBeNull()
    expect(wrapper.get('[data-project-id="p-a"]').classes()).not.toContain('drag-source')
    expect(order()).toEqual(['p-gen', 'p-b', 'p-c', 'p-a'])

    answer({ ok: true })
    await flushPromises()
    await nextTick()
    expect(list.getAttribute('class')).not.toContain('drag-settling')
    expect(order()).toEqual(['p-gen', 'p-b', 'p-c', 'p-a'])
    // The pointer never pressed a handle, so focus stays where it was.
    expect(document.activeElement).toBe(document.body)
    wrapper.unmount()
  })

  it('an expanded project moves with its chats as one group', async () => {
    const { wrapper, list } = await setup()
    await drag('p-a', [60, 200], false)
    const overlay = document.body.querySelector('.drag-overlay')!
    expect(overlay.querySelectorAll('.chat-item')).toHaveLength(2)
    expect(list.querySelector('.drag-placeholder')).not.toBeNull()
    expect(list.style.getPropertyValue('--drag-item-height')).toBe(`${ROW * 3}px`)
    wrapper.unmount()
  })

  it('General and auto projects never reorder and are never displaced; dropping above them clamps to the first reorderable slot', async () => {
    const store = useProjectStore()
    const reorder = vi.spyOn(store, 'reorderProjects').mockResolvedValue({ ok: true })
    const { wrapper } = await setup()
    expect(wrapper.get('[data-project-id="p-gen"] .project-name').attributes('data-drag-primary')).toBeUndefined()
    await drag('p-c', [150, 5], false)
    expect(order()[0]).toBe('p-gen')
    document.body.querySelector('.project-list')!.dispatchEvent(pointer('pointerup', 5))
    await flushPromises()
    expect(reorder).toHaveBeenCalledWith(['p-c', 'p-a', 'p-b'], ['p-a', 'p-b', 'p-c'])
    wrapper.unmount()
  })

  it('Escape, pointercancel and a release outside the list cancel with no request', async () => {
    const store = useProjectStore()
    const reorder = vi.spyOn(store, 'reorderProjects').mockResolvedValue({ ok: true })
    const { wrapper, list } = await setup()
    await drag('p-a', [60, 200], false)
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await nextTick()
    expect(document.body.querySelector('.drag-overlay')).toBeNull()
    await drag('p-a', [60, 200], false)
    list.dispatchEvent(new Event('pointercancel', { bubbles: true }))
    await nextTick()
    expect(document.body.querySelector('.drag-overlay')).toBeNull()
    await drag('p-a', [60, 5000], false)
    list.dispatchEvent(pointer('pointerup', 5000))
    await flushPromises()
    expect(reorder).not.toHaveBeenCalled()
    expect(order()).toEqual(['p-gen', 'p-a', 'p-b', 'p-c'])
    wrapper.unmount()
  })

  it('a completed drag does not toggle or open the project', async () => {
    const store = useProjectStore()
    vi.spyOn(store, 'reorderProjects').mockResolvedValue({ ok: true })
    const { wrapper } = await setup()
    const chevron = wrapper.get('[data-project-id="p-a"] .project-icon')
    const before = chevron.attributes('aria-expanded')
    await drag('p-a', [60, 200])
    chevron.element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    await nextTick()
    expect(wrapper.get('[data-project-id="p-a"] .project-icon').attributes('aria-expanded')).toBe(before)
    wrapper.unmount()
  })

  it('chat-to-project native drop still moves the chat and highlights the target header', async () => {
    const store = useProjectStore()
    const moveChat = vi.spyOn(store, 'moveChat').mockResolvedValue({ ...store.chats[0], project_id: 'p-b' })
    const { wrapper } = await setup()
    const dataTransfer = { effectAllowed: '', setData: vi.fn() }
    const start = new Event('dragstart', { bubbles: true })
    Object.defineProperty(start, 'dataTransfer', { value: dataTransfer })
    wrapper.get('.chat-item').element.dispatchEvent(start)
    const target = wrapper.get('[data-project-id="p-b"] .project-header')
    await target.trigger('dragover')
    expect(target.classes()).toContain('drag-over')
    await target.trigger('drop')
    await flushPromises()
    expect(moveChat).toHaveBeenCalledWith('chat-one', 'p-b')
    wrapper.unmount()
  })

  it('Move up and Move down menu items work and are disabled at the boundaries for reorderable projects, and absent for pinned ones', async () => {
    const store = useProjectStore()
    const reorder = vi.spyOn(store, 'reorderProjects').mockResolvedValue({ ok: true })
    const { wrapper } = await setup()
    const openMenu = async (id: string) => {
      wrapper.get(`[data-project-id="${id}"] .project-header`).element.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }),
      )
      await flushPromises()
    }
    const item = (name: string) =>
      Array.from(document.body.querySelectorAll<HTMLButtonElement>('[data-reka-menu-content] button'))
        .find(b => b.textContent?.trim() === name)
    const closeMenu = async () => {
      document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }))
      await flushPromises()
    }
    await openMenu('p-gen')
    expect(document.body.querySelector('[data-reka-menu-content]')).toBeNull()
    await openMenu('p-a')
    expect(item('Move up')!.disabled).toBe(true)
    expect(item('Move down')!.disabled).toBe(false)
    await closeMenu()
    await openMenu('p-c')
    expect(item('Move up')!.disabled).toBe(false)
    expect(item('Move down')!.disabled).toBe(true)
    item('Move up')!.click()
    await flushPromises()
    expect(reorder).toHaveBeenCalledWith(['p-a', 'p-c', 'p-b'], ['p-a', 'p-b', 'p-c'])
    wrapper.unmount()
  })

  /** Open the project menu through the row's actions trigger and return it. */
  async function openActions(wrapper: ReturnType<typeof mount>, id: string) {
    const trigger = wrapper.get(`[data-project-id="${id}"] .project-actions-btn`)
    ;(trigger.element as HTMLElement).focus()
    await trigger.trigger('click')
    await flushPromises()
    const item = (name: string) =>
      Array.from(document.body.querySelectorAll<HTMLButtonElement>('[data-reka-menu-content] button'))
        .find(b => b.textContent?.trim() === name)!
    return { trigger, item }
  }

  it('a deferred menu move returns focus to the project trigger when the user stayed', async () => {
    const store = useProjectStore()
    let answer!: (result: { ok: true }) => void
    const pending = new Promise<{ ok: true }>((resolve) => { answer = resolve })
    vi.spyOn(store, 'reorderProjects').mockReturnValueOnce(pending)
    const { wrapper } = await setup()
    const { trigger, item } = await openActions(wrapper, 'p-a')
    item('Move down').click()
    await flushPromises()

    answer({ ok: true })
    await flushPromises()
    await nextTick()

    expect(document.activeElement).toBe(trigger.element)
    wrapper.unmount()
  })

  it('a deferred menu success does not take focus from another control', async () => {
    const store = useProjectStore()
    let answer!: (result: { ok: true }) => void
    const pending = new Promise<{ ok: true }>((resolve) => { answer = resolve })
    vi.spyOn(store, 'reorderProjects').mockReturnValueOnce(pending)
    const { wrapper } = await setup()
    const { item } = await openActions(wrapper, 'p-a')
    item('Move down').click()
    await flushPromises()

    const other = wrapper.get('[data-project-id="p-b"] .project-actions-btn').element as HTMLElement
    other.focus()
    expect(document.activeElement).toBe(other)
    answer({ ok: true })
    await flushPromises()
    await nextTick()

    expect(document.activeElement).toBe(other)
    wrapper.unmount()
  })

  it('a deferred menu failure rolls back, announces, and keeps the user\'s focus', async () => {
    const store = useProjectStore()
    let answer!: (result: { ok: false; conflict: false; message: string }) => void
    const pending = new Promise<{ ok: false; conflict: false; message: string }>((resolve) => {
      answer = resolve
    })
    vi.spyOn(store, 'reorderProjects').mockReturnValueOnce(pending)
    vi.spyOn(store, 'pushErrorToast').mockReturnValue({} as ReturnType<typeof store.pushErrorToast>)
    const { wrapper } = await setup()
    const { item } = await openActions(wrapper, 'p-a')
    item('Move down').click()
    await flushPromises()

    const other = wrapper.get('[data-project-id="p-b"] .project-actions-btn').element as HTMLElement
    other.focus()
    answer({ ok: false, conflict: false, message: 'Disk full.' })
    await flushPromises()
    await nextTick()

    expect(live()).toBe('Could not save the project order. Disk full.')
    expect(document.activeElement).toBe(other)
    wrapper.unmount()
  })

  it('a press elsewhere during a deferred menu move prevents focus returning', async () => {
    const store = useProjectStore()
    let answer!: (result: { ok: true }) => void
    const pending = new Promise<{ ok: true }>((resolve) => { answer = resolve })
    vi.spyOn(store, 'reorderProjects').mockReturnValueOnce(pending)
    const { wrapper } = await setup()
    const { trigger, item } = await openActions(wrapper, 'p-a')
    item('Move down').click()
    await flushPromises()
    expect(document.activeElement).not.toBe(trigger.element)

    // A press on a non-focusable part of the list is a deliberate move away even
    // though the browser leaves focus where it was.
    document.body.querySelector('.project-list')!.dispatchEvent(
      new PointerEvent('pointerdown', { bubbles: true, button: 0 }),
    )
    answer({ ok: true })
    await flushPromises()
    await nextTick()

    expect(document.activeElement).not.toBe(trigger.element)
    wrapper.unmount()
  })

  it('an unmount while a menu move is pending focuses nothing afterwards', async () => {
    const store = useProjectStore()
    let answer!: (result: { ok: true }) => void
    const pending = new Promise<{ ok: true }>((resolve) => { answer = resolve })
    vi.spyOn(store, 'reorderProjects').mockReturnValueOnce(pending)
    const { wrapper } = await setup()
    const { trigger, item } = await openActions(wrapper, 'p-a')
    item('Move down').click()
    await flushPromises()
    wrapper.unmount()

    answer({ ok: true })
    await flushPromises()
    await nextTick()

    expect(document.activeElement).toBe(document.body)
    expect(trigger.element.isConnected).toBe(false)
  })

  it('an earlier project move cannot reclaim focus after a later action', async () => {
    const store = useProjectStore()
    let answer!: (result: { ok: true }) => void
    const pending = new Promise<{ ok: true }>((resolve) => { answer = resolve })
    vi.spyOn(store, 'reorderProjects').mockReturnValueOnce(pending)
    const { wrapper } = await setup()

    const first = await openActions(wrapper, 'p-a')
    const firstTrigger = first.trigger.element
    first.item('Move down').click()
    await flushPromises()
    // A second action supersedes the first's focus watch. Its own move is refused
    // while the first write is in flight, but the first must not later pull focus.
    const second = await openActions(wrapper, 'p-b')
    second.item('Move up').click()
    await flushPromises()

    answer({ ok: true })
    await flushPromises()
    await nextTick()
    expect(document.activeElement).not.toBe(firstTrigger)
    wrapper.unmount()
  })

  it('a failed save restores the order and announces it', async () => {
    const store = useProjectStore()
    vi.spyOn(store, 'reorderProjects').mockResolvedValue({ ok: false, conflict: false, message: 'Disk full.' })
    const toast = vi.spyOn(store, 'pushErrorToast').mockReturnValue({} as ReturnType<typeof store.pushErrorToast>)
    const { wrapper } = await setup()
    await drag('p-a', [60, 200])
    await flushPromises()
    expect(order()).toEqual(['p-gen', 'p-a', 'p-b', 'p-c'])
    expect(live()).toBe('Could not save the project order. Disk full.')
    expect(toast).toHaveBeenCalledWith('Could not save the project order', 'Disk full.')
    wrapper.unmount()
  })

  it('409 conflict refreshes via the store and shows a retry message', async () => {
    const store = useProjectStore()
    const message = 'The project order changed elsewhere. It has been refreshed; try the move again.'
    vi.spyOn(store, 'reorderProjects').mockResolvedValue({ ok: false, conflict: true, message })
    vi.spyOn(store, 'pushErrorToast').mockReturnValue({} as ReturnType<typeof store.pushErrorToast>)
    const { wrapper } = await setup()
    await drag('p-a', [60, 200])
    await flushPromises()
    expect(live()).toBe(`Could not save the project order. ${message}`)
    wrapper.unmount()
  })

  it('projectOrderEpoch change during a drag cancels it with a polite message', async () => {
    const store = useProjectStore()
    const reorder = vi.spyOn(store, 'reorderProjects').mockResolvedValue({ ok: true })
    const { wrapper, list } = await setup()
    await drag('p-a', [60, 200], false)
    store.projectOrderEpoch += 1
    await nextTick()
    expect(document.body.querySelector('.drag-overlay')).toBeNull()
    list.dispatchEvent(pointer('pointerup', 200))
    await flushPromises()
    expect(reorder).not.toHaveBeenCalled()
    expect(live()).toBe('Projects were reordered elsewhere, so your move was cancelled.')
    wrapper.unmount()
  })

  it('workspace switch during a drag cancels', async () => {
    const store = useProjectStore()
    const reorder = vi.spyOn(store, 'reorderProjects').mockResolvedValue({ ok: true })
    const { wrapper, list } = await setup()
    await drag('p-a', [60, 200], false)
    store.activeWorkspace = 'other'
    await nextTick()
    expect(document.body.querySelector('.drag-overlay')).toBeNull()
    list.dispatchEvent(pointer('pointerup', 200))
    await flushPromises()
    expect(reorder).not.toHaveBeenCalled()
    wrapper.unmount()
  })
})
