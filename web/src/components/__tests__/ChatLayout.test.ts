// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { createMemoryHistory, createRouter } from 'vue-router'
import { flushPromises, mount } from '@vue/test-utils'
import { defineComponent, h, nextTick, ref } from 'vue'
import { useProjectStore } from '../../stores/projects'
import { api } from '../../lib/api'
import { useTerminalStore } from '../../stores/terminal'
import { useFileViewerStore } from '../../stores/fileViewer'
import { useItemPeekStore } from '../../stores/itemPeek'
import { useTaskStore } from '../../stores/tasks'
import { useHousekeepingStore } from '../../stores/housekeeping'
import { useNotificationInboxStore } from '../../stores/notificationInbox'
import { useTaskSignalsStore } from '../../stores/taskSignals'
import { useFontScale } from '../../composables/useFontScale'
import { applyKeyboardSettings } from '../../composables/useKeyboardSettings'
import { homeNewChatProjectId, pendingNewChat } from '../../lib/newChat'
import { setDesktopClientForStory } from '../../lib/pwaPlatform'
import { terminalPanelWanted } from '../../lib/terminalPanel'
import { voiceSource } from '../../lib/voiceSource'

const toggleModelPicker = vi.fn()
const handleSendShortcut = vi.fn(() => true)
const archiveActiveChat = vi.fn()
const selectAdjacentChat = vi.fn(() => true)
const openRecentChats = vi.fn(() => true)
const handleQuestionShortcut = vi.fn(() => false)
const handlePermissionShortcut = vi.fn(() => false)
const handleChoiceShortcut = vi.fn(() => false)

const ChatPanelStub = defineComponent({
  name: 'ChatPanel',
  emits: ['close', 'pull', 'pull-end'],
  setup(_, { emit, expose, slots }) {
    expose({ toggleModelPicker, handleSendShortcut, archiveActiveChat, selectAdjacentChat, openRecentChats, handleQuestionShortcut, handlePermissionShortcut, handleChoiceShortcut })
    return () => h('div', [
      h('button', {
        'data-testid': 'close-chat',
        onClick: () => emit('close'),
      }, 'Close chat'),
      slots['below-header']?.(),
    ])
  },
})

const EmptyStub = defineComponent({
  name: 'EmptyStub',
  setup() {
    return () => h('div')
  },
})

