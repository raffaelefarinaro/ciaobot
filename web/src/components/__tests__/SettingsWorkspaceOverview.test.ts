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
import { installI18n, languagePreference, t } from '../../i18n'

const state = vi.hoisted(() => ({ workspaces: null as unknown, review: vi.fn() }))

vi.mock('../../lib/api', () => {
  const get = vi.fn((path: string) => {
    if (path === '/api/workspaces') return Promise.resolve(state.workspaces)
    if (path === '/api/workspaces/archived') return Promise.resolve({ archived: [] })
    if (path.includes('/shared-brains?review=')) return state.review(path)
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
    global: { plugins: [router, installI18n], stubs: { Teleport: true } },
  })
  await flushPromises()
  await nextTick()
  return { wrapper, store, router }
}

function nameValue(wrapper: Awaited<ReturnType<typeof mountOverview>>['wrapper']): string {
  return (wrapper.get('#workspace-name-input').element as HTMLInputElement).value
}

describe('Settings > Workspace Overview', () => {
  it('translates an expired review even when the language changes after the failure', async () => {
    const { api } = await import('../../lib/api')
    const message = 'Review expired or folder unavailable. Check the path and request a new review.'
    state.review.mockRejectedValueOnce({ status: 409, payload: { error: message } })
    const { wrapper } = await mountOverview('work', `/settings/workspace?brainReview=${'a'.repeat(32)}#settings-shared-brains`)
    try {
      const card = wrapper.get('.brain-review')
      expect(card.get('[role="alert"]').text()).toBe(message)
      for (const language of ['it', 'de', 'es', 'fr', 'tr'] as const) {
        languagePreference.value = language
        await vi.dynamicImportSettled()
        await nextTick()
        expect(t(message)).not.toBe(message)
        expect(card.get('[role="alert"]').text()).toBe(t(message))
        expect(card.findAll('button').map(b => b.text())).toEqual([t('Close')])
      }
      expect(api.patch).not.toHaveBeenCalled()
    } finally {
      languagePreference.value = 'auto'
      wrapper.unmount()
    }
  })

  it.each([
    'Shared brains changed. Review the refreshed list and try again.',
    'This folder contains other files or changed starters. Keep them and choose a new empty folder.',
    'This volume cannot safely publish starter files. Choose a local folder on the system volume.',
    'Setup stopped. Check whether the brain is linked. If it is missing, request a new create review for the same path. Only unchanged starter files can be resumed.',
  ])('localizes creation failure and prevents reuse of the confirmation: %s', async message => {
    const { api } = await import('../../lib/api')
    state.review.mockResolvedValueOnce({
      workspace: 'work', action: 'brain_create', brain: 'decisions', path: '/synthetic/decisions',
      enabled: true, project_ids: ['project-one'], confirmation: 'browser-only',
      audience: 'Release leads', purpose: 'Release decisions', conventions: ['One decision per note'], examples: ['Cadence'],
    })
    vi.mocked(api.patch).mockRejectedValueOnce({ status: 409, payload: { error: message } })
    const { wrapper } = await mountOverview('work', `/settings/workspace?brainReview=${'d'.repeat(32)}#settings-shared-brains`)
    try {
      const card = wrapper.get('.brain-review')
      const hint = 'Add the README, index, folders and templates. After an interruption, only missing items are added. Existing files must match the originals.'
      expect(card.text()).toContain(hint)
      await card.get('.btn-primary').trigger('click')
      await flushPromises()
      let guidance = message
      if (message.startsWith('Setup stopped.')) {
        guidance = 'Check Shared brains first. If the folder is not linked, request a new creation review for the same path and scope. Keep all files in place.'
      } else if (message.startsWith('Shared brains changed.')) {
        guidance = 'Check Shared brains before requesting a new review.'
      }
      expect(card.get('[role="alert"]').text()).toBe(guidance)
      for (const language of ['it', 'de', 'es', 'fr', 'tr'] as const) {
        languagePreference.value = language
        await vi.dynamicImportSettled()
        await nextTick()
        expect(t(hint)).not.toBe(hint)
        expect(card.text()).toContain(t(hint))
        expect(t(guidance)).not.toBe(guidance)
        expect(card.get('[role="alert"]').text()).toBe(t(guidance))
        expect(card.findAll('button').map(b => b.text())).toEqual([t('Close')])
      }
      expect(api.patch).toHaveBeenCalledTimes(1)
    } finally {
      languagePreference.value = 'auto'
      wrapper.unmount()
    }
  })

  it.each([375, 1200])('reviews the exact brain change before applying it at %i px', async width => {
    const { api } = await import('../../lib/api')
    const { isAppRouteHref } = await import('../../lib/appLinks')
    const key = 'a'.repeat(32)
    const href = `/settings/workspace?brainReview=${key}#settings-shared-brains`
    expect(isAppRouteHref(href)).toBe(true)
    expect(isAppRouteHref(href.replace('#', '&confirm=true#'))).toBe(false)
    const draft = {
      workspace: 'work', action: 'brain_create', brain: 'decisions', path: '/synthetic/decisions',
      enabled: true, project_ids: ['project-one'], confirmation: 'browser-only',
      audience: 'Release leads', purpose: 'Release decisions', conventions: ['One decision per note'], examples: ['Cadence'],
    }
    let release!: (result: typeof draft) => void
    state.review.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
    const oldWidth = window.innerWidth
    window.innerWidth = width
    const { wrapper, router } = await mountOverview('work', href)
    try {
      expect(wrapper.findAll('.brain-review .review-row')).toHaveLength(4)
      expect(wrapper.find('.brain-review button').exists()).toBe(false)
      release(draft)
      await flushPromises()
      const card = wrapper.get('.brain-review')
      expect(card.text()).toContain(draft.path)
      expect(card.text()).toContain('project-one')
      for (const reviewed of ['Audience', draft.audience, 'Public purpose', draft.purpose, ...draft.conventions, ...draft.examples]) {
        expect(card.text()).toContain(reviewed)
      }
      expect(card.text()).toContain('The audience stays private.')
      expect(card.text()).not.toContain('browser-only')
      expect(api.patch).not.toHaveBeenCalled()
      await card.get('.btn-primary').trigger('click')
      await flushPromises()
      expect(api.patch).toHaveBeenCalledWith('/api/workspaces/work', {
        brain_review: key, confirmation: 'browser-only',
      })
      expect(card.text()).toContain('Saved')
      await card.get('button').trigger('click')
      await flushPromises()
      expect(router.currentRoute.value.query.brainReview).toBeUndefined()
    } finally {
      wrapper.unmount()
      window.innerWidth = oldWidth
    }
  })

  it('says that linking adds no files and names a missing audience', async () => {
    state.review.mockResolvedValueOnce({
      workspace: 'work', action: 'brain_link', brain: 'decisions', path: '/synthetic/decisions', enabled: true,
      project_ids: ['project-one'], confirmation: 'browser-only', audience: '',
      purpose: 'Shared notes and templates.', conventions: [], examples: [],
    })
    const { wrapper } = await mountOverview('work', `/settings/workspace?brainReview=${'e'.repeat(32)}#settings-shared-brains`)
    try {
      const text = wrapper.get('.brain-review').text()
      expect(text).toContain('Linking adds no files.')
      expect(text).toContain('Not set')
      expect(text).not.toContain('Public purpose')
    } finally {
      wrapper.unmount()
    }
  })

  it('fails closed on an unavailable review and retries without applying', async () => {
    const { api } = await import('../../lib/api')
    state.review.mockRejectedValueOnce(new Error('Expired')).mockResolvedValueOnce({})
    const { wrapper } = await mountOverview('work', `/settings/workspace?brainReview=${'b'.repeat(32)}#settings-shared-brains`)
    try {
      const card = wrapper.get('.brain-review')
      expect(card.find('[role="alert"]').exists()).toBe(true)
      await card.get('button').trigger('click')
      await flushPromises()
      expect(card.find('.btn-primary').exists()).toBe(false)
      expect(api.patch).not.toHaveBeenCalled()
    } finally {
      wrapper.unmount()
    }
  })

  it('drops a loaded confirmation on workspace switch', async () => {
    const { api } = await import('../../lib/api')
    state.review.mockResolvedValueOnce({
      workspace: 'work', action: 'brain_unlink', brain: 'decisions', path: '/synthetic/decisions',
      enabled: false, project_ids: [], confirmation: 'work-only',
    }).mockRejectedValueOnce(new Error('Wrong workspace'))
    const { wrapper, store } = await mountOverview('work', `/settings/workspace?brainReview=${'c'.repeat(32)}#settings-shared-brains`)
    try {
      expect(wrapper.get('.brain-review').text()).toContain('Files stay in the folder.')
      store.activeWorkspace = 'personal'
      await flushPromises()
      expect(wrapper.find('.brain-review .btn-primary').exists()).toBe(false)
      expect(wrapper.text()).not.toContain('/synthetic/decisions')
      expect(api.patch).not.toHaveBeenCalled()
    } finally {
      wrapper.unmount()
    }
  })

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
