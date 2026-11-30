// @vitest-environment jsdom
// A subagent or command row shows one origin badge. The origin label already
// names the scope (Global, Installed), so repeating the raw scope beside it
// read as a duplicate.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { createApp, defineComponent, h, nextTick } from 'vue'
import { api } from '../../lib/api'
import type { AgentAssetsResponse } from '../../lib/types'
import { useProjectStore } from '../../stores/projects'

const responses: Record<string, unknown> = {
  '/api/workspaces': {
    workspaces: [{ name: 'personal', vault_root: 'memory-vault/personal', default_provider: 'claude' }],
    active: 'personal',
    provider_options: [{ value: 'claude', label: 'Anthropic (via Claude Code)' }],
  },
  '/api/settings/routines': { model_options: { anthropic: [] } },
  '/api/admin/skills': { counts: {}, skills: [] },
  '/api/commands': { commands: [], skills: [] },
  '/api/agent-assets': {
    subagents: [{
      name: 'researcher',
      description: 'd',
      source: 'user',
      scope: 'global',
      path: '/u/.claude/agents/researcher.md',
      editable: false,
      vault_path: '',
      content: '',
    }],
    commands: [{
      name: 'deploy',
      description: 'd',
      argument_hint: '',
      source: 'project',
      scope: 'installed',
      path: '/p/.claude/commands/deploy.md',
      editable: false,
      vault_path: '',
      content: '',
    }],
    health: { status: 'ok', checks: [] },
  },
  '/api/mcp/usage': {},
  '/api/settings/providers': { connections: {} },
}

beforeEach(() => {
  setActivePinia(createPinia())
  vi.spyOn(api, 'get').mockImplementation(async (raw: string) => {
    const path = raw.split('?')[0]
    return (path in responses ? responses[path] : {}) as never
  })
  vi.spyOn(api, 'post').mockImplementation(async () => ({} as never))
  vi.spyOn(api, 'patch').mockImplementation(async () => ({} as never))
  vi.spyOn(api, 'del').mockImplementation(async () => ({} as never))
})

afterEach(() => vi.restoreAllMocks())

// Settings is routed, so it is mounted inside a real router rather than
// through a test-only prop.
async function mountSettings(tab: string) {
  const { createMemoryHistory, createRouter } = await import('vue-router')
  const { default: SettingsView } = await import('../SettingsView.vue')
  const Stub = defineComponent({ render: () => h('div') })
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', component: Stub },
      { path: '/settings', component: Stub },
      { path: '/settings/:tab', component: Stub },
      { path: '/chat/:id', component: Stub },
    ],
  })
  await router.push(`/settings/${tab}`)
  await router.isReady()
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp(SettingsView as never)
  app.use(router)
  app.mount(host)
  await nextTick()
  await nextTick()
  await Promise.resolve()
  await nextTick()
  return { app, router, host }
}

function badgesOf(host: HTMLElement, name: string): string[] {
  const row = Array.from(host.querySelectorAll<HTMLElement>('.skill-row'))
    .find(el => {
      const label = el.querySelector('.skill-name, .command-name')?.textContent?.trim()
      return label === name || label === `/${name}`
    })
  expect(row).toBeTruthy()
  return Array.from(row!.querySelectorAll('.skill-badges .badge')).map(b => b.textContent?.trim() ?? '')
}

const assetTabs = [
  { tab: 'skills', endpoint: '/api/admin/skills', empty: 'No custom skills yet.', error: 'Failed to load skills' },
  { tab: 'subagents', endpoint: '/api/agent-assets', empty: 'No subagents yet.', error: 'Failed to load workspace assets' },
  { tab: 'commands', endpoint: '/api/agent-assets', empty: 'No slash commands yet.', error: 'Failed to load workspace assets' },
]

describe.each(assetTabs)('Settings $tab inventory state', ({ tab, endpoint, empty, error }) => {
  it.each([
    { state: 'omitted list', payload: {}, loaded: true },
    { state: 'empty list', payload: { [tab]: [] }, loaded: true },
    { state: 'invalid list', payload: { [tab]: null }, loaded: false },
    { state: 'invalid entry', payload: { [tab]: [null] }, loaded: false },
    { state: 'invalid response', payload: null, loaded: false },
    { state: 'error response', payload: { error: 'Inventory unavailable' }, loaded: false },
    { state: 'failed request', payload: new Error('Inventory unavailable'), loaded: false },
  ])('agrees between the body and rail for a $state', async ({ payload, loaded }) => {
    vi.mocked(api.get).mockImplementation(async (raw: string) => {
      const path = raw.split('?')[0]
      if (path === endpoint) {
        if (payload instanceof Error) throw payload
        return payload as never
      }
      return (responses[path] ?? {}) as never
    })
    const { app, host } = await mountSettings(tab)
    try {
      const main = host.querySelector('.settings-main')!
      const rail = host.querySelector('.settings-rail-assets')!
      if (loaded) {
        expect(main.textContent).toContain(empty)
        expect(Array.from(rail.querySelectorAll('.docked-fact')).map(row => row.textContent)).toEqual(['Custom0', 'Built in0'])
        expect(rail.textContent).not.toContain('Could not read')
      } else {
        expect(main.textContent).toContain(error)
        expect(main.textContent).not.toContain(empty)
        expect(rail.textContent).toContain(`Could not read ${tab}.`)
        expect(rail.querySelector('.docked-fact')).toBeNull()
      }
    } finally {
      app.unmount()
      host.remove()
    }
  })
})