describe('ChatLayout', () => {
  // Vitest 4's default jsdom env does not provide localStorage, and a few
  // shortcuts (font zoom) round-trip through it. Wire a tiny in-memory
  // shim that mirrors the bits of Storage our shortcuts touch.
  class MemoryStorage {
    private values = new Map<string, string>()
    getItem(key: string): string | null { return this.values.get(key) ?? null }
    setItem(key: string, value: string): void { this.values.set(key, value) }
    removeItem(key: string): void { this.values.delete(key) }
    clear(): void { this.values.clear() }
  }

  beforeEach(() => {
    setActivePinia(createPinia())
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      value: 390,
    })
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: new MemoryStorage(),
    })
    localStorage.clear()
  })

  afterEach(() => {
    toggleModelPicker.mockReset()
    handleSendShortcut.mockReset()
    handleSendShortcut.mockReturnValue(true)
    archiveActiveChat.mockReset()
    selectAdjacentChat.mockReset()
    selectAdjacentChat.mockReturnValue(true)
    openRecentChats.mockReset()
    openRecentChats.mockReturnValue(true)
    handleQuestionShortcut.mockReset().mockReturnValue(false)
    handlePermissionShortcut.mockReset().mockReturnValue(false)
    handleChoiceShortcut.mockReset().mockReturnValue(false)
    vi.restoreAllMocks()
  })

  it('exposes only the active iOS mini player and connects its three accessible actions', async ({ onTestFinished }) => {
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/', component: EmptyStub }] })
    await router.push('/')
    const store = useProjectStore()
    store.bootstrapped = true
    vi.spyOn(store, 'fetchAll').mockResolvedValue()
    vi.spyOn(useTaskStore(), 'fetchSchedules').mockResolvedValue()
    const { default: ChatLayout } = await import('../ChatLayout.vue')
    const wrapper = mount(ChatLayout, {
      global: { plugins: [router], stubs: { ProjectSidebar: EmptyStub, HomeSurface: EmptyStub } },
    })
    onTestFinished(() => { voiceSource.value = undefined; wrapper.unmount() })
    const selector = '[data-testid="ios-mini-player"]'
    expect(wrapper.find(selector).exists()).toBe(false)
    const paused = ref(false)
    const show = vi.fn()
    const stop = vi.fn(() => { voiceSource.value = undefined })
    voiceSource.value = {
      chatId: 'source', stop, editDetached: vi.fn(),
      player: { title: 'Budget $& travel', show, toggle: () => { paused.value = !paused.value }, get paused() { return paused.value } },
    }
    await nextTick()
    await vi.dynamicImportSettled()
    const player = wrapper.get(selector)
    expect(player.get('[role="status"]').text()).toBe('Reading')
    await player.get('[aria-label="Pause"]').trigger('click')
    expect(player.get('[role="status"]').text()).toBe('Paused')
    await player.get('[aria-label="Play"]').trigger('click')
    expect(paused.value).toBe(false)
    await player.get('[aria-label="Open chat Budget $& travel"]').trigger('click')
    expect(show).toHaveBeenCalledOnce()
    await player.get('[aria-label="Stop reading"]').trigger('click')
    expect(stop).toHaveBeenCalledOnce()
    expect(wrapper.find(selector).exists()).toBe(false)
  })

  it('counts unread chats in the home attention summary', async () => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/', component: EmptyStub }],
    })
    await router.push('/')
    await router.isReady()

    const store = useProjectStore()
    store.projects = [{
      project_id: 'project-1',
      name: 'General',
      workspace: 'personal',
    }] as unknown as typeof store.projects
    store.chats = [{
      chat_id: 'unread-chat',
      project_id: 'project-1',
      title: 'Unread reply',
      archived: false,
      local: true,
      last_activity_at: '2026-08-12T10:00:00Z',
      last_read_at: '2026-08-12T09:00:00Z',
    }] as unknown as typeof store.chats
    store.activeChatId = null
    store.bootstrapped = true
    vi.spyOn(store, 'fetchAll').mockResolvedValue()

    const taskStore = useTaskStore()
    vi.spyOn(taskStore, 'fetchSchedules').mockResolvedValue()

    const { default: ChatLayout } = await import('../ChatLayout.vue')
    // HomeRecentChats is NOT stubbed: the glanceable status now lives inside
    // its lane header, under the workspace line, not in ChatLayout.
    const wrapper = mount(ChatLayout, {
      global: {
        plugins: [router],
        stubs: {
          ChatPanel: ChatPanelStub,
          ProjectSidebar: EmptyStub,
          ProjectView: EmptyStub,
          SchedulePanel: EmptyStub,
          SettingsView: EmptyStub,
          FileViewerModal: EmptyStub,
          PinnedFilePanel: EmptyStub,
          PaneHeader: EmptyStub,
        },
      },
    })
    await vi.dynamicImportSettled()

    expect(wrapper.find('.home-lane-status-text').text()).toBe('1 chat needs your attention. no agents working.')
    // The greeting face is the first-run only header; with activity it stays
    // off the screen.
    expect(wrapper.find('.empty-home-header').exists()).toBe(false)
    wrapper.unmount()
  })

  it('mounts the housekeeping strip on the home screen', async () => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/', component: EmptyStub }],
    })
    await router.push('/')
    await router.isReady()

    const store = useProjectStore()
    store.projects = [{
      project_id: 'project-1',
      name: 'General',
      workspace: 'personal',
    }] as unknown as typeof store.projects
    store.chats = []
    store.activeChatId = null
    store.bootstrapped = true
    vi.spyOn(store, 'fetchAll').mockResolvedValue()

    const taskStore = useTaskStore()
    vi.spyOn(taskStore, 'fetchSchedules').mockResolvedValue()

    const housekeeping = useHousekeepingStore()
    housekeeping.actions = [{
      id: 'a',
      kind: 'test',
      severity: 10,
      title: 'A condition needs you',
      detail: 'It can be fixed.',
      glyph: '▲',
      workspace: 'personal',
      run_label: '',
      chat_label: '',
      chat_prompt: '',
      view_label: '',
      blocking: false,
      view_route: '',
    }]

    const { default: ChatLayout } = await import('../ChatLayout.vue')
    const wrapper = mount(ChatLayout, {
      global: {
        plugins: [router],
        stubs: {
          ChatPanel: ChatPanelStub,
          ProjectSidebar: EmptyStub,
          ProjectView: EmptyStub,
          SchedulePanel: EmptyStub,
          SettingsView: EmptyStub,
          FileViewerModal: EmptyStub,
          PinnedFilePanel: EmptyStub,
          PaneHeader: EmptyStub,
          HomeRecentChats: EmptyStub,
        },
      },
    })
    await vi.dynamicImportSettled()

    expect(wrapper.findAll('.needs-you')).toHaveLength(1)
    expect(wrapper.find('.needs-you').text()).toContain('A condition needs you')
    wrapper.unmount()
  })

  describe('Home "Needs you" placement', () => {
    const originalObserver = globalThis.ResizeObserver

    afterEach(() => {
      globalThis.ResizeObserver = originalObserver
    })

    const disconnect = vi.fn()

    async function mountHome(paneWidth: number | null) {
      disconnect.mockReset()
      if (paneWidth === null) {
        ;(globalThis as { ResizeObserver?: unknown }).ResizeObserver = undefined
      } else {
        globalThis.ResizeObserver = class {
          constructor(private readonly cb: ResizeObserverCallback) {}
          observe() {
            this.cb([{ contentRect: { width: paneWidth } } as ResizeObserverEntry], this as unknown as ResizeObserver)
          }
          unobserve() {}
          disconnect() { disconnect() }
        } as unknown as typeof ResizeObserver
      }

      const router = createRouter({
        history: createMemoryHistory(),
        routes: [{ path: '/', component: EmptyStub }],
      })
      await router.push('/')
      await router.isReady()

      const store = useProjectStore()
      store.projects = [{
        project_id: 'project-1',
        name: 'General',
        workspace: 'personal',
      }] as unknown as typeof store.projects
      store.chats = []
      store.activeChatId = null
      store.bootstrapped = true
      vi.spyOn(store, 'fetchAll').mockResolvedValue()
      vi.spyOn(useTaskStore(), 'fetchSchedules').mockResolvedValue()

      useHousekeepingStore().actions = [{
        id: 'a',
        kind: 'test',
        severity: 10,
        title: 'A condition needs you',
        detail: 'It can be fixed.',
        glyph: '▲',
        workspace: 'personal',
        run_label: '',
        chat_label: '',
        chat_prompt: '',
        view_label: '',
        blocking: false,
        view_route: '',
      }]

      const { default: ChatLayout } = await import('../ChatLayout.vue')
      const wrapper = mount(ChatLayout, {
        global: {
          plugins: [router],
          stubs: {
            ChatPanel: ChatPanelStub,
            ProjectSidebar: EmptyStub,
            ProjectView: EmptyStub,
            SchedulePanel: EmptyStub,
            SettingsView: EmptyStub,
            FileViewerModal: EmptyStub,
            PinnedFilePanel: EmptyStub,
            PaneHeader: EmptyStub,
            HomeRecentChats: EmptyStub,
          },
        },
      })
      await vi.dynamicImportSettled()
      return wrapper
    }

    it.each([1200, 941, 940, 600, null])(
      'lists what needs you in the main column, below the composer, at pane width %s',
      async (width) => {
        const wrapper = await mountHome(width)
        expect(wrapper.find('.home-main .needs-you').exists()).toBe(true)
        expect(wrapper.find('.home-rail .needs-you').exists()).toBe(false)
        const main = wrapper.get('.home-main').html()
        expect(main.indexOf('class="needs-you"')).toBeGreaterThan(-1)
        expect(main.indexOf('class="needs-you"')).toBeGreaterThan(main.indexOf('home-intake'))
        wrapper.unmount()
      },
    )

    it('keeps one review summary with Today in the rail', async () => {
      const get = api.get
      vi.spyOn(api, 'get').mockImplementation(async (path, signal) =>
        path.startsWith('/api/openusage?') ? { today: true, supported: false } : get(path, signal))
      const wrapper = await mountHome(1200)
      const rail = wrapper.get('.home-rail')
      expect(wrapper.findAll('.home-review-summary')).toHaveLength(1)
      expect(rail.find('.home-review-summary .home-today').exists()).toBe(true)
      expect(rail.find('.needs-you').exists()).toBe(false)
      expect(rail.find('.home-notice-reopen').exists()).toBe(false)
      wrapper.unmount()
    })

    it('has no "+ workspace chat" buttons, with or without chats', async () => {
      const wrapper = await mountHome(1200)
      expect(wrapper.find('.empty-actions').exists()).toBe(false)
      expect(wrapper.text()).not.toMatch(/\+ \w+ chat/)
      wrapper.unmount()
    })

    it('is top-aligned in both states: no activity modifier decides the alignment', async () => {
      const wrapper = await mountHome(1200)
      expect(wrapper.get('.empty-state').classes()).toEqual(['empty-state'])
      wrapper.unmount()
    })

    it('stops observing the pane on unmount', async () => {
      const wrapper = await mountHome(1200)
      expect(disconnect).not.toHaveBeenCalled()
      wrapper.unmount()
      expect(disconnect).toHaveBeenCalled()
    })
  })

  it('reports the last chat being archived in the review links', async () => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/', component: EmptyStub }],
    })
    await router.push('/')
    await router.isReady()

    const store = useProjectStore()
    store.projects = [{
      project_id: 'project-1',
      name: 'General',
      workspace: 'personal',
    }] as unknown as typeof store.projects
    store.chats = [{
      chat_id: 'tidy-chat',
      project_id: 'project-1',
      title: 'Archived chat',
      archived: true,
      local: true,
      last_activity_at: '2026-08-12T11:00:00Z',
      last_read_at: '2026-08-12T11:00:00Z',
    }] as unknown as typeof store.chats
    store.archivingChats = { 'tidy-chat': true }
    store.activeChatId = null
    store.bootstrapped = true
    vi.spyOn(store, 'fetchAll').mockResolvedValue()

    const taskStore = useTaskStore()
    vi.spyOn(taskStore, 'fetchSchedules').mockResolvedValue()

    const { default: ChatLayout } = await import('../ChatLayout.vue')
    const wrapper = mount(ChatLayout, {
      global: {
        plugins: [router],
        stubs: {
          ChatPanel: ChatPanelStub,
          ProjectSidebar: EmptyStub,
          ProjectView: EmptyStub,
          SchedulePanel: EmptyStub,
          SettingsView: EmptyStub,
          FileViewerModal: EmptyStub,
          PinnedFilePanel: EmptyStub,
          PaneHeader: EmptyStub,
        },
      },
    })
    await vi.dynamicImportSettled()

    expect(wrapper.get('.home-review-summary .home-archiving').text()).toBe('Archiving 1 chat')
    expect(wrapper.find('.home-chat-item').exists()).toBe(false)
    wrapper.unmount()
  })

  it('a project route sets no dock target and shows no split', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1180 })
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', component: EmptyStub },
        { path: '/project/:projectId', component: EmptyStub },
      ],
    })
    await router.push('/project/project-1')
    await router.isReady()

    const store = useProjectStore()
    store.projects = [{
      project_id: 'project-1',
      name: 'Upwordo',
      workspace: 'personal',
    }] as unknown as typeof store.projects
    store.bootstrapped = true
    vi.spyOn(store, 'fetchAll').mockResolvedValue()
    vi.spyOn(store, 'pinnedFileFor').mockImplementation(
      (key: string) => (key === 'project-1' ? 'notes/a.md' : undefined),
    )

    const taskStore = useTaskStore()
    vi.spyOn(taskStore, 'fetchSchedules').mockResolvedValue()

    const { default: ChatLayout } = await import('../ChatLayout.vue')
    const wrapper = mount(ChatLayout, {
      global: {
        plugins: [router],
        stubs: {
          ChatPanel: ChatPanelStub,
          ProjectSidebar: EmptyStub,
          ProjectView: EmptyStub,
          SchedulePanel: EmptyStub,
          SettingsView: EmptyStub,
          FileViewerModal: EmptyStub,
          PinnedFilePanel: EmptyStub,
          PaneHeader: EmptyStub,
          HomeRecentChats: EmptyStub,
        },
      },
    })
    await flushPromises()

    expect(useFileViewerStore().dockTarget).toBe('')
    expect(wrapper.find('.chat-split-side').exists()).toBe(false)
    wrapper.unmount()
  })

  it('a chat route sets the chat as dock target', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1180 })
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/', component: EmptyStub }, { path: '/chat/:chatId?', component: EmptyStub }],
    })
    await router.push('/chat/chat-1')
    await router.isReady()

    const store = useProjectStore()
    store.projects = [{
      project_id: 'project-1',
      name: 'General',
      workspace: 'personal',
    }] as unknown as typeof store.projects
    store.chats = [{
      chat_id: 'chat-1',
      project_id: 'project-1',
      title: 'Test chat',
    }] as unknown as typeof store.chats
    store.activeChatId = 'chat-1'
    store.bootstrapped = true
    vi.spyOn(store, 'fetchAll').mockResolvedValue()

    const taskStore = useTaskStore()
    vi.spyOn(taskStore, 'fetchSchedules').mockResolvedValue()

    const { default: ChatLayout } = await import('../ChatLayout.vue')
    const wrapper = mount(ChatLayout, {
      global: {
        plugins: [router],
        stubs: {
          ChatPanel: ChatPanelStub,
          ProjectSidebar: EmptyStub,
          ProjectView: EmptyStub,
          SchedulePanel: EmptyStub,
          SettingsView: EmptyStub,
          FileViewerModal: EmptyStub,
          PinnedFilePanel: EmptyStub,
          PaneHeader: EmptyStub,
          HomeRecentChats: EmptyStub,
        },
      },
    })
    await flushPromises()

    expect(useFileViewerStore().dockTarget).toBe('chat-1')
    wrapper.unmount()
  })

  it('keeps the mobile sidebar closed when the chat close button is clicked', async () => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/', component: EmptyStub }, { path: '/chat/:chatId?', component: EmptyStub }],
    })
    await router.push('/chat/chat-1')
    await router.isReady()

    const store = useProjectStore()
    store.projects = [{
      project_id: 'project-1',
      name: 'General',
      workspace: 'personal',
    }] as unknown as typeof store.projects
    store.chats = [{
      chat_id: 'chat-1',
      project_id: 'project-1',
      title: 'Test chat',
    }] as unknown as typeof store.chats
    store.activeChatId = 'chat-1'
    store.bootstrapped = true
    vi.spyOn(store, 'fetchAll').mockResolvedValue()

    const taskStore = useTaskStore()
    vi.spyOn(taskStore, 'fetchSchedules').mockResolvedValue()

    const { default: ChatLayout } = await import('../ChatLayout.vue')
    const wrapper = mount(ChatLayout, {
      global: {
        plugins: [router],
        stubs: {
          ChatPanel: ChatPanelStub,
          ProjectSidebar: EmptyStub,
          ProjectView: EmptyStub,
          SchedulePanel: EmptyStub,
          SettingsView: EmptyStub,
          FileViewerModal: EmptyStub,
          PinnedFilePanel: EmptyStub,
          PaneHeader: EmptyStub,
          HomeRecentChats: EmptyStub,
        },
      },
    })
    await flushPromises()
    await nextTick()

    expect(wrapper.classes()).not.toContain('sidebar-open')
    await wrapper.get('[data-testid="close-chat"]').trigger('click')

    expect(store.activeChatId).toBeNull()
    expect(wrapper.classes()).not.toContain('sidebar-open')
    wrapper.unmount()
  })

  // Regression: the sidebar's "chats" nav tab links straight to `/` instead
  // of calling closeChat(), so activeChatId used to stay pointed at the chat
  // the user left. That stale id kept ChatPanel/the home-arrow shortcut
  // gate thinking a chat was still open even though the URL said otherwise.
  it('clears the active chat when a plain route change lands on the bare chat route', async () => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', component: EmptyStub },
        { path: '/chat/:chatId?', component: EmptyStub },
      ],
    })
    await router.push('/chat/chat-1')
    await router.isReady()

    const store = useProjectStore()
    store.projects = [{
      project_id: 'project-1',
      name: 'General',
      workspace: 'personal',
    }] as unknown as typeof store.projects
    store.chats = [{
      chat_id: 'chat-1',
      project_id: 'project-1',
      title: 'Test chat',
    }] as unknown as typeof store.chats
    store.activeChatId = 'chat-1'
    store.bootstrapped = true
    vi.spyOn(store, 'fetchAll').mockResolvedValue()

    const taskStore = useTaskStore()
    vi.spyOn(taskStore, 'fetchSchedules').mockResolvedValue()

    const { default: ChatLayout } = await import('../ChatLayout.vue')
    const wrapper = mount(ChatLayout, {
      global: {
        plugins: [router],
        stubs: {
          ChatPanel: ChatPanelStub,
          ProjectSidebar: EmptyStub,
          ProjectView: EmptyStub,
          SchedulePanel: EmptyStub,
          SettingsView: EmptyStub,
          FileViewerModal: EmptyStub,
          PinnedFilePanel: EmptyStub,
          PaneHeader: EmptyStub,
          HomeRecentChats: EmptyStub,
        },
      },
    })
    await flushPromises()
    expect(store.activeChatId).toBe('chat-1')

    // Simulates clicking the sidebar's "chats" nav-item / any plain link to
    // `/`: a route change that never goes through closeChat().
    await router.push('/')
    await flushPromises()

    expect(store.activeChatId).toBeNull()
    wrapper.unmount()
  })

  // Secondary pages keep the selection underneath them, but Home does not:
  // from /settings, route.params.chatId is undefined both before and after
  // landing on `/` via the "chats" nav tab, so the old chatId-keyed watcher
  // never fired and the retained chat resurfaced. The path watcher closes that
  // hole (#1116). The parameterized version below covers every secondary
  // destination; this one keeps the nav-tab scenario named on its own, since
  // it is the reproduction from the report.
  it('clears the retained chat when the nav tab lands home from Settings', async () => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', component: EmptyStub },
        { path: '/chat/:chatId?', component: EmptyStub },
        { path: '/settings', component: EmptyStub },
      ],
    })
    await router.push('/settings')
    await router.isReady()

    const store = useProjectStore()
    store.projects = [{
      project_id: 'project-1',
      name: 'General',
      workspace: 'personal',
    }] as unknown as typeof store.projects
    store.chats = [{
      chat_id: 'chat-1',
      project_id: 'project-1',
      title: 'Test chat',
    }] as unknown as typeof store.chats
    store.activeChatId = 'chat-1'
    store.bootstrapped = true
    vi.spyOn(store, 'fetchAll').mockResolvedValue()

    const taskStore = useTaskStore()
    vi.spyOn(taskStore, 'fetchSchedules').mockResolvedValue()

    const { default: ChatLayout } = await import('../ChatLayout.vue')
    const wrapper = mount(ChatLayout, {
      global: {
        plugins: [router],
        stubs: {
          ChatPanel: ChatPanelStub,
          ProjectSidebar: EmptyStub,
          ProjectView: EmptyStub,
          SchedulePanel: EmptyStub,
          SettingsView: EmptyStub,
          FileViewerModal: EmptyStub,
          PinnedFilePanel: EmptyStub,
          PaneHeader: EmptyStub,
          HomeRecentChats: EmptyStub,
        },
      },
    })
    await flushPromises()
    // Settings retains the chat underneath it - until Home is asked for.
    expect(store.activeChatId).toBe('chat-1')

    // Simulates clicking the sidebar's "chats" nav-item from Settings:
    // route.params.chatId stays undefined the whole way through.
    await router.push('/')
    await flushPromises()

    expect(store.activeChatId).toBeNull()
    // Cleared, not closed: the conversation is still in the list.
    expect(store.chats).toHaveLength(1)
    wrapper.unmount()
  })

  it('switches to the workspace matching the displayed number', async () => {
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      value: 1180,
    })

    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/', component: EmptyStub }],
    })
    await router.push('/')
    await router.isReady()

    const store = useProjectStore()
    store.workspaces = [
      { name: 'personal', vault_root: '', default_provider: 'claude' },
      { name: 'work', vault_root: '', default_provider: 'claude' },
      { name: 'client', vault_root: '', default_provider: 'claude' },
    ]
    store.activeWorkspace = 'personal'
    store.bootstrapped = true
    const switchWorkspace = vi.spyOn(store, 'switchWorkspace')
    vi.spyOn(store, 'fetchAll').mockResolvedValue()

    const taskStore = useTaskStore()
    vi.spyOn(taskStore, 'fetchSchedules').mockResolvedValue()

    const { default: ChatLayout } = await import('../ChatLayout.vue')
    const wrapper = mount(ChatLayout, {
      global: {
        plugins: [router],
        stubs: {
          ChatPanel: ChatPanelStub,
          ProjectSidebar: EmptyStub,
          ProjectView: EmptyStub,
          SchedulePanel: EmptyStub,
          SettingsView: EmptyStub,
          FileViewerModal: EmptyStub,
          PinnedFilePanel: EmptyStub,
          PaneHeader: EmptyStub,
          HomeRecentChats: EmptyStub,
        },
      },
    })
    await flushPromises()

    const event = new KeyboardEvent('keydown', { key: '2', cancelable: true })
    window.dispatchEvent(event)
    await flushPromises()

    // The chat view transitions into the target workspace's chat; only the
    // schedules view passes transition: false.
    expect(switchWorkspace).toHaveBeenCalledWith('work', { transition: true })
    expect(store.activeWorkspace).toBe('work')
    expect(event.defaultPrevented).toBe(true)
    wrapper.unmount()
  })

  it('does not switch workspaces while typing', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1180 })
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/', component: EmptyStub }],
    })
    await router.push('/')
    await router.isReady()

    const store = useProjectStore()
    store.workspaces = [
      { name: 'personal', vault_root: '', default_provider: 'claude' },
      { name: 'work', vault_root: '', default_provider: 'claude' },
    ]
    store.activeWorkspace = 'personal'
    store.bootstrapped = true
    const switchWorkspace = vi.spyOn(store, 'switchWorkspace')
    vi.spyOn(store, 'fetchAll').mockResolvedValue()

    const taskStore = useTaskStore()
    vi.spyOn(taskStore, 'fetchSchedules').mockResolvedValue()

    const { default: ChatLayout } = await import('../ChatLayout.vue')
    const wrapper = mount(ChatLayout, {
      global: {
        plugins: [router],
        stubs: {
          ChatPanel: ChatPanelStub,
          ProjectSidebar: EmptyStub,
          ProjectView: EmptyStub,
          SchedulePanel: EmptyStub,
          SettingsView: EmptyStub,
          FileViewerModal: EmptyStub,
          PinnedFilePanel: EmptyStub,
          PaneHeader: EmptyStub,
          HomeRecentChats: EmptyStub,
        },
      },
    })
    await flushPromises()

    const input = document.createElement('input')
    document.body.appendChild(input)
    input.focus()
    const event = new KeyboardEvent('keydown', { key: '2', bubbles: true, cancelable: true })
    input.dispatchEvent(event)

    expect(switchWorkspace).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(false)
    input.remove()
    wrapper.unmount()
  })

  it('toggles Quick actions from an input but yields to another dialog', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1180 })

    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/', component: EmptyStub }],
    })
    await router.push('/')
    await router.isReady()

    const store = useProjectStore()
    store.projects = [{
      project_id: 'project-1',
      name: 'General',
      workspace: 'personal',
    }] as unknown as typeof store.projects
    store.bootstrapped = true
    vi.spyOn(store, 'fetchAll').mockResolvedValue()
    vi.spyOn(store, 'newChatInProject').mockResolvedValue(undefined)

    const taskStore = useTaskStore()
    vi.spyOn(taskStore, 'fetchSchedules').mockResolvedValue()

    const { default: ChatLayout } = await import('../ChatLayout.vue')
    const wrapper = mount(ChatLayout, {
      global: {
        plugins: [router],
        stubs: {
          ChatPanel: ChatPanelStub,

          ProjectView: EmptyStub,
          SchedulePanel: EmptyStub,
          SettingsView: EmptyStub,
          FileViewerModal: EmptyStub,
          PinnedFilePanel: EmptyStub,
          PaneHeader: EmptyStub,
          HomeRecentChats: EmptyStub,
        },
      },
    })
    await vi.dynamicImportSettled()

    const input = document.createElement('input')
    document.body.append(input)
    const signals = useTaskSignalsStore()
    const reload = vi.spyOn(signals, 'reload').mockResolvedValue()
    const toggle = () => input.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'k', code: 'KeyK', ctrlKey: true, cancelable: true, bubbles: true,
    }))
    try {
      input.setAttribute('data-dismissable-layer', '')
      expect(toggle()).toBe(true)
      input.removeAttribute('data-dismissable-layer')
      expect(toggle()).toBe(false)
      await vi.dynamicImportSettled()
      await flushPromises()
      const dialog = wrapper.getComponent({ name: 'ChatSearchDialog' })
      expect(dialog.props('open')).toBe(true)
      expect(dialog.props('rows').some((row: { id: string }) => row.id === 'newChat')).toBe(true)
      // Go to mirrors the sidebar's pages, in the sidebar's order (ProjectSidebar.test pins the same list).
      const pages = dialog.props('rows').map((row: { id: string }) => row.id).filter((id: string) => id.startsWith('/'))
      expect(pages).toEqual(['/', '/schedules', '/memory', '/tasks', '/artifacts', '/stats', '/settings'])
      expect(reload).toHaveBeenCalledWith(store.activeWorkspace)
      signals.loadedWorkspace = 'another-workspace'
      signals.tasks = [{ id: 'invoice', title: 'Pay invoice' }] as typeof signals.tasks
      taskStore.schedules = [
        { schedule_id: 'weekly', title: 'Weekly digest', workspace: store.activeWorkspace },
        { schedule_id: 'private', title: 'Other digest', workspace: 'another-workspace' },
      ] as typeof taskStore.schedules
      await nextTick()
      const ids = () => dialog.props('rows').map((row: { id: string }) => row.id)
      expect(ids()).not.toContain('task:invoice')
      expect(ids()).not.toContain('automation:weekly')
      expect(ids()).not.toContain('automation:private')
      signals.loadedWorkspace = store.activeWorkspace
      await nextTick()
      expect(ids()).toContain('task:invoice')
      expect(ids()).toContain('newTask')
      expect(ids()).not.toContain('voiceMode')
      expect(ids()).not.toContain('dictate')
      const create = vi.spyOn(store, 'createProject').mockResolvedValue(store.projects[0]!)
      dialog.vm.$emit('run', 'newProject')
      await flushPromises()
      expect(dialog.props('step')).toMatchObject({ text: true })
      dialog.vm.$emit('back')
      await flushPromises()
      expect(dialog.props('step')).toBeUndefined()
      expect(create).not.toHaveBeenCalled()
      dialog.vm.$emit('run', 'newProject')
      await flushPromises()
      dialog.vm.$emit('submit', 'Launch')
      await flushPromises()
      expect(create).toHaveBeenCalledWith('Launch')
      expect(dialog.props('open')).toBe(false)
      expect(toggle()).toBe(false)
      await flushPromises()
      expect(toggle()).toBe(false)
      await flushPromises()
      expect(dialog.props('open')).toBe(false)
      expect(toggle()).toBe(false)
      await flushPromises()
      const push = vi.spyOn(router, 'push').mockResolvedValue()
      dialog.vm.$emit('run', 'newTask')
      await flushPromises()
      expect(push).toHaveBeenCalledWith({ name: 'tasks', query: { compose: '1' } })
      expect(dialog.props('open')).toBe(false)
    } finally {
      input.remove()
      wrapper.unmount()
    }
  })

  it('offers Close terminal in Quick actions while the terminal is open', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 })
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/chat/:chatId?', component: EmptyStub }],
    })
    await router.push('/chat/chat-1')
    await router.isReady()

    const store = useProjectStore()
    store.projects = [{ project_id: 'project-1', name: 'General', workspace: 'personal' }] as unknown as typeof store.projects
    store.chats = [{ chat_id: 'chat-1', project_id: 'project-1', title: 'Chat one' }] as unknown as typeof store.chats
    store.activeChatId = 'chat-1'
    store.bootstrapped = true
    vi.spyOn(store, 'fetchAll').mockResolvedValue()
    vi.spyOn(useTaskStore(), 'fetchSchedules').mockResolvedValue()

    terminalPanelWanted.value = true
    const terminal = useTerminalStore()
    terminal.visible = true
    terminal.target = { chatId: 'chat-1' }
    const hide = vi.spyOn(terminal, 'hide')

    const { default: ChatLayout } = await import('../ChatLayout.vue')
    const wrapper = mount(ChatLayout, {
      global: {
        plugins: [router],
        stubs: {
          ChatPanel: ChatPanelStub, ProjectView: EmptyStub,
          SchedulePanel: EmptyStub, SettingsView: EmptyStub, FileViewerModal: EmptyStub,
          PinnedFilePanel: EmptyStub, PaneHeader: EmptyStub, HomeRecentChats: EmptyStub,
        },
      },
    })
    try {
      await vi.waitFor(() => {
        expect(wrapper.find('.terminal-pane').exists()).toBe(true)
      }, { timeout: 10_000 })
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', ctrlKey: true, cancelable: true, bubbles: true }))
      await vi.dynamicImportSettled()
      await flushPromises()
      const dialog = wrapper.getComponent({ name: 'ChatSearchDialog' })
      const rows = () => dialog.props('rows') as { id: string; label: string }[]
      expect(rows().find(row => row.id === 'terminal')?.label).toBe('Close terminal')
      expect(rows().some(row => row.label === 'Open terminal')).toBe(false)
      dialog.vm.$emit('run', 'terminal')
      await flushPromises()
      expect(hide).toHaveBeenCalledTimes(1)
    } finally {
      terminalPanelWanted.value = false
      wrapper.unmount()
    }
  })

  it('Option+N starts in the project Home already names instead of asking again', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1180 })

    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/', component: EmptyStub }],
    })
    await router.push('/')
    await router.isReady()

    const store = useProjectStore()
    store.projects = [{
      project_id: 'project-1',
      name: 'General',
      workspace: 'personal',
    }] as unknown as typeof store.projects
    store.bootstrapped = true
    vi.spyOn(store, 'fetchAll').mockResolvedValue()
    const newChatInProject = vi.spyOn(store, 'newChatInProject').mockResolvedValue(undefined)

    const taskStore = useTaskStore()
    vi.spyOn(taskStore, 'fetchSchedules').mockResolvedValue()

    const { default: ChatLayout } = await import('../ChatLayout.vue')
    const wrapper = mount(ChatLayout, {
      global: {
        plugins: [router],
        stubs: {
          ChatPanel: ChatPanelStub,
          ProjectSidebar: EmptyStub,
          ProjectView: EmptyStub,
          SchedulePanel: EmptyStub,
          SettingsView: EmptyStub,
          FileViewerModal: EmptyStub,
          PinnedFilePanel: EmptyStub,
          PaneHeader: EmptyStub,
          HomeRecentChats: EmptyStub,
        },
      },
    })
    await vi.dynamicImportSettled()

    const event = new KeyboardEvent('keydown', { key: 'n', code: 'KeyN', altKey: true, cancelable: true })
    window.dispatchEvent(event)
    await flushPromises()

    expect(event.defaultPrevented).toBe(true)
    expect(pendingNewChat.value).toBeNull()
    expect(newChatInProject).toHaveBeenCalledWith('project-1')
    wrapper.unmount()
  })

  // The sidebar toggle is Option+S, not Cmd+S: a browser has already spent
  // Cmd+S on Save Page.
  it('toggles the sidebar on Option+S', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1180 })

    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/', component: EmptyStub }],
    })
    await router.push('/')
    await router.isReady()

    const store = useProjectStore()
    store.bootstrapped = true
    vi.spyOn(store, 'fetchAll').mockResolvedValue()

    const taskStore = useTaskStore()
    vi.spyOn(taskStore, 'fetchSchedules').mockResolvedValue()

    const { default: ChatLayout } = await import('../ChatLayout.vue')
    const wrapper = mount(ChatLayout, {
      global: {
        plugins: [router],
        stubs: {
          ChatPanel: ChatPanelStub,
          ProjectSidebar: EmptyStub,
          ProjectView: EmptyStub,
          SchedulePanel: EmptyStub,
          SettingsView: EmptyStub,
          FileViewerModal: EmptyStub,
          PinnedFilePanel: EmptyStub,
          PaneHeader: EmptyStub,
          HomeRecentChats: EmptyStub,
        },
      },
    })
    await flushPromises()

    // Starts expanded, so the first press collapses and the second restores —
    // asserting both directions, since "opens and closes" is the whole point.
    expect(wrapper.find('.chat-layout').classes()).toContain('sidebar-open')

    const collapse = new KeyboardEvent('keydown', { key: 's', code: 'KeyS', altKey: true, cancelable: true })
    window.dispatchEvent(collapse)
    await nextTick()
    expect(wrapper.find('.chat-layout').classes()).not.toContain('sidebar-open')
    expect(collapse.defaultPrevented).toBe(true)

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', code: 'KeyS', altKey: true, cancelable: true }))
    await nextTick()
    expect(wrapper.find('.chat-layout').classes()).toContain('sidebar-open')

    wrapper.unmount()
  })

  // The model picker is Option+M: macOS reserves the Cmd chords (plain Cmd+M
  // for Minimize Window) above the page. Needs an active chat.
  it('opens the model picker on Option+M', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1180 })

    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/', component: EmptyStub }, { path: '/chat/:chatId?', component: EmptyStub }],
    })
    await router.push('/chat/chat-1')
    await router.isReady()

    const store = useProjectStore()
    store.projects = [{
      project_id: 'project-1',
      name: 'General',
      workspace: 'personal',
    }] as unknown as typeof store.projects
    store.chats = [{
      chat_id: 'chat-1',
      project_id: 'project-1',
      title: 'Test chat',
    }] as unknown as typeof store.chats
    store.activeChatId = 'chat-1'
    store.bootstrapped = true
    vi.spyOn(store, 'fetchAll').mockResolvedValue()

    const taskStore = useTaskStore()
    vi.spyOn(taskStore, 'fetchSchedules').mockResolvedValue()

    const { default: ChatLayout } = await import('../ChatLayout.vue')
    const wrapper = mount(ChatLayout, {
      global: {
        plugins: [router],
        stubs: {
          ChatPanel: ChatPanelStub,
          ProjectSidebar: EmptyStub,
          ProjectView: EmptyStub,
          SchedulePanel: EmptyStub,
          SettingsView: EmptyStub,
          FileViewerModal: EmptyStub,
          PinnedFilePanel: EmptyStub,
          PaneHeader: EmptyStub,
          HomeRecentChats: EmptyStub,
        },
      },
    })
    await flushPromises()

    const event = new KeyboardEvent('keydown', { key: 'm', code: 'KeyM', altKey: true, cancelable: true })
    window.dispatchEvent(event)

    expect(toggleModelPicker).toHaveBeenCalledOnce()
    expect(event.defaultPrevented).toBe(true)
    wrapper.unmount()
  })

  it('archives with Alt+Backspace from a focused text field off Apple', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1180 })

    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/', component: EmptyStub }, { path: '/chat/:chatId?', component: EmptyStub }],
    })
    await router.push('/chat/chat-1')
    await router.isReady()

    const store = useProjectStore()
    store.projects = [{
      project_id: 'project-1',
      name: 'General',
      workspace: 'personal',
    }] as unknown as typeof store.projects
    store.chats = [{
      chat_id: 'chat-1',
      project_id: 'project-1',
      title: 'Test chat',
    }] as unknown as typeof store.chats
    store.activeChatId = 'chat-1'
    store.bootstrapped = true
    vi.spyOn(store, 'fetchAll').mockResolvedValue()

    const taskStore = useTaskStore()
    vi.spyOn(taskStore, 'fetchSchedules').mockResolvedValue()

    const { default: ChatLayout } = await import('../ChatLayout.vue')
    const wrapper = mount(ChatLayout, {
      global: {
        plugins: [router],
        stubs: {
          ChatPanel: ChatPanelStub,
          ProjectSidebar: EmptyStub,
          ProjectView: EmptyStub,
          SchedulePanel: EmptyStub,
          SettingsView: EmptyStub,
          FileViewerModal: EmptyStub,
          PinnedFilePanel: EmptyStub,
          PaneHeader: EmptyStub,
          HomeRecentChats: EmptyStub,
        },
      },
    })
    await flushPromises()

    // Focus sits in a text field, as it would mid-compose.
    const textarea = document.createElement('textarea')
    document.body.appendChild(textarea)
    textarea.focus()

    const event = new KeyboardEvent('keydown', {
      key: 'Backspace',
      code: 'Backspace',
      altKey: true,
      bubbles: true,
      cancelable: true,
    })
    textarea.dispatchEvent(event)

    expect(archiveActiveChat).toHaveBeenCalledOnce()
    expect(event.defaultPrevented).toBe(true)
    textarea.remove()
    wrapper.unmount()
  })

  // Option+arrows step through the header rail's chats. Only the main
  // pane's ChatPanel is asked: a second chat beside it has no rail of its own.
  async function mountOpenChat() {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1180 })

    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/', component: EmptyStub }, { path: '/chat/:chatId?', component: EmptyStub }],
    })
    await router.push('/chat/chat-1')
    await router.isReady()

    const store = useProjectStore()
    store.projects = [{
      project_id: 'project-1',
      name: 'General',
      workspace: 'personal',
    }] as unknown as typeof store.projects
    store.chats = [{
      chat_id: 'chat-1',
      project_id: 'project-1',
      title: 'Test chat',
    }] as unknown as typeof store.chats
    store.activeChatId = 'chat-1'
    store.bootstrapped = true
    vi.spyOn(store, 'fetchAll').mockResolvedValue()

    const taskStore = useTaskStore()
    vi.spyOn(taskStore, 'fetchSchedules').mockResolvedValue()

    const { default: ChatLayout } = await import('../ChatLayout.vue')
    const wrapper = mount(ChatLayout, {
      global: {
        plugins: [router],
        stubs: {
          ChatPanel: ChatPanelStub,
          ProjectSidebar: EmptyStub,
          ProjectView: EmptyStub,
          SchedulePanel: EmptyStub,
          SettingsView: EmptyStub,
          FileViewerModal: EmptyStub,
          PinnedFilePanel: EmptyStub,
          PaneHeader: EmptyStub,
          HomeRecentChats: EmptyStub,
        },
      },
    })
    await flushPromises()
    return wrapper
  }

  it.each([['ArrowLeft', -1], ['ArrowRight', 1]] as const)(
    'Option+%s navigates chats from a focused composer and consumes the chord',
    async (key, direction) => {
      const wrapper = await mountOpenChat()
      const textarea = document.createElement('textarea')
      textarea.value = 'draft text'
      document.body.appendChild(textarea)
      try {
        textarea.focus()
        const event = new KeyboardEvent('keydown', { key, code: key, altKey: true, bubbles: true, cancelable: true })
        textarea.dispatchEvent(event)
        expect(selectAdjacentChat).toHaveBeenCalledWith(direction)
        expect(event.defaultPrevented).toBe(true)
        expect(textarea.value).toBe('draft text')
      } finally {
        textarea.remove()
        wrapper.unmount()
      }
    },
  )

  describe('default shortcuts in a text field on Apple', () => {
    const key = (init: KeyboardEventInit) => new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
    async function withComposer(run: (textarea: HTMLTextAreaElement) => void | Promise<void>) {
      Object.defineProperty(navigator, 'platform', { value: 'MacIntel', configurable: true })
      const wrapper = await mountOpenChat()
      const textarea = document.createElement('textarea')
      document.body.appendChild(textarea)
      textarea.focus()
      try { await run(textarea) } finally {
        applyKeyboardSettings({ keyboard_shortcuts: {} })
        textarea.remove()
        wrapper.unmount()
        vi.unstubAllGlobals()
        delete (navigator as unknown as Record<string, unknown>).platform
      }
    }

    it('leaves every Option chord to the field, also when held, and works outside it', () => withComposer(textarea => {
      for (const code of ['Backspace', 'ArrowLeft', 'ArrowRight', 'KeyN', 'KeyS', 'KeyM', 'KeyR', 'Equal', 'Minus']) {
        for (const repeat of [false, true]) {
          const event = key({ code, altKey: true, repeat })
          textarea.dispatchEvent(event)
          expect(event.defaultPrevented, code).toBe(false)
        }
      }
      expect(archiveActiveChat).not.toHaveBeenCalled()
      expect(selectAdjacentChat).not.toHaveBeenCalled()
      textarea.blur()
      window.dispatchEvent(key({ code: 'Backspace', altKey: true }))
      window.dispatchEvent(key({ code: 'ArrowLeft', altKey: true }))
      expect(archiveActiveChat).toHaveBeenCalledOnce()
      expect(selectAdjacentChat).toHaveBeenCalledWith(-1)
    }))

    it('fires a saved Option chord from the field', () => withComposer(textarea => {
      applyKeyboardSettings({ keyboard_shortcuts: { archiveChat: 'Alt+Backspace' } })
      const event = key({ code: 'Backspace', altKey: true })
      textarea.dispatchEvent(event)
      expect(archiveActiveChat).toHaveBeenCalledOnce()
      expect(event.defaultPrevented).toBe(true)
    }))

    it('uses Command+Shift+brackets in the Mac app and leaves text-editing Command chords alone', () => {
      vi.stubGlobal('__CIAOBOT_DESKTOP__', true)
      vi.stubGlobal('__CIAOBOT_DESKTOP_COMMAND_M__', true)
      return withComposer(textarea => {
        for (const code of ['Backspace', 'ArrowLeft', 'ArrowRight']) {
          const event = key({ code, metaKey: true })
          textarea.dispatchEvent(event)
          expect(event.defaultPrevented, code).toBe(false)
        }
        expect(archiveActiveChat).not.toHaveBeenCalled()
        expect(selectAdjacentChat).not.toHaveBeenCalled()
        textarea.dispatchEvent(key({ code: 'BracketLeft', metaKey: true, shiftKey: true }))
        textarea.dispatchEvent(key({ code: 'BracketRight', metaKey: true, shiftKey: true }))
        expect(selectAdjacentChat.mock.calls).toEqual([[-1], [1]])
        textarea.blur()
        window.dispatchEvent(key({ code: 'Backspace', metaKey: true }))
        expect(archiveActiveChat).toHaveBeenCalledOnce()
      })
    })
  })

  it('consumes Option+Right at the end of the chat rail', async () => {
    selectAdjacentChat.mockReturnValue(false)
    const wrapper = await mountOpenChat()
    try {
      const event = new KeyboardEvent('keydown', { key: 'ArrowRight', code: 'ArrowRight', altKey: true, bubbles: true, cancelable: true })
      window.dispatchEvent(event)
      expect(selectAdjacentChat).toHaveBeenCalledWith(1)
      expect(event.defaultPrevented).toBe(true)
    } finally {
      wrapper.unmount()
    }
  })

  it('honors custom and disabled chat bindings in an editor', async () => {
    const wrapper = await mountOpenChat()
    const input = document.createElement('textarea')
    document.body.appendChild(input)
    try {
      input.focus()
      applyKeyboardSettings({ keyboard_shortcuts: { previousChat: 'Alt+BracketLeft', nextChat: 'disabled' } })
      const previous = new KeyboardEvent('keydown', { key: '“', code: 'BracketLeft', altKey: true, bubbles: true, cancelable: true })
      input.dispatchEvent(previous)
      expect(selectAdjacentChat).toHaveBeenCalledOnce()
      expect(selectAdjacentChat).toHaveBeenCalledWith(-1)
      expect(previous.defaultPrevented).toBe(true)
      const disabled = new KeyboardEvent('keydown', { key: 'ArrowRight', code: 'ArrowRight', altKey: true, bubbles: true, cancelable: true })
      input.dispatchEvent(disabled)
      expect(selectAdjacentChat).toHaveBeenCalledOnce()
      expect(disabled.defaultPrevented).toBe(false)
    } finally {
      applyKeyboardSettings({ keyboard_shortcuts: {} })
      input.remove()
      wrapper.unmount()
    }
  })

  it('does not apply a non-Alt custom binding or bare workspace digit in an editor', async () => {
    const wrapper = await mountOpenChat()
    const input = document.createElement('textarea')
    document.body.appendChild(input)
    try {
      input.focus()
      applyKeyboardSettings({ keyboard_shortcuts: { nextChat: 'Mod+KeyK' } })
      const custom = new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', ctrlKey: true, bubbles: true, cancelable: true })
      const digit = new KeyboardEvent('keydown', { key: '2', code: 'Digit2', bubbles: true, cancelable: true })
      input.dispatchEvent(custom)
      input.dispatchEvent(digit)
      expect(selectAdjacentChat).not.toHaveBeenCalled()
      expect(custom.defaultPrevented).toBe(false)
      expect(digit.defaultPrevented).toBe(false)
    } finally {
      applyKeyboardSettings({ keyboard_shortcuts: {} })
      input.remove()
      wrapper.unmount()
    }
  })

  it('allows a custom Alt workspace binding in an editor but not bare or non-Alt bindings', async () => {
    const wrapper = await mountOpenChat()
    const store = useProjectStore()
    store.workspaces = [
      { name: 'personal', vault_root: '', default_provider: 'claude' },
      { name: 'work', vault_root: '', default_provider: 'claude' },
    ]
    const switchWorkspace = vi.spyOn(store, 'switchWorkspace').mockResolvedValue(true)
    const input = document.createElement('textarea')
    document.body.appendChild(input)
    try {
      input.focus()
      applyKeyboardSettings({ keyboard_shortcuts: { workspace2: 'Alt+KeyW' } })
      const custom = new KeyboardEvent('keydown', { key: '∑', code: 'KeyW', altKey: true, bubbles: true, cancelable: true })
      input.dispatchEvent(custom)
      expect(switchWorkspace).toHaveBeenCalledWith('work', { transition: true })
      expect(custom.defaultPrevented).toBe(true)
      switchWorkspace.mockClear()
      applyKeyboardSettings({ keyboard_shortcuts: { workspace2: 'Mod+KeyW' } })
      const nonAlt = new KeyboardEvent('keydown', { key: 'w', code: 'KeyW', ctrlKey: true, bubbles: true, cancelable: true })
      const digit = new KeyboardEvent('keydown', { key: '2', code: 'Digit2', bubbles: true, cancelable: true })
      input.dispatchEvent(nonAlt)
      input.dispatchEvent(digit)
      expect(switchWorkspace).not.toHaveBeenCalled()
      expect(nonAlt.defaultPrevented).toBe(false)
      expect(digit.defaultPrevented).toBe(false)
    } finally {
      applyKeyboardSettings({ keyboard_shortcuts: {} })
      input.remove()
      wrapper.unmount()
    }
  })

  it('does not offer a modified workspace digit to question or permission cards', async () => {
    const wrapper = await mountOpenChat()
    const store = useProjectStore()
    store.workspaces = [
      { name: 'personal', vault_root: '', default_provider: 'claude' },
      { name: 'work', vault_root: '', default_provider: 'claude' },
    ]
    const switchWorkspace = vi.spyOn(store, 'switchWorkspace').mockResolvedValue(true)
    handleQuestionShortcut.mockReturnValue(false)
    handlePermissionShortcut.mockReturnValue(true)
    try {
      applyKeyboardSettings({ keyboard_shortcuts: { workspace2: 'Alt+Digit2' } })
      const event = new KeyboardEvent('keydown', { key: '2', code: 'Digit2', altKey: true, bubbles: true, cancelable: true })
      window.dispatchEvent(event)
      expect(handleQuestionShortcut).not.toHaveBeenCalled()
      expect(handlePermissionShortcut).not.toHaveBeenCalled()
      expect(switchWorkspace).toHaveBeenCalledWith('work', { transition: true })
      expect(event.defaultPrevented).toBe(true)
    } finally { applyKeyboardSettings({ keyboard_shortcuts: {} }); wrapper.unmount() }
  })

  it('does not dispatch a workspace shortcut behind a dismissable layer', async () => {
    const wrapper = await mountOpenChat()
    const store = useProjectStore()
    store.workspaces = [
      { name: 'personal', vault_root: '', default_provider: 'claude' },
      { name: 'work', vault_root: '', default_provider: 'claude' },
    ]
    const switchWorkspace = vi.spyOn(store, 'switchWorkspace').mockResolvedValue(true)
    const layer = document.createElement('div')
    layer.setAttribute('data-dismissable-layer', '')
    document.body.appendChild(layer)
    try {
      const event = new KeyboardEvent('keydown', { key: '2', code: 'Digit2', bubbles: true, cancelable: true })
      layer.dispatchEvent(event)
      expect(switchWorkspace).not.toHaveBeenCalled()
      expect(handleQuestionShortcut).not.toHaveBeenCalled()
      expect(handlePermissionShortcut).not.toHaveBeenCalled()
      expect(event.defaultPrevented).toBe(false)
    } finally { layer.remove(); wrapper.unmount() }
  })

  it.each(['question', 'permission', 'choice'])('gives a bare digit to a pending %s card before switching workspaces', async (owner) => {
    const wrapper = await mountOpenChat()
    const store = useProjectStore()
    store.workspaces = [
      { name: 'personal', vault_root: '', default_provider: 'claude' },
      { name: 'work', vault_root: '', default_provider: 'claude' },
    ]
    const switchWorkspace = vi.spyOn(store, 'switchWorkspace').mockResolvedValue(true)
    if (owner === 'question') handleQuestionShortcut.mockReturnValue(true)
    if (owner === 'permission') handlePermissionShortcut.mockReturnValue(true)
    handleChoiceShortcut.mockReturnValue(true)
    try {
      const event = new KeyboardEvent('keydown', { key: '2', code: 'Digit2', bubbles: true, cancelable: true })
      window.dispatchEvent(event)
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '2', code: 'Digit2', repeat: true, bubbles: true }))
      expect(handleQuestionShortcut).toHaveBeenCalledOnce()
      expect(handlePermissionShortcut).toHaveBeenCalledTimes(owner === 'question' ? 0 : 1)
      expect(handleChoiceShortcut).toHaveBeenCalledTimes(owner === 'choice' ? 1 : 0)
      expect(switchWorkspace).not.toHaveBeenCalled()
      expect(event.defaultPrevented).toBe(true)
    } finally { wrapper.unmount() }
  })

  it('invokes a configured Option shortcut for a dead key in an editor', async () => {
    const wrapper = await mountOpenChat()
    const input = document.createElement('textarea')
    document.body.appendChild(input)
    try {
      input.focus()
      const event = new KeyboardEvent('keydown', { key: 'Dead', code: 'KeyN', altKey: true, bubbles: true, cancelable: true })
      input.dispatchEvent(event)
      expect(event.defaultPrevented).toBe(true)
      expect(pendingNewChat.value).not.toBeNull()
    } finally { pendingNewChat.value?.resolve(null); input.remove(); wrapper.unmount() }
  })

  it('leaves an unbound dead key to native text entry', async () => {
    const wrapper = await mountOpenChat()
    const input = document.createElement('textarea')
    document.body.appendChild(input)
    try {
      input.focus()
      const event = new KeyboardEvent('keydown', { key: 'Dead', code: 'KeyE', altKey: true, bubbles: true, cancelable: true })
      input.dispatchEvent(event)
      expect(event.defaultPrevented).toBe(false)
      expect(pendingNewChat.value).toBeNull()
    } finally { input.remove(); wrapper.unmount() }
  })

  it('invokes a custom Option workspace binding for a dead key in an editor', async () => {
    const wrapper = await mountOpenChat()
    const store = useProjectStore()
    store.workspaces = [
      { name: 'personal', vault_root: '', default_provider: 'claude' },
      { name: 'work', vault_root: '', default_provider: 'claude' },
    ]
    const switchWorkspace = vi.spyOn(store, 'switchWorkspace').mockResolvedValue(true)
    const input = document.createElement('textarea')
    document.body.appendChild(input)
    try {
      input.focus()
      applyKeyboardSettings({ keyboard_shortcuts: { workspace2: 'Alt+KeyE' } })
      const event = new KeyboardEvent('keydown', { key: 'Dead', code: 'KeyE', altKey: true, bubbles: true, cancelable: true })
      input.dispatchEvent(event)
      expect(event.defaultPrevented).toBe(true)
      expect(switchWorkspace).toHaveBeenCalledWith('work', { transition: true })
    } finally { applyKeyboardSettings({ keyboard_shortcuts: {} }); input.remove(); wrapper.unmount() }
  })

  it('leaves legacy IME keyCode 229 events alone in both shortcut handlers', async () => {
    const wrapper = await mountOpenChat()
    try {
      const store = useProjectStore()
      store.workspaces = [
        { name: 'personal', vault_root: '', default_provider: 'claude' },
        { name: 'work', vault_root: '', default_provider: 'claude' },
      ]
      const switchWorkspace = vi.spyOn(store, 'switchWorkspace').mockResolvedValue(true)
      const digit = new KeyboardEvent('keydown', { key: '2', code: 'Digit2', keyCode: 229, bubbles: true, cancelable: true })
      const model = new KeyboardEvent('keydown', { key: 'm', code: 'KeyM', keyCode: 229, altKey: true, bubbles: true, cancelable: true })
      window.dispatchEvent(digit)
      window.dispatchEvent(model)
      expect(digit.defaultPrevented).toBe(false)
      expect(model.defaultPrevented).toBe(false)
      expect(toggleModelPicker).not.toHaveBeenCalled()
      expect(switchWorkspace).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it('leaves IME, AltGr, and already-consumed chords to their owner', async () => {
    const wrapper = await mountOpenChat()
    const input = document.createElement('textarea')
    document.body.appendChild(input)
    try {
      input.focus()
      const composing = new KeyboardEvent('keydown', { key: 'ArrowRight', code: 'ArrowRight', altKey: true, isComposing: true, bubbles: true, cancelable: true })
      const altGr = new KeyboardEvent('keydown', { key: 'ArrowRight', code: 'ArrowRight', altKey: true, ctrlKey: true, bubbles: true, cancelable: true })
      vi.spyOn(altGr, 'getModifierState').mockImplementation(key => key === 'AltGraph')
      const claimed = new KeyboardEvent('keydown', { key: 'ArrowRight', code: 'ArrowRight', altKey: true, bubbles: true, cancelable: true })
      claimed.preventDefault()
      input.dispatchEvent(composing)
      input.dispatchEvent(altGr)
      input.dispatchEvent(claimed)
      expect(selectAdjacentChat).not.toHaveBeenCalled()
      expect(composing.defaultPrevented).toBe(false)
      expect(altGr.defaultPrevented).toBe(false)
    } finally {
      input.remove()
      wrapper.unmount()
    }
  })

  it('consumes repeats without stepping twice', async () => {
    const wrapper = await mountOpenChat()
    try {
      const repeat = new KeyboardEvent('keydown', { key: 'ArrowRight', code: 'ArrowRight', altKey: true, repeat: true, bubbles: true, cancelable: true })
      window.dispatchEvent(repeat)
      expect(selectAdjacentChat).not.toHaveBeenCalled()
      expect(repeat.defaultPrevented).toBe(true)
    } finally { wrapper.unmount() }
  })

  it('leaves Option+[ to a focused text field', async () => {
    const wrapper = await mountOpenChat()
    // Focus sits in a text field, as it would mid-compose.
    const textarea = document.createElement('textarea')
    document.body.appendChild(textarea)
    try {
      textarea.focus()
      const event = new KeyboardEvent('keydown', { key: '[', code: 'BracketLeft', altKey: true, bubbles: true, cancelable: true })
      textarea.dispatchEvent(event)

      expect(selectAdjacentChat).not.toHaveBeenCalled()
      expect(event.defaultPrevented).toBe(false)
    } finally {
      textarea.remove()
      wrapper.unmount()
    }
  })

  // No open chat: nothing to archive, so the chord keeps its default meaning
  // (e.g. the browser's history-back on Option+Backspace).
  it('leaves Option+Backspace alone when no chat is open', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1180 })

    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/', component: EmptyStub }],
    })
    await router.push('/')
    await router.isReady()

    const store = useProjectStore()
    store.bootstrapped = true
    vi.spyOn(store, 'fetchAll').mockResolvedValue()

    const taskStore = useTaskStore()
    vi.spyOn(taskStore, 'fetchSchedules').mockResolvedValue()

    const { default: ChatLayout } = await import('../ChatLayout.vue')
    const wrapper = mount(ChatLayout, {
      global: {
        plugins: [router],
        stubs: {
          ChatPanel: ChatPanelStub,
          ProjectSidebar: EmptyStub,
          ProjectView: EmptyStub,
          SchedulePanel: EmptyStub,
          SettingsView: EmptyStub,
          FileViewerModal: EmptyStub,
          PinnedFilePanel: EmptyStub,
          PaneHeader: EmptyStub,
          HomeRecentChats: EmptyStub,
        },
      },
    })
    await flushPromises()

    const event = new KeyboardEvent('keydown', { key: 'Backspace', code: 'Backspace', altKey: true, cancelable: true })
    window.dispatchEvent(event)

    expect(archiveActiveChat).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(false)
    wrapper.unmount()
  })

  it('leaves Option+R alone when no chat is open', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1180 })

    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/', component: EmptyStub }],
    })
    await router.push('/')
    await router.isReady()

    const store = useProjectStore()
    store.bootstrapped = true
    vi.spyOn(store, 'fetchAll').mockResolvedValue()

    const taskStore = useTaskStore()
    vi.spyOn(taskStore, 'fetchSchedules').mockResolvedValue()

    const { default: ChatLayout } = await import('../ChatLayout.vue')
    const wrapper = mount(ChatLayout, {
      global: {
        plugins: [router],
        stubs: {
          ChatPanel: ChatPanelStub,
          ProjectSidebar: EmptyStub,
          ProjectView: EmptyStub,
          SchedulePanel: EmptyStub,
          SettingsView: EmptyStub,
          FileViewerModal: EmptyStub,
          PinnedFilePanel: EmptyStub,
          PaneHeader: EmptyStub,
          HomeRecentChats: EmptyStub,
        },
      },
    })
    await flushPromises()

    const event = new KeyboardEvent('keydown', { key: 'r', code: 'KeyR', altKey: true, bubbles: true, cancelable: true })
    window.dispatchEvent(event)

    expect(openRecentChats).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(false)
    wrapper.unmount()
  })

  describe('Recently opened chord', () => {
    const chord = (init: KeyboardEventInit = {}) =>
      new KeyboardEvent('keydown', { key: 'r', code: 'KeyR', altKey: true, bubbles: true, cancelable: true, ...init })
    function recentsLayer(): HTMLElement {
      const layer = document.createElement('div')
      layer.setAttribute('data-dismissable-layer', '')
      layer.setAttribute('data-recent-chats', '')
      layer.appendChild(document.createElement('button'))
      document.body.appendChild(layer)
      return layer
    }

    it('Option+R opens recently opened chats from a focused composer and consumes the chord', async () => {
      const wrapper = await mountOpenChat()
      const textarea = document.createElement('textarea')
      textarea.value = 'draft text'
      document.body.appendChild(textarea)
      try {
        textarea.focus()
        const event = chord()
        textarea.dispatchEvent(event)
        expect(openRecentChats).toHaveBeenCalledTimes(1)
        expect(event.defaultPrevented).toBe(true)
      } finally {
        textarea.remove()
        wrapper.unmount()
      }
    })

    it('Option+R is not consumed when the title declines (rename mode)', async () => {
      openRecentChats.mockReturnValue(false)
      const wrapper = await mountOpenChat()
      try {
        const event = chord()
        window.dispatchEvent(event)
        expect(openRecentChats).toHaveBeenCalledTimes(1)
        expect(event.defaultPrevented).toBe(false)
      } finally {
        wrapper.unmount()
      }
    })

    it('Option+R steps through an open recently opened popover', async () => {
      const wrapper = await mountOpenChat()
      const layer = recentsLayer()
      try {
        const row = layer.querySelector('button')!
        row.focus()
        const event = chord()
        row.dispatchEvent(event)
        expect(openRecentChats).toHaveBeenCalledTimes(1)
        expect(event.defaultPrevented).toBe(true)
        const picker = new KeyboardEvent('keydown', { key: 'm', code: 'KeyM', altKey: true, bubbles: true, cancelable: true })
        row.dispatchEvent(picker)
        expect(toggleModelPicker).not.toHaveBeenCalled()
        expect(picker.defaultPrevented).toBe(false)
      } finally {
        layer.remove()
        wrapper.unmount()
      }
    })

    it('another open layer still blocks Option+R', async () => {
      const wrapper = await mountOpenChat()
      const other = document.createElement('div')
      other.setAttribute('data-dismissable-layer', '')
      document.body.appendChild(other)
      let recents: HTMLElement | null = null
      try {
        const event = chord()
        other.dispatchEvent(event)
        expect(openRecentChats).not.toHaveBeenCalled()
        expect(event.defaultPrevented).toBe(false)
        recents = recentsLayer()
        const again = chord()
        window.dispatchEvent(again)
        expect(openRecentChats).not.toHaveBeenCalled()
        expect(again.defaultPrevented).toBe(false)
      } finally {
        other.remove()
        recents?.remove()
        wrapper.unmount()
      }
    })

    it('a held Option+R is ignored, and swallowed only while the popover is open', async () => {
      const wrapper = await mountOpenChat()
      let layer: HTMLElement | null = null
      try {
        const held = chord({ repeat: true })
        window.dispatchEvent(held)
        expect(openRecentChats).not.toHaveBeenCalled()
        expect(held.defaultPrevented).toBe(false)
        layer = recentsLayer()
        const heldOpen = chord({ repeat: true })
        window.dispatchEvent(heldOpen)
        expect(openRecentChats).not.toHaveBeenCalled()
        expect(heldOpen.defaultPrevented).toBe(true)
      } finally {
        layer?.remove()
        wrapper.unmount()
      }
    })

    it('Option+R during IME composition is left alone', async () => {
      const wrapper = await mountOpenChat()
      const textarea = document.createElement('textarea')
      document.body.appendChild(textarea)
      try {
        textarea.focus()
        const event = chord({ isComposing: true })
        textarea.dispatchEvent(event)
        expect(openRecentChats).not.toHaveBeenCalled()
        expect(event.defaultPrevented).toBe(false)
      } finally {
        textarea.remove()
        wrapper.unmount()
      }
    })

    it('the Mac app opens recently opened chats with Command+R only', async () => {
      vi.stubGlobal('__CIAOBOT_DESKTOP__', true)
      vi.stubGlobal('__CIAOBOT_DESKTOP_COMMAND_M__', true)
      let wrapper: Awaited<ReturnType<typeof mountOpenChat>> | null = null
      try {
        wrapper = await mountOpenChat()
        const command = new KeyboardEvent('keydown', { key: 'r', code: 'KeyR', metaKey: true, bubbles: true, cancelable: true })
        window.dispatchEvent(command)
        expect(openRecentChats).toHaveBeenCalledTimes(1)
        expect(command.defaultPrevented).toBe(true)
        const control = new KeyboardEvent('keydown', { code: 'KeyR', ctrlKey: true, bubbles: true, cancelable: true })
        window.dispatchEvent(control)
        expect(openRecentChats).toHaveBeenCalledTimes(1)
        expect(control.defaultPrevented).toBe(false)
      } finally {
        wrapper?.unmount()
        vi.unstubAllGlobals()
      }
    })

    it('the browser leaves Command+R and Ctrl+R to reload', async () => {
      const wrapper = await mountOpenChat()
      try {
        for (const init of [{ metaKey: true }, { ctrlKey: true }]) {
          const event = new KeyboardEvent('keydown', { key: 'r', code: 'KeyR', bubbles: true, cancelable: true, ...init })
          window.dispatchEvent(event)
          expect(event.defaultPrevented).toBe(false)
        }
        expect(openRecentChats).not.toHaveBeenCalled()
      } finally {
        wrapper.unmount()
      }
    })
  })

  // Cmd/Ctrl+Enter has to reach the composer from outside it. Attaching an
  // image or a comment leaves focus on the control that closed, so without
  // this a message carrying only attachments could not be sent by keyboard.
  it('sends the composer draft on Cmd+Enter from outside the composer', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1180 })

    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/', component: EmptyStub }, { path: '/chat/:chatId?', component: EmptyStub }],
    })
    await router.push('/chat/chat-1')
    await router.isReady()

    const store = useProjectStore()
    store.projects = [{
      project_id: 'project-1',
      name: 'General',
      workspace: 'personal',
    }] as unknown as typeof store.projects
    store.chats = [{
      chat_id: 'chat-1',
      project_id: 'project-1',
      title: 'Test chat',
    }] as unknown as typeof store.chats
    store.activeChatId = 'chat-1'
    store.bootstrapped = true
    vi.spyOn(store, 'fetchAll').mockResolvedValue()

    const taskStore = useTaskStore()
    vi.spyOn(taskStore, 'fetchSchedules').mockResolvedValue()

    const { default: ChatLayout } = await import('../ChatLayout.vue')
    const wrapper = mount(ChatLayout, {
      global: {
        plugins: [router],
        stubs: {
          ChatPanel: ChatPanelStub,
          ProjectSidebar: EmptyStub,
          ProjectView: EmptyStub,
          SchedulePanel: EmptyStub,
          SettingsView: EmptyStub,
          FileViewerModal: EmptyStub,
          PinnedFilePanel: EmptyStub,
          PaneHeader: EmptyStub,
          HomeRecentChats: EmptyStub,
        },
      },
    })
    await flushPromises()

    const event = new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, cancelable: true })
    window.dispatchEvent(event)

    expect(handleSendShortcut).toHaveBeenCalledOnce()
    expect(event.defaultPrevented).toBe(true)
    wrapper.unmount()
  })

  // Nothing to send: the panel declines, and the key is left alone so it keeps
  // whatever meaning the focused control gives it.
  it('leaves Cmd+Enter alone when the composer declines it', async () => {
    handleSendShortcut.mockReturnValue(false)
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1180 })

    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/', component: EmptyStub }, { path: '/chat/:chatId?', component: EmptyStub }],
    })
    await router.push('/chat/chat-1')
    await router.isReady()

    const store = useProjectStore()
    store.projects = [{
      project_id: 'project-1',
      name: 'General',
      workspace: 'personal',
    }] as unknown as typeof store.projects
    store.chats = [{
      chat_id: 'chat-1',
      project_id: 'project-1',
      title: 'Test chat',
    }] as unknown as typeof store.chats
    store.activeChatId = 'chat-1'
    store.bootstrapped = true
    vi.spyOn(store, 'fetchAll').mockResolvedValue()

    const taskStore = useTaskStore()
    vi.spyOn(taskStore, 'fetchSchedules').mockResolvedValue()

    const { default: ChatLayout } = await import('../ChatLayout.vue')
    const wrapper = mount(ChatLayout, {
      global: {
        plugins: [router],
        stubs: {
          ChatPanel: ChatPanelStub,
          ProjectSidebar: EmptyStub,
          ProjectView: EmptyStub,
          SchedulePanel: EmptyStub,
          SettingsView: EmptyStub,
          FileViewerModal: EmptyStub,
          PinnedFilePanel: EmptyStub,
          PaneHeader: EmptyStub,
          HomeRecentChats: EmptyStub,
        },
      },
    })
    await flushPromises()

    const event = new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, cancelable: true })
    window.dispatchEvent(event)

    expect(handleSendShortcut).toHaveBeenCalledOnce()
    expect(event.defaultPrevented).toBe(false)
    wrapper.unmount()
  })

  // The composer and the comment popovers bind Cmd+Enter themselves, so the
  // layout must never claim it from a text field: sending from the popover
  // would fire alongside the popover's own save.
  it('leaves Cmd+Enter to the focused text field', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1180 })

    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/', component: EmptyStub }, { path: '/chat/:chatId?', component: EmptyStub }],
    })
    await router.push('/chat/chat-1')
    await router.isReady()

    const store = useProjectStore()
    store.projects = [{
      project_id: 'project-1',
      name: 'General',
      workspace: 'personal',
    }] as unknown as typeof store.projects
    store.chats = [{
      chat_id: 'chat-1',
      project_id: 'project-1',
      title: 'Test chat',
    }] as unknown as typeof store.chats
    store.activeChatId = 'chat-1'
    store.bootstrapped = true
    vi.spyOn(store, 'fetchAll').mockResolvedValue()

    const taskStore = useTaskStore()
    vi.spyOn(taskStore, 'fetchSchedules').mockResolvedValue()

    const { default: ChatLayout } = await import('../ChatLayout.vue')
    const wrapper = mount(ChatLayout, {
      global: {
        plugins: [router],
        stubs: {
          ChatPanel: ChatPanelStub,
          ProjectSidebar: EmptyStub,
          ProjectView: EmptyStub,
          SchedulePanel: EmptyStub,
          SettingsView: EmptyStub,
          FileViewerModal: EmptyStub,
          PinnedFilePanel: EmptyStub,
          PaneHeader: EmptyStub,
          HomeRecentChats: EmptyStub,
        },
      },
    })
    await flushPromises()

    const textarea = document.createElement('textarea')
    document.body.appendChild(textarea)
    textarea.focus()
    textarea.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Enter',
      metaKey: true,
      bubbles: true,
      cancelable: true,
    }))
    await nextTick()

    expect(handleSendShortcut).not.toHaveBeenCalled()
    textarea.remove()
    wrapper.unmount()
  })

  // PinnedFilePanel renders its own comment popover outside ChatPanel, and that
  // popover's Save/Cancel buttons are not text fields -- isTypingTarget alone
  // would miss focus sitting on one of them. Without this, Cmd+Enter there
  // would send the unrelated chat draft and swallow the button's own Enter
  // activation instead of saving the file comment.
  it('defers to an open comment popover in the pinned file panel', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1180 })

    // Started on the chat's own route, not on Home: the pinned pane is scoped
    // to the route on screen, so since #1116 a Home mount no longer renders a
    // retained chat's pinned file and there would be no panel here to defer to.
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', component: EmptyStub },
        { path: '/chat/:chatId?', component: EmptyStub },
      ],
    })
    await router.push('/chat/chat-1')
    await router.isReady()

    const store = useProjectStore()
    store.projects = [{
      project_id: 'project-1',
      name: 'General',
      workspace: 'personal',
    }] as unknown as typeof store.projects
    store.chats = [{
      chat_id: 'chat-1',
      project_id: 'project-1',
      title: 'Test chat',
    }] as unknown as typeof store.chats
    store.activeChatId = 'chat-1'
    store.bootstrapped = true
    store.applyChatPinState('chat-1', { path: 'src/pinned-file.ts', dismissed_paths: [], revision: 1 }, { source: 'test' })
    vi.spyOn(store, 'fetchAll').mockResolvedValue()

    const taskStore = useTaskStore()
    vi.spyOn(taskStore, 'fetchSchedules').mockResolvedValue()

    const BusyPinnedFilePanelStub = defineComponent({
      name: 'PinnedFilePanel',
      setup(_, { expose }) {
        expose({ isBusyAuthoring: true })
        return () => h('div')
      },
    })

    const { default: ChatLayout } = await import('../ChatLayout.vue')
    const wrapper = mount(ChatLayout, {
      global: {
        plugins: [router],
        stubs: {
          ChatPanel: ChatPanelStub,
          ProjectSidebar: EmptyStub,
          ProjectView: EmptyStub,
          SchedulePanel: EmptyStub,
          SettingsView: EmptyStub,
          FileViewerModal: EmptyStub,
          PinnedFilePanel: BusyPinnedFilePanelStub,
          PaneHeader: EmptyStub,
          HomeRecentChats: EmptyStub,
        },
      },
    })
    await flushPromises()

    const event = new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, cancelable: true })
    window.dispatchEvent(event)

    expect(handleSendShortcut).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(false)
    wrapper.unmount()
  })

  it('leaves the sidebar alone when the shortcut fires inside a text field', async () => {
    // Option+S is how you type ß, so stealing it mid-composition would break
    // text entry for the sake of a view toggle.
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1180 })

    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/', component: EmptyStub }],
    })
    await router.push('/')
    await router.isReady()

    const store = useProjectStore()
    store.bootstrapped = true
    vi.spyOn(store, 'fetchAll').mockResolvedValue()

    const taskStore = useTaskStore()
    vi.spyOn(taskStore, 'fetchSchedules').mockResolvedValue()

    const { default: ChatLayout } = await import('../ChatLayout.vue')
    const wrapper = mount(ChatLayout, {
      global: {
        plugins: [router],
        stubs: {
          ChatPanel: ChatPanelStub,
          ProjectSidebar: EmptyStub,
          ProjectView: EmptyStub,
          SchedulePanel: EmptyStub,
          SettingsView: EmptyStub,
          FileViewerModal: EmptyStub,
          PinnedFilePanel: EmptyStub,
          PaneHeader: EmptyStub,
          HomeRecentChats: EmptyStub,
        },
      },
    })
    await flushPromises()

    const input = document.createElement('input')
    document.body.appendChild(input)
    input.focus()

    const event = new KeyboardEvent('keydown', { key: 's', altKey: true, cancelable: true })
    input.dispatchEvent(event)
    await nextTick()

    expect(wrapper.find('.chat-layout').classes()).toContain('sidebar-open')
    expect(event.defaultPrevented).toBe(false)

    input.remove()
    wrapper.unmount()
  })

  it('increments --font-scale by the shared step on Option+=', async () => {
    // Option+= is the chord a browser can still claim: Cmd+Shift+= *is*
    // Cmd++ on a US layout, which the browser zooms with above the page, so it
    // ignores preventDefault. The step, bounds, and persistence key must match
    // Settings → General → Appearance so the two surfaces stay in sync. Asserts both: the
    // CSS variable is bumped and the value is persisted to localStorage.
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1180 })
    // Seed through the composable, not localStorage: the scale ref is
    // module-scoped and shared, so writing storage after import would not
    // move it. Driving the real API is also what the app does.
    useFontScale().set(1.2)

    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/', component: EmptyStub }, { path: '/chat/:chatId?', component: EmptyStub }],
    })
    await router.push('/chat/chat-1')
    await router.isReady()

    const store = useProjectStore()
    store.projects = [{ project_id: 'project-1', name: 'General', workspace: 'personal' }] as unknown as typeof store.projects
    store.chats = [{ chat_id: 'chat-1', project_id: 'project-1', title: 'Test chat' }] as unknown as typeof store.chats
    store.activeChatId = 'chat-1'
    store.bootstrapped = true
    vi.spyOn(store, 'fetchAll').mockResolvedValue()
    const taskStore = useTaskStore()
    vi.spyOn(taskStore, 'fetchSchedules').mockResolvedValue()

    const { default: ChatLayout } = await import('../ChatLayout.vue')
    const wrapper = mount(ChatLayout, {
      global: {
        plugins: [router],
        stubs: {
          ChatPanel: ChatPanelStub, ProjectSidebar: EmptyStub, ProjectView: EmptyStub,
          SchedulePanel: EmptyStub, SettingsView: EmptyStub, FileViewerModal: EmptyStub,
          PinnedFilePanel: EmptyStub, PaneHeader: EmptyStub, HomeRecentChats: EmptyStub,
        },
      },
    })
    await flushPromises()

    const event = new KeyboardEvent('keydown', { key: '=', code: 'Equal', altKey: true, cancelable: true })
    window.dispatchEvent(event)

    // The composable writes the live value to both the CSS variable and
    // localStorage on every adjust; both must agree.
    const cssValue = parseFloat(document.documentElement.style.getPropertyValue('--font-scale'))
    expect(cssValue).toBe(1.25)
    expect(localStorage.getItem('ciao-font-scale')).toBe('1.25')
    expect(event.defaultPrevented).toBe(true)
    wrapper.unmount()
  })

  it('decrements --font-scale on Option+- (matches the shared step)', async () => {
    // Mirror of the increment case above, exercising the minus path with a
    // pre-seeded value so the assertion is deterministic regardless of
    // any cross-test CSS-variable carryover.
    useFontScale().set(1.2)

    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/', component: EmptyStub }, { path: '/chat/:chatId?', component: EmptyStub }],
    })
    await router.push('/chat/chat-1')
    await router.isReady()

    const store = useProjectStore()
    store.projects = [{ project_id: 'project-1', name: 'General', workspace: 'personal' }] as unknown as typeof store.projects
    store.chats = [{ chat_id: 'chat-1', project_id: 'project-1', title: 'Test chat' }] as unknown as typeof store.chats
    store.activeChatId = 'chat-1'
    store.bootstrapped = true
    vi.spyOn(store, 'fetchAll').mockResolvedValue()
    const taskStore = useTaskStore()
    vi.spyOn(taskStore, 'fetchSchedules').mockResolvedValue()

    const { default: ChatLayout } = await import('../ChatLayout.vue')
    const wrapper = mount(ChatLayout, {
      global: {
        plugins: [router],
        stubs: {
          ChatPanel: ChatPanelStub, ProjectSidebar: EmptyStub, ProjectView: EmptyStub,
          SchedulePanel: EmptyStub, SettingsView: EmptyStub, FileViewerModal: EmptyStub,
          PinnedFilePanel: EmptyStub, PaneHeader: EmptyStub, HomeRecentChats: EmptyStub,
        },
      },
    })
    await flushPromises()

    const event = new KeyboardEvent('keydown', { key: '-', code: 'Minus', altKey: true, cancelable: true })
    window.dispatchEvent(event)

    const cssValue = parseFloat(document.documentElement.style.getPropertyValue('--font-scale'))
    expect(cssValue).toBe(1.15)
    expect(localStorage.getItem('ciao-font-scale')).toBe('1.15')
    expect(event.defaultPrevented).toBe(true)
    wrapper.unmount()
  })

  it('clamps Option+- at the lower font-scale bound', async () => {
    // Start at exactly the floor (0.8) and confirm the shortcut does not
    // underflow past the bound. Without clamp, --font-scale would become
    // 0.75 and persist, breaking the "reset back to default" workflow
    // because the slider/buttons would have nowhere to go down.
    useFontScale().set(0.8)

    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/', component: EmptyStub }, { path: '/chat/:chatId?', component: EmptyStub }],
    })
    await router.push('/chat/chat-1')
    await router.isReady()

    const store = useProjectStore()
    store.projects = [{ project_id: 'project-1', name: 'General', workspace: 'personal' }] as unknown as typeof store.projects
    store.chats = [{ chat_id: 'chat-1', project_id: 'project-1', title: 'Test chat' }] as unknown as typeof store.chats
    store.activeChatId = 'chat-1'
    store.bootstrapped = true
    vi.spyOn(store, 'fetchAll').mockResolvedValue()
    const taskStore = useTaskStore()
    vi.spyOn(taskStore, 'fetchSchedules').mockResolvedValue()

    const { default: ChatLayout } = await import('../ChatLayout.vue')
    const wrapper = mount(ChatLayout, {
      global: {
        plugins: [router],
        stubs: {
          ChatPanel: ChatPanelStub, ProjectSidebar: EmptyStub, ProjectView: EmptyStub,
          SchedulePanel: EmptyStub, SettingsView: EmptyStub, FileViewerModal: EmptyStub,
          PinnedFilePanel: EmptyStub, PaneHeader: EmptyStub, HomeRecentChats: EmptyStub,
        },
      },
    })
    await flushPromises()

    const event = new KeyboardEvent('keydown', { key: '-', code: 'Minus', altKey: true, cancelable: true })
    window.dispatchEvent(event)

    // Both writes must land at the floor. We do not read the CSS variable
    // before dispatch because jsdom carries it across tests; the localStorage
    // seed is the authoritative pre-state for this test.
    const afterValue = parseFloat(document.documentElement.style.getPropertyValue('--font-scale'))
    expect(afterValue).toBe(0.8)
    expect(localStorage.getItem('ciao-font-scale')).toBe('0.8')
    expect(event.defaultPrevented).toBe(true)
    wrapper.unmount()
  })

})

