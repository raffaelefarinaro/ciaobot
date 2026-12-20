// @vitest-environment jsdom

// Settings > Workspaces: "Archive" replaced "Delete". Archiving keeps the
// workspace's files and never merges them into another workspace, so the
// wording must say so, the primary/last workspace must not offer the action,
// and archived workspaces must be listed with a working Restore.

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { createMemoryHistory, createRouter } from 'vue-router'
import { flushPromises, mount } from '@vue/test-utils'
import { defineComponent, h, nextTick } from 'vue'
import type { ArchivedWorkspace, WorkspacesResponse } from '../../lib/types'
import { archiveConfirmMessage, restoreConfirmMessage } from '../../lib/workspaceArchive'

const state = vi.hoisted(() => ({
  workspaces: null as unknown,
  archived: [] as unknown[],
  archivedFails: false,
}))

vi.mock('../../lib/api', () => {
  const get = vi.fn((path: string) => {
    if (path === '/api/workspaces') return Promise.resolve(state.workspaces)
    if (path === '/api/workspaces/archived') {
      return state.archivedFails
        ? Promise.reject(new Error('HTTP 500'))
        : Promise.resolve({ archived: state.archived })
    }
    // The Overview's Chats and models card reads the engine defaults.
    if (path === '/api/settings/routines') return Promise.resolve({ model_options: { anthropic: [] } })
    return Promise.resolve({})
  })
  return {
    api: {
      get,
      post: vi.fn(() => Promise.resolve({})),
      patch: vi.fn(() => Promise.resolve({})),
      del: vi.fn(() => Promise.resolve({})),
    },
  }
})

vi.mock('../../lib/push', () => ({
  pushSupported: () => false,
  pushEnabled: () => false,
  enablePush: vi.fn(),
  disablePush: vi.fn(),
}))

const Stub = defineComponent({ render: () => h('div') })

function workspaces(names: string[], primary = 'personal'): WorkspacesResponse {
  return {
    workspaces: names.map(name => ({
      name,
      vault_root: `${name}/memory-vault`,
      default_provider: 'claude',
      color: 'pink',
    })),
    active: names[0] ?? null,
    primary,
    provider_options: [{ value: 'claude', label: 'Claude' }],
  }
}

function archived(overrides: Partial<ArchivedWorkspace> = {}): ArchivedWorkspace {
  return {
    id: 'work-20260923-101500',
    name: 'work',
    archived_at: '2026-09-23T10:15:00Z',
    path: '.archived-workspaces/work-20260923-101500',
    layout: 'per-root',
    color: 'cyan',
    default_provider: 'claude',
    schedules: 1,
    restorable: true,
    blocked_reason: '',
    ...overrides,
  }
}

async function mountWorkspacesTab(path = '/settings/workspace#settings-all-workspaces') {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/settings', component: Stub }, { path: '/settings/:tab', component: Stub }],
  })
  await router.push(path)
  await router.isReady()
  const { default: SettingsView } = await import('../SettingsView.vue')
  const wrapper = mount(SettingsView, {
    global: { plugins: [router], stubs: { Teleport: true, NotificationBell: Stub } },
  })
  await flushPromises()
  await nextTick()
  return wrapper
}

function cardFor(wrapper: Awaited<ReturnType<typeof mountWorkspacesTab>>, name: string) {
  const card = wrapper.findAll('.workspace-list .workspace-card')
    .find(c => c.find('.workspace-title').text() === name)
  expect(card, `no card for ${name}`).toBeTruthy()
  return card!
}

type Card = ReturnType<typeof cardFor>

// Archive lives in the row's "..." menu; open it the way a keyboard user
// would and return the labels of the rendered menu items.
async function openActions(card: Card) {
  const trigger = card.find('.set-menu-btn')
  if (!trigger.exists()) return []
  await trigger.trigger('keydown', { key: 'Enter' })
  await flushPromises()
  await nextTick()
  return card.findAll('.settings-menu-item')
}

async function archiveItem(card: Card) {
  const item = (await openActions(card)).find(b => b.text() === 'Archive')
  expect(item, 'no Archive item').toBeTruthy()
  return item!
}

