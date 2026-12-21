// @vitest-environment jsdom

// Settings > Workspace: the page for the active workspace. It draws
// the editor useWorkspaceAdmin owns, follows the sidebar's active workspace and
// drops a draft when the workspace changes.

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { createMemoryHistory, createRouter } from 'vue-router'
import { flushPromises, mount } from '@vue/test-utils'
import { defineComponent, h, nextTick } from 'vue'
import type { WorkspacesResponse } from '../../lib/types'
import { useProjectStore } from '../../stores/projects'
import { workspaceLabel } from '../../lib/workspaceLabel'
import { focusSetting } from '../../lib/settingsSearch'

const state = vi.hoisted(() => ({ workspaces: null as unknown }))

vi.mock('../../lib/api', () => {
  const get = vi.fn((path: string) => {
    if (path === '/api/workspaces') return Promise.resolve(state.workspaces)
    if (path === '/api/workspaces/archived') return Promise.resolve({ archived: [] })
    if (path.endsWith('/shared-brains')) return Promise.resolve({ revision: '1', shared_brains: [] })
    if (path.startsWith('/api/shared-brain-folders?')) return Promise.resolve({ path: '/home', parent: '/', dirs: [] })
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

async function mountOverview(active = 'work', path = '/settings/workspace') {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/settings', component: Stub }, { path: '/settings/:tab', component: Stub }],
  })
  await router.push(path)
  await router.isReady()
  const store = useProjectStore()
  store.activeWorkspace = active
  const { default: SettingsView } = await import('../SettingsView.vue')
  const wrapper = mount(SettingsView, {
    attachTo: document.body,
    global: { plugins: [router], stubs: { Teleport: true } },
  })
  await flushPromises()
  await nextTick()
  return { wrapper, store, router }
}

function nameValue(wrapper: Awaited<ReturnType<typeof mountOverview>>['wrapper']): string {
  return (wrapper.get('#workspace-name-input').element as HTMLInputElement).value
}

describe('Settings > Workspace Overview', () => {
  it('search keeps focus off Discard while Save is stale and targets Save when available', async () => {
    const { wrapper, store } = await mountOverview()
    const pane = wrapper.get<HTMLElement>('.settings-main').element
    const heading = wrapper.get<HTMLElement>('h1').element
    let release: (() => void) | undefined
    try {
      await wrapper.get('#workspace-name-input').setValue('pending-name')
      const save = wrapper.get<HTMLButtonElement>('.workspace-save').element
      heading.focus()
      release = focusSetting(pane, heading, '.workspace-save')
      expect(document.activeElement).toBe(save)
      release()

      const changed = workspaces(['personal', 'work'])
      changed.workspaces[1]!.vault_root = 'another-root'
      state.workspaces = changed
      store.workspaceRegistryRevision++
      await flushPromises()
      expect(save.disabled).toBe(true)
      expect(wrapper.get<HTMLButtonElement>('.workspace-discard').element.disabled).toBe(false)
      heading.focus()
      release = focusSetting(pane, heading, '.workspace-save')
      expect(document.activeElement).toBe(heading)
      expect(save.classList.contains('settings-found')).toBe(true)
      expect(nameValue(wrapper)).toBe('pending-name')
      state.workspaces = workspaces(['personal', 'work'])
      store.workspaceRegistryRevision++
      await flushPromises()
      expect(save.disabled).toBe(false)
      expect(document.activeElement).toBe(save)
      expect(nameValue(wrapper)).toBe('pending-name')
    } finally {
      release?.()
      wrapper.unmount()
    }
  })

  it('keeps the shared brain picker for a section visit and clears it on a workspace switch', async () => {
    const { wrapper, router, store } = await mountOverview('work', '/settings/workspace#settings-shared-brains')
    try {
      await wrapper.get('#settings-shared-brains button').trigger('click')
      await wrapper.get('.shared-brain-direct input').setValue('/pending')
      await router.push('/settings/workspace#settings-memory-backup')
      await router.push('/settings/workspace#settings-shared-brains')
      expect((wrapper.get('.shared-brain-direct input').element as HTMLInputElement).value).toBe('/pending')
      store.activeWorkspace = 'personal'
      await flushPromises()
      expect(wrapper.find('.shared-brain-direct').exists()).toBe(false)
    } finally {
      wrapper.unmount()
    }
  })

  beforeEach(async () => {
    localStorage.clear()
    document.body.innerHTML = ''
    setActivePinia(createPinia())
    state.workspaces = workspaces(['personal', 'work'])
    const { api } = await import('../../lib/api')
    vi.mocked(api.get).mockClear()
    vi.mocked(api.patch).mockClear()
  })

  it('shows the active workspace and its cards in order', async () => {
    const { wrapper } = await mountOverview('work')
    try {
      const titles = wrapper.findAll('.section-title').map(el => el.text())
      expect(titles).toEqual([
        'Workspace',
        'Archive this workspace',
      ])
      expect(nameValue(wrapper)).toBe('work')
      expect(wrapper.find('.workspace-tile').exists()).toBe(true)
    } finally {
      wrapper.unmount()
    }
  })

  it('#workspace-name focuses the name field', async () => {
    const { wrapper } = await mountOverview('work', '/settings/workspace#workspace-name')
    try {
      await flushPromises()
      await nextTick()
      expect(document.activeElement).toBe(wrapper.get('#workspace-name-input').element)
    } finally {
      wrapper.unmount()
    }
  })

  it('follows a workspace switch', async () => {
    const { wrapper, store } = await mountOverview('work')
    try {
      store.activeWorkspace = 'personal'
      await flushPromises()
      await nextTick()

      expect(nameValue(wrapper)).toBe('personal')
      // personal is the primary workspace: it cannot be archived.
      expect(wrapper.findAll('.section-title').map(el => el.text())).not.toContain('Archive this workspace')
    } finally {
      wrapper.unmount()
    }
  })

  it('hides Archive for the last workspace', async () => {
    state.workspaces = workspaces(['solo'], 'solo')
    const { wrapper } = await mountOverview('solo')
    try {
      expect(wrapper.findAll('.section-title').map(el => el.text())).not.toContain('Archive this workspace')
    } finally {
      wrapper.unmount()
    }
  })

  it("a switch discards the previous workspace's draft", async () => {
    const { wrapper, store } = await mountOverview('work')
    try {
      await wrapper.get('#workspace-name-input').setValue('work-renamed')
      expect(wrapper.find('.workspace-save').exists()).toBe(true)

      store.activeWorkspace = 'personal'
      await flushPromises()
      expect(nameValue(wrapper)).toBe('personal')

      store.activeWorkspace = 'work'
      await flushPromises()
      expect(nameValue(wrapper)).toBe('work')
      expect(wrapper.find('.workspace-save').exists()).toBe(false)
    } finally {
      wrapper.unmount()
    }
  })

  it('a declined discard keeps the workspace and the draft, and tells the caller', async () => {
    const { pendingConfirm } = await import('../../lib/confirm')
    const { wrapper, store } = await mountOverview('work')
    try {
      await wrapper.get('#workspace-name-input').setValue('work-renamed')
      const switched = store.switchWorkspace('personal', { transition: false })
      await flushPromises()
      expect(pendingConfirm.value!.message).toBe('Discard unsaved changes to work?')
      pendingConfirm.value!.resolve(false)

      expect(await switched).toBe(false)
      expect(store.activeWorkspace).toBe('work')
      expect(nameValue(wrapper)).toBe('work-renamed')
    } finally {
      wrapper.unmount()
    }
  })

  it('does not archive the active workspace when its dirty draft is kept', async () => {
    const { api } = await import('../../lib/api')
    const { pendingConfirm } = await import('../../lib/confirm')
    const { wrapper, store } = await mountOverview('work')
    try {
      await wrapper.get('[role="radio"][aria-label="Emerald Mint"]').trigger('click')
      await wrapper.get('[aria-label="Archive workspace work"]').trigger('click')
      await flushPromises()
      expect(pendingConfirm.value?.message).toBe('Discard unsaved changes to work?')
      pendingConfirm.value!.resolve(false)
      await flushPromises()
      expect(store.activeWorkspace).toBe('work')
      expect(wrapper.get('[role="radio"][aria-label="Emerald Mint"]').attributes('aria-checked')).toBe('true')
      expect(api.post).not.toHaveBeenCalledWith('/api/workspaces/work/archive')
    } finally {
      wrapper.unmount()
    }
  })

  it('names the active workspace below General', async () => {
    const { wrapper } = await mountOverview('work')
    try {
      expect(wrapper.get('.settings-heading .hint').text()).toBe(`Workspace · ${workspaceLabel('work')}`)
    } finally {
      wrapper.unmount()
    }
  })

  it('Save changes and Discard only while dirty, never Close', async () => {
    const { wrapper } = await mountOverview('work')
    try {
      expect(wrapper.find('.workspace-save').exists()).toBe(false)
      expect(wrapper.find('.workspace-discard').exists()).toBe(false)
      expect(wrapper.find('.workspace-close').exists()).toBe(false)

      const other = wrapper.findAll('.workspace-color-swatch').find(b => b.attributes('aria-checked') === 'false')
      await other!.trigger('click')
      await nextTick()
      expect(wrapper.findAll('.workspace-save')).toHaveLength(1)
      expect(wrapper.findAll('.workspace-discard')).toHaveLength(1)
      expect(wrapper.find('.workspace-close').exists()).toBe(false)
    } finally {
      wrapper.unmount()
    }
  })

  it('shares save and discard across workspace pages', async () => {
    const { wrapper, router } = await mountOverview('work')
    try {
      const cards = wrapper.findAll('.card')
      const card = (title: string) => cards.find(c => c.find('.section-title').text() === title)!
      expect(wrapper.text()).not.toContain('Google account')
      expect(card('Workspace').text()).not.toContain('both cards')
      expect(card('Workspace').find('.workspace-save').exists()).toBe(false)

      const other = wrapper.findAll('.workspace-color-swatch').find(b => b.attributes('aria-checked') === 'false')
      await other!.trigger('click')
      await nextTick()
      expect(wrapper.findAll('.workspace-save')).toHaveLength(1)
      expect(card('Workspace').find('.workspace-save').exists()).toBe(false)
      await router.push('/settings/workspace#settings-chats-and-models')
      expect(wrapper.find('#settings-chats-and-models').exists()).toBe(true)
      expect(wrapper.find('#settings-workspace').exists()).toBe(false)
      expect(wrapper.findAll('.workspace-save')).toHaveLength(1)
      await router.push('/settings/workspace#settings-shared-brains')
      await wrapper.get('.workspace-discard').trigger('click')
      await router.push('/settings/workspace')
      expect(wrapper.find('.workspace-save').exists()).toBe(false)
    } finally {
      wrapper.unmount()
    }
  })
})