// #1116: reaching Home must show Home - no conversation, no pinned file -
// whatever was selected before. Secondary pages keep the selection underneath
// them; only the bare Home route clears it, and clearing is a view change, not
// a deletion.
describe('ChatLayout Home navigation clears the selected chat', () => {
  class MemoryStorage {
    private values = new Map<string, string>()
    getItem(key: string): string | null { return this.values.get(key) ?? null }
    setItem(key: string, value: string): void { this.values.set(key, value) }
    removeItem(key: string): void { this.values.delete(key) }
    clear(): void { this.values.clear() }
  }

  beforeEach(() => {
    setActivePinia(createPinia())
    localStorage.clear()
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1180 })
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: new MemoryStorage() })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  const secondaryRoutes = [
    ['Settings', '/settings'],
    ['Automations', '/schedules'],
    ['Tasks', '/tasks'],
    ['Memory', '/memory'],
    ['Project', '/project/project-1'],
  ] as const

  // Mounts with a chat selected and a file pinned to it, on `startPath`.
  async function mountWithSelection(startPath = '/chat/chat-1') {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', component: EmptyStub },
        { path: '/chat/:chatId?', component: EmptyStub },
        { path: '/project/:projectId', component: EmptyStub },
        { path: '/settings', component: EmptyStub },
        { path: '/schedules', component: EmptyStub },
        { path: '/schedules/:scheduleId', component: EmptyStub },
        { path: '/tasks', component: EmptyStub },
        { path: '/memory', component: EmptyStub },
      ],
    })
    await router.push(startPath)
    await router.isReady()

    const store = useProjectStore()
    store.projects = [{
      project_id: 'project-1',
      name: 'General',
      workspace: 'personal',
    }] as unknown as typeof store.projects
    store.chats = [
      { chat_id: 'chat-1', project_id: 'project-1', title: 'Chat one' },
      { chat_id: 'chat-2', project_id: 'project-1', title: 'Chat two' },
    ] as unknown as typeof store.chats
    store.activeChatId = 'chat-1'
    store.bootstrapped = true
    store.applyChatPinState('chat-1', { path: 'src/pinned-file.ts', dismissed_paths: [], revision: 1 }, { source: 'test' })
    vi.spyOn(store, 'fetchAll').mockResolvedValue()

    const taskStore = useTaskStore()
    vi.spyOn(taskStore, 'fetchSchedules').mockResolvedValue()

    const { default: ChatLayout } = await import('../ChatLayout.vue')
    const wrapper = mount(ChatLayout, {
      global: {
        plugins: [router],
        stubs: {
          ChatPanel: ChatPanelStub,
          ProjectSidebar: EmptyStub,
          ProjectView: EmptyStub,
          SchedulePanel: EmptyStub,
          SettingsView: EmptyStub,
          FileViewerModal: EmptyStub,
          PinnedFilePanel: EmptyStub,
          PaneHeader: EmptyStub,
          HomeRecentChats: EmptyStub,
        },
      },
    })
    await flushPromises()
    return { wrapper, router, store }
  }

  it('shows the chat and its pinned file before navigating away', async () => {
    const { wrapper, store } = await mountWithSelection()
    // Fixture check: the split layout is genuinely on screen here, so the
    // assertions after navigating Home mean something.
    expect(store.activeChatId).toBe('chat-1')
    expect(wrapper.find('[data-testid="close-chat"]').exists()).toBe(true)
    expect(wrapper.find('.chat-split').exists()).toBe(true)
    wrapper.unmount()
  })

  it.each([390, 1180])('keeps a newly opened pane visible through an older refresh at %i px', async width => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width })
    const { wrapper, router, store } = await mountWithSelection()
    try {
      const before = [...store.chats]
      let finish!: () => void
      const response = new Promise<typeof before>(resolve => { finish = () => resolve(before) })
      vi.spyOn(api, 'get').mockReturnValueOnce(response)
      const refresh = store.syncLatest()
      vi.spyOn(api, 'post').mockResolvedValueOnce({ ...before[0], chat_id: 'fresh' })
      const chat = await store.createChat('project-1', 'New Chat', undefined, undefined, { deferOpen: true })
      store.activeChatId = chat.chat_id
      await router.push(`/chat/${chat.chat_id}`)
      await flushPromises()
      expect(wrapper.find('[data-testid="close-chat"]').exists()).toBe(true)
      finish()
      await refresh
      await nextTick()
      expect(wrapper.find('.empty-shell').exists()).toBe(false)
      expect(wrapper.find('[data-testid="close-chat"]').exists()).toBe(true)
    } finally {
      wrapper.unmount()
    }
  })

  it('a reload of Home does not reopen the chat restored from storage', async () => {
    // The store restores `ciao-active-chat` when it is created, before the
    // layout mounts, so a reload of `/` mounts with that chat selected.
    const { wrapper, store } = await mountWithSelection('/')
    expect(wrapper.find('.empty-shell').exists()).toBe(true)
    expect(wrapper.find('[data-testid="close-chat"]').exists()).toBe(false)
    expect(store.activeChatId).toBeNull()
    wrapper.unmount()
  })

  it.each(secondaryRoutes)('Home clears a retained chat after %s', async (_label, secondary) => {
    const { wrapper, router, store } = await mountWithSelection()
    await router.push(secondary)
    await flushPromises()
    // The secondary page keeps the selection underneath it - that is what makes
    // the Home navigation below meaningful.
    expect(store.activeChatId).toBe('chat-1')

    await router.push('/')
    await flushPromises()

    // Home content, and nothing else: no chat pane, no pinned file pane.
    expect(wrapper.find('.empty-shell').exists()).toBe(true)
    expect(wrapper.find('[data-testid="close-chat"]').exists()).toBe(false)
    expect(wrapper.find('.chat-split').exists()).toBe(false)
    expect(store.activeChatId).toBeNull()
    // Cleared, not closed: both conversations remain available in the list.
    expect(store.chats.map(c => c.chat_id)).toEqual(['chat-1', 'chat-2'])
    wrapper.unmount()
  })

  it('direct chat to Home and bare chat route clear the view', async () => {
    const fromChat = await mountWithSelection()
    await fromChat.router.push('/chat')
    await flushPromises()
    // A bare `/chat` is the sidebar's chats nav tab: Home, not an open chat.
    expect(fromChat.store.activeChatId).toBeNull()
    expect(fromChat.wrapper.find('[data-testid="close-chat"]').exists()).toBe(false)
    expect(fromChat.wrapper.find('.chat-split').exists()).toBe(false)
    fromChat.wrapper.unmount()

    const fromHome = await mountWithSelection('/')
    // Re-select, so this leg starts from a real chat route.
    await fromHome.router.push('/chat/chat-1')
    await flushPromises()
    expect(fromHome.store.activeChatId).toBe('chat-1')

    await fromHome.router.push('/chat')
    await flushPromises()
    expect(fromHome.store.activeChatId).toBeNull()
    fromHome.wrapper.unmount()
  })

  // Pull to close: the chat title dragged down far enough (or flicked) closes the
  // chat once the pane has dropped away; a short pull springs back.
  it('closes the chat after a long pull on the title, and springs back from a short one', async () => {
    const { wrapper, store } = await mountWithSelection()
    const closeChat = vi.spyOn(store, 'closeChat').mockResolvedValue()
    const panel = wrapper.findComponent({ name: 'ChatPanel' })

    panel.vm.$emit('pull', 60)
    await nextTick()
    expect(wrapper.find('.chat-pull-home').exists()).toBe(true)
    expect((panel.element as HTMLElement).style.transform).toContain('translateY(60px)')
    panel.vm.$emit('pull-end', 60, 0.1)
    await new Promise(r => setTimeout(r, 320))
    await nextTick()
    expect(closeChat).not.toHaveBeenCalled()
    expect(wrapper.find('.chat-pull-home').exists()).toBe(false)

    panel.vm.$emit('pull', 150)
    panel.vm.$emit('pull-end', 150, 0.2)
    expect(closeChat).not.toHaveBeenCalled()
    await new Promise(r => setTimeout(r, 320))
    expect(closeChat).toHaveBeenCalledTimes(1)
    wrapper.unmount()
  })

  // One pull serves chats and automations; the destination is the view the pull
  // started in, and a route switch while the pane drops away cancels it.
  it('a chat pull cancelled by a switch to an automation neither closes the chat nor leaves the automation', async () => {
    const { wrapper, store, router } = await mountWithSelection()
    const closeChat = vi.spyOn(store, 'closeChat').mockResolvedValue()
    const panel = wrapper.findComponent({ name: 'ChatPanel' })
    panel.vm.$emit('pull', 150)
    panel.vm.$emit('pull-end', 150, 0.2)
    await router.push('/schedules/s1')
    await new Promise(r => setTimeout(r, 320))
    await flushPromises()
    expect(closeChat).not.toHaveBeenCalled()
    expect(router.currentRoute.value.fullPath).toBe('/schedules/s1')
    expect(wrapper.find('.chat-pull-home').exists()).toBe(false)
    wrapper.unmount()
  })

  it('an automation pull closes to the automation list, and one cancelled by a switch to a chat does nothing', async () => {
    const { wrapper, store, router } = await mountWithSelection('/schedules/s1')
    const closeChat = vi.spyOn(store, 'closeChat').mockResolvedValue()
    const schedulePanel = () => wrapper.findAllComponents(EmptyStub).find(c => 'showNew' in c.vm.$attrs || 'show-new' in c.vm.$attrs)!

    schedulePanel().vm.$emit('pull', 150)
    await nextTick()
    expect(wrapper.find('.chat-pull-home').text()).toContain('Release for Automations')
    schedulePanel().vm.$emit('pull-end', 150, 0.2)
    await new Promise(r => setTimeout(r, 320))
    await flushPromises()
    expect(router.currentRoute.value.fullPath).toBe('/schedules')
    expect(closeChat).not.toHaveBeenCalled()

    await router.push('/schedules/s1')
    await flushPromises()
    schedulePanel().vm.$emit('pull', 150)
    schedulePanel().vm.$emit('pull-end', 150, 0.2)
    await router.push('/chat/chat-1')
    await new Promise(r => setTimeout(r, 320))
    await flushPromises()
    expect(router.currentRoute.value.fullPath).toBe('/chat/chat-1')
    expect(closeChat).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('treats a short downward flick as a close', async () => {
    const { wrapper, store } = await mountWithSelection()
    const closeChat = vi.spyOn(store, 'closeChat').mockResolvedValue()
    wrapper.findComponent({ name: 'ChatPanel' }).vm.$emit('pull-end', 50, 1.2)
    await new Promise(r => setTimeout(r, 320))
    expect(closeChat).toHaveBeenCalledTimes(1)
    wrapper.unmount()
  })

  it('does not close a newly selected chat when a shortcut completes during the pull-away animation', async () => {
    const { wrapper, store } = await mountWithSelection()
    const closeChat = vi.spyOn(store, 'closeChat').mockResolvedValue()
    vi.useFakeTimers()
    selectAdjacentChat.mockImplementation(() => {
      setTimeout(() => { store.activeChatId = 'chat-2' }, 220)
      return true
    })
    try {
      const panel = wrapper.findComponent({ name: 'ChatPanel' })
      panel.vm.$emit('pull', 150)
      panel.vm.$emit('pull-end', 150, 0.2)
      const shortcut = new KeyboardEvent('keydown', { key: 'ArrowRight', code: 'ArrowRight', altKey: true, bubbles: true, cancelable: true })
      window.dispatchEvent(shortcut)
      expect(shortcut.defaultPrevented).toBe(true)
      expect(selectAdjacentChat).toHaveBeenCalledWith(1)
      await vi.advanceTimersByTimeAsync(220)
      expect(store.activeChatId).toBe('chat-2')
      await vi.advanceTimersByTimeAsync(60)
      expect(closeChat).not.toHaveBeenCalled()
      expect(store.activeChatId).toBe('chat-2')
    } finally {
      wrapper.unmount()
      vi.useRealTimers()
      selectAdjacentChat.mockReset().mockReturnValue(true)
    }
  })

  it('cancels a pending pull-close as soon as a late rail shortcut starts', async () => {
    const { wrapper, store } = await mountWithSelection()
    const closeChat = vi.spyOn(store, 'closeChat').mockResolvedValue()
    vi.useFakeTimers()
    selectAdjacentChat.mockImplementation(() => {
      setTimeout(() => { store.activeChatId = 'chat-2' }, 220)
      return true
    })
    try {
      const panel = wrapper.findComponent({ name: 'ChatPanel' })
      panel.vm.$emit('pull', 150)
      panel.vm.$emit('pull-end', 150, 0.2)
      await vi.advanceTimersByTimeAsync(100)
      const shortcut = new KeyboardEvent('keydown', { key: 'ArrowRight', code: 'ArrowRight', altKey: true, bubbles: true, cancelable: true })
      window.dispatchEvent(shortcut)
      expect(shortcut.defaultPrevented).toBe(true)
      expect(selectAdjacentChat).toHaveBeenCalledWith(1)
      await vi.advanceTimersByTimeAsync(180)
      expect(closeChat).not.toHaveBeenCalled()
      expect(store.activeChatId).toBe('chat-1')
      await vi.advanceTimersByTimeAsync(40)
      expect(store.activeChatId).toBe('chat-2')
      expect(closeChat).not.toHaveBeenCalled()
    } finally {
      wrapper.unmount()
      vi.useRealTimers()
      selectAdjacentChat.mockReset().mockReturnValue(true)
    }
  })

  it('keeps the pending pull-close when the rail declines a boundary shortcut', async () => {
    const { wrapper, store } = await mountWithSelection()
    const closeChat = vi.spyOn(store, 'closeChat').mockResolvedValue()
    vi.useFakeTimers()
    selectAdjacentChat.mockReturnValue(false)
    try {
      const panel = wrapper.findComponent({ name: 'ChatPanel' })
      panel.vm.$emit('pull', 150)
      panel.vm.$emit('pull-end', 150, 0.2)
      await vi.advanceTimersByTimeAsync(100)
      const shortcut = new KeyboardEvent('keydown', { key: 'ArrowLeft', code: 'ArrowLeft', altKey: true, bubbles: true, cancelable: true })
      window.dispatchEvent(shortcut)
      expect(shortcut.defaultPrevented).toBe(true)
      await vi.advanceTimersByTimeAsync(180)
      expect(closeChat).toHaveBeenCalledOnce()
    } finally {
      wrapper.unmount()
      vi.useRealTimers()
      selectAdjacentChat.mockReset().mockReturnValue(true)
    }
  })

  it('cancels an earlier close timer when a new pull starts', async () => {
    const { wrapper, store } = await mountWithSelection()
    const closeChat = vi.spyOn(store, 'closeChat').mockResolvedValue()
    vi.useFakeTimers()
    try {
      const panel = wrapper.findComponent({ name: 'ChatPanel' })
      panel.vm.$emit('pull', 150)
      panel.vm.$emit('pull-end', 150, 0.2)
      await vi.advanceTimersByTimeAsync(100)
      panel.vm.$emit('pull', 40)
      await vi.advanceTimersByTimeAsync(180)
      expect(closeChat).not.toHaveBeenCalled()
      await nextTick()
      expect((panel.element as HTMLElement).style.transform).toContain('translateY(40px)')
    } finally { wrapper.unmount(); vi.useRealTimers() }
  })

  it('Home navigation does not delete an empty draft or its staged content', async () => {
    const { wrapper, router, store } = await mountWithSelection()
    const draftId = 'chat-draft'
    // An unused New Chat: exactly what closeChat() would DELETE.
    store.chats = [
      ...store.chats,
      { chat_id: draftId, project_id: 'project-1', title: 'New Chat', session_id: '' },
    ] as unknown as typeof store.chats
    store.messages[draftId] = []
    store.activeChatId = draftId
    store.pendingImages = ['img-1']
    localStorage.setItem('ciao-chat-drafts', JSON.stringify({ [draftId]: 'half a thought' }))

    const closeChat = vi.spyOn(store, 'closeChat')
    const deleteChat = vi.spyOn(store, 'deleteChat')

    await router.push('/settings')
    await flushPromises()
    await router.push('/')
    await flushPromises()

    // The navigation is not a close gesture, so the destructive path must not
    // run at all - not closeChat() (which owns the delete policy), not DELETE.
    expect(closeChat).not.toHaveBeenCalled()
    expect(deleteChat).not.toHaveBeenCalled()
    expect(store.activeChatId).toBeNull()
    // Everything survives: the chat, its unsent text and its staged image.
    // `pendingImages` is a computed over the *active* chat's bucket, so with
    // nothing selected it reads empty by design - the storage key is where the
    // staged attachment has to still be.
    expect(store.chats.map(c => c.chat_id)).toContain(draftId)
    expect(JSON.parse(localStorage.getItem('ciao-chat-drafts') || '{}')[draftId]).toBe('half a thought')
    expect(JSON.parse(localStorage.getItem('ciao-pending-images') || '{}')[draftId]).toEqual(['img-1'])

    // Reopening the chat brings both back with it.
    await router.push('/chat/draft')
    await flushPromises()
    store.activeChatId = draftId
    await flushPromises()
    expect(store.pendingImages).toEqual(['img-1'])
    wrapper.unmount()
  })

  it('back and forward between Home and a chat follow the route', async () => {
    const { wrapper, router, store } = await mountWithSelection()
    await router.push('/')
    await flushPromises()
    expect(store.activeChatId).toBeNull()

    // Back to the chat route: the chat comes back, with its pin.
    router.back()
    await flushPromises()
    await flushPromises()
    expect(router.currentRoute.value.path).toBe('/chat/chat-1')
    expect(store.activeChatId).toBe('chat-1')
    expect(wrapper.find('.chat-split').exists()).toBe(true)

    // Forward to Home again: cleared, and no auto-selected replacement.
    router.forward()
    await flushPromises()
    await flushPromises()
    expect(router.currentRoute.value.path).toBe('/')
    expect(store.activeChatId).toBeNull()
    expect(wrapper.find('[data-testid="close-chat"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('Home reconciliation does not clear a chat selected while bootstrap is pending', async () => {
    // fetchAll() is held open, so the route can move to a chat while the layout
    // is still bootstrapping. The post-fetchAll reconciliation must read the
    // route as it is *then*, not the one captured before the await.
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', component: EmptyStub },
        { path: '/chat/:chatId?', component: EmptyStub },
      ],
    })
    await router.push('/')
    await router.isReady()

    const store = useProjectStore()
    store.projects = [{
      project_id: 'project-1',
      name: 'General',
      workspace: 'personal',
    }] as unknown as typeof store.projects
    store.chats = [{
      chat_id: 'chat-2',
      project_id: 'project-1',
      title: 'Chat two',
    }] as unknown as typeof store.chats
    store.activeChatId = null
    store.bootstrapped = true

    let releaseFetch: () => void = () => {}
    vi.spyOn(store, 'fetchAll').mockImplementation(() => new Promise<void>((resolve) => {
      releaseFetch = () => resolve()
    }))
    const openChatFromDeepLink = vi.spyOn(store, 'openChatFromDeepLink').mockResolvedValue(undefined)

    const taskStore = useTaskStore()
    vi.spyOn(taskStore, 'fetchSchedules').mockResolvedValue()

    const { default: ChatLayout } = await import('../ChatLayout.vue')
    const wrapper = mount(ChatLayout, {
      global: {
        plugins: [router],
        stubs: {
          ChatPanel: ChatPanelStub,
          ProjectSidebar: EmptyStub,
          ProjectView: EmptyStub,
          SchedulePanel: EmptyStub,
          SettingsView: EmptyStub,
          FileViewerModal: EmptyStub,
          PinnedFilePanel: EmptyStub,
          PaneHeader: EmptyStub,
          HomeRecentChats: EmptyStub,
        },
      },
    })
    await flushPromises()

    // The user opens a chat while the boot is still in flight.
    await router.push('/chat/chat-2')
    await flushPromises()
    store.activeChatId = 'chat-2'
    expect(openChatFromDeepLink).toHaveBeenCalledWith('chat-2')

    releaseFetch()
    await flushPromises()
    await flushPromises()

    // The reconciliation saw `/chat/chat-2`, so it left the fresh selection be.
    expect(store.activeChatId).toBe('chat-2')
    wrapper.unmount()
  })

  it('restores a chat and its pin when that chat is reopened from Home', async () => {
    const { wrapper, router, store } = await mountWithSelection()
    await router.push('/')
    await flushPromises()
    expect(store.activeChatId).toBeNull()
    expect(store.pinnedFileFor('chat-1')).toBe('src/pinned-file.ts')

    await router.push('/chat/chat-1')
    await flushPromises()

    expect(store.activeChatId).toBe('chat-1')
    // Home had no pin key at all; the chat route brings back *its* pin.
    expect(wrapper.find('.chat-split').exists()).toBe(true)
    wrapper.unmount()
  })
})

