// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { flushPromises, mount } from '@vue/test-utils'
import { createMemoryHistory, createRouter } from 'vue-router'
import { defineComponent, h, nextTick } from 'vue'
import { api } from '../../lib/api'
import { invalidateProviderReads } from '../../lib/providerOperations'
import { useProjectStore } from '../../stores/projects'
import { MAC_APP_SETTINGS_CHANGED } from '../../lib/macAppSettings'
import SettingsView from '../SettingsView.vue'

afterEach(() => {
  vi.restoreAllMocks()
  delete (globalThis as Record<string, unknown>).__CIAOBOT_DESKTOP__
  vi.unstubAllGlobals()
})

const ROUTINES = { workspace_context: { workspace_root: '/srv/ciao' } }

function stubGet(routines: unknown = {}) {
  return vi.spyOn(api, 'get').mockImplementation(async (url: string) => {
    if (url === '/api/settings/routines') return routines as never
    if (url === '/api/auth/settings') return { password_configured: true } as never
    if (url === '/api/local/status') return { git_repo: true, branch: 'main', dirty: false } as never
    if (url === '/api/workspace-move') return { workspace_root: '/srv/ciao', operation: null } as never
    if (url === '/api/agent-assets') return { subagents: [], commands: [], health: { status: 'ok', checks: [] } } as never
    if (url === '/api/workspace-health') return { status: 'ok', checks: [] } as never
    return {} as never
  })
}

async function mountSettings(path: string, routines?: unknown) {
  setActivePinia(createPinia())
  const stub = defineComponent({ render: () => h('div') })
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/settings', component: stub },
      { path: '/settings/:tab', component: stub },
    ],
  })
  await router.push(path)
  await router.isReady()
  const get = stubGet(routines)
  // spyOn returns the existing spy when a test mounts twice: count this mount only.
  get.mockClear()
  const wrapper = mount(SettingsView, {
    attachTo: document.body,
    global: { plugins: [router], stubs: { Teleport: true } },
  })
  await flushPromises()
  await nextTick()
  await nextTick()
  return { wrapper, router, get }
}

function titles(wrapper: Awaited<ReturnType<typeof mountSettings>>['wrapper']): string[] {
  return wrapper.findAll('.section-title').map(el => el.text())
}

function calledUrls(get: ReturnType<typeof stubGet>): string[] {
  return get.mock.calls.map(call => String(call[0]).split('?')[0])
}

