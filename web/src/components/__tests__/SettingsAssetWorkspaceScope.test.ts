// @vitest-environment jsdom
// Skills, Subagents, Commands and MCP servers belong to ONE workspace: the
// one selected in the sidebar. The point of these assertions is that the
// workspace name rides every request. Without it the list shows the install
// root while a write lands there too — which is a different root from the one
// a re-rooted install actually runs a workspace's agent from.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { createApp, defineComponent, h, nextTick } from 'vue'
import { flushPromises } from '@vue/test-utils'
import { api } from '../../lib/api'
import { useProjectStore } from '../../stores/projects'
import { detailControls } from '../../lib/settingsSearch'

const responses: Record<string, unknown> = {
  '/api/workspaces': {
    workspaces: [
      { name: 'personal', vault_root: 'memory-vault/personal', default_provider: 'claude' },
      { name: 'work', vault_root: 'memory-vault/work', default_provider: 'claude' },
    ],
    active: 'personal',
    provider_options: [{ value: 'claude', label: 'Anthropic (via Claude Code)' }],
  },
  '/api/settings/routines': { model_options: { anthropic: [] } },
  '/api/admin/skills': { counts: {}, skills: [] },
  '/api/commands': { commands: [], skills: [] },
  '/api/agent-assets': { subagents: [], commands: [], health: { status: 'ok', checks: [] } },
  '/api/settings/providers': { connections: {} },
}

let paths: string[] = []

beforeEach(() => {
  paths = []
  setActivePinia(createPinia())
  vi.spyOn(api, 'get').mockImplementation(async (raw: string) => {
    paths.push(raw)
    const path = raw.split('?')[0]
    return (path in responses ? responses[path] : {}) as never
  })
  vi.spyOn(api, 'post').mockImplementation(async (raw: string) => {
    paths.push(raw)
    return {} as never
  })
  vi.spyOn(api, 'patch').mockImplementation(async (raw: string) => {
    paths.push(raw)
    return {} as never
  })
  vi.spyOn(api, 'del').mockImplementation(async (raw: string) => {
    paths.push(raw)
    return {} as never
  })
})

afterEach(() => vi.restoreAllMocks())