describe('ChatLayout shared chat pin', () => {
  class MemoryStorage {
    private values = new Map<string, string>()
    getItem(key: string): string | null { return this.values.get(key) ?? null }
    setItem(key: string, value: string): void { this.values.set(key, value) }
    removeItem(key: string): void { this.values.delete(key) }
    clear(): void { this.values.clear() }
  }

  beforeEach(() => {
    setActivePinia(createPinia())
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: new MemoryStorage() })
    localStorage.clear()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  async function mountChat(width: number, path = '/chat/chat-1') {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width })
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', component: EmptyStub },
        { path: '/chat/:chatId?', component: EmptyStub },
      ],
    })
    await router.push(path)
    await router.isReady()

    const store = useProjectStore()
    store.projects = [{
      project_id: 'project-1',
      name: 'General',
      workspace: 'personal',
    }] as unknown as typeof store.projects
    store.chats = [{
      chat_id: 'chat-1',
      project_id: 'project-1',
      title: 'Chat one',
    }] as unknown as typeof store.chats
    store.activeChatId = 'chat-1'
    store.bootstrapped = true
    vi.spyOn(store, 'fetchAll').mockResolvedValue()

    const taskStore = useTaskStore()
    vi.spyOn(taskStore, 'fetchSchedules').mockResolvedValue()

    const { default: ChatLayout } = await import('../ChatLayout.vue')
    const wrapper = mount(ChatLayout, {
      global: {
        plugins: [router],
        stubs: {
          ChatPanel: ChatPanelStub,
          ProjectSidebar: EmptyStub,
          ProjectView: EmptyStub,
          SchedulePanel: EmptyStub,
          SettingsView: EmptyStub,
          FileViewerModal: EmptyStub,
          PinnedFilePanel: EmptyStub,
          PaneHeader: EmptyStub,
          HomeRecentChats: EmptyStub,
        },
      },
    })
    await flushPromises()
    return { wrapper, router, store }
  }

  it('restores the shared pin on desktop and clears it on a remote close', async () => {
    const { wrapper, store } = await mountChat(1180)
    store.applyChatPinState('chat-1', { path: 'src/pinned-file.ts', dismissed_paths: [], revision: 1 }, { source: 'event' })
    await nextTick()
    expect(wrapper.find('.chat-split').exists()).toBe(true)

    // A remote unpin removes the dock without navigating away.
    store.applyChatPinState('chat-1', { path: '', dismissed_paths: ['src/pinned-file.ts'], revision: 2 }, { source: 'event' })
    await nextTick()
    expect(wrapper.find('.chat-split').exists()).toBe(false)
    expect(store.activeChatId).toBe('chat-1')
    wrapper.unmount()
  })

  it('renders a keyboard-accessible narrow opener that never auto-opens a modal', async () => {
    const { wrapper, store } = await mountChat(390)
    store.applyChatPinState('chat-1', { path: 'src/pinned-file.ts', dismissed_paths: [], revision: 1 }, { source: 'event' })
    await nextTick()

    const opener = wrapper.find('.narrow-pin-opener')
    expect(opener.exists()).toBe(true)
    const openBtn = opener.find('.narrow-pin-btn')
    expect(openBtn.exists()).toBe(true)
    // Accessible name carries the filename; the control is a real button.
    expect(openBtn.attributes('aria-label')).toContain('pinned-file.ts')
    // A pin restore must not auto-open the viewer modal.
    expect(useFileViewerStore().isOpen).toBe(false)

    // A remote unpin removes the opener.
    store.applyChatPinState('chat-1', { path: '', dismissed_paths: ['src/pinned-file.ts'], revision: 2 }, { source: 'event' })
    await nextTick()
    expect(wrapper.find('.narrow-pin-opener').exists()).toBe(false)
    wrapper.unmount()
  })

  async function addPinnedSecondChat(store: ReturnType<typeof useProjectStore>, path = 'notes/plan.md') {
    store.chats = [...store.chats, { chat_id: 'chat-2', project_id: 'project-1', title: 'Chat two' }] as unknown as typeof store.chats
    if (path) store.applyChatPinState('chat-2', { path, dismissed_paths: [], revision: 1 }, { source: 'event' })
    await nextTick()
  }

  it('slides the pinned file in once the route reaches the chat, however late it lands', async () => {
    const { wrapper, router, store } = await mountChat(1180)
    await addPinnedSecondChat(store)
    vi.useFakeTimers()
    try {
      store.activeChatId = 'chat-2'
      await vi.advanceTimersByTimeAsync(700)
      expect(wrapper.find('.chat-split-side').exists()).toBe(false)

      await router.push('/chat/chat-2')
      await vi.advanceTimersByTimeAsync(0)
      expect(wrapper.find('.chat-split-side--arriving').exists()).toBe(true)

      await vi.advanceTimersByTimeAsync(560)
      expect(wrapper.find('.chat-split-side--arriving').exists()).toBe(false)
      expect(wrapper.find('.chat-split-side').exists()).toBe(true)
    } finally {
      vi.useRealTimers()
      wrapper.unmount()
    }
  })

  it('does not replay the arrival for a file pinned after the switch landed', async () => {
    const { wrapper, router, store } = await mountChat(1180)
    await addPinnedSecondChat(store, '')
    vi.useFakeTimers()
    try {
      store.activeChatId = 'chat-2'
      await router.push('/chat/chat-2')
      await vi.advanceTimersByTimeAsync(100)
      store.applyChatPinState('chat-2', { path: 'notes/plan.md', dismissed_paths: [], revision: 1 }, { source: 'event' })
      await vi.advanceTimersByTimeAsync(0)
      expect(wrapper.find('.chat-split-side').exists()).toBe(true)
      expect(wrapper.find('.chat-split-side--arriving').exists()).toBe(false)
    } finally {
      vi.useRealTimers()
      wrapper.unmount()
    }
  })

  it('Home shows no shared-pin opener even when a chat is pinned', async () => {
    const { wrapper, store } = await mountChat(390, '/')
    store.applyChatPinState('chat-1', { path: 'src/pinned-file.ts', dismissed_paths: [], revision: 1 }, { source: 'event' })
    await nextTick()
    expect(wrapper.find('.narrow-pin-opener').exists()).toBe(false)
    expect(wrapper.find('.chat-split').exists()).toBe(false)
    wrapper.unmount()
  })

  it('opens the narrow shared pin through openSharedPin, not open', async () => {
    const { wrapper, store } = await mountChat(390)
    store.applyChatPinState('chat-1', { path: 'src/pinned-file.ts', dismissed_paths: [], revision: 1 }, { source: 'event' })
    await nextTick()

    const viewer = useFileViewerStore()
    const openSharedPin = vi.spyOn(viewer, 'openSharedPin').mockResolvedValue(true)
    const open = vi.spyOn(viewer, 'open')

    await wrapper.find('.narrow-pin-btn').trigger('click')
    await flushPromises()

    // The opener must mark the preview as the chat's shared-pin surface so a
    // remote unpin reconciles it and a user close unpins through the server.
    expect(openSharedPin).toHaveBeenCalledWith('src/pinned-file.ts', 'chat-1')
    expect(open).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('opens a narrow folder pin in the folder browser', async () => {
    const { wrapper, store } = await mountChat(390)
    store.applyChatPinState('chat-1', { path: '/ws/exports/', dismissed_paths: [], revision: 1 }, { source: 'event' })
    await nextTick()

    expect(wrapper.get('.narrow-pin-btn').attributes('aria-label')).toContain('folder')
    expect(wrapper.get('.narrow-pin-btn').attributes('aria-label')).toContain('exports')
    expect(wrapper.get('.narrow-pin-name').text()).toBe('exports')
    expect(wrapper.get('.narrow-pin-close').attributes('aria-label')).toBe('Unpin folder')

    const viewer = useFileViewerStore()
    const openFolder = vi.spyOn(viewer, 'openFolder').mockResolvedValue(true)
    const openSharedPin = vi.spyOn(viewer, 'openSharedPin').mockResolvedValue(true)

    await wrapper.find('.narrow-pin-btn').trigger('click')
    await flushPromises()

    expect(openFolder).toHaveBeenCalledWith('/ws/exports', 'chat-1')
    expect(openSharedPin).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('keeps a dirty pinned panel alive across a remote pin change, applying it once idle', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1180 })
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', component: EmptyStub },
        { path: '/chat/:chatId?', component: EmptyStub },
      ],
    })
    await router.push('/chat/chat-1')
    await router.isReady()

    const store = useProjectStore()
    store.projects = [{
      project_id: 'project-1',
      name: 'General',
      workspace: 'personal',
    }] as unknown as typeof store.projects
    store.chats = [{
      chat_id: 'chat-1',
      project_id: 'project-1',
      title: 'Chat one',
    }] as unknown as typeof store.chats
    store.activeChatId = 'chat-1'
    store.bootstrapped = true
    vi.spyOn(store, 'fetchAll').mockResolvedValue()

    const taskStore = useTaskStore()
    vi.spyOn(taskStore, 'fetchSchedules').mockResolvedValue()

    const busy = ref(true)
    const BusyPanelStub = defineComponent({
      name: 'PinnedFilePanel',
      props: ['filePath'],
      setup(_, { expose }) {
        expose({ isBusyAuthoring: busy })
        return () => h('div', { class: 'busy-panel' })
      },
    })

    const { default: ChatLayout } = await import('../ChatLayout.vue')
    const wrapper = mount(ChatLayout, {
      global: {
        plugins: [router],
        stubs: {
          ChatPanel: ChatPanelStub,
          ProjectSidebar: EmptyStub,
          ProjectView: EmptyStub,
          SchedulePanel: EmptyStub,
          SettingsView: EmptyStub,
          FileViewerModal: EmptyStub,
          PinnedFilePanel: BusyPanelStub,
          PaneHeader: EmptyStub,
          HomeRecentChats: EmptyStub,
        },
      },
    })
    await flushPromises()

    store.applyChatPinState('chat-1', { path: 'src/a.ts', dismissed_paths: [], revision: 1 }, { source: 'event' })
    await nextTick()
    expect(wrapper.find('.chat-split').exists()).toBe(true)

    const panel = wrapper.findComponent(BusyPanelStub)
    expect(panel.props('filePath')).toBe('src/a.ts')

    // A remote replacement while the panel is mid-edit must not remount or
    // discard the edit: the panel holds its current path.
    store.applyChatPinState('chat-1', { path: 'src/b.ts', dismissed_paths: [], revision: 2 }, { source: 'event' })
    await nextTick()
    expect(wrapper.find('.chat-split').exists()).toBe(true)
    expect(panel.props('filePath')).toBe('src/a.ts')

    // A remote unpin while mid-edit likewise leaves the dirty panel alive.
    store.applyChatPinState('chat-1', { path: '', dismissed_paths: ['src/b.ts'], revision: 3 }, { source: 'event' })
    await nextTick()
    expect(wrapper.find('.chat-split').exists()).toBe(true)
    expect(panel.props('filePath')).toBe('src/a.ts')

    // Once the user finishes editing, the deferred change is applied.
    busy.value = false
    await nextTick()
    expect(wrapper.find('.chat-split').exists()).toBe(false)
    wrapper.unmount()
  })

  async function mountPinned(firstPanelBusy: boolean) {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1180 })
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', component: EmptyStub },
        { path: '/chat/:chatId?', component: EmptyStub },
      ],
    })
    await router.push('/chat/chat-1')
    await router.isReady()

    const store = useProjectStore()
    store.projects = [{ project_id: 'project-1', name: 'General', workspace: 'personal' }] as unknown as typeof store.projects
    store.chats = [{ chat_id: 'chat-1', project_id: 'project-1', title: 'Chat one' }] as unknown as typeof store.chats
    store.activeChatId = 'chat-1'
    store.bootstrapped = true
    vi.spyOn(store, 'fetchAll').mockResolvedValue()
    vi.spyOn(store, 'clearActiveChatView').mockImplementation(() => { store.activeChatId = null })
    vi.spyOn(useTaskStore(), 'fetchSchedules').mockResolvedValue()

    // Each mount is its own panel: only the first one holds unsaved work, as a
    // real remount (the panel is keyed by the route's chat) starts clean.
    let mounts = 0
    const PanelStub = defineComponent({
      name: 'PinnedFilePanel',
      props: ['filePath'],
      setup(_, { expose }) {
        expose({ isBusyAuthoring: firstPanelBusy && mounts++ === 0 })
        return () => h('div', { class: 'pinned-panel-stub' })
      },
    })

    const { default: ChatLayout } = await import('../ChatLayout.vue')
    const wrapper = mount(ChatLayout, {
      global: {
        plugins: [router],
        stubs: {
          ChatPanel: ChatPanelStub,
          ProjectSidebar: EmptyStub,
          ProjectView: EmptyStub,
          SchedulePanel: EmptyStub,
          SettingsView: EmptyStub,
          FileViewerModal: EmptyStub,
          PinnedFilePanel: PanelStub,
          PaneHeader: EmptyStub,
          HomeRecentChats: EmptyStub,
        },
      },
    })
    await flushPromises()
    store.applyChatPinState('chat-1', { path: 'notes/draft.md', dismissed_paths: [], revision: 1 }, { source: 'event' })
    await nextTick()
    expect(wrapper.find('.chat-split').exists()).toBe(true)
    return { wrapper, store, router }
  }

  it('drops the pinned page when the chat is no longer on screen, though the route still names it', async () => {
    const { wrapper, store } = await mountPinned(false)
    // Archive, delete and a refresh that no longer lists the chat all clear the
    // selection without a navigation: the screen falls back to Home, and the
    // chat's pinned page must not stay beside it.
    store.activeChatId = null
    await flushPromises()
    expect(wrapper.find('.chat-split').exists()).toBe(false)
    wrapper.unmount()
  })

  it('closes the pinned page on the way Home even while it holds unsaved work', async () => {
    const { wrapper, router } = await mountPinned(true)
    await router.push('/')
    await flushPromises()
    expect(wrapper.find('.chat-split').exists()).toBe(false)
    wrapper.unmount()
  })
})