describe('Settings > Workspaces archive', () => {
  beforeEach(async () => {
    setActivePinia(createPinia())
    state.workspaces = workspaces(['personal', 'work'])
    state.archived = []
    state.archivedFails = false
    const { api } = await import('../../lib/api')
    vi.mocked(api.post).mockClear()
    vi.mocked(api.del).mockClear()
  })

  it('keeps the active dirty draft when restoring another workspace', async () => {
    const { api } = await import('../../lib/api')
    const { pendingConfirm } = await import('../../lib/confirm')
    state.workspaces = workspaces(['personal'])
    state.archived = [archived()]
    vi.mocked(api.post).mockImplementation((path: string) => {
      if (path === '/api/workspaces/archived/restore') {
        state.workspaces = workspaces(['personal', 'work'])
        state.archived = []
        return Promise.resolve({ ...state.workspaces as object, restored: { schedules_paused: 0 } })
      }
      return Promise.resolve({})
    })
    const wrapper = await mountWorkspacesTab('/settings/workspace')
    try {
      await wrapper.get('[role="radio"][aria-label="Emerald Mint"]').trigger('click')
      await wrapper.vm.$router.push('/settings/workspace#settings-all-workspaces')
      await flushPromises()
      await wrapper.get('.archived-item button').trigger('click')
      await nextTick()
      pendingConfirm.value!.resolve(true)
      await flushPromises()
      expect(wrapper.findAll('.workspace-row')).toHaveLength(2)
      await wrapper.vm.$router.push('/settings/workspace')
      await flushPromises()
      expect(wrapper.get('[role="radio"][aria-label="Emerald Mint"]').attributes('aria-checked')).toBe('true')
      expect(wrapper.find('.workspace-save').exists()).toBe(true)
    } finally {
      wrapper.unmount()
      vi.mocked(api.post).mockReset()
      vi.mocked(api.post).mockImplementation(() => Promise.resolve({}))
    }
  })

  it('offers Archive, not Delete, and never on the primary workspace', async () => {
    const wrapper = await mountWorkspacesTab()
    try {
      const work = cardFor(wrapper, 'work')
      const labels = (await openActions(work)).map(b => b.text())
      expect(labels).toContain('Archive')
      expect(labels).not.toContain('Delete')
      const personal = cardFor(wrapper, 'personal')
      // The trigger exists for every row: the primary one offers Rename only.
      expect(personal.find('.set-menu-btn').exists()).toBe(true)
      const personalLabels = (await openActions(personal)).map(b => b.text())
      expect(personalLabels).toContain('Rename')
      expect(personalLabels).not.toContain('Archive')
    } finally {
      wrapper.unmount()
    }
  })

  it('does not offer Archive on the last workspace', async () => {
    state.workspaces = workspaces(['solo'], 'solo')
    const wrapper = await mountWorkspacesTab()
    try {
      expect((await openActions(cardFor(wrapper, 'solo'))).map(b => b.text()))
        .not.toContain('Archive')
    } finally {
      wrapper.unmount()
    }
  })

  it('confirms with accurate wording and posts to the archive route', async () => {
    const { api } = await import('../../lib/api')
    const { pendingConfirm } = await import('../../lib/confirm')
    vi.mocked(api.post).mockImplementation((path: string) => {
      if (path === '/api/workspaces/work/archive') {
        return Promise.resolve({
          ...workspaces(['personal']),
          archived: { path: '.archived-workspaces/work-20260923-101500' },
        })
      }
      return Promise.resolve({})
    })
    const wrapper = await mountWorkspacesTab()
    try {
      const button = await archiveItem(cardFor(wrapper, 'work'))
      expect(button.attributes('aria-label')).toBe('Archive workspace work')
      await button.trigger('click')
      await nextTick()

      const request = pendingConfirm.value
      expect(request).toBeTruthy()
      expect(request!.title).toBe('Archive workspace')
      expect(request!.confirmLabel).toBe('Archive workspace')
      expect(request!.destructive).toBe(false)
      expect(request!.message).toBe(archiveConfirmMessage('work'))
      expect(request!.message).toContain('stops using its notes and memory')
      expect(request!.message).toContain('.archived-workspaces/')
      expect(request!.message).toContain('restore it under Settings, Workspace.')
      expect(request!.message).not.toMatch(/delete/i)

      state.workspaces = workspaces(['personal'])
      state.archived = [archived()]
      request!.resolve(true)
      await flushPromises()

      expect(api.post).toHaveBeenCalledWith('/api/workspaces/work/archive')
      expect(api.del).not.toHaveBeenCalled()
      expect(wrapper.findAll('.workspace-list .workspace-card').map(c => c.find('.workspace-title').text()))
        .toEqual(['personal'])
      expect(wrapper.find('.archived-item').text()).toContain('work')
    } finally {
      wrapper.unmount()
      vi.mocked(api.post).mockReset()
      vi.mocked(api.post).mockImplementation(() => Promise.resolve({}))
    }
  })

  it('archives the active workspace from Overview', async () => {
    const { api } = await import('../../lib/api')
    const { pendingConfirm } = await import('../../lib/confirm')
    const { useProjectStore } = await import('../../stores/projects')
    vi.mocked(api.post).mockImplementation((path: string) => {
      if (path === '/api/workspaces/work/archive') {
        return Promise.resolve({ ...workspaces(['personal']), archived: { path: '.archived-workspaces/work-20260923-101500' } })
      }
      return Promise.resolve({})
    })
    useProjectStore().activeWorkspace = 'work'
    const wrapper = await mountWorkspacesTab('/settings/workspace')
    try {
      const button = wrapper.get('[aria-label="Archive workspace work"]')
      expect(button.text()).toBe('Archive workspace')
      await button.trigger('click')
      await nextTick()

      const request = pendingConfirm.value
      expect(request).toBeTruthy()
      expect(request!.title).toBe('Archive workspace')
      expect(request!.message).toBe(archiveConfirmMessage('work'))

      state.workspaces = workspaces(['personal'])
      request!.resolve(true)
      await flushPromises()

      expect(api.post).toHaveBeenCalledWith('/api/workspaces/work/archive')
    } finally {
      wrapper.unmount()
      vi.mocked(api.post).mockReset()
      vi.mocked(api.post).mockImplementation(() => Promise.resolve({}))
    }
  })

  it('does not recover a draft the user confirmed discarding before archive', async () => {
    const { api } = await import('../../lib/api')
    const { pendingConfirm } = await import('../../lib/confirm')
    const { useProjectStore } = await import('../../stores/projects')
    useProjectStore().activeWorkspace = 'work'
    vi.mocked(api.post).mockImplementation((path: string) => {
      if (path === '/api/workspaces/work/archive') {
        state.workspaces = workspaces(['personal'])
        return Promise.resolve({ ...state.workspaces as object, archived: { path: 'archived/work' } })
      }
      return Promise.resolve({})
    })
    const wrapper = await mountWorkspacesTab('/settings/workspace')
    try {
      await wrapper.get('[role="radio"][aria-label="Emerald Mint"]').trigger('click')
      await wrapper.get('[aria-label="Archive workspace work"]').trigger('click')
      await nextTick()
      expect(pendingConfirm.value?.title).toBe('Unsaved workspace changes')
      pendingConfirm.value!.resolve(true)
      await flushPromises()
      expect(pendingConfirm.value?.title).toBe('Archive workspace')
      pendingConfirm.value!.resolve(true)
      await flushPromises()
      expect(wrapper.find('[data-testid="removed-workspace-draft"]').exists()).toBe(false)
    } finally {
      wrapper.unmount()
      vi.mocked(api.post).mockReset()
      vi.mocked(api.post).mockImplementation(() => Promise.resolve({}))
    }
  })

  it('cancelling the confirmation archives nothing', async () => {
    const { api } = await import('../../lib/api')
    const { pendingConfirm } = await import('../../lib/confirm')
    const wrapper = await mountWorkspacesTab()
    try {
      await (await archiveItem(cardFor(wrapper, 'work'))).trigger('click')
      await nextTick()
      pendingConfirm.value!.resolve(false)
      await flushPromises()
      expect(api.post).not.toHaveBeenCalled()
    } finally {
      wrapper.unmount()
    }
  })

  it('lists archived workspaces and restores one after showing what it restores', async () => {
    const { api } = await import('../../lib/api')
    const { pendingConfirm } = await import('../../lib/confirm')
    state.archived = [archived({ disallowed_tools: null, schedules: 2, schedules_dropped: 1 })]
    vi.mocked(api.post).mockImplementation((path: string) => {
      if (path === '/api/workspaces/archived/restore') {
        return Promise.resolve({
          ...workspaces(['personal', 'work']),
          restored: { schedules_paused: 2, schedules_dropped: 1 },
        })
      }
      return Promise.resolve({})
    })
    const wrapper = await mountWorkspacesTab()
    try {
      const item = wrapper.find('.archived-item')
      expect(item.find('.workspace-title').text()).toBe('work')
      expect(item.text()).toContain('.archived-workspaces/work-20260923-101500')
      const restore = item.find('button')
      expect(restore.text()).toBe('Restore')
      expect(restore.attributes('aria-label')).toBe('Restore workspace work')
      expect(restore.attributes('disabled')).toBeUndefined()

      state.archived = []
      await restore.trigger('click')
      await nextTick()

      const request = pendingConfirm.value
      expect(request).toBeTruthy()
      expect(request!.title).toBe('Restore workspace')
      expect(request!.message).toBe(restoreConfirmMessage(archived({
        disallowed_tools: null, schedules: 2, schedules_dropped: 1,
      })))
      expect(request!.message).toContain('2 automations, restored paused')
      expect(request!.message).toContain('1 automation in the archive did not pass validation')
      expect(request!.message).toContain('Extra tools denied: workspace default')
      expect(request!.message).not.toContain('Google account')
      expect(api.post).not.toHaveBeenCalled()
      request!.resolve(true)
      await flushPromises()

      expect(api.post).toHaveBeenCalledWith(
        '/api/workspaces/archived/restore',
        { id: 'work-20260923-101500' },
      )
      expect(wrapper.find('.archived-item').exists()).toBe(false)
      expect(wrapper.find('.archived-empty').text()).toBe('No archived workspaces.')
    } finally {
      wrapper.unmount()
      vi.mocked(api.post).mockReset()
      vi.mocked(api.post).mockImplementation(() => Promise.resolve({}))
    }
  })

  it('cancelling the restore confirmation restores nothing', async () => {
    const { api } = await import('../../lib/api')
    const { pendingConfirm } = await import('../../lib/confirm')
    state.archived = [archived()]
    const wrapper = await mountWorkspacesTab()
    try {
      await wrapper.find('.archived-item button').trigger('click')
      await nextTick()
      pendingConfirm.value!.resolve(false)
      await flushPromises()
      expect(api.post).not.toHaveBeenCalled()
      expect(wrapper.find('.archived-item').exists()).toBe(true)
    } finally {
      wrapper.unmount()
    }
  })

  it('disables Restore and says why when the name is taken', async () => {
    state.archived = [archived({ restorable: false, blocked_reason: "a workspace named 'work' already exists" })]
    const wrapper = await mountWorkspacesTab()
    try {
      const item = wrapper.find('.archived-item')
      expect(item.find('button').attributes('disabled')).toBeDefined()
      expect(item.text()).toContain("a workspace named 'work' already exists")
    } finally {
      wrapper.unmount()
    }
  })

  it('shows a load failure with Retry instead of an empty-state claim', async () => {
    state.archivedFails = true
    const wrapper = await mountWorkspacesTab()
    try {
      const alert = wrapper.find('.archived-workspaces [role="alert"]')
      expect(alert.text()).toContain('Could not load archived workspaces')
      expect(wrapper.find('.archived-empty').exists()).toBe(false)
      state.archivedFails = false
      state.archived = [archived()]
      await alert.find('button').trigger('click')
      await flushPromises()
      expect(wrapper.find('.archived-item').exists()).toBe(true)
    } finally {
      wrapper.unmount()
    }
  })
})