describe('Settings pages', () => {
  const MOVED = ['Appearance', 'This host', 'PWA password', 'Other devices', 'Network access', 'Developer', 'Workspace health', 'Memory backup', 'Keyboard shortcuts']

  it('hides Use Ciaobot as an app inside Ciaobot for Mac', async () => {
    ;(globalThis as Record<string, unknown>).__CIAOBOT_DESKTOP__ = true
    const general = await mountSettings('/settings')
    try {
      const t = titles(general.wrapper)
      for (const title of ['Updates', 'Notifications', 'Show in menu bar', 'Start at sign-in']) {
        expect(t).toContain(title)
      }
      expect(t).not.toContain('Use Ciaobot as an app')
      expect(general.wrapper.find('#install-app').exists()).toBe(false)
    } finally {
      general.wrapper.unmount()
    }
  })

  it('each page renders only its own cards', async () => {
    const general = await mountSettings('/settings')
    try {
      const t = titles(general.wrapper)
      for (const title of ['Updates', 'Use Ciaobot as an app', 'Notifications', 'Start at sign-in']) {
        expect(t).toContain(title)
      }
      for (const title of MOVED) expect(t).not.toContain(title)
      expect(general.wrapper.get('#engine-maintenance').attributes('open')).toBeUndefined()
    } finally {
      general.wrapper.unmount()
    }

    const appearance = await mountSettings('/settings/appearance')
    try {
      expect(titles(appearance.wrapper)).toEqual(['Appearance'])
    } finally {
      appearance.wrapper.unmount()
    }

    const access = await mountSettings('/settings/access')
    try {
      expect(titles(access.wrapper)).toEqual(['PWA password', 'Other devices', 'Network access'])
    } finally {
      access.wrapper.unmount()
    }

    const overview = await mountSettings('/settings/workspace')
    try {
      expect(titles(overview.wrapper)).toEqual(expect.arrayContaining(['Memory backup', 'Workspace health']))
      expect(overview.wrapper.find('#engine-maintenance').exists()).toBe(false)
    } finally {
      overview.wrapper.unmount()
    }

    const withFolder = await mountSettings('/settings#engine-maintenance', ROUTINES)
    try {
      const t = titles(withFolder.wrapper)
      expect(t).toEqual(expect.arrayContaining(['This host', 'Ciaobot folder']))
      expect(withFolder.wrapper.text()).not.toContain('Log level')
      expect(t).not.toContain('Developer')
    } finally {
      withFolder.wrapper.unmount()
    }
  })

  it('gives every navigation tab truthful context in the shared docked-window rail', async () => {
    const cases = [
      ['/settings', 'Current engine'],
      ['/settings/appearance', 'Current appearance'],
      ['/settings/access', 'Access'],
      ['/settings/providers', 'Provider status'],
      ['/settings/workspaces', 'Workspace registry'],
      ['/settings/workspace', 'Workspace tools'],
      ['/settings/skills', 'Skills'],
      ['/settings/subagents', 'Subagents'],
      ['/settings/commands', 'Commands'],
      ['/settings/mcp', 'Managed by each CLI'],
    ] as const
    for (const [path, contextTitle] of cases) {
      const page = await mountSettings(path)
      try {
        const rail = page.wrapper.get('.settings-rail')
        expect(rail.findAll('.docked-window').length, path).toBeGreaterThan(0)
        expect(rail.text(), path).toContain(contextTitle)
        expect(rail.find(':scope > .rail-section').exists(), path).toBe(false)
        expect(rail.text()).not.toContain('On this page')
      } finally {
        page.wrapper.unmount()
      }
    }
  })

  it('uses shared compact primaries and one action alignment in asset and workspace forms', async () => {
    const skills = await mountSettings('/settings/skills')
    try {
      const toggle = skills.wrapper.findAll('button').find(button => button.text() === 'New skill')
      expect(toggle).toBeTruthy()
      await toggle!.trigger('click')
      const upload = skills.wrapper.findAll('button').find(button => button.text() === 'Upload zip')
      expect(upload?.classes()).toContain('btn-primary')
      expect(upload?.classes()).toContain('btn-small')
    } finally {
      skills.wrapper.unmount()
    }

    const workspaces = await mountSettings('/settings/workspaces')
    try {
      const toggle = workspaces.wrapper.findAll('button').find(button => button.text() === 'New workspace')
      expect(toggle?.element.parentElement?.classList.contains('settings-card-header-actions')).toBe(true)
      await toggle!.trigger('click')
      const create = workspaces.wrapper.findAll('button').find(button => button.text() === 'Create and open')
      expect(create?.classes()).toContain('btn-primary')
      expect(create?.classes()).toContain('btn-small')
    } finally {
      workspaces.wrapper.unmount()
    }
  })

  it('loaders follow the cards', async () => {
    const home = await mountSettings('/settings')
    try {
      const urls = calledUrls(home.get)
      expect(urls).toContain('/api/package/status')
      expect(urls).not.toContain('/api/settings/routines')
      expect(urls).toContain('/api/auth/settings')
      expect(urls).not.toContain('/api/local/status')
    } finally {
      home.wrapper.unmount()
    }

    const appearance = await mountSettings('/settings/appearance')
    try {
      const urls = calledUrls(appearance.get)
      for (const url of ['/api/auth/settings', '/api/local/status', '/api/workspace-move', '/api/package/status']) {
        expect(urls).not.toContain(url)
      }
    } finally {
      appearance.wrapper.unmount()
    }

    const access = await mountSettings('/settings/access')
    try {
      const urls = calledUrls(access.get)
      expect(urls).toContain('/api/auth/settings')
      expect(urls).toContain('/api/settings/routines')
      expect(urls).not.toContain('/api/package/status')
      expect(urls).not.toContain('/api/local/status')
    } finally {
      access.wrapper.unmount()
    }

    const maintenance = await mountSettings('/settings#engine-maintenance')
    try {
      const urls = calledUrls(maintenance.get)
      for (const url of ['/api/local/status', '/api/settings/routines', '/api/workspace-move', '/api/package/status']) {
        expect(urls).toContain(url)
      }
      expect(urls).not.toContain('/api/agent-assets')
    } finally {
      maintenance.wrapper.unmount()
    }
  })

  it('reports the failed provider refresh in both the page and rail', async () => {
    const { wrapper, router, get } = await mountSettings('/settings/appearance')
    try {
      let unavailable = false
      get.mockImplementation(async (url: string) => {
        if (url === '/api/settings/routines') return { model_options: { anthropic: [] } } as never
        if (url === '/api/settings/providers') {
          if (unavailable) throw new Error('Provider read failed')
          return { connections: {
            claude: { name: 'claude', label: 'Claude Code', ok: true, state: 'ready', command: 'claude' },
          } } as never
        }
        return {} as never
      })
      await router.push('/settings/providers')
      await flushPromises()
      const rail = wrapper.get('.settings-rail-status')
      expect(rail.text()).toContain('Connected')

      unavailable = true
      invalidateProviderReads()
      await flushPromises()
      expect(wrapper.get('.settings-main').text()).toContain('Could not load provider status.')
      expect(rail.text()).toContain('Could not load provider status.')
      expect(rail.text()).not.toContain('Connected')
    } finally {
      wrapper.unmount()
    }
  })

  it('keeps the same install health report when the active workspace changes', async () => {
    const { wrapper, router, get } = await mountSettings('/settings/workspace')
    try {
      const projects = useProjectStore()
      const health = () => wrapper.get('#workspace-health .badge').text()
      projects.activeWorkspace = 'alpha'
      expect(health()).toBe('Healthy')

      await router.push('/settings/appearance')
      projects.activeWorkspace = 'beta'
      await router.push('/settings/workspace#workspace-health')
      await flushPromises()
      expect(health()).toBe('Healthy')
      expect(document.activeElement).toBe(wrapper.get('#workspace-health').element)
      expect(calledUrls(get).filter(url => url === '/api/workspace-health')).toHaveLength(1)
      expect(calledUrls(get)).not.toContain('/api/agent-assets')
    } finally {
      wrapper.unmount()
    }
  })

  it('mirrors native changes and delegates each Mac switch independently', async () => {
    vi.stubGlobal('__CIAOBOT_DESKTOP__', true)
    let login = false
    let menuBar = true
    const postMessage = vi.fn(async ({ op, on }: { op: string; on?: boolean }) => {
      if (op === 'setStartAtSignIn') login = on!
      if (op === 'setShowInMenuBar') menuBar = on!
      return { v: 1, notifications: null, startAtSignIn: { enabled: login, detail: '', retry: null }, showInMenuBar: menuBar }
    })
    vi.stubGlobal('webkit', { messageHandlers: { ciaobotAppSettings: { postMessage } } })
    const { wrapper } = await mountSettings('/settings')
    try {
      const loginSwitch = wrapper.get('[role="switch"][aria-label="Start at sign-in"]')
      const menuSwitch = wrapper.get('[role="switch"][aria-label="Show in menu bar"]')
      expect(loginSwitch.attributes('aria-checked')).toBe('false')
      await loginSwitch.trigger('click')
      await flushPromises()
      expect(loginSwitch.attributes('aria-checked')).toBe('true')
      expect(postMessage).toHaveBeenCalledWith({ op: 'setStartAtSignIn', on: true })

      menuBar = false
      window.dispatchEvent(new Event(MAC_APP_SETTINGS_CHANGED))
      await flushPromises()
      expect(menuSwitch.attributes('aria-checked')).toBe('false')
      expect(wrapper.get('.settings-rail').text()).toContain('Menu barOff')
      await menuSwitch.trigger('click')
      await flushPromises()
      expect(menuSwitch.attributes('aria-checked')).toBe('true')
      expect(loginSwitch.attributes('aria-checked')).toBe('true')
    } finally {
      wrapper.unmount()
    }
  })

  describe('anchors', () => {
    beforeEach(() => {
      Element.prototype.scrollIntoView = vi.fn()
    })

    it('#chat-providers scrolls after mount without moving focus on a direct visit', async () => {
      const { wrapper } = await mountSettings('/settings/providers#chat-providers')
      try {
        const card = wrapper.get('#chat-providers').element
        const scroll = vi.mocked(Element.prototype.scrollIntoView)
        expect(scroll.mock.contexts.filter(element => element === card)).toHaveLength(1)
        expect(document.activeElement).not.toBe(card)
      } finally {
        wrapper.unmount()
      }
    })

    it('#other-devices scrolls on the access page', async () => {
      const { wrapper } = await mountSettings('/settings/access#other-devices')
      try {
        await flushPromises()
        const spy = vi.mocked(Element.prototype.scrollIntoView)
        const targets = spy.mock.contexts.filter(el => (el as Element).id === 'other-devices')
        expect(targets).toHaveLength(1)
      } finally {
        wrapper.unmount()
      }
    })

    it('#updates scrolls on the general page', async () => {
      const { wrapper } = await mountSettings('/settings#updates')
      try {
        await flushPromises()
        const spy = vi.mocked(Element.prototype.scrollIntoView)
        const targets = spy.mock.contexts.filter(el => (el as Element).id === 'updates')
        expect(targets).toHaveLength(1)
      } finally {
        wrapper.unmount()
      }
    })

    it('#restart-host opens maintenance and scrolls in General', async () => {
      const { wrapper } = await mountSettings('/settings#restart-host')
      try {
        await flushPromises()
        const spy = vi.mocked(Element.prototype.scrollIntoView)
        const targets = spy.mock.contexts.filter(el => (el as Element).id === 'restart-host')
        expect(targets).toHaveLength(1)
      } finally {
        wrapper.unmount()
      }
    })

    it('#settings-ciaobot-folder scrolls to the Ciaobot folder card in General', async () => {
      const { wrapper } = await mountSettings('/settings#settings-ciaobot-folder', ROUTINES)
      try {
        await flushPromises()
        // The onboarding location stage links here to change the install folder.
        expect(wrapper.find('#settings-ciaobot-folder').exists()).toBe(true)
        const spy = vi.mocked(Element.prototype.scrollIntoView)
        const targets = spy.mock.contexts.filter(el => (el as Element).id === 'settings-ciaobot-folder')
        expect(targets).toHaveLength(1)
      } finally {
        wrapper.unmount()
      }
    })
  })
})