// Settings is routed, so it is mounted inside a real router rather than
// through a test-only prop.
async function mountSettings(tab = 'extensions') {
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
  // The home tab is the bare `/settings` route: it has no tab segment.
  await router.push(tab === 'home' ? '/settings' : `/settings/${['skills', 'subagents', 'commands', 'mcp'].includes(tab) ? `extensions#${tab}` : tab}`)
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

// The Workspace health card of the advanced tab, the one the loader belongs to.
function healthCard(host: HTMLElement): HTMLElement {
  const card = Array.from(host.querySelectorAll<HTMLElement>('.card'))
    .find(el => el.querySelector('.section-title')?.textContent?.trim() === 'Workspace health')
  expect(card).toBeTruthy()
  return card!
}

describe('Settings asset tabs are scoped to the active workspace', () => {
  it('keeps the engine-wide workspace health report when the sidebar workspace changes', async () => {
    const store = useProjectStore()
    await store.fetchWorkspaces()
    store.activeWorkspace = 'personal'
    vi.mocked(api.get).mockImplementation(async (raw: string) => {
      paths.push(raw)
      if (raw === '/api/workspace-health') {
        return { status: 'warn', checks: [{ id: 'vault-writable', status: 'warn', title: 'Vault is not writable' }] } as never
      }
      return (responses[raw.split('?')[0]] ?? {}) as never
    })
    const { app, host } = await mountSettings('workspace#workspace-health')
    try {
      await vi.waitFor(() => expect(healthCard(host).textContent).toContain('Vault is not writable'))
      store.activeWorkspace = 'work'
      await nextTick()
      expect(healthCard(host).querySelector('.badge')?.textContent?.trim()).toBe('Needs attention')
      expect(paths.filter(path => path === '/api/workspace-health')).toHaveLength(1)
    } finally {
      app.unmount()
      host.remove()
    }
  })

  it('sends the selected workspace on the four scoped reads', async () => {
    const store = useProjectStore()
    await store.fetchWorkspaces()
    store.activeWorkspace = 'personal'
    paths = []

    const { app, host } = await mountSettings()
    try {
      // The four inventories share a workspace-scoped load.
      for (const path of ['/api/admin/skills', '/api/commands', '/api/agent-assets']) {
        expect(paths).toContain(`${path}?workspace=personal`)
      }
      expect(host.querySelector('#skills')).toBeTruthy()
    } finally {
      app.unmount()
      host.remove()
    }
  })

  it('refetches the scoped lists when the workspace changes', async () => {
    const store = useProjectStore()
    await store.fetchWorkspaces()
    store.activeWorkspace = 'personal'

    const { app, host } = await mountSettings()
    try {
      paths = []
      // Switching the sidebar's workspace switches which agent root these
      // sections describe; without the refetch the page would keep showing the
      // previous workspace's assets while every write went to the new one.
      store.activeWorkspace = 'work'
      await nextTick()
      await nextTick()
      await Promise.resolve()
      await nextTick()

      for (const path of ['/api/admin/skills', '/api/commands', '/api/agent-assets']) {
        expect(paths).toContain(`${path}?workspace=work`)
      }
      expect(host.querySelector('#skills')).toBeTruthy()
    } finally {
      app.unmount()
      host.remove()
    }
  })

  it('rejects an old search inventory after returning to the same workspace before the next read', async () => {
    const store = useProjectStore()
    await store.fetchWorkspaces()
    store.activeWorkspace = 'personal'
    let release!: (value: unknown) => void
    const slow = new Promise(resolve => { release = resolve })
    vi.mocked(api.get).mockImplementation(async (raw: string) => {
      if (raw === '/api/admin/skills?workspace=personal') return slow as never
      return (responses[raw.split('?')[0]] ?? {}) as never
    })
    const { app, host } = await mountSettings('home')
    try {
      detailControls.value!.load()
      expect(api.get).toHaveBeenCalledWith('/api/admin/skills?workspace=personal')
      store.activeWorkspace = 'work'
      store.activeWorkspace = 'personal'
      release({ skills: [{ name: 'obsolete', label: 'custom' }] })
      await flushPromises()
      expect(detailControls.value!.rows().skills).toEqual([])
    } finally {
      app.unmount()
      host.remove()
    }
  })

  it('drops a slower asset response from the workspace that was just left', async () => {
    const store = useProjectStore()
    await store.fetchWorkspaces()
    store.activeWorkspace = 'personal'
    let releasePersonal: (value: unknown) => void = () => {}
    vi.mocked(api.get).mockImplementation(async (raw: string) => {
      paths.push(raw)
      if (raw === '/api/admin/skills?workspace=personal') {
        return new Promise(resolve => { releasePersonal = resolve }) as never
      }
      if (raw === '/api/admin/skills?workspace=work') {
        return { counts: {}, skills: [{ name: 'work-only', label: 'custom', source: 'workspace', source_type: 'custom', description: '', path: '', content: '', installed_targets: [] }] } as never
      }
      const path = raw.split('?')[0]
      return (path in responses ? responses[path] : {}) as never
    })

    const { app, host } = await mountSettings('skills')
    try {
      store.activeWorkspace = 'work'
      await nextTick()
      await nextTick()
      await Promise.resolve()
      await nextTick()
      await vi.waitFor(() => expect(host.textContent).toContain('work-only'))

      releasePersonal({ counts: {}, skills: [{ name: 'personal-only', label: 'custom', source: 'workspace', source_type: 'custom', description: '', path: '', content: '', installed_targets: [] }] })
      await Promise.resolve()
      await nextTick()
      expect(host.textContent).toContain('work-only')
      expect(host.textContent).not.toContain('personal-only')
    } finally {
      app.unmount()
      host.remove()
    }
  })

  it('sends the workspace when creating a slash command', async () => {
    const store = useProjectStore()
    await store.fetchWorkspaces()
    store.activeWorkspace = 'work'

    const { app, host } = await mountSettings('commands')
    try {
      // Drive the real form: open it, fill the visible fields and click
      // Create, so the assertion covers the markup a user actually submits
      // rather than an internal function call.
      const root = app._container as HTMLElement
      const find = (pred: (el: Element) => boolean) =>
        [...root.querySelectorAll('input, textarea, button')]
          .find((el) => pred(el)) as HTMLInputElement | undefined

      find((el) => el.textContent?.trim() === 'New command')!.click()
      await nextTick()

      const nameInput = find((el) => el.getAttribute('placeholder')?.includes('summarize-decision') === true)
      const descInput = find((el) => el.getAttribute('placeholder')?.includes('slash command does') === true)
      const promptInput = find((el) => el.tagName === 'TEXTAREA')
      const createButton = find((el) => el.textContent?.trim() === 'Create command')
      expect(nameInput && descInput && promptInput && createButton).toBeTruthy()

      nameInput!.value = 'brief'
      nameInput!.dispatchEvent(new Event('input'))
      descInput!.value = 'Work brief.'
      descInput!.dispatchEvent(new Event('input'))
      promptInput!.value = 'Write it.'
      promptInput!.dispatchEvent(new Event('input'))
      await nextTick()

      const submit = find((el) => el.textContent?.trim() === 'Create command')!
      submit.click()
      await nextTick()
      await Promise.resolve()
      await nextTick()

      const calls = (api.post as unknown as {
        mock: { calls: [string, Record<string, unknown>][] }
      }).mock.calls
      const body = calls.find(([p]) => p === '/api/agent-assets/commands')?.[1]
      expect(body?.workspace).toBe('work')
      expect(body?.name).toBe('brief')
    } finally {
      app.unmount()
      host.remove()
    }
  })
})