describe('ChatLayout home arrow navigation', () => {
  beforeEach(() => {
    // The store restores the persisted active workspace on creation, and an
    // earlier test persists 'work' via switchWorkspace. Without a clean slate
    // the arrow-anchoring tests here would start on a different lane than the
    // fixture describes, depending on which tests ran first in the file.
    localStorage.clear()
    setActivePinia(createPinia())
    if (!Element.prototype.scrollIntoView) {
      Element.prototype.scrollIntoView = () => {}
    }
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  // Hoisted so the Esc tests below can assert where navigation ended up.
  let router: ReturnType<typeof createRouter>

  async function mountHome(startPath = '/') {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1180 })
    router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', component: EmptyStub },
        { path: '/project/:projectId', component: EmptyStub },
        { path: '/settings', component: EmptyStub },
        { path: '/schedules', component: EmptyStub },
        { path: '/tasks', component: EmptyStub },
        { path: '/memory', component: EmptyStub },
      ],
    })
    await router.push(startPath)
    await router.isReady()

    const store = useProjectStore()
    store.workspaces = [
      { name: 'personal', vault_root: '', default_provider: 'claude' },
      { name: 'work', vault_root: '', default_provider: 'claude' },
    ]
    store.projects = [
      { project_id: 'personal-project', name: 'General', workspace: 'personal' },
      { project_id: 'work-project', name: 'General', workspace: 'work' },
    ] as unknown as typeof store.projects
    store.chats = Array.from({ length: 4 }, (_, i) => ({
      chat_id: `chat-${i + 1}`,
      project_id: i < 2 ? 'personal-project' : 'work-project',
      title: `Chat ${i + 1}`,
      created_at: new Date(Date.now() - (i + 1) * 60 * 60 * 1000).toISOString(),
      last_activity_at: new Date(Date.now() - (i + 1) * 60 * 60 * 1000).toISOString(),
      archived: false,
      local: true,
    })) as unknown as typeof store.chats
    store.activeChatId = null      // home screen: no chat open
    store.bootstrapped = true
    vi.spyOn(store, 'fetchAll').mockResolvedValue()

    const taskStore = useTaskStore()
    vi.spyOn(taskStore, 'fetchSchedules').mockResolvedValue()

    const { default: ChatLayout } = await import('../ChatLayout.vue')
    // HomeRecentChats is deliberately NOT stubbed: the lanes are the thing under
    // test. Every other ChatLayout test stubs it, which is why the keyboard
    // path here was never covered.
    const wrapper = mount(ChatLayout, {
      attachTo: document.body,
      global: {
        plugins: [router],
        stubs: {
          ChatPanel: ChatPanelStub,
          ProjectSidebar: EmptyStub,
          ProjectView: EmptyStub,
          SchedulePanel: EmptyStub,
          SettingsView: EmptyStub,
          FileViewerModal: EmptyStub,
          PinnedFilePanel: EmptyStub,
          PaneHeader: EmptyStub,
          // Bare /memory is not this test's route. The real map replaces it
          // with /memory/<section> (the map on a first visit), and that
          // replace races the assertion that the chord landed on /memory.
          MemoryMapView: EmptyStub,
        },
      },
    })
    await vi.dynamicImportSettled()
    await nextTick()
    return wrapper
  }

  it('advertises Mac settings navigation only while mounted and uses the router for tray requests', async () => {
    setDesktopClientForStory(true)
    const postMessage = vi.fn().mockRejectedValue(new Error('Unsupported on older Macs'))
    vi.stubGlobal('webkit', { messageHandlers: { ciaobotAppSettings: { postMessage } } })
    try {
      const wrapper = await mountHome()
      const push = vi.spyOn(router, 'push')
      try {
        expect(postMessage).toHaveBeenCalledWith({ op: 'settingsNavigation', on: true })
        window.dispatchEvent(new Event('ciaobot-open-mac-settings'))
        await flushPromises()
        expect(router.currentRoute.value.fullPath).toBe('/settings/advanced#settings-this-mac')
      } finally {
        wrapper.unmount()
      }
      expect(postMessage).toHaveBeenCalledWith({ op: 'settingsNavigation', on: false })
      push.mockClear()
      window.dispatchEvent(new Event('ciaobot-open-mac-settings'))
      expect(push).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
      setDesktopClientForStory(false)
    }
  })

  it('renders the recent-chat lane of the selected workspace on home', async () => {
    const wrapper = await mountHome()
    expect(wrapper.findAll('.home-lane')).toHaveLength(1)
    expect(wrapper.find('[data-lane-key="personal"]').exists()).toBe(true)
    wrapper.unmount()
  })

  // The global "+ personal chat / + work chat" pair is gone: the composer is
  // Home's one way to start work, and each lane has its own "+ new".
  it('has no global new-chat buttons', async () => {
    const wrapper = await mountHome()
    expect(wrapper.find('.empty-actions').exists()).toBe(false)
    expect(wrapper.find('.home-intake .send-btn').exists()).toBe(true)
    wrapper.unmount()
  })

  it('keeps every lane expanded, with no peek row to collapse into', async () => {
    const wrapper = await mountHome()
    expect(wrapper.find('.home-lane-peek').exists()).toBe(false)
    for (const lane of wrapper.findAll('.home-lane')) {
      expect(lane.find('.home-lane-body').exists()).toBe(true)
    }
    wrapper.unmount()
  })

  // One keydown listener owns the unmodified keys: handling arrows here AND
  // again in onShortcutKeydown ran onArrow twice and skipped a card per press.
  it('moves focus through the home grid from a window keydown', async () => {
    const wrapper = await mountHome()
    const cards = wrapper.findAll('.home-chat-item')

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    await nextTick()
    expect(document.activeElement).toBe(cards[0].element)

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    await nextTick()
    expect(document.activeElement).toBe(cards[1].element)

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }))
    await nextTick()
    expect(document.activeElement).toBe(cards[0].element)
    wrapper.unmount()
  })

  it('moves into the grid with ArrowRight', async () => {
    const wrapper = await mountHome()
    const cards = wrapper.findAll('.home-chat-item')

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    await nextTick()
    expect(document.activeElement).toBe(cards[0].element)
    wrapper.unmount()
  })

  it('keeps number keys as workspace shortcuts from home', async () => {
    const wrapper = await mountHome()
    const store = useProjectStore()

    window.dispatchEvent(new KeyboardEvent('keydown', { key: '2', bubbles: true }))
    await flushPromises()
    expect(store.activeWorkspace).toBe('work')
    wrapper.unmount()
  })

  it('leaves the artifact filter and creation form only after a workspace shortcut succeeds', async () => {
    const wrapper = await mountHome('/schedules?artifact_id=report')
    const store = useProjectStore()
    const panel = () => wrapper.findAllComponents(EmptyStub).find(c => 'showNew' in c.vm.$attrs || 'show-new' in c.vm.$attrs)!
    const creating = () => panel().vm.$attrs.showNew ?? panel().vm.$attrs['show-new']
    const switchWorkspace = vi.spyOn(store, 'switchWorkspace').mockResolvedValueOnce(false)
    const shortcut = () => window.dispatchEvent(new KeyboardEvent('keydown', { key: '2', code: 'Digit2', bubbles: true }))
    try {
      panel().vm.$emit('new')
      await nextTick()
      shortcut()
      await flushPromises()
      expect(switchWorkspace).toHaveBeenCalledWith('work', { transition: false })
      expect(router.currentRoute.value.fullPath).toBe('/schedules?artifact_id=report')
      expect(creating()).toBe(true)
      shortcut()
      await flushPromises()
      expect(store.activeWorkspace).toBe('work')
      expect(router.currentRoute.value.fullPath).toBe('/schedules')
      expect(creating()).toBe(false)
    } finally {
      wrapper.unmount()
    }
  })

  it.each(['/', '/memory', '/tasks', '/schedules'])('does not switch sections or roam the home grid with Option+Arrow from %s', async (path) => {
    const wrapper = await mountHome(path)
    const before = document.activeElement
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', code: 'ArrowRight', altKey: true, bubbles: true }))
    await flushPromises()
    expect(router.currentRoute.value.path).toBe(path)
    expect(document.activeElement).toBe(before)
    wrapper.unmount()
  })

  it('does not treat bare arrow keys as section switches', async () => {
    const wrapper = await mountHome()

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    await flushPromises()
    expect(router.currentRoute.value.path).toBe('/')
    wrapper.unmount()
  })

  // Esc used to do nothing at all on settings and automations, because those
  // views are excluded from shortcutsActive. It is the universal way back.
  it('returns to home on Esc from a full-screen view', async () => {
    const wrapper = await mountHome()
    const store = useProjectStore()
    store.activeChatId = null
    await router.push('/settings')
    await flushPromises()
    expect(router.currentRoute.value.path).toBe('/settings')

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await flushPromises()

    expect(router.currentRoute.value.path).toBe('/')
    wrapper.unmount()
  })

  it('leaves Esc alone when already on home with no chat open', async () => {
    const wrapper = await mountHome()
    const store = useProjectStore()
    store.activeChatId = null
    await router.push('/')
    await flushPromises()

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await flushPromises()

    expect(router.currentRoute.value.path).toBe('/')
    wrapper.unmount()
  })

  it('closes the open chat on Esc, including while typing in the composer', async () => {
    // Requested behaviour: escaping a chat should not require clicking out of
    // the composer first. Widgets that own Esc claim it with stopPropagation.
    const wrapper = await mountHome()
    const store = useProjectStore()
    store.activeChatId = 'chat-1'
    await nextTick()

    const textarea = document.createElement('textarea')
    document.body.appendChild(textarea)
    textarea.focus()
    textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await nextTick()

    expect(store.activeChatId).toBeNull()
    textarea.remove()
    wrapper.unmount()
  })

  it('Esc with the task overlay open leaves the chat open', async () => {
    const wrapper = await mountHome()
    const store = useProjectStore()
    store.activeChatId = 'chat-1'
    await nextTick()
    const peek = useItemPeekStore()
    peek.target = { kind: 'task', id: 'ship', workspace: 'personal' }
    await flushPromises()

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await flushPromises()

    expect(store.activeChatId).toBe('chat-1')
    expect(peek.isOpen).toBe(true)
    peek.close()
    wrapper.unmount()
  })

  // Reported in review: activeChatId stays populated when Settings is opened
  // from a chat, so a chat-first Esc ran closeChat() on a chat that was not on
  // screen - disconnecting it, and deleting it outright when it was an unused
  // draft with an unsent composer message. Esc from a secondary page pushes
  // `/`, and that is now a Home navigation, so the view clears (#1116) - the
  // protection that matters is that nothing is deleted.
  it('clears without deleting when escaping Settings', async () => {
    const wrapper = await mountHome()
    const store = useProjectStore()
    store.activeChatId = 'chat-1'
    await router.push('/settings')
    await flushPromises()

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await flushPromises()

    expect(router.currentRoute.value.path).toBe('/')
    expect(store.activeChatId).toBeNull()
    // The conversation is still there, and still on screen in the list.
    expect(store.chats.map(c => c.chat_id)).toContain('chat-1')
    wrapper.unmount()
  })

  it('does the same escaping Automations', async () => {
    const wrapper = await mountHome()
    const store = useProjectStore()
    store.activeChatId = 'chat-1'
    await router.push('/schedules')
    await flushPromises()

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await flushPromises()

    expect(router.currentRoute.value.path).toBe('/')
    expect(store.activeChatId).toBeNull()
    expect(store.chats.map(c => c.chat_id)).toContain('chat-1')
    wrapper.unmount()
  })

  // A popover that handled Escape itself must not also navigate away.
  it('defers to a nested control that consumed Escape', async () => {
    const wrapper = await mountHome()
    const store = useProjectStore()
    store.activeChatId = null
    await router.push('/settings')
    await flushPromises()

    const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    event.preventDefault()
    window.dispatchEvent(event)
    await flushPromises()

    expect(router.currentRoute.value.path).toBe('/settings')
    wrapper.unmount()
  })

  it('closes the chat with Esc on a project route too', async () => {
    // viewMode is 'project' on /project/:projectId, but it is the same layout
    // with the same open chat. Gating the shortcut on viewMode === 'chat' made
    // Esc (and the arrow keys) dead for anyone who opened a chat through a
    // project, which read as "Esc only works after I click somewhere else".
    const wrapper = await mountHome('/project/project-1')
    const store = useProjectStore()
    store.activeChatId = 'chat-1'
    await nextTick()

    const textarea = document.createElement('textarea')
    document.body.appendChild(textarea)
    textarea.focus()
    textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await nextTick()

    expect(store.activeChatId).toBeNull()
    textarea.remove()
    wrapper.unmount()
  })

  it('leaves Esc alone when a widget claims it with stopPropagation', async () => {
    const wrapper = await mountHome()
    const store = useProjectStore()
    store.activeChatId = 'chat-1'
    await nextTick()

    const textarea = document.createElement('textarea')
    document.body.appendChild(textarea)
    textarea.addEventListener('keydown', (e) => {
      if ((e as KeyboardEvent).key === 'Escape') e.stopPropagation()
    })
    textarea.focus()
    textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await nextTick()

    expect(store.activeChatId).toBe('chat-1')
    textarea.remove()
    wrapper.unmount()
  })
})

