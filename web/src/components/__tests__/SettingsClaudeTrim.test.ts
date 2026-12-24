// @vitest-environment jsdom

// Settings > Providers: the card edits the shared workspace draft and saves
// claude_trim and disallowed_tools through the existing workspace API.

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { createMemoryHistory, createRouter } from 'vue-router'
import { flushPromises, mount } from '@vue/test-utils'
import { defineComponent, h, nextTick } from 'vue'
import type { ClaudeTrimKind, ClaudeTrimOption, WorkspacesResponse } from '../../lib/types'
import { useProjectStore } from '../../stores/projects'

const state = vi.hoisted(() => ({
  workspaces: null as unknown,
  failWorkspaces: false,
  workspaceRead: null as Promise<unknown> | null,
}))

vi.mock('../../lib/api', () => {
  const get = vi.fn((path: string) => {
    if (path === '/api/workspaces') return state.workspaceRead ?? (state.failWorkspaces ? Promise.reject(new Error('offline')) : Promise.resolve(state.workspaces))
    if (path === '/api/workspaces/archived') return Promise.resolve({ archived: [] })
    if (path === '/api/projects') return Promise.resolve([])
    if (path === '/api/settings/providers') return Promise.resolve({ connections: {
      opencode: { label: 'OpenCode', state: 'disabled' },
      claude: { label: 'Claude Code', state: 'ready', ok: true, auth: 'oauth' },
    } })
    // The Overview's Chats and models card reads the engine defaults.
    if (path === '/api/settings/routines') return Promise.resolve({ model_options: { anthropic: [] } })
    return Promise.resolve({})
  })
  return {
    api: {
      get,
      post: vi.fn(() => Promise.resolve(state.workspaces)),
      patch: vi.fn(() => Promise.resolve(state.workspaces)),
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

const opt = (o: Partial<ClaudeTrimOption> & { key: string }): ClaudeTrimOption => ({
  kind: o.key.split(':')[0] as ClaudeTrimKind,
  name: o.key.split(':')[1],
  label: o.key,
  reason: `${o.key} reason`,
  group: 'features',
  default_trimmed: false,
  ...o,
})

// The engine's catalog shape: a scheduling option, two features, a review
// option, four bundled skills (two trimmed by default) and a setting.
const CATALOG: ClaudeTrimOption[] = [
  opt({ key: 'tool:RemoteTrigger', label: 'Routine triggers', reason: 'Fires claude.ai routines.', group: 'scheduling', default_trimmed: true }),
  opt({ key: 'tool:NotebookEdit', label: 'Notebook editing', reason: 'Edits Jupyter notebooks.', default_trimmed: true }),
  opt({ key: 'tool:ReportFindings', label: 'Report findings', reason: 'Reports review findings.', group: 'review' }),
  opt({ key: 'skill:a', label: 'Skill A', group: 'skills', default_trimmed: true }),
  opt({ key: 'skill:b', label: 'Skill B', group: 'skills', default_trimmed: true }),
  opt({ key: 'skill:c', label: 'Skill C', group: 'skills' }),
  opt({ key: 'skill:d', label: 'Skill D', group: 'skills' }),
  opt({ key: 'setting:disableWorkflows', kind: 'setting', label: 'Workflows', reason: 'Turns off workflows.' }),
  opt({
    key: 'setting:claude_ai_connectors',
    kind: 'setting',
    label: 'claude.ai connectors',
    reason: "Your Claude account's connectors (Slack, Jira, …); hide them to keep those remote tools out of this workspace's Claude chats.",
    group: 'Connectors',
    default_trimmed: false,
  }),
]

function workspaces(entryExtra: Record<string, unknown> = {}, withCatalog = true): WorkspacesResponse {
  const entry: Record<string, unknown> = {
    name: 'personal',
    vault_root: 'personal/memory-vault',
    default_provider: 'claude',
    color: 'pink',
    ...entryExtra,
  }
  return {
    workspaces: [entry],
    active: 'personal',
    primary: 'personal',
    provider_options: [{ value: 'claude', label: 'Claude' }],
    ...(withCatalog ? { claude_trim_options: CATALOG } : {}),
  } as unknown as WorkspacesResponse
}

async function mountWorkspacesTab(path = '/settings/providers') {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/settings', component: Stub }, { path: '/settings/:tab', component: Stub }],
  })
  await router.push(path)
  await router.isReady()
  const { default: SettingsView } = await import('../SettingsView.vue')
  const wrapper = mount(SettingsView, {
    global: { plugins: [router], stubs: { Teleport: true } },
  })
  await flushPromises()
  await nextTick()
  return wrapper
}

type Mounted = Awaited<ReturnType<typeof mountWorkspacesTab>>

// Rows are found by their label text, so the switch is reached the way a user names it.
function trimSwitch(wrapper: Mounted, label: string) {
  const row = wrapper.findAll('.trim-row').find(r => r.find('.set-subrow-label').text() === label)
  expect(row, `no trim row "${label}"`).toBeTruthy()
  return row!.get('button[role="switch"]')
}

describe('Settings > Providers Claude context trimming card', () => {
  beforeEach(async () => {
    setActivePinia(createPinia())
    state.failWorkspaces = false
    state.workspaceRead = null
    const { api } = await import('../../lib/api')
    vi.mocked(api.patch).mockClear()
  })

  it('does not PATCH a rename after the registry changes while confirmation is open', async () => {
    state.workspaces = workspaces()
    const { api } = await import('../../lib/api')
    const { pendingConfirm } = await import('../../lib/confirm')
    const wrapper = await mountWorkspacesTab('/settings/workspace')
    try {
      await wrapper.get('#workspace-name-input').setValue('renamed')
      await wrapper.get('.workspace-save').trigger('click')
      await flushPromises()
      expect(pendingConfirm.value?.title).toBe('Rename workspace')
      useProjectStore().workspaceRegistryRevision++
      pendingConfirm.value!.resolve(true)
      await flushPromises()
      expect(api.patch).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it('does not erase a newer workspace draft when an earlier save finishes', async () => {
    const initial = workspaces()
    state.workspaces = { ...initial, workspaces: [...initial.workspaces, { name: 'work', vault_root: 'work', default_provider: 'claude', color: 'pink' }] }
    const { api } = await import('../../lib/api')
    let finish!: (value: unknown) => void
    vi.mocked(api.patch).mockImplementation(() => new Promise(resolve => { finish = resolve }))
    const wrapper = await mountWorkspacesTab('/settings/workspace')
    try {
      await wrapper.get('[role="radio"][aria-label="Emerald Mint"]').trigger('click')
      await wrapper.get('.workspace-save').trigger('click')
      await flushPromises()
      useProjectStore().activeWorkspace = 'work'
      await flushPromises()
      await wrapper.get('[role="radio"][aria-label="Violet Iris"]').trigger('click')
      finish(state.workspaces)
      await flushPromises()
      expect(wrapper.get('[role="radio"][aria-label="Violet Iris"]').attributes('aria-checked')).toBe('true')
      expect(wrapper.find('.workspace-save').exists()).toBe(true)
    } finally {
      wrapper.unmount()
      vi.mocked(api.patch).mockImplementation(() => Promise.resolve(state.workspaces as never))
    }
  })

  it('saves an accent, then trim, then restores the accent without overwriting trim', async () => {
    state.workspaces = workspaces()
    const { api } = await import('../../lib/api')
    vi.mocked(api.patch).mockImplementation(async (_path, payload) => {
      const current = state.workspaces as WorkspacesResponse
      state.workspaces = { ...current, workspaces: [{ ...current.workspaces[0], ...payload as object }] }
      return state.workspaces as never
    })
    const wrapper = await mountWorkspacesTab('/settings/workspace')
    try {
      await wrapper.get('[role="radio"][aria-label="Emerald Mint"]').trigger('click')
      await wrapper.get('.workspace-save').trigger('click')
      await flushPromises()
      await wrapper.vm.$router.push('/settings/providers')
      await flushPromises()
      await trimSwitch(wrapper, 'Notebook editing').trigger('click')
      await wrapper.get('.workspace-save').trigger('click')
      await flushPromises()
      await wrapper.vm.$router.push('/settings/workspace')
      await flushPromises()
      await wrapper.get('[role="radio"][aria-label="Rose Pink"]').trigger('click')
      await wrapper.get('.workspace-save').trigger('click')
      await flushPromises()
      const payload = vi.mocked(api.patch).mock.calls.at(-1)![1] as Record<string, unknown>
      expect(payload).toMatchObject({ color: 'pink' })
      expect(payload).not.toHaveProperty('claude_trim')
      expect((state.workspaces as WorkspacesResponse).workspaces[0].claude_trim).toBeTruthy()
    } finally {
      wrapper.unmount()
      vi.mocked(api.patch).mockImplementation(() => Promise.resolve(state.workspaces as never))
    }
  })

  it('blocks saving edits made while a clean registry refresh is pending', async () => {
    state.workspaces = workspaces()
    const wrapper = await mountWorkspacesTab()
    try {
      let resolve!: (value: unknown) => void
      state.workspaceRead = new Promise(r => { resolve = r })
      useProjectStore().workspaceRegistryRevision++
      await nextTick()
      await trimSwitch(wrapper, 'Notebook editing').trigger('click')
      expect(wrapper.get('.workspace-save').attributes('disabled')).toBeDefined()
      await wrapper.get('.workspace-save').trigger('click')
      const { api } = await import('../../lib/api')
      expect(api.patch).not.toHaveBeenCalled()
      expect(wrapper.text()).toContain('workspace registry changed')
      state.workspaces = workspaces({ claude_trim: { 'tool:ReportFindings': true } })
      state.workspaceRead = null
      resolve(state.workspaces)
      await flushPromises()
      expect(trimSwitch(wrapper, 'Notebook editing').attributes('aria-checked')).toBe('true')
      expect(wrapper.get('.workspace-save').attributes('disabled')).toBeDefined()
      await wrapper.get('.workspace-discard').trigger('click')
      await flushPromises()
      expect(trimSwitch(wrapper, 'Report findings').attributes('aria-checked')).toBe('false')
    } finally { state.workspaceRead = null; wrapper.unmount() }
  })

  it('keeps save blocked after a clean refresh fails until retry succeeds', async () => {
    state.workspaces = workspaces()
    const wrapper = await mountWorkspacesTab()
    try {
      state.failWorkspaces = true
      useProjectStore().workspaceRegistryRevision++
      await flushPromises()
      expect(wrapper.text()).toContain('Failed to load workspaces')
      await trimSwitch(wrapper, 'Notebook editing').trigger('click')
      expect(wrapper.get('.workspace-save').attributes('disabled')).toBeDefined()
      state.failWorkspaces = false
      await wrapper.get('[data-testid="retry-provider-workspaces"]').trigger('click')
      await flushPromises()
      expect(wrapper.get('.workspace-save').attributes('disabled')).toBeUndefined()
      await wrapper.get('.workspace-discard').trigger('click')
      await flushPromises()
      await trimSwitch(wrapper, 'Notebook editing').trigger('click')
      expect(wrapper.get('.workspace-save').attributes('disabled')).toBeUndefined()
    } finally { wrapper.unmount() }
  })

  it('clears stale status after a failed clean refresh is retried successfully', async () => {
    state.workspaces = workspaces()
    const wrapper = await mountWorkspacesTab()
    try {
      state.failWorkspaces = true
      useProjectStore().workspaceRegistryRevision++
      await flushPromises()
      expect(wrapper.text()).toContain('workspace registry changed')
      state.failWorkspaces = false
      await wrapper.get('[data-testid="retry-provider-workspaces"]').trigger('click')
      await flushPromises()
      expect(wrapper.text()).not.toContain('workspace registry changed')
      await trimSwitch(wrapper, 'Notebook editing').trigger('click')
      expect(wrapper.get('.workspace-save').attributes('disabled')).toBeUndefined()
    } finally { wrapper.unmount() }
  })

  it('does not clear a newer invalidation when an older refresh finishes', async () => {
    state.workspaces = workspaces()
    const wrapper = await mountWorkspacesTab()
    try {
      let first!: (value: unknown) => void
      let second!: (value: unknown) => void
      state.workspaceRead = new Promise(r => { first = r })
      useProjectStore().workspaceRegistryRevision++
      await nextTick()
      state.workspaceRead = new Promise(r => { second = r })
      useProjectStore().workspaceRegistryRevision++
      await nextTick()
      first(workspaces({ claude_trim: { 'tool:ReportFindings': true } }))
      await flushPromises()
      await trimSwitch(wrapper, 'Notebook editing').trigger('click')
      expect(wrapper.get('.workspace-save').attributes('disabled')).toBeDefined()
      state.workspaceRead = null
      second(workspaces())
      await flushPromises()
      expect(wrapper.get('.workspace-save').attributes('disabled')).toBeUndefined()
    } finally { state.workspaceRead = null; wrapper.unmount() }
  })

  it('refreshes Providers on registry update and on re-entry', async () => {
    state.workspaces = workspaces()
    const wrapper = await mountWorkspacesTab()
    try {
      state.workspaces = workspaces({ claude_trim: { 'tool:NotebookEdit': false } })
      useProjectStore().workspaceRegistryRevision++
      await flushPromises()
      expect(trimSwitch(wrapper, 'Notebook editing').attributes('aria-checked')).toBe('true')
      await wrapper.vm.$router.push('/settings/workspace')
      state.workspaces = workspaces()
      useProjectStore().workspaceRegistryRevision++
      await flushPromises()
      await wrapper.vm.$router.push('/settings/providers')
      await flushPromises()
      expect(trimSwitch(wrapper, 'Notebook editing').attributes('aria-checked')).toBe('false')
    } finally { wrapper.unmount() }
  })

  it('preserves a dirty draft and requires discard before refreshing changed registry', async () => {
    state.workspaces = workspaces()
    const wrapper = await mountWorkspacesTab()
    try {
      await trimSwitch(wrapper, 'Notebook editing').trigger('click')
      state.workspaces = workspaces({ claude_trim: { 'tool:ReportFindings': true } })
      useProjectStore().workspaceRegistryRevision++
      await flushPromises()
      expect(trimSwitch(wrapper, 'Notebook editing').attributes('aria-checked')).toBe('true')
      expect(wrapper.text()).toContain('workspace registry changed')
      expect(wrapper.get('.workspace-save').attributes('disabled')).toBeDefined()
      await wrapper.get('.workspace-discard').trigger('click')
      await flushPromises()
      expect(trimSwitch(wrapper, 'Notebook editing').attributes('aria-checked')).toBe('false')
      expect(trimSwitch(wrapper, 'Report findings').attributes('aria-checked')).toBe('false')
    } finally { wrapper.unmount() }
  })

  it('reports a workspace load failure and retries on Providers', async () => {
    state.workspaces = workspaces()
    state.failWorkspaces = true
    const wrapper = await mountWorkspacesTab()
    try {
      expect(wrapper.text()).toContain('Failed to load workspaces')
      state.failWorkspaces = false
      await wrapper.get('[data-testid="retry-provider-workspaces"]').trigger('click')
      await flushPromises()
      expect(wrapper.find('.trim-card').exists()).toBe(true)
      expect(wrapper.text()).not.toContain('Failed to load workspaces')
    } finally { wrapper.unmount() }
  })

  it('keeps the dirty draft available when refresh fails after leaving Providers', async () => {
    state.workspaces = workspaces()
    const wrapper = await mountWorkspacesTab()
    try {
      await trimSwitch(wrapper, 'Notebook editing').trigger('click')
      await wrapper.vm.$router.push('/settings/workspace')
      state.failWorkspaces = true
      useProjectStore().workspaceRegistryRevision++
      await flushPromises()
      await wrapper.vm.$router.push('/settings/providers')
      await flushPromises()
      expect(wrapper.text()).toContain('Failed to load workspaces')
      expect(trimSwitch(wrapper, 'Notebook editing').attributes('aria-checked')).toBe('true')
      expect(wrapper.get('.workspace-save').attributes('disabled')).toBeDefined()
      state.failWorkspaces = false
      await wrapper.get('.workspace-discard').trigger('click')
      await flushPromises()
      expect(wrapper.text()).not.toContain('Failed to load workspaces')
      expect(trimSwitch(wrapper, 'Notebook editing').attributes('aria-checked')).toBe('false')
    } finally { wrapper.unmount() }
  })

  it('keeps Overview draft visible and offers retry when a registry refresh fails', async () => {
    state.workspaces = workspaces()
    const wrapper = await mountWorkspacesTab('/settings/workspace')
    try {
      await wrapper.get('#workspace-name-input').setValue('personal-renamed')
      state.failWorkspaces = true
      useProjectStore().workspaceRegistryRevision++
      await flushPromises()
      await wrapper.vm.$router.push('/settings/providers')
      await flushPromises()
      await wrapper.vm.$router.push('/settings/workspace')
      await flushPromises()
      expect(wrapper.text()).toContain('Failed to load workspaces')
      expect((wrapper.get('#workspace-name-input').element as HTMLInputElement).value).toBe('personal-renamed')
      expect(wrapper.find('.workspace-discard').exists()).toBe(true)
      state.failWorkspaces = false
      await wrapper.get('[data-testid="retry-overview-workspaces"]').trigger('click')
      await flushPromises()
      expect((wrapper.get('#workspace-name-input').element as HTMLInputElement).value).toBe('personal-renamed')
      expect(wrapper.get('.workspace-save').attributes('disabled')).toBeUndefined()
    } finally { wrapper.unmount() }
  })

  it('preserves a draft separately when the active workspace is archived remotely', async () => {
    state.workspaces = workspaces()
    const wrapper = await mountWorkspacesTab()
    try {
      await trimSwitch(wrapper, 'Notebook editing').trigger('click')
      state.workspaces = {
        ...workspaces(),
        active: 'other',
        primary: 'other',
        workspaces: [{ name: 'other', vault_root: 'other/memory-vault', default_provider: 'claude', color: 'pink' }],
      }
      await useProjectStore().refreshWorkspaceRegistry()
      await flushPromises()
      const recovery = wrapper.get('[data-testid="removed-workspace-draft"]')
      expect(recovery.text()).toContain('personal')
      const saved = (recovery.get('textarea').element as HTMLTextAreaElement).value
      expect(JSON.parse(saved)).toMatchObject({ name: 'personal', claude_trim: { 'tool:NotebookEdit': false } })
      expect(wrapper.get('.trim-card').text()).toContain('Workspace: other')
      expect(trimSwitch(wrapper, 'Notebook editing').attributes('aria-checked')).toBe('false')
      await recovery.get('button').trigger('click')
      expect(wrapper.find('[data-testid="removed-workspace-draft"]').exists()).toBe(false)
    } finally { wrapper.unmount() }
  })

  it('preserves an unsaved workspace name when its workspace disappears', async () => {
    state.workspaces = workspaces()
    const wrapper = await mountWorkspacesTab('/settings/workspace')
    try {
      await wrapper.get('#workspace-name-input').setValue('new-name')
      state.workspaces = {
        ...workspaces(),
        active: 'other',
        primary: 'other',
        workspaces: [{ name: 'other', vault_root: 'other/memory-vault', default_provider: 'claude', color: 'pink' }],
      }
      await useProjectStore().refreshWorkspaceRegistry()
      await flushPromises()
      const saved = (wrapper.get('[data-testid="removed-workspace-draft"] textarea').element as HTMLTextAreaElement).value
      expect(JSON.parse(saved)).toMatchObject({ name: 'personal', workspace_name_draft: 'new-name' })
    } finally { wrapper.unmount() }
  })

  it('renders the catalog grouped, with the scope note', async () => {
    state.workspaces = workspaces()
    const wrapper = await mountWorkspacesTab()
    try {
      const card = wrapper.get('.trim-card')
      expect(wrapper.findAll('.trim-group')).toHaveLength(5)
      const titles = wrapper.findAll('.trim-group-title').map(t => t.text())
      expect(titles).toEqual(expect.arrayContaining(['Scheduling', 'Features', 'Review', 'Connectors']))
      const disclosures = wrapper.findAll('details.trim-disclosure')
      expect(disclosures).toHaveLength(1)
      expect(disclosures[0].get('summary').text()).toBe('Bundled skills · 2 of 4 hidden')
      expect(card.text()).toContain('Claude chats only')
      expect(card.text()).toContain('next turn')
      expect(trimSwitch(wrapper, 'Notebook editing').attributes('aria-checked')).toBe('false')
      expect(trimSwitch(wrapper, 'Notebook editing').text()).toBe('Off')
      expect(trimSwitch(wrapper, 'Report findings').attributes('aria-checked')).toBe('true')
      expect(trimSwitch(wrapper, 'Report findings').text()).toBe('On')
    } finally {
      wrapper.unmount()
    }
  })

  it('hides the card when the engine sends no catalog', async () => {
    state.workspaces = workspaces({}, false)
    const wrapper = await mountWorkspacesTab()
    try {
      expect(wrapper.find('.trim-card').exists()).toBe(false)
      expect(wrapper.find('.provider-advanced').exists()).toBe(false)
    } finally {
      wrapper.unmount()
    }
  })

  it('folds trimming under Claude Code only and omits it from the page rail', async () => {
    state.workspaces = workspaces()
    const wrapper = await mountWorkspacesTab()
    try {
      const labels = wrapper.findAll('.settings-toc-item').map(item => item.text())
      expect(labels).not.toContain('Claude context trimming')
      expect(wrapper.findAll('.provider-advanced')).toHaveLength(1)
      const menu = wrapper.get('details.provider-advanced')
      expect(menu.element.closest('.credential-row')?.querySelector('.set-row-title')?.textContent).toBe('Claude Code')
      expect(menu.get('summary').text()).toBe('Advanced · Claude context trimming')
      expect(menu.attributes('open')).toBeUndefined()
      expect(menu.find('.trim-card').exists()).toBe(true)
    } finally {
      wrapper.unmount()
    }
  })

  it('does not appear in workspace overview', async () => {
    state.workspaces = workspaces()
    const wrapper = await mountWorkspacesTab('/settings/workspace')
    try {
      expect(wrapper.find('.trim-card').exists()).toBe(false)
    } finally {
      wrapper.unmount()
    }
  })

  it('keeps the shared draft when navigating between Providers and Overview', async () => {
    state.workspaces = workspaces()
    const wrapper = await mountWorkspacesTab()
    try {
      await trimSwitch(wrapper, 'Notebook editing').trigger('click')
      await wrapper.vm.$router.push('/settings/workspace')
      await flushPromises()
      expect(wrapper.find('.workspace-save').exists()).toBe(true)
      await wrapper.vm.$router.push('/settings/providers')
      await flushPromises()
      expect(trimSwitch(wrapper, 'Notebook editing').attributes('aria-checked')).toBe('true')
      await wrapper.get('.workspace-discard').trigger('click')
      await flushPromises()
      expect(trimSwitch(wrapper, 'Notebook editing').attributes('aria-checked')).toBe('false')
    } finally {
      wrapper.unmount()
    }
  })

  it('scheduling options are trimmed by default, can be un-trimmed, and the group explains it', async () => {
    state.workspaces = workspaces()
    const wrapper = await mountWorkspacesTab()
    try {
      const toggle = trimSwitch(wrapper, 'Routine triggers')
      expect(toggle.attributes('disabled')).toBeUndefined()
      expect(toggle.attributes('aria-checked')).toBe('false')
      expect(wrapper.get('.trim-group-note').text()).toContain("outside Ciaobot's schedules")
      expect(wrapper.get('.trim-card').text()).not.toContain('Always hidden')
      // The loop family is always denied by the engine and has no row here.
      expect(wrapper.get('.trim-card').text()).not.toMatch(/Cron|Wakeup|\/loop/)
      await toggle.trigger('click')
      await flushPromises()
      expect(trimSwitch(wrapper, 'Routine triggers').attributes('aria-checked')).toBe('true')
      expect(wrapper.find('.workspace-save').exists()).toBe(true)
      await trimSwitch(wrapper, 'Routine triggers').trigger('click')
      await flushPromises()
      expect(trimSwitch(wrapper, 'Routine triggers').attributes('aria-checked')).toBe('false')
      expect(wrapper.find('.workspace-save').exists()).toBe(false)
    } finally {
      wrapper.unmount()
    }
  })

  it('toggling saves a sparse claude_trim', async () => {
    const { api } = await import('../../lib/api')
    state.workspaces = workspaces()
    const wrapper = await mountWorkspacesTab()
    try {
      await trimSwitch(wrapper, 'Notebook editing').trigger('click')
      await trimSwitch(wrapper, 'Report findings').trigger('click')
      await flushPromises()
      expect(trimSwitch(wrapper, 'Notebook editing').attributes('aria-checked')).toBe('true')
      expect(trimSwitch(wrapper, 'Report findings').attributes('aria-checked')).toBe('false')

      await wrapper.get('.workspace-save').trigger('click')
      await flushPromises()

      expect(api.patch).toHaveBeenCalledWith(
        '/api/workspaces/personal',
        expect.objectContaining({ claude_trim: { 'tool:NotebookEdit': false, 'tool:ReportFindings': true } }),
      )
    } finally {
      wrapper.unmount()
    }
  })

  it('toggling back to the default leaves the form clean', async () => {
    state.workspaces = workspaces()
    const wrapper = await mountWorkspacesTab()
    try {
      await trimSwitch(wrapper, 'Notebook editing').trigger('click')
      await trimSwitch(wrapper, 'Notebook editing').trigger('click')
      await flushPromises()
      expect(wrapper.find('.workspace-save').exists()).toBe(false)
    } finally {
      wrapper.unmount()
    }
  })

  it('Reset to defaults sends {}', async () => {
    const { api } = await import('../../lib/api')
    state.workspaces = workspaces({ claude_trim: { 'tool:NotebookEdit': false } })
    const wrapper = await mountWorkspacesTab()
    try {
      expect(trimSwitch(wrapper, 'Notebook editing').attributes('aria-checked')).toBe('true')
      expect(wrapper.get('.trim-reset').attributes('disabled')).toBeUndefined()
      await wrapper.get('.trim-reset').trigger('click')
      await flushPromises()
      expect(trimSwitch(wrapper, 'Notebook editing').attributes('aria-checked')).toBe('false')

      await wrapper.get('.workspace-save').trigger('click')
      await flushPromises()
      expect(api.patch).toHaveBeenCalledWith(
        '/api/workspaces/personal',
        expect.objectContaining({ claude_trim: {} }),
      )
    } finally {
      wrapper.unmount()
    }
  })

  it('Reset to defaults is disabled when nothing is overridden', async () => {
    state.workspaces = workspaces()
    const wrapper = await mountWorkspacesTab()
    try {
      expect(wrapper.get('.trim-reset').attributes('disabled')).toBeDefined()
    } finally {
      wrapper.unmount()
    }
  })

  it('shows the claude.ai connectors option and toggles it', async () => {
    const { api } = await import('../../lib/api')
    state.workspaces = workspaces()
    const wrapper = await mountWorkspacesTab()
    try {
      const toggle = trimSwitch(wrapper, 'claude.ai connectors')
      expect(toggle.attributes('aria-checked')).toBe('true')
      expect(toggle.text()).toBe('On')
      expect(wrapper.text()).toContain("Your Claude account's connectors (Slack, Jira, …)")
      await toggle.trigger('click')
      await flushPromises()
      expect(trimSwitch(wrapper, 'claude.ai connectors').attributes('aria-checked')).toBe('false')
      await wrapper.get('.workspace-save').trigger('click')
      await flushPromises()
      expect(api.patch).toHaveBeenCalledWith(
        '/api/workspaces/personal',
        expect.objectContaining({ claude_trim: { 'setting:claude_ai_connectors': true } }),
      )
    } finally {
      wrapper.unmount()
    }
  })

  it('extra denied tools shows and saves disallowed_tools', async () => {
    const { api } = await import('../../lib/api')
    state.workspaces = workspaces({ disallowed_tools: ['mcp__x'] })
    const wrapper = await mountWorkspacesTab()
    try {
      const field = wrapper.get('#trim-extra-tools-personal')
      expect((field.element as HTMLInputElement).value).toBe('mcp__x')
      await field.setValue('mcp__slack, Bash')
      await wrapper.get('.workspace-save').trigger('click')
      await flushPromises()

      expect(api.patch).toHaveBeenCalledWith(
        '/api/workspaces/personal',
        expect.objectContaining({ disallowed_tools: ['mcp__slack', 'Bash'] }),
      )
      expect(vi.mocked(api.patch).mock.calls[0][1]).not.toHaveProperty('claude_trim')
    } finally {
      wrapper.unmount()
    }
  })
})