it.each([
  { validTab: 'subagents', invalidTab: 'commands', name: 'researcher', origin: 'Global' },
  { validTab: 'commands', invalidTab: 'subagents', name: 'deploy', origin: 'Installed' },
])('shows workspace health and valid $validTab when $invalidTab is malformed', async ({ validTab, invalidTab, name, origin }) => {
  const assets = responses['/api/agent-assets'] as AgentAssetsResponse
  const mixed = {
    ...assets,
    [invalidTab]: null,
    health: { status: 'warn', checks: [{ id: 'asset-links', title: 'Asset links need repair', status: 'warn' }] },
  }
  vi.mocked(api.get).mockImplementation(async (raw: string) => {
    const path = raw.split('?')[0]
    if (path === '/api/workspace-health') return mixed.health as never
    return (path === '/api/agent-assets' ? mixed : (responses[path] ?? {})) as never
  })
  const { app, router, host } = await mountSettings(validTab)
  try {
    expect(badgesOf(host, name)).toEqual([origin])
    expect(host.querySelector('.settings-rail-assets')?.textContent).toContain(`${origin}1`)

    await router.push(`/settings/${invalidTab}`)
    await vi.waitFor(() => {
      expect(host.querySelector('.settings-main')?.textContent).toContain(`Invalid ${invalidTab} list.`)
      expect(host.querySelector('.settings-rail-assets')?.textContent).toContain(`Could not read ${invalidTab}.`)
    })

    await router.push('/settings/workspace#workspace-health')
    await vi.waitFor(() => {
      expect(host.querySelector('.health-title')?.textContent).toBe('Asset links need repair')
      expect(host.querySelector('#workspace-health')?.textContent).toContain('Needs attention')
    })
  } finally {
    app.unmount()
    host.remove()
  }
})

describe('Settings asset rows show one origin badge', () => {
  it('labels a global subagent once', async () => {
    const store = useProjectStore()
    await store.fetchWorkspaces()
    store.activeWorkspace = 'personal'

    const { app, host } = await mountSettings('subagents')
    try {
      expect(badgesOf(host, 'researcher')).toEqual(['Global'])
      expect(Array.from(host.querySelectorAll('.settings-rail-assets .docked-fact')).map(row => row.textContent?.replace(/\s+/g, ' ').trim())).toContain('Global1')
    } finally {
      app.unmount()
      host.remove()
    }
  })

  it('keeps unclassified origins separate from Global', async () => {
    const assets = responses['/api/agent-assets'] as { subagents: Array<Record<string, unknown>> }
    assets.subagents.push({ name: 'mystery', description: 'd', source: 'unknown', scope: 'mystery', path: '/unknown', editable: true, vault_path: '', content: '' })
    const store = useProjectStore()
    await store.fetchWorkspaces()
    store.activeWorkspace = 'personal'

    const { app, host } = await mountSettings('subagents')
    try {
      const summary = Array.from(host.querySelectorAll('.settings-rail-assets .docked-fact')).map(row => row.textContent?.replace(/\s+/g, ' ').trim())
      expect(summary).toContain('Global1')
      expect(summary).toContain('Other1')
    } finally {
      app.unmount()
      host.remove()
      assets.subagents.pop()
    }
  })

  it('labels an installed command once', async () => {
    const store = useProjectStore()
    await store.fetchWorkspaces()
    store.activeWorkspace = 'personal'

    const { app, host } = await mountSettings('commands')
    try {
      expect(badgesOf(host, 'deploy')).toEqual(['Installed'])
      expect(Array.from(host.querySelectorAll('.settings-rail-assets .docked-fact')).map(row => row.textContent?.replace(/\s+/g, ' ').trim())).toContain('Installed1')
    } finally {
      app.unmount()
      host.remove()
    }
  })
})
