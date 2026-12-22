// @vitest-environment jsdom

import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createMemoryHistory, createRouter } from 'vue-router'
import { afterEach, expect, it, vi } from 'vitest'
import { router as appRouter } from '../../router'
import { useProjectStore } from '../../stores/projects'
import { useTaskStore } from '../../stores/tasks'
import ChatLayout from '../ChatLayout.vue'

// Leave every page import pending. The first synchronous render must already
// show its own shape, before Vue's default async-component delay elapses.
vi.mock('../ProjectView.vue', () => new Promise(() => {}))
vi.mock('../MemoryMapView.vue', () => new Promise(() => {}))
vi.mock('../TaskBoardView.vue', () => new Promise(() => {}))
vi.mock('../SchedulePanel.vue', () => new Promise(() => {}))
vi.mock('../UsageView.vue', () => new Promise(() => {}))
vi.mock('../ArtifactView.vue', () => new Promise(() => {}))
vi.mock('../SettingsView.vue', () => new Promise(() => {}))
vi.mock('../HomeSurface.vue', () => new Promise(() => {}))
vi.mock('../../lib/chatComponents', () => ({
  loadChatPanel: () => new Promise(() => {}),
  prefetchChatPanelForRoute: vi.fn(),
  loadPinnedFilePanel: vi.fn(),
  loadFileViewerModal: vi.fn(),
}))

const cases = [
  ['chat', '/', '.home-boot-skeleton'],
  ['chat-detail', '/chat/c', '.chat-pane-skeleton'],
  ['project', '/project/p', '[data-page="project"] .row'],
  ['tasks', '/tasks', '[data-page="tasks"] .board'],
  ['task-detail', '/tasks/t', '[data-page="tasks"] .sk-input'],
  ['memory', '/memory/map', '[data-page="memory"] .graph'],
  ['memory', '/memory/changes', '[data-page="memory"] .row'],
  ['settings', '/settings', '[data-page="settings"] .row .sk-btn'],
  ['settings-tab', '/settings/providers', '[data-page="settings"] .row .sk-btn'],
  ['stats', '/stats', '[data-page="stats"] .totals'],
  ['artifacts', '/artifacts', '[data-page="artifacts"] .filters + .tiles .sk-block'],
  ['artifacts', '/artifacts/a', '[data-page="artifacts"] .detail .sk-block'],
  ['schedules', '/schedules', '[data-page="schedules"] .row .sk-tile'],
  ['automations-loops', '/automations/loops', '[data-page="schedules"] .row .sk-tile'],
  ['automations-webhooks', '/automations/webhooks', '[data-page="schedules"] .row .sk-tile'],
  ['schedule-detail', '/schedules/s', '[data-page="schedules"] .sk-input'],
  ['schedule-draft', `/automations/drafts/${'a'.repeat(32)}`, '[data-page="schedules"] .sk-input'],
] as const

it('requires a loading case for every new page in router.ts', () => {
  const standalone = ['quick', 'login', 'onboarding', 'widget-workspace-unavailable']
  const pages = appRouter.getRoutes().filter(r => !r.redirect && !standalone.includes(String(r.name)))
  expect(pages.map(r => r.name).sort()).toEqual([...new Set(cases.map(([name]) => name))].sort())
})

afterEach(() => vi.restoreAllMocks())

it.each(cases)('%s shows its skeleton immediately at %s', async (name, path, selector) => {
  setActivePinia(createPinia())
  const router = createRouter({
    history: createMemoryHistory(),
    routes: appRouter.getRoutes().filter(r => !r.redirect).map(({ name, path }) => ({ name, path, component: ChatLayout })),
  })
  await router.push(path)
  expect(router.currentRoute.value.name).toBe(name)
  const store = useProjectStore()
  store.bootstrapped = true
  store.projects = [{ project_id: 'p', name: 'Project', workspace: 'personal' }] as typeof store.projects
  store.chats = [{ chat_id: 'c', project_id: 'p', title: 'Chat' }] as typeof store.chats
  if (name === 'chat-detail') store.activeChatId = 'c'
  vi.spyOn(store, 'fetchAll').mockResolvedValue()
  vi.spyOn(useTaskStore(), 'fetchSchedules').mockResolvedValue()
  const wrapper = mount(ChatLayout, {
    global: { plugins: [router], stubs: { ProjectSidebar: true, PaneHeader: true } },
  })
  try {
    const shape = wrapper.get(selector).element
    expect(shape.closest('[role="status"]')?.getAttribute('aria-label')).toBeTruthy()
    if (shape.closest('.route-skeleton')) expect(shape.closest('[aria-hidden="true"]')).toBeTruthy()
  } finally {
    wrapper.unmount()
  }
})