// On macOS, Option rewrites KeyboardEvent.key into the character the chord
// would type (⌥D is "∂", ⌥S "ß", ⌥N a dead key), so the PWA's Option chords
// must match the physical key (`code`). Windows/Linux Alt leaves `key` alone;
// both shapes have to reach the same action.
describe('ChatLayout PWA Option/Alt chords', () => {
  class MemoryStorage {
    private values = new Map<string, string>()
    getItem(key: string): string | null { return this.values.get(key) ?? null }
    setItem(key: string, value: string): void { this.values.set(key, value) }
    removeItem(key: string): void { this.values.delete(key) }
    clear(): void { this.values.clear() }
  }

  beforeEach(() => {
    setActivePinia(createPinia())
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1180 })
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: new MemoryStorage() })
  })

  afterEach(() => {
    toggleModelPicker.mockReset()
    archiveActiveChat.mockReset()
    pendingNewChat.value?.resolve(null)
    vi.restoreAllMocks()
  })

  async function mountWebLayout() {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/', component: EmptyStub }, { path: '/chat/:chatId?', component: EmptyStub }],
    })
    await router.push('/chat/chat-1')
    await router.isReady()

    const store = useProjectStore()
    store.projects = [{ project_id: 'project-1', name: 'General', workspace: 'personal' }] as unknown as typeof store.projects
    store.chats = [{ chat_id: 'chat-1', project_id: 'project-1', title: 'Test chat' }] as unknown as typeof store.chats
    store.activeChatId = 'chat-1'
    store.bootstrapped = true
    vi.spyOn(store, 'fetchAll').mockResolvedValue()
    const taskStore = useTaskStore()
    vi.spyOn(taskStore, 'fetchSchedules').mockResolvedValue()

    const { default: ChatLayout } = await import('../ChatLayout.vue')
    const wrapper = mount(ChatLayout, {
      global: {
        plugins: [router],
        stubs: {
          ChatPanel: ChatPanelStub, ProjectSidebar: EmptyStub, ProjectView: EmptyStub,
          SchedulePanel: EmptyStub, SettingsView: EmptyStub, FileViewerModal: EmptyStub,
          PinnedFilePanel: EmptyStub, PaneHeader: EmptyStub, HomeRecentChats: EmptyStub,
        },
      },
    })
    await flushPromises()
    return wrapper
  }

  function press(init: KeyboardEventInit, target: EventTarget = window): KeyboardEvent {
    const event = new KeyboardEvent('keydown', { altKey: true, bubbles: true, cancelable: true, ...init })
    target.dispatchEvent(event)
    return event
  }

  const platforms = [
    ['Mac Option', { n: 'Dead', m: 'µ', s: 'ß', eq: '≠', minus: '–' }],
    ['Windows Alt', { n: 'n', m: 'm', s: 's', eq: '=', minus: '-' }],
  ] as const

  it.each(platforms)('%s+M opens the model picker', async (_label, keys) => {
    const wrapper = await mountWebLayout()
    const event = press({ key: keys.m, code: 'KeyM' })
    expect(toggleModelPicker).toHaveBeenCalledOnce()
    expect(event.defaultPrevented).toBe(true)
    wrapper.unmount()
  })

  it('opens the model picker with Option+M in a focused editable', async () => {
    const wrapper = await mountWebLayout()
    const input = document.createElement('input')
    document.body.appendChild(input)
    try {
      input.focus()
      const event = press({ key: 'µ', code: 'KeyM' }, input)
      expect(toggleModelPicker).toHaveBeenCalledOnce()
      expect(event.defaultPrevented).toBe(true)
    } finally {
      input.remove()
      wrapper.unmount()
    }
  })

  it.each(platforms)('%s+N opens the new-chat picker', async (_label, keys) => {
    const wrapper = await mountWebLayout()
    const event = press({ key: keys.n, code: 'KeyN' })
    await flushPromises()
    expect(event.defaultPrevented).toBe(true)
    expect(pendingNewChat.value).not.toBeNull()
    wrapper.unmount()
  })

  it.each(platforms)('%s+Backspace archives the open chat outside text fields', async () => {
    const wrapper = await mountWebLayout()
    const event = press({ key: 'Backspace', code: 'Backspace' })
    expect(archiveActiveChat).toHaveBeenCalledOnce()
    expect(event.defaultPrevented).toBe(true)
    wrapper.unmount()
  })

  it.each(platforms)('%s+S toggles the sidebar', async (_label, keys) => {
    const wrapper = await mountWebLayout()
    expect(wrapper.find('.chat-layout').classes()).toContain('sidebar-open')
    const event = press({ key: keys.s, code: 'KeyS' })
    await nextTick()
    expect(wrapper.find('.chat-layout').classes()).not.toContain('sidebar-open')
    expect(event.defaultPrevented).toBe(true)
    wrapper.unmount()
  })

  it.each(platforms)('%s+= and %s+- step the font scale', async (_label, keys) => {
    useFontScale().set(1.2)
    const wrapper = await mountWebLayout()
    const zoomIn = press({ key: keys.eq, code: 'Equal' })
    expect(localStorage.getItem('ciao-font-scale')).toBe('1.25')
    expect(zoomIn.defaultPrevented).toBe(true)
    const zoomOut = press({ key: keys.minus, code: 'Minus' })
    expect(localStorage.getItem('ciao-font-scale')).toBe('1.2')
    expect(zoomOut.defaultPrevented).toBe(true)
    wrapper.unmount()
  })

  it.each(platforms)('%s+S and +equals work while a text field is focused', async (_label, keys) => {
    useFontScale().set(1.2)
    const wrapper = await mountWebLayout()
    const input = document.createElement('input')
    document.body.appendChild(input)
    input.focus()

    const sidebar = press({ key: keys.s, code: 'KeyS' }, input)
    const zoom = press({ key: keys.eq, code: 'Equal' }, input)
    await nextTick()

    expect(wrapper.find('.chat-layout').classes()).not.toContain('sidebar-open')
    expect(sidebar.defaultPrevented).toBe(true)
    expect(zoom.defaultPrevented).toBe(true)
    expect(localStorage.getItem('ciao-font-scale')).toBe('1.25')

    input.remove()
    wrapper.unmount()
  })

  it('Mac ⌥N fires its shortcut when focus is on the body', async () => {
    const wrapper = await mountWebLayout()
    homeNewChatProjectId.value = ''
    const newChat = press({ key: 'Dead', code: 'KeyN' }, document.body)
    await flushPromises()
    expect(newChat.defaultPrevented).toBe(true)
    expect(pendingNewChat.value).not.toBeNull()
    pendingNewChat.value?.resolve(null)
    await flushPromises()

    wrapper.unmount()
  })

  it('opens the new chat picker with Alt+N while a textarea is focused', async () => {
    const wrapper = await mountWebLayout()
    const textarea = document.createElement('textarea')
    document.body.appendChild(textarea)
    textarea.focus()
    homeNewChatProjectId.value = ''

    const event = press({ key: 'n', code: 'KeyN' }, textarea)

    expect(event.defaultPrevented).toBe(true)
    expect(pendingNewChat.value).not.toBeNull()
    expect(archiveActiveChat).not.toHaveBeenCalled()

    textarea.remove()
    wrapper.unmount()
  })

  it('opens the widget project picker and creates a chat only after a project is picked', async () => {
    setDesktopClientForStory(true)
    const wrapper = await mountWebLayout()
    try {
      const store = useProjectStore()
      store.workspaces = [{ name: 'work' }] as typeof store.workspaces
      const create = vi.spyOn(store, 'newChatInProject').mockResolvedValue(undefined)
      const request = new CustomEvent('ciaobot-widget-new-chat', {
        cancelable: true, detail: { workspace: 'work' },
      })
      window.dispatchEvent(request)
      expect(request.defaultPrevented).toBe(true)
      expect(pendingNewChat.value?.options.workspace).toBe('work')
      expect(create).not.toHaveBeenCalled()
      pendingNewChat.value?.resolve('project-1')
      await flushPromises()
      expect(create).toHaveBeenCalledExactlyOnceWith('project-1')
    } finally {
      wrapper.unmount()
      setDesktopClientForStory(false)
    }
  })

  // The physical key decides when `code` is present: Option on the M key is
  // the model picker whatever character the layout reports.
  it('ignores the Option-produced character when code names another key', async () => {
    const wrapper = await mountWebLayout()
    const event = press({ key: 'm', code: 'KeyE' })
    expect(toggleModelPicker).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(false)
    wrapper.unmount()
  })
})

// #1651: a chat route whose catalog entry has not arrived used to paint a
// completely empty pane. The route names a chat, the store has it selected,
// but `activeChat` is still null (the catalog is in flight), and every branch
// in the layout fell through — no header, no skeleton, no composer.
describe('ChatLayout chat route without a catalog entry', () => {
  class MemoryStorage {
    private values = new Map<string, string>()
    getItem(key: string): string | null { return this.values.get(key) ?? null }
    setItem(key: string, value: string): void { this.values.set(key, value) }
    removeItem(key: string): void { this.values.delete(key) }
    clear(): void { this.values.clear() }
  }

  beforeEach(() => {
    setActivePinia(createPinia())
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1180 })
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: new MemoryStorage() })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('shows the pane skeleton while a chat route has no catalog entry', async () => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', component: EmptyStub },
        { path: '/chat/:chatId?', component: EmptyStub },
      ],
    })
    await router.push('/chat/chat-missing')
    await router.isReady()

    const store = useProjectStore()
    store.projects = [{ project_id: 'project-1', name: 'General', workspace: 'personal' }] as unknown as typeof store.projects
    // The catalog does not know this chat yet, so `activeChat` reads null
    // while the route and the selection already name it.
    store.chats = []
    store.activeChatId = 'chat-missing'
    store.bootstrapped = true
    vi.spyOn(store, 'fetchAll').mockResolvedValue()
    vi.spyOn(useTaskStore(), 'fetchSchedules').mockResolvedValue()

    const { default: ChatLayout } = await import('../ChatLayout.vue')
    const wrapper = mount(ChatLayout, {
      global: {
        plugins: [router],
        stubs: {
          ChatPanel: ChatPanelStub, ProjectSidebar: EmptyStub, ProjectView: EmptyStub,
          SchedulePanel: EmptyStub, SettingsView: EmptyStub, FileViewerModal: EmptyStub,
          PinnedFilePanel: EmptyStub, PaneHeader: EmptyStub, HomeRecentChats: EmptyStub,
        },
      },
    })
    await flushPromises()
    await nextTick()

    // The pane says it is loading instead of showing nothing.
    const status = wrapper.find('[role="status"][aria-label="Loading conversation"]')
    expect(status.exists()).toBe(true)
    // Home is not the answer here: the route names a chat, so the home empty
    // state would be a different lie.
    expect(wrapper.find('.empty-shell').exists()).toBe(false)
    wrapper.unmount()
  })

  // The skeleton above covers a lookup that is still running. It must not be
  // the answer for a chat that does not exist: a dead deep link, a chat
  // deleted in another tab, or a chat the catalog dropped all resolve to
  // "no such chat", and the pane has to leave the placeholder behind.
  it('falls back to the home empty state when the chat route names a chat that does not exist', async () => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', component: EmptyStub },
        { path: '/chat/:chatId?', component: EmptyStub },
      ],
    })
    await router.push('/chat/chat-missing')
    await router.isReady()

    const store = useProjectStore()
    store.projects = [{ project_id: 'project-1', name: 'General', workspace: 'personal' }] as unknown as typeof store.projects
    store.chats = []
    store.activeChatId = null
    store.bootstrapped = true
    vi.spyOn(store, 'fetchAll').mockResolvedValue()
    vi.spyOn(useTaskStore(), 'fetchSchedules').mockResolvedValue()
    // The deep link resolves to nothing: the chat is not in the catalog and
    // the server has no record of it either.
    vi.spyOn(store, 'openChatFromDeepLink').mockResolvedValue(undefined)

    const { default: ChatLayout } = await import('../ChatLayout.vue')
    const wrapper = mount(ChatLayout, {
      global: {
        plugins: [router],
        stubs: {
          ChatPanel: ChatPanelStub, ProjectSidebar: EmptyStub, ProjectView: EmptyStub,
          SchedulePanel: EmptyStub, SettingsView: EmptyStub, FileViewerModal: EmptyStub,
          PinnedFilePanel: EmptyStub, PaneHeader: EmptyStub, HomeRecentChats: EmptyStub,
        },
      },
    })
    await flushPromises()
    await nextTick()

    // The lookup settled without producing a chat, so the placeholder is
    // gone and the pane is the home empty state, as it was before #1651.
    expect(wrapper.find('[role="status"][aria-label="Loading conversation"]').exists()).toBe(false)
    expect(wrapper.find('.empty-shell').exists()).toBe(true)
    wrapper.unmount()
  })

  // The two halves of the same story: the placeholder is up while the
  // lookup runs, and gone once the lookup comes back empty. A bound that
  // only knew "the route names a chat" would show the placeholder in both
  // moments; one that only knew "a lookup is running" would never show it
  // for the deep link the lookup never answers.
  it('shows the placeholder while the lookup runs and drops it when the lookup finds nothing', async () => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', component: EmptyStub },
        { path: '/chat/:chatId?', component: EmptyStub },
      ],
    })
    await router.push('/chat/chat-missing')
    await router.isReady()

    const store = useProjectStore()
    store.projects = [{ project_id: 'project-1', name: 'General', workspace: 'personal' }] as unknown as typeof store.projects
    store.chats = []
    store.activeChatId = null
    store.bootstrapped = true
    vi.spyOn(store, 'fetchAll').mockResolvedValue()
    vi.spyOn(useTaskStore(), 'fetchSchedules').mockResolvedValue()
    // The lookup is still running.
    let releaseLookup: () => void = () => {}
    vi.spyOn(store, 'openChatFromDeepLink').mockImplementation(() => new Promise<void>((resolve) => {
      releaseLookup = () => resolve()
    }))

    const { default: ChatLayout } = await import('../ChatLayout.vue')
    const wrapper = mount(ChatLayout, {
      global: {
        plugins: [router],
        stubs: {
          ChatPanel: ChatPanelStub, ProjectSidebar: EmptyStub, ProjectView: EmptyStub,
          SchedulePanel: EmptyStub, SettingsView: EmptyStub, FileViewerModal: EmptyStub,
          PinnedFilePanel: EmptyStub, PaneHeader: EmptyStub, HomeRecentChats: EmptyStub,
        },
      },
    })
    await flushPromises()
    await nextTick()

    // The lookup is in flight: the pane says it is loading.
    expect(wrapper.find('[role="status"][aria-label="Loading conversation"]').exists()).toBe(true)

    // The lookup comes back empty: the chat does not exist.
    releaseLookup()
    await flushPromises()
    await nextTick()

    expect(wrapper.find('[role="status"][aria-label="Loading conversation"]').exists()).toBe(false)
    expect(wrapper.find('.empty-shell').exists()).toBe(true)
    wrapper.unmount()
  })

  // The same for a chat that was on screen and then went away: another tab
  // deleted it, so the `chat_deleted` event dropped it from the catalog and
  // cleared the selection while the route still names it. Nothing is on its
  // way any more, so the placeholder has to go with it.
  it('drops the placeholder when the open chat is deleted in another tab', async () => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', component: EmptyStub },
        { path: '/chat/:chatId?', component: EmptyStub },
      ],
    })
    await router.push('/chat/chat-1')
    await router.isReady()

    const store = useProjectStore()
    store.projects = [{ project_id: 'project-1', name: 'General', workspace: 'personal' }] as unknown as typeof store.projects
    store.chats = [{ chat_id: 'chat-1', project_id: 'project-1', title: 'Test chat' }] as unknown as typeof store.chats
    store.activeChatId = 'chat-1'
    store.bootstrapped = true
    vi.spyOn(store, 'fetchAll').mockResolvedValue()
    vi.spyOn(useTaskStore(), 'fetchSchedules').mockResolvedValue()
    vi.spyOn(store, 'openChatFromDeepLink').mockResolvedValue(undefined)

    const { default: ChatLayout } = await import('../ChatLayout.vue')
    const wrapper = mount(ChatLayout, {
      global: {
        plugins: [router],
        stubs: {
          ChatPanel: ChatPanelStub, ProjectSidebar: EmptyStub, ProjectView: EmptyStub,
          SchedulePanel: EmptyStub, SettingsView: EmptyStub, FileViewerModal: EmptyStub,
          PinnedFilePanel: EmptyStub, PaneHeader: EmptyStub, HomeRecentChats: EmptyStub,
        },
      },
    })
    await flushPromises()
    await nextTick()

    // The chat is on screen, so there is no placeholder.
    expect(wrapper.find('[role="status"][aria-label="Loading conversation"]').exists()).toBe(false)

    // Another tab deletes it: the catalog loses the row and the selection is
    // cleared, but the route still names it.
    store.chats = []
    store.activeChatId = null
    await nextTick()

    // The pane does not fall back to "Loading conversation" for a chat that
    // is gone: it is the home empty state, as it was before #1651.
    expect(wrapper.find('[role="status"][aria-label="Loading conversation"]').exists()).toBe(false)
    expect(wrapper.find('.empty-shell').exists()).toBe(true)
    wrapper.unmount()
  })

  // The third way a chat stops being there: the 15s poll refreshes the
  // catalog and the chat is no longer in it, so the row disappears under the
  // open route. Same fall-through to the home empty state.
  it('drops the placeholder when the catalog poll drops the open chat', async () => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', component: EmptyStub },
        { path: '/chat/:chatId?', component: EmptyStub },
      ],
    })
    await router.push('/chat/chat-1')
    await router.isReady()

    const store = useProjectStore()
    store.projects = [{ project_id: 'project-1', name: 'General', workspace: 'personal' }] as unknown as typeof store.projects
    store.chats = [{ chat_id: 'chat-1', project_id: 'project-1', title: 'Test chat' }] as unknown as typeof store.chats
    store.activeChatId = 'chat-1'
    store.bootstrapped = true
    vi.spyOn(store, 'fetchAll').mockResolvedValue()
    vi.spyOn(useTaskStore(), 'fetchSchedules').mockResolvedValue()
    vi.spyOn(store, 'openChatFromDeepLink').mockResolvedValue(undefined)

    const { default: ChatLayout } = await import('../ChatLayout.vue')
    const wrapper = mount(ChatLayout, {
      global: {
        plugins: [router],
        stubs: {
          ChatPanel: ChatPanelStub, ProjectSidebar: EmptyStub, ProjectView: EmptyStub,
          SchedulePanel: EmptyStub, SettingsView: EmptyStub, FileViewerModal: EmptyStub,
          PinnedFilePanel: EmptyStub, PaneHeader: EmptyStub, HomeRecentChats: EmptyStub,
        },
      },
    })
    await flushPromises()
    await nextTick()

    // The chat is on screen, so there is no placeholder.
    expect(wrapper.find('[role="status"][aria-label="Loading conversation"]').exists()).toBe(false)

    // The poll's payload no longer holds the chat: the row goes, and with
    // it the entry the pane was rendering.
    store.reconcileChatList([])
    await nextTick()

    expect(wrapper.find('[role="status"][aria-label="Loading conversation"]').exists()).toBe(false)
    expect(wrapper.find('.empty-shell').exists()).toBe(true)
    wrapper.unmount()
  })

  // The hole the round 2 review found: the selection still names the chat
  // after the poll dropped the row (`reconcileChatList` replaces `chats` and
  // does not touch `activeChatId`), so the route watcher's "the selection
  // already names this chat" branch runs and no lookup ever starts. Nothing
  // can then clear the pending state, and the pane sits on "Loading
  // conversation" for a conversation that does not exist.
  it('drops the placeholder when the selection names a chat the poll dropped', async () => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', component: EmptyStub },
        { path: '/settings', component: EmptyStub },
        { path: '/chat/:chatId?', component: EmptyStub },
      ],
    })
    await router.push('/chat/chat-1')
    await router.isReady()

    const store = useProjectStore()
    store.projects = [{ project_id: 'project-1', name: 'General', workspace: 'personal' }] as unknown as typeof store.projects
    store.chats = [{ chat_id: 'chat-1', project_id: 'project-1', title: 'Test chat' }] as unknown as typeof store.chats
    store.activeChatId = 'chat-1'
    store.bootstrapped = true
    vi.spyOn(store, 'fetchAll').mockResolvedValue()
    vi.spyOn(useTaskStore(), 'fetchSchedules').mockResolvedValue()
    vi.spyOn(store, 'openChatFromDeepLink').mockResolvedValue(undefined)

    const { default: ChatLayout } = await import('../ChatLayout.vue')
    const wrapper = mount(ChatLayout, {
      global: {
        plugins: [router],
        stubs: {
          ChatPanel: ChatPanelStub, ProjectSidebar: EmptyStub, ProjectView: EmptyStub,
          SchedulePanel: EmptyStub, SettingsView: EmptyStub, FileViewerModal: EmptyStub,
          PinnedFilePanel: EmptyStub, PaneHeader: EmptyStub, HomeRecentChats: EmptyStub,
        },
      },
    })
    await flushPromises()
    await nextTick()

    // The poll drops the row. The selection is not cleared with it, so the
    // store now names a chat the catalog does not have.
    store.reconcileChatList([])
    expect(store.activeChatId).toBe('chat-1')
    expect(store.activeChat).toBeNull()

    // Leaving to a secondary destination and back re-runs the route watcher
    // with the selection still naming the route's chat.
    await router.push('/settings')
    await flushPromises()
    await router.push('/chat/chat-1')
    await flushPromises()
    await nextTick()

    // No lookup is running and no chat is on screen, so the pane must not
    // sit on the placeholder for a conversation that does not exist.
    expect(wrapper.find('[role="status"][aria-label="Loading conversation"]').exists()).toBe(false)
    expect(wrapper.find('.empty-shell').exists()).toBe(true)
    wrapper.unmount()
  })

  // The same hole on the boot path: `onMounted` awaits `fetchAll()` without
  // a catch, so when the engine is unreachable the rejection skipped the
  // whole tail of the hook — including the deep-link lookup — and nothing
  // could clear the pending state. The pane sat on "Loading conversation"
  // instead of the home-boot skeleton that says the workspaces are still on
  // their way.
  it('shows the home-boot skeleton when the bootstrap cannot reach the engine', async () => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', component: EmptyStub },
        { path: '/settings', component: EmptyStub },
        { path: '/chat/:chatId?', component: EmptyStub },
      ],
    })
    await router.push('/chat/chat-1')
    await router.isReady()

    const store = useProjectStore()
    store.projects = [{ project_id: 'project-1', name: 'General', workspace: 'personal' }] as unknown as typeof store.projects
    store.chats = []
    store.activeChatId = 'chat-1'
    store.bootstrapped = false
    // The engine is unreachable: the bootstrap fails.
    vi.spyOn(store, 'fetchAll').mockRejectedValue(new Error('engine unreachable'))
    vi.spyOn(useTaskStore(), 'fetchSchedules').mockResolvedValue()

    const { default: ChatLayout } = await import('../ChatLayout.vue')
    const wrapper = mount(ChatLayout, {
      global: {
        plugins: [router],
        stubs: {
          ChatPanel: ChatPanelStub, ProjectSidebar: EmptyStub, ProjectView: EmptyStub,
          SchedulePanel: EmptyStub, SettingsView: EmptyStub, FileViewerModal: EmptyStub,
          PinnedFilePanel: EmptyStub, PaneHeader: EmptyStub, HomeRecentChats: EmptyStub,
        },
      },
    })
    await flushPromises()
    await nextTick()

    // The workspaces are still on their way, and that is what the pane says:
    // not "Loading conversation", which claims a conversation is coming.
    expect(wrapper.find('[role="status"][aria-label="Loading conversation"]').exists()).toBe(false)
    expect(wrapper.find('[role="status"][aria-label="Loading your workspaces"]').exists()).toBe(true)
    wrapper.unmount()
  })

  describe('the slot beside the chat', () => {
    // The right-hand slot is one slot with two possible occupants: a pinned
    // file and the terminal. Whoever wins it, the divider and the ratio are
    // the same.
    const originalObserver = globalThis.ResizeObserver

    const PinnedFilePanelStub = defineComponent({
      name: 'PinnedFilePanel',
      setup: () => () => h('div', { 'data-testid': 'pinned-file-panel' }),
    })

    /**
     * The observers the layout created, so a test can report a new width to
     * them the way a real resize does, and the width they last reported.
     */
    let observers: Array<(width: number) => void> = []
    let reportedWidth = 0

    afterEach(() => {
      globalThis.ResizeObserver = originalObserver
      terminalPanelWanted.value = false
      observers = []
    })

    async function mountSlot(
      paneWidth: number,
      options: { pinned?: boolean; visible?: boolean; chats?: Array<Record<string, string>> } = {},
    ) {
      observers = []
      reportedWidth = paneWidth
      globalThis.ResizeObserver = class {
        constructor(private readonly cb: ResizeObserverCallback) {}
        observe() {
          const report = (width: number) => this.cb(
            [{ contentRect: { width } } as ResizeObserverEntry],
            this as unknown as ResizeObserver,
          )
          observers.push(report)
          report(reportedWidth)
        }
        unobserve() {}
        disconnect() {}
      } as unknown as typeof ResizeObserver

      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 })

      const router = createRouter({
        history: createMemoryHistory(),
        routes: [{ path: '/chat/:chatId?', component: EmptyStub }],
      })
      await router.push('/chat/chat-1')
      await router.isReady()

      const store = useProjectStore()
      store.projects = [{ project_id: 'project-1', name: 'General', workspace: 'personal' }] as unknown as typeof store.projects
      store.chats = (options.chats ?? [{ chat_id: 'chat-1', project_id: 'project-1', title: 'Chat one' }]) as unknown as typeof store.chats
      store.activeChatId = 'chat-1'
      store.bootstrapped = true
      if (options.pinned) {
        store.applyChatPinState('chat-1', { path: 'src/pinned-file.ts', dismissed_paths: [], revision: 1 }, { source: 'test' })
      }
      vi.spyOn(store, 'fetchAll').mockResolvedValue()
      vi.spyOn(useTaskStore(), 'fetchSchedules').mockResolvedValue()

      // The terminal's panel is asked for, and the terminal is open: the
      // pane owns that state and tells the layout about it.
      terminalPanelWanted.value = true
      const terminal = useTerminalStore()
      terminal.visible = options.visible !== false
      if (terminal.visible) terminal.target = { chatId: 'chat-1' }

      const { default: ChatLayout } = await import('../ChatLayout.vue')
      const wrapper = mount(ChatLayout, {
        global: {
          plugins: [router],
          stubs: {
            ChatPanel: ChatPanelStub, ProjectSidebar: EmptyStub, ProjectView: EmptyStub,
            SchedulePanel: EmptyStub, SettingsView: EmptyStub, FileViewerModal: EmptyStub,
            PinnedFilePanel: PinnedFilePanelStub, PaneHeader: EmptyStub, HomeRecentChats: EmptyStub,
          },
        },
      })
      await flushPromises()
      try {
        // The terminal pane is a lazy chunk; a cold CI runner can take
        // over vitest's 1 s default to load it.
        await vi.waitFor(() => {
          expect(wrapper.find('.terminal-pane').exists()).toBe(true)
        }, { timeout: 10_000 })
      } catch (error) {
        // Never leave a mounted layout (and its window key listeners) behind
        // for the next test.
        wrapper.unmount()
        throw error
      }
      await flushPromises()
      return wrapper
    }

    /** A resize: the layout's observers report the new width. */
    function resizePane(width: number) {
      reportedWidth = width
      for (const notify of observers) notify(width)
    }

    it('keeps chat visible beside a terminal in a 739px desktop pane', async () => {
      const wrapper = await mountSlot(739)
      try {
        expect(wrapper.find('.chat-split-side .terminal-pane--tile').exists()).toBe(true)
      } finally { wrapper.unmount() }
    })

    it('gives the tile to the terminal when no file is pinned and the pane has room', async () => {
      const wrapper = await mountSlot(1200)
      // The tile is the slot's window, and the terminal is in it.
      const tile = wrapper.find('.chat-split-side')
      expect(tile.exists()).toBe(true)
      expect(tile.find('.terminal-pane--tile').exists()).toBe(true)
      // The divider is there, and it is a separator.
      const divider = wrapper.find('.chat-split-resizer')
      expect(divider.exists()).toBe(true)
      expect(divider.attributes('role')).toBe('separator')
      expect(divider.attributes('aria-orientation')).toBe('vertical')
      wrapper.unmount()
    })

    it('temporarily covers a pinned file in the tile and restores the same viewer', async () => {
      const wrapper = await mountSlot(1200, { pinned: true })
      const tile = wrapper.find('.chat-split-side')
      const file = tile.get('[data-testid="pinned-file-panel"]')
      try {
        expect(tile.find('.terminal-pane--tile').exists()).toBe(true)
        expect((file.element as HTMLElement).style.display).toBe('none')
        expect(useFileViewerStore().dockTarget).toBe('')
        await tile.get('.tp-close').trigger('click')
        await flushPromises()
        expect(tile.get('[data-testid="pinned-file-panel"]').element).toBe(file.element)
        expect((file.element as HTMLElement).style.display).toBe('')
        expect(useFileViewerStore().dockTarget).toBe('chat-1')
        expect(tile.classes()).not.toContain('chat-split-side--terminal')
      } finally { wrapper.unmount() }
    })

    it('leaves the terminal the drawer when the pane is too narrow for both columns', async () => {
      const wrapper = await mountSlot(560)
      // The slot is closed: the chat takes the whole pane.
      expect(wrapper.find('.chat-split').exists()).toBe(false)
      expect(wrapper.find('.chat-split-side--closed').exists()).toBe(true)
      // And the terminal is the drawer over the pane.
      expect(wrapper.find('.terminal-pane--drawer').exists()).toBe(true)
      expect(wrapper.find('.terminal-pane--tile').exists()).toBe(false)
      wrapper.unmount()
    })

    it('needs room for the chat column, the tile and the slot chrome before the tile is used', async () => {
      // 360 chat + 320 tile + 24 of chrome = 704. A pane one pixel short of
      // that cannot hold both, so the terminal is the drawer.
      const narrow = await mountSlot(703)
      expect(narrow.find('.chat-split-side--closed').exists()).toBe(true)
      expect(narrow.find('.terminal-pane--drawer').exists()).toBe(true)
      narrow.unmount()

      const exact = await mountSlot(704)
      expect(exact.find('.chat-split-side--terminal').exists()).toBe(true)
      expect(exact.find('.terminal-pane--tile').exists()).toBe(true)
      exact.unmount()
    })

    it('moves the terminal between the tile and the drawer as the pane narrows and widens', async () => {
      const wrapper = await mountSlot(1200)
      expect(wrapper.find('.terminal-pane--tile').exists()).toBe(true)

      // The pane narrows: there is no longer room for both columns, so the
      // terminal becomes the drawer over the pane.
      resizePane(700)
      await flushPromises()
      expect(wrapper.find('.terminal-pane--tile').exists()).toBe(false)
      expect(wrapper.find('.terminal-pane--drawer').exists()).toBe(true)
      // It moved; it did not close.
      expect(wrapper.find('.terminal-pane--open').exists()).toBe(true)

      // And back again.
      resizePane(1200)
      await flushPromises()
      expect(wrapper.find('.terminal-pane--tile').exists()).toBe(true)
      expect(wrapper.find('.terminal-pane--drawer').exists()).toBe(false)
      expect(wrapper.find('.terminal-pane--open').exists()).toBe(true)
      wrapper.unmount()
    })

    it('gives the slot back when the terminal is hidden', async () => {
      const wrapper = await mountSlot(1200, { visible: false })
      // The slot is closed: no row, no divider, and the chat column takes
      // the whole pane (it carries no width of its own).
      expect(wrapper.find('.chat-split').exists()).toBe(false)
      expect(wrapper.find('.chat-split-resizer').exists()).toBe(false)
      expect(wrapper.find('.chat-split-side--closed').exists()).toBe(true)
      expect(wrapper.find('.chat-body').attributes('style')).toBeUndefined()
      // The terminal is still mounted behind the closed slot, and it is not
      // on screen.
      expect(wrapper.find('.terminal-pane').exists()).toBe(true)
      expect(wrapper.find('.terminal-pane--open').exists()).toBe(false)
      wrapper.unmount()
    })

    it('hides the terminal when another chat is opened', async () => {
      const wrapper = await mountSlot(1200, {
        chats: [
          { chat_id: 'chat-1', project_id: 'project-1', title: 'Chat one' },
          { chat_id: 'chat-2', project_id: 'project-1', title: 'Chat two' },
        ],
      })
      const store = useProjectStore()
      const follow = vi.spyOn(useTerminalStore(), 'followChat')
      vi.spyOn(store, 'openChatFromDeepLink').mockResolvedValue(undefined)
      expect(wrapper.find('.terminal-pane--open').exists()).toBe(true)

      await wrapper.vm.$router.push('/chat/chat-2')
      store.activeChatId = 'chat-2'
      await flushPromises()

      expect(follow).toHaveBeenCalledWith('chat-2')
      expect(wrapper.find('.terminal-pane--open').exists()).toBe(false)
      expect(wrapper.find('.chat-split-resizer').exists()).toBe(false)
      expect(wrapper.find('.chat-split-side--closed').exists()).toBe(true)
      wrapper.unmount()
    })
  })

  describe('side-by-side chats', () => {
    const originalObserver = globalThis.ResizeObserver

    const PinnedFilePanelStub = defineComponent({
      name: 'PinnedFilePanel',
      setup: () => () => h('div', { 'data-testid': 'pinned-file-panel' }),
    })

    /** Calls the pane stubs received through their exposed methods, in order. */
    const panelCalls: string[] = []
    const confirmDictationExit = vi.fn<() => Promise<boolean> | undefined>()
    const SplitChatPanelStub = defineComponent({
      name: 'ChatPanel',
      props: { chatId: String, beside: Boolean, inactive: Boolean, filePinned: Boolean },
      emits: ['close', 'pull', 'pull-end', 'select-chat'],
      setup(props, { emit, expose }) {
        expose({
          confirmDictationExit,
          toggleModelPicker: () => panelCalls.push(`model:${props.chatId}`),
          focusComposer: () => panelCalls.push(`focus:${props.chatId}`),
          selectAdjacentChat: (direction: -1 | 1) => {
            panelCalls.push(`step:${props.chatId}:${direction}`)
            return true
          },
          handleSendShortcut: () => {
            panelCalls.push(`send:${props.chatId}`)
            return true
          },
          archiveActiveChat: vi.fn(),
        })
        return () => h('section', {
          'data-testid': 'chat-panel',
          'data-chat-id': props.chatId,
          'data-beside': String(props.beside),
          'data-inactive': String(props.inactive),
        }, [h('button', { 'data-testid': `close-${props.chatId}`, onClick: () => emit('close') }, 'x')])
      },
    })
    const SidebarStub = defineComponent({
      name: 'ProjectSidebar',
      props: { canOpenBeside: Boolean, focusedBesideChatId: String },
      emits: ['open-beside', 'select-beside', 'toggle'],
      setup(props, { emit }) {
        return () => h('div', [
          h('button', {
            'data-testid': 'open-beside',
            'data-can': String(props.canOpenBeside),
            'data-focused-beside': props.focusedBesideChatId,
            onClick: () => emit('open-beside', 'chat-2'),
          }),
          h('button', { 'data-testid': 'select-beside-3', onClick: () => emit('select-beside', 'chat-3') }),
          h('button', { 'data-testid': 'select-beside-1', onClick: () => emit('select-beside', 'chat-1') }),
        ])
      },
    })

    let observers: Array<(width: number) => void> = []
    let reportedWidth = 0

    afterEach(() => {
      globalThis.ResizeObserver = originalObserver
      terminalPanelWanted.value = false
      observers = []
      panelCalls.length = 0
    })

    async function mountSplit(
      paneWidth: number,
      options: { beside?: string; pinned?: boolean; terminal?: boolean; terminalVisible?: boolean } = {},
    ) {
      observers = []
      reportedWidth = paneWidth
      globalThis.ResizeObserver = class {
        constructor(private readonly cb: ResizeObserverCallback) {}
        observe() {
          const report = (width: number) => this.cb(
            [{ contentRect: { width } } as ResizeObserverEntry],
            this as unknown as ResizeObserver,
          )
          observers.push(report)
          report(reportedWidth)
        }
        unobserve() {}
        disconnect() {}
      } as unknown as typeof ResizeObserver

      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 })

      const router = createRouter({
        history: createMemoryHistory(),
        routes: [{ path: '/chat/:chatId?', component: EmptyStub }],
      })
      await router.push('/chat/chat-1')
      await router.isReady()

      const store = useProjectStore()
      store.projects = [{ project_id: 'project-1', name: 'General', workspace: 'personal' }] as unknown as typeof store.projects
      store.chats = [
        { chat_id: 'chat-1', project_id: 'project-1', title: 'Chat one' },
        { chat_id: 'chat-2', project_id: 'project-1', title: 'Chat two', last_activity_at: '2026-11-01T10:00:00Z' },
        { chat_id: 'chat-3', project_id: 'project-1', title: 'Chat three' },
      ] as unknown as typeof store.chats
      store.activeChatId = 'chat-1'
      store.bootstrapped = true
      store.workspaces = [{ name: 'personal' }] as unknown as typeof store.workspaces
      store.activeWorkspace = 'personal'
      if (options.pinned) {
        store.applyChatPinState('chat-1', { path: 'src/pinned-file.ts', dismissed_paths: [], revision: 1 }, { source: 'test' })
      }
      if (options.beside) {
        localStorage.setItem('ciao:beside-chat', JSON.stringify({ personal: options.beside }))
      }
      vi.spyOn(store, 'fetchAll').mockResolvedValue()
      vi.spyOn(useTaskStore(), 'fetchSchedules').mockResolvedValue()
      vi.spyOn(store, 'attachBesideChat').mockResolvedValue()

      if (options.terminal) {
        terminalPanelWanted.value = true
        const terminal = useTerminalStore()
        terminal.visible = options.terminalVisible ?? true
        if (terminal.visible) terminal.target = { chatId: 'chat-1' }
      }

      const { default: ChatLayout } = await import('../ChatLayout.vue')
      const wrapper = mount(ChatLayout, {
        global: {
          plugins: [router],
          stubs: {
            transition: false,
            ChatPanel: SplitChatPanelStub, ProjectSidebar: SidebarStub, ProjectView: EmptyStub,
            SchedulePanel: EmptyStub, SettingsView: EmptyStub, FileViewerModal: EmptyStub,
            PinnedFilePanel: PinnedFilePanelStub, PaneHeader: EmptyStub, HomeRecentChats: EmptyStub,
          },
        },
      })
      await flushPromises()
      if (options.terminal) {
        await vi.waitFor(() => {
          expect(wrapper.find('.terminal-pane').exists()).toBe(true)
        })
      }
      await flushPromises()
      return wrapper
    }

    /** A resize: the layout's observers report the new width. */
    function resizePane(width: number) {
      reportedWidth = width
      for (const notify of observers) notify(width)
    }

    const storedBeside = () => JSON.parse(localStorage.getItem('ciao:beside-chat') || 'null')

    it('shows the remembered chat beside the open one, behind the same divider', async () => {
      const wrapper = await mountSplit(1200, { beside: 'chat-2' })
      const tile = wrapper.find('.chat-split-side--chat')
      expect(tile.find('[data-chat-id="chat-2"][data-beside="true"]').exists()).toBe(true)
      expect(wrapper.find('.chat-split-resizer[role="separator"]').exists()).toBe(true)
      // The open chat stays in the main column, not in the tile.
      expect(tile.find('[data-chat-id="chat-1"]').exists()).toBe(false)
      expect(wrapper.find('[data-chat-id="chat-1"]').exists()).toBe(true)
      expect(useProjectStore().attachBesideChat).toHaveBeenLastCalledWith('chat-2')
      wrapper.unmount()
    })

    // Each pane has its own rail: Option+Right steps the pane with the keyboard.
    it('steps the focused pane with Option+Right while a second chat is beside the open one', async () => {
      const wrapper = await mountSplit(1200, { beside: 'chat-2' })
      try {
        const right = () => new KeyboardEvent('keydown', { key: 'ArrowRight', code: 'ArrowRight', altKey: true, cancelable: true })
        window.dispatchEvent(right())
        await wrapper.get('.chat-split-side--chat').trigger('pointerdown')
        window.dispatchEvent(right())
        expect(panelCalls.filter(call => call.startsWith('step:'))).toEqual(['step:chat-1:1', 'step:chat-2:1'])
      } finally {
        wrapper.unmount()
      }
    })

    it('skips both sidebar width transitions only while the terminal is docked', async () => {
      const wrapper = await mountSplit(1200, { terminal: true })
      try {
        const sidebar = wrapper.getComponent(SidebarStub)
        const style = (sidebar.element as HTMLElement).style
        expect(style.transition).toBe('none')
        sidebar.vm.$emit('toggle')
        await flushPromises()
        expect(style.width).toBe('')
        expect(style.transition).toBe('none')
        sidebar.vm.$emit('toggle')
        await flushPromises()
        expect(style.width).not.toBe('')
        expect(style.transition).toBe('none')
        await wrapper.get('.tp-close').trigger('click')
        await flushPromises()
        expect(style.transition).toBe('')
      } finally { wrapper.unmount() }
    })

    it('releases the split on close and retires the inert tile after its exit', async () => {
      const wrapper = await mountSplit(1200, { beside: 'chat-2' })
      const tile = wrapper.get('.chat-split-side').element as HTMLElement
      let finish!: () => void
      const finished = new Promise<void>(resolve => { finish = resolve })
      Object.defineProperty(tile, 'offsetWidth', { value: 444 })
      Object.defineProperty(tile, 'animate', { value: vi.fn(() => ({ finished, cancel: finish })) })
      await wrapper.get('[data-testid="close-chat-2"]').trigger('click')
      await flushPromises()
      expect(wrapper.find('.chat-split-resizer').exists()).toBe(false)
      expect(tile.classList.contains('chat-split-side--leaving')).toBe(true)
      expect(tile.querySelector('[data-chat-id="chat-2"]')).not.toBeNull()
      expect(tile.style.getPropertyValue('--leaving-width')).toBe('444px')
      finish()
      await flushPromises()
      expect(wrapper.find('.chat-split-side--leaving').exists()).toBe(false)
      wrapper.unmount()
    })

    it('refusing to stop dictation keeps the side pane open, focused and on its original chat', async () => {
      const wrapper = await mountSplit(1200, { beside: 'chat-2' })
      try {
        await wrapper.get('.chat-split-side--chat').trigger('pointerdown')
        confirmDictationExit.mockResolvedValue(false)
        await wrapper.get('[data-testid="select-beside-3"]').trigger('click')
        await wrapper.get('[data-testid="close-chat-2"]').trigger('click')
        await wrapper.get('.chat-body').trigger('pointerdown')
        await flushPromises()
        expect(wrapper.get('[data-chat-id="chat-2"]').attributes('data-inactive')).toBe('false')
        expect(storedBeside().personal).toBe('chat-2')
      } finally {
        confirmDictationExit.mockReset()
        wrapper.unmount()
      }
    })

    it("the second pane's own rail changes only that pane", async () => {
      const wrapper = await mountSplit(1200, { beside: 'chat-2' })
      const switchChat = vi.spyOn(useProjectStore(), 'switchChat').mockResolvedValue(undefined as never)
      wrapper.findAllComponents({ name: 'ChatPanel' }).find(p => p.props('beside'))!.vm.$emit('select-chat', 'chat-3')
      await flushPromises()
      expect(wrapper.find('.chat-split-side--chat [data-chat-id="chat-3"]').exists()).toBe(true)
      expect(wrapper.find('.chat-body [data-chat-id="chat-1"]').exists()).toBe(true)
      expect(switchChat).not.toHaveBeenCalled()
      wrapper.unmount()
    })

    it('shows no second chat on a pane narrower than 940px, and brings it back when there is room', async () => {
      const wrapper = await mountSplit(900, { beside: 'chat-2' })
      expect(wrapper.find('.chat-split-side--chat').exists()).toBe(false)
      expect(useProjectStore().attachBesideChat).toHaveBeenLastCalledWith(null)

      resizePane(1200)
      await flushPromises()
      expect(wrapper.find('.chat-split-side--chat [data-chat-id="chat-2"]').exists()).toBe(true)
      wrapper.unmount()
    })

    it('offers Open beside only when a split can be shown', async () => {
      const wide = await mountSplit(1200)
      expect(wide.get('[data-testid="open-beside"]').attributes('data-can')).toBe('true')
      wide.unmount()

      const narrow = await mountSplit(900)
      expect(narrow.get('[data-testid="open-beside"]').attributes('data-can')).toBe('false')
      narrow.unmount()
    })

    it('opens a chat beside and remembers it for the workspace', async () => {
      const wrapper = await mountSplit(1200)
      await wrapper.get('[data-testid="open-beside"]').trigger('click')
      await flushPromises()

      expect(wrapper.find('.chat-split-side--chat [data-chat-id="chat-2"]').exists()).toBe(true)
      expect(storedBeside()).toEqual({ personal: 'chat-2' })
      expect(wrapper.get('.chat-split-side--chat [data-chat-id="chat-2"]').attributes('data-inactive')).toBe('false')
      expect(wrapper.get('.chat-body [data-chat-id="chat-1"]').attributes('data-inactive')).toBe('true')
      expect(wrapper.find('.chat-split-side--focused').exists()).toBe(true)
      wrapper.unmount()
    })

    it('a sidebar chat goes to the focused pane of the split', async () => {
      const wrapper = await mountSplit(1200, { beside: 'chat-2' })
      const store = useProjectStore()
      const switchChat = vi.spyOn(store, 'switchChat').mockResolvedValue(undefined as never)
      const sidebar = () => wrapper.get('[data-testid="open-beside"]')
      // The main pane has the focus: the sidebar keeps its usual behaviour.
      expect(sidebar().attributes('data-focused-beside')).toBe('')

      await wrapper.get('.chat-split-side--chat').trigger('pointerdown')
      expect(sidebar().attributes('data-focused-beside')).toBe('chat-2')

      await wrapper.get('[data-testid="select-beside-3"]').trigger('click')
      await flushPromises()
      expect(wrapper.find('.chat-split-side--chat [data-chat-id="chat-3"]').exists()).toBe(true)
      expect(wrapper.find('.chat-body [data-chat-id="chat-1"]').exists()).toBe(true)
      expect(storedBeside()).toEqual({ personal: 'chat-3' })
      expect(sidebar().attributes('data-focused-beside')).toBe('chat-3')
      expect(switchChat).not.toHaveBeenCalled()

      // The main pane's own chat is not duplicated: it takes the focus back.
      panelCalls.length = 0
      await wrapper.get('[data-testid="select-beside-1"]').trigger('click')
      await flushPromises()
      expect(wrapper.find('.chat-split-side--chat [data-chat-id="chat-3"]').exists()).toBe(true)
      expect(sidebar().attributes('data-focused-beside')).toBe('')
      expect(panelCalls).toEqual(['focus:chat-1'])
      wrapper.unmount()
    })

    it('invalidates a pending pull-to-close when the split view opens', async () => {
      const wrapper = await mountSplit(1200)
      const store = useProjectStore()
      const closeChat = vi.spyOn(store, 'closeChat').mockResolvedValue()
      vi.useFakeTimers()
      try {
        const panel = wrapper.findComponent({ name: 'ChatPanel' })
        panel.vm.$emit('pull', 150)
        panel.vm.$emit('pull-end', 150, 0.2)
        await wrapper.get('[data-testid="open-beside"]').trigger('click')
        await nextTick()
        expect(wrapper.find('.chat-split-side--chat [data-chat-id="chat-2"]').exists()).toBe(true)
        await vi.advanceTimersByTimeAsync(280)
        expect(closeChat).not.toHaveBeenCalled()
      } finally { wrapper.unmount(); vi.useRealTimers() }
    })

    it('opening a chat beside hides the pinned file but keeps the pin', async () => {
      const wrapper = await mountSplit(1200, { pinned: true })
      const store = useProjectStore()
      const unpin = vi.spyOn(store, 'unpinFile')
      expect(wrapper.find('[data-testid="pinned-file-panel"]').exists()).toBe(true)

      await wrapper.get('[data-testid="open-beside"]').trigger('click')
      await flushPromises()
      expect(wrapper.find('[data-testid="pinned-file-panel"]').exists()).toBe(false)
      expect(unpin).not.toHaveBeenCalled()
      expect(store.pinnedFileFor('chat-1')).toBe('src/pinned-file.ts')

      await wrapper.get('[data-testid="close-chat-2"]').trigger('click')
      await flushPromises()
      expect(wrapper.find('[data-testid="pinned-file-panel"]').exists()).toBe(true)
      expect(localStorage.getItem('ciao:beside-chat')).toBeNull()
      wrapper.unmount()
    })

    it('a new pin on the open chat takes the tile back', async () => {
      const wrapper = await mountSplit(1200, { beside: 'chat-2' })
      expect(wrapper.find('.chat-split-side--chat').exists()).toBe(true)

      useProjectStore().applyChatPinState('chat-1', { path: 'docs/new.md', dismissed_paths: [], revision: 2 }, { source: 'test' })
      await flushPromises()
      expect(wrapper.find('.chat-split-side--chat').exists()).toBe(false)
      expect(wrapper.find('[data-testid="pinned-file-panel"]').exists()).toBe(true)
      expect(localStorage.getItem('ciao:beside-chat')).toBeNull()
      wrapper.unmount()
    })

    it('opening a chat beside hides an open terminal', async () => {
      const wrapper = await mountSplit(1200, { terminal: true })
      expect(wrapper.find('.terminal-pane--tile').exists()).toBe(true)

      await wrapper.get('[data-testid="open-beside"]').trigger('click')
      await flushPromises()
      expect(useTerminalStore().visible).toBe(false)
      expect(wrapper.find('.chat-split-side--chat [data-chat-id="chat-2"]').exists()).toBe(true)
      wrapper.unmount()
    })

    it('opening the terminal takes the tile from the second chat', async () => {
      const wrapper = await mountSplit(1200, { beside: 'chat-2', terminal: true, terminalVisible: false })
      expect(wrapper.find('.chat-split-side--chat').exists()).toBe(true)

      useTerminalStore().visible = true
      await flushPromises()
      expect(wrapper.find('.chat-split-side--chat').exists()).toBe(false)
      expect(wrapper.find('.terminal-pane--tile').exists()).toBe(true)
      wrapper.unmount()
    })

    it('clicking a pane gives it the keyboard', async () => {
      const wrapper = await mountSplit(1200, { beside: 'chat-2' })
      await wrapper.get('.chat-split-side').trigger('pointerdown')
      expect(wrapper.find('.chat-split-side--focused').exists()).toBe(true)
      expect(wrapper.find('.chat-body--pane-focused').exists()).toBe(false)

      await wrapper.get('.chat-body').trigger('pointerdown')
      expect(wrapper.find('.chat-body--pane-focused').exists()).toBe(true)
      expect(wrapper.find('.chat-split-side--focused').exists()).toBe(false)
      wrapper.unmount()
    })

    it('routes the model picker chord to the focused pane', async () => {
      const wrapper = await mountSplit(1200, { beside: 'chat-2' })
      await wrapper.get('.chat-split-side').trigger('pointerdown')
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'm', code: 'KeyM', altKey: true, bubbles: true }))
      await flushPromises()
      expect(panelCalls).toContain('model:chat-2')
      expect(panelCalls).not.toContain('model:chat-1')
      wrapper.unmount()
    })

    it('Esc in the second pane closes only that pane', async () => {
      const wrapper = await mountSplit(1200, { beside: 'chat-2' })
      const closeChat = vi.spyOn(useProjectStore(), 'closeChat').mockResolvedValue()
      await wrapper.get('.chat-split-side').trigger('pointerdown')

      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }))
      await flushPromises()
      expect(wrapper.find('.chat-split-side--chat').exists()).toBe(false)
      expect(closeChat).not.toHaveBeenCalled()
      expect(panelCalls).toContain('focus:chat-1')
      wrapper.unmount()
    })

    it('closing the main chat moves the second chat into the main pane', async () => {
      const wrapper = await mountSplit(1200, { beside: 'chat-2' })
      const store = useProjectStore()
      vi.spyOn(store, 'closeChat').mockResolvedValue()
      const switchChat = vi.spyOn(store, 'switchChat').mockResolvedValue()

      await wrapper.get('[data-testid="close-chat-1"]').trigger('click')
      await flushPromises()
      expect(switchChat).toHaveBeenCalledWith('chat-2')
      expect(localStorage.getItem('ciao:beside-chat')).toBeNull()
      wrapper.unmount()
    })

    it('a switch to another workspace shows that workspace\'s own choice', async () => {
      const wrapper = await mountSplit(1200, { beside: 'chat-2' })
      expect(wrapper.find('.chat-split-side--chat').exists()).toBe(true)

      useProjectStore().activeWorkspace = 'work'
      await flushPromises()
      expect(wrapper.find('.chat-split-side--chat').exists()).toBe(false)
      wrapper.unmount()
    })

    it('forgets the remembered chat once it is archived', async () => {
      const wrapper = await mountSplit(1200, { beside: 'chat-2' })
      const store = useProjectStore()
      expect(wrapper.find('.chat-split-side--chat').exists()).toBe(true)

      store.chats.find(c => c.chat_id === 'chat-2')!.archived = true
      await flushPromises()
      expect(wrapper.find('.chat-split-side--chat').exists()).toBe(false)
      expect(localStorage.getItem('ciao:beside-chat')).toBeNull()
      expect(store.attachBesideChat).toHaveBeenLastCalledWith(null)
      wrapper.unmount()
    })

    it('forgets the remembered chat once it becomes the main one', async () => {
      const wrapper = await mountSplit(1200, { beside: 'chat-2' })
      const store = useProjectStore()
      vi.spyOn(store, 'openChatFromDeepLink').mockResolvedValue(undefined)
      expect(wrapper.find('.chat-split-side--chat').exists()).toBe(true)

      await wrapper.vm.$router.push('/chat/chat-2')
      store.activeChatId = 'chat-2'
      await flushPromises()
      expect(wrapper.find('.chat-split-side--chat').exists()).toBe(false)
      expect(localStorage.getItem('ciao:beside-chat')).toBeNull()
      wrapper.unmount()
    })

    it('a split that collapses hands the keyboard back to the main pane', async () => {
      const wrapper = await mountSplit(1200, { beside: 'chat-2' })
      await wrapper.get('.chat-split-side').trigger('pointerdown')
      expect(wrapper.find('.chat-split-side--focused').exists()).toBe(true)

      // The pane narrows: the second chat goes, and so does its keyboard.
      resizePane(900)
      await flushPromises()
      expect(wrapper.find('.chat-split-side--chat').exists()).toBe(false)
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', metaKey: true, bubbles: true }))
      await flushPromises()
      expect(panelCalls).toContain('send:chat-1')
      expect(panelCalls).not.toContain('send:chat-2')

      // The pane widens again: the chat comes back, but the main pane has the keyboard.
      resizePane(1200)
      await flushPromises()
      expect(wrapper.find('.chat-split-side--chat').exists()).toBe(true)
      expect(wrapper.find('.chat-split-side--focused').exists()).toBe(false)
      expect(wrapper.find('.chat-body--pane-focused').exists()).toBe(true)
      wrapper.unmount()
    })

    it('the split chord opens the most recent other chat beside, even from a composer, and closes it again', async () => {
      const wrapper = await mountSplit(1200)
      const composer = document.createElement('textarea')
      document.body.appendChild(composer)
      composer.focus()
      try {
        composer.dispatchEvent(new KeyboardEvent('keydown', { key: '\\', code: 'Backslash', metaKey: true, bubbles: true }))
        await flushPromises()
        expect(wrapper.find('.chat-split-side--chat [data-chat-id="chat-2"]').exists()).toBe(true)

        composer.dispatchEvent(new KeyboardEvent('keydown', { key: '\\', code: 'Backslash', metaKey: true, bubbles: true }))
        await flushPromises()
        expect(wrapper.find('.chat-split-side--chat').exists()).toBe(false)
      } finally {
        composer.remove()
      }
      wrapper.unmount()
    })

    it('the focus chords move the keyboard between panes', async () => {
      const wrapper = await mountSplit(1200, { beside: 'chat-2' })
      window.dispatchEvent(new KeyboardEvent('keydown', { key: ']', code: 'BracketRight', ctrlKey: true, altKey: true, bubbles: true }))
      await flushPromises()
      expect(wrapper.find('.chat-split-side--focused').exists()).toBe(true)
      expect(panelCalls).toContain('focus:chat-2')

      window.dispatchEvent(new KeyboardEvent('keydown', { key: '[', code: 'BracketLeft', ctrlKey: true, altKey: true, bubbles: true }))
      await flushPromises()
      expect(wrapper.find('.chat-body--pane-focused').exists()).toBe(true)
      expect(panelCalls).toContain('focus:chat-1')
      wrapper.unmount()
    })

    it('the split chord is inert on a narrow pane', async () => {
      const wrapper = await mountSplit(900)
      const chord = new KeyboardEvent('keydown', { key: '\\', code: 'Backslash', metaKey: true, bubbles: true, cancelable: true })
      window.dispatchEvent(chord)
      await flushPromises()
      expect(wrapper.find('.chat-split-side--chat').exists()).toBe(false)
      expect(localStorage.getItem('ciao:beside-chat')).toBeNull()
      // It does nothing, so it does not take the key away from the page either.
      expect(chord.defaultPrevented).toBe(false)
      wrapper.unmount()
    })

    it('the split chord is not taken when there is no other chat to open', async () => {
      const wrapper = await mountSplit(1200)
      const store = useProjectStore()
      store.chats = [{ chat_id: 'chat-1', project_id: 'project-1', title: 'Chat one' }] as unknown as typeof store.chats
      await flushPromises()
      const chord = new KeyboardEvent('keydown', { key: '\\', code: 'Backslash', metaKey: true, bubbles: true, cancelable: true })
      window.dispatchEvent(chord)
      await flushPromises()
      expect(wrapper.find('.chat-split-side--chat').exists()).toBe(false)
      expect(chord.defaultPrevented).toBe(false)
      wrapper.unmount()
    })

    it('an AltGr chord is left to the composer, so the layout can type [ and ]', async () => {
      const wrapper = await mountSplit(1200, { beside: 'chat-2' })
      const composer = document.createElement('textarea')
      document.body.appendChild(composer)
      composer.focus()
      try {
        const chord = new KeyboardEvent('keydown', { key: ']', code: 'BracketRight', ctrlKey: true, altKey: true, bubbles: true, cancelable: true })
        // Windows reports AltGr as Ctrl+Alt; the browser also says AltGraph is held.
        Object.defineProperty(chord, 'getModifierState', { value: (key: string) => key === 'AltGraph' })
        composer.dispatchEvent(chord)
        await flushPromises()
        expect(chord.defaultPrevented).toBe(false)
        expect(wrapper.find('.chat-split-side--focused').exists()).toBe(false)
        expect(panelCalls).not.toContain('focus:chat-2')
      } finally {
        composer.remove()
      }
      wrapper.unmount()
    })

    it('a turned-off split chord does nothing', async () => {
      applyKeyboardSettings({ keyboard_shortcuts: { splitChat: 'disabled' } })
      try {
        const wrapper = await mountSplit(1200)
        window.dispatchEvent(new KeyboardEvent('keydown', { key: '\\', code: 'Backslash', metaKey: true, bubbles: true }))
        await flushPromises()
        expect(wrapper.find('.chat-split-side--chat').exists()).toBe(false)
        wrapper.unmount()
      } finally {
        applyKeyboardSettings({ keyboard_shortcuts: {} })
      }
    })
  })

  describe('notification inbox lifecycle', () => {
    const stubs = {
      ChatPanel: ChatPanelStub,
      ProjectSidebar: EmptyStub,
      ProjectView: EmptyStub,
      SchedulePanel: EmptyStub,
      SettingsView: EmptyStub,
      FileViewerModal: EmptyStub,
      PinnedFilePanel: EmptyStub,
      PaneHeader: EmptyStub,
    }

    async function chatRouter(path: string) {
      const router = createRouter({
        history: createMemoryHistory(),
        routes: [{ path: '/', component: EmptyStub }, { path: '/chat/:chatId?', component: EmptyStub }],
      })
      await router.push(path)
      await router.isReady()
      return router
    }

    it('direct_chat_load_populates_inbox_without_home', async () => {
      const router = await chatRouter('/chat/chat-aaaaaaaa')
      const store = useProjectStore()
      const signals = useTaskSignalsStore()
      const inbox = useNotificationInboxStore()
      vi.spyOn(useTaskStore(), 'fetchSchedules').mockResolvedValue()
      const housekeeping = useHousekeepingStore()
      housekeeping.actionsHealth = { status: 'ready', lastSuccessAt: '2026-08-12T10:00:00.000Z', error: '' }
      useTaskStore().schedulesLoaded = true
      vi.spyOn(store, 'fetchAll').mockImplementation(async () => {
        store.projects = [{
          project_id: 'project-1', name: 'General', workspace: 'personal',
        }] as unknown as typeof store.projects
        // The routed chat is the one on screen, so it is read by definition;
        // the other chat carries the unread reply.
        store.chats = [{
          chat_id: 'chat-aaaaaaaa',
          project_id: 'project-1',
          title: 'Open chat',
          archived: false,
          local: true,
          last_activity_at: '2026-08-12T10:00:00Z',
          last_read_at: '2026-08-12T10:00:00Z',
        }, {
          chat_id: 'chat-bbbbbbbb',
          project_id: 'project-1',
          title: 'Unread reply',
          archived: false,
          local: true,
          last_activity_at: '2026-08-12T10:00:00Z',
          last_read_at: '2026-08-12T09:00:00Z',
        }] as unknown as typeof store.chats
        store.chatsHealth = { status: 'ready', lastSuccessAt: '2026-08-12T10:00:00.000Z', error: '' }
        signals.healthWorkspace = 'personal'
        signals.health = { status: 'ready', lastSuccessAt: '2026-08-12T10:00:00.000Z', error: '' }
        store.bootstrapped = true
      })

      const { default: ChatLayout } = await import('../ChatLayout.vue')
      const wrapper = mount(ChatLayout, { global: { plugins: [router], stubs } })
      await flushPromises()

      expect(inbox.initialized).toBe(true)
      expect(inbox.count).toBe(1)
      expect(inbox.rows.map((r) => r.key)).toEqual(['chat:chat-bbbbbbbb'])
      expect(inbox.overall).toBe('ready')
      expect(wrapper.find('.home-lane-status-text').exists()).toBe(false)
      wrapper.unmount()
    })

    it('init_called_once_after_bootstrap_and_disposed_on_unmount', async () => {
      const router = await chatRouter('/')
      const store = useProjectStore()
      const inbox = useNotificationInboxStore()
      const init = vi.spyOn(inbox, 'init')
      const dispose = vi.spyOn(inbox, 'dispose')
      vi.spyOn(store, 'fetchAll').mockResolvedValue()
      vi.spyOn(useTaskStore(), 'fetchSchedules').mockResolvedValue()
      store.bootstrapped = true

      const { default: ChatLayout } = await import('../ChatLayout.vue')
      const wrapper = mount(ChatLayout, { global: { plugins: [router], stubs } })
      await flushPromises()
      expect(init).toHaveBeenCalledTimes(1)
      expect(dispose).not.toHaveBeenCalled()
      wrapper.unmount()
      expect(dispose).toHaveBeenCalledTimes(1)
    })

    it('init_still_runs_when_bootstrap_fails', async () => {
      const router = await chatRouter('/')
      const store = useProjectStore()
      const inbox = useNotificationInboxStore()
      const init = vi.spyOn(inbox, 'init')
      vi.spyOn(store, 'fetchAll').mockRejectedValue(new Error('engine down'))
      const fetchSchedules = vi.spyOn(useTaskStore(), 'fetchSchedules').mockResolvedValue()

      const { default: ChatLayout } = await import('../ChatLayout.vue')
      const wrapper = mount(ChatLayout, { global: { plugins: [router], stubs } })
      await flushPromises()
      expect(init).toHaveBeenCalledTimes(1)
      expect(fetchSchedules).not.toHaveBeenCalled()
      wrapper.unmount()
    })
  })
})
