// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { flushPromises, mount } from '@vue/test-utils'
import { createMemoryHistory, createRouter } from 'vue-router'
import { defineComponent, h, nextTick } from 'vue'
import { api } from '../../lib/api'
import { invalidateProviderReads } from '../../lib/providerOperations'
import { useProjectStore } from '../../stores/projects'
import SettingsView from '../SettingsView.vue'

afterEach(() => {
  vi.restoreAllMocks()
  delete (globalThis as Record<string, unknown>).__CIAOBOT_DESKTOP__
})

const ROUTINES = { workspace_context: { workspace_root: '/srv/ciao' } }

function stubGet(routines: unknown = {}) {
  return vi.spyOn(api, 'get').mockImplementation(async (url: string) => {
    if (url === '/api/settings/routines') return routines as never
    if (url === '/api/auth/settings') return { password_configured: true } as never
    if (url === '/api/local/status') return { git_repo: true, branch: 'main', dirty: false } as never
    if (url === '/api/workspace-move') return { workspace_root: '/srv/ciao', operation: null } as never
    if (url === '/api/agent-assets') return { subagents: [], commands: [], health: { status: 'ok', checks: [] } } as never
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
  const MOVED = ['This host', 'Password', 'Connect your iPhone in three steps', 'Developer', 'Workspace health', 'Memory backup']

  it('hides Use Ciaobot as an app inside Ciaobot for Mac', async () => {
    ;(globalThis as Record<string, unknown>).__CIAOBOT_DESKTOP__ = true
    const general = await mountSettings('/settings')
    try {
      const t = titles(general.wrapper)
      for (const title of ['Updates', 'Notifications', 'Keyboard shortcuts', 'This Mac']) {
        expect(t).toContain(title)
      }
      expect(t).not.toContain('Use Ciaobot as an app')
      expect(general.wrapper.text()).not.toContain('menu-bar Settings')
      expect(general.wrapper.find('#install-app').exists()).toBe(false)
    } finally {
      general.wrapper.unmount()
    }
  })

  it('each page renders only its own cards', async () => {
    const general = await mountSettings('/settings')
    try {
      const t = titles(general.wrapper)
      for (const title of ['Updates', 'What can Ciaobot do?', 'Use Ciaobot as an app', 'Notifications', 'Keyboard shortcuts', 'Appearance', 'Open source']) {
        expect(t).toContain(title)
      }
      // Appearance closes General, before the open-source note.
      expect(t.slice(-2)).toEqual(['Appearance', 'Open source'])
      expect(general.wrapper.find('#settings-this-mac').exists()).toBe(false)
      for (const title of MOVED) expect(t).not.toContain(title)
    } finally {
      general.wrapper.unmount()
    }

    const devices = await mountSettings('/settings/devices')
    try {
      // No HTTPS address in this stub: the steps lead, then the browser-only way, then the password.
      expect(titles(devices.wrapper)).toEqual(['Connect your iPhone in three steps', 'Same Wi-Fi, in a browser', 'Password'])
    } finally {
      devices.wrapper.unmount()
    }

    const extensions = await mountSettings('/settings/extensions')
    try {
      expect(titles(extensions.wrapper)).toEqual(['Skills', 'Subagents', 'Commands', 'MCP servers'])
      expect(extensions.wrapper.findAll('.extensions-jump-link').map(a => a.attributes('href'))).toEqual(['#skills', '#subagents', '#commands', '#mcp'])
    } finally {
      extensions.wrapper.unmount()
    }

    const advanced = await mountSettings('/settings/advanced')
    try {
      const t = titles(advanced.wrapper)
      for (const title of ['This host', 'Developer']) expect(t).toContain(title)
      expect(t).not.toContain('Ciaobot folder')
    } finally {
      advanced.wrapper.unmount()
    }

    const withFolder = await mountSettings('/settings/advanced', ROUTINES)
    try {
      const t = titles(withFolder.wrapper)
      expect(t).toContain('Ciaobot folder')
      expect(t).not.toContain('Main workspace')
    } finally {
      withFolder.wrapper.unmount()
    }
  })

  it('gives every navigation tab truthful context in the shared docked-window rail', async () => {
    const cases = [
      ['/settings', 'This install'],
      ['/settings/devices', 'Access'],
      ['/settings/providers', 'Provider status'],
      ['/settings/advanced', 'System status'],
      ['/settings/workspace', 'Workspaces'],
      ['/settings/extensions', 'Where they live'],
    ] as const
    for (const [path, contextTitle] of cases) {
      const page = await mountSettings(path)
      try {
        const rail = page.wrapper.get('.settings-rail')
        expect(rail.findAll('.docked-window').length, path).toBeGreaterThan(0)
        expect(rail.text(), path).toContain(contextTitle)
        expect(rail.find(':scope > .rail-section').exists(), path).toBe(false)
      } finally {
        page.wrapper.unmount()
      }
    }
  })

  it('uses shared compact primaries and one action alignment in asset and workspace forms', async () => {
    const skills = await mountSettings('/settings/extensions')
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

    const workspaces = await mountSettings('/settings/workspace')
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
      expect(urls).not.toContain('/api/auth/settings')
      expect(urls).not.toContain('/api/local/status')
    } finally {
      home.wrapper.unmount()
    }

    const extensions = await mountSettings('/settings/extensions')
    try {
      const urls = calledUrls(extensions.get)
      for (const url of ['/api/admin/skills', '/api/commands', '/api/agent-assets', '/api/settings/providers']) {
        expect(urls).toContain(url)
      }
      for (const url of ['/api/auth/settings', '/api/local/status', '/api/package/status']) {
        expect(urls).not.toContain(url)
      }
    } finally {
      extensions.wrapper.unmount()
    }

    const access = await mountSettings('/settings/devices')
    try {
      const urls = calledUrls(access.get)
      expect(urls).toContain('/api/auth/settings')
      // There is no bind-address card any more, so nothing on this page reads
      // the routines.
      expect(urls).not.toContain('/api/settings/routines')
      expect(urls).not.toContain('/api/package/status')
      expect(urls).not.toContain('/api/local/status')
    } finally {
      access.wrapper.unmount()
    }

    const advanced = await mountSettings('/settings/advanced')
    try {
      const urls = calledUrls(advanced.get)
      for (const url of ['/api/local/status', '/api/settings/routines', '/api/workspace-move', '/api/workspace-health']) {
        expect(urls).toContain(url)
      }
      expect(urls).not.toContain('/api/auth/settings')
      expect(urls).not.toContain('/api/package/status')
    } finally {
      advanced.wrapper.unmount()
    }
  })

  it('reports the failed provider refresh in both the page and rail', async () => {
    const { wrapper, router, get } = await mountSettings('/settings')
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
      expect(rail.text()).toContain('Ready')

      unavailable = true
      invalidateProviderReads()
      await flushPromises()
      expect(wrapper.get('.settings-main').text()).toContain('Could not load provider status.')
      expect(rail.text()).toContain('Could not load provider status.')
      expect(rail.text()).not.toContain('Ready')
    } finally {
      wrapper.unmount()
    }
  })

  it('retains engine health and host settings when switching workspaces', async () => {
    const { wrapper, router, get } = await mountSettings('/settings')
    try {
      get.mockImplementation(async (url: string) => {
        if (url === '/api/workspace-health') return { status: 'ok', checks: [] } as never
        return {} as never
      })
      const projects = useProjectStore()
      const health = () => wrapper.get('.settings-rail').findAll('dd').at(-1)?.text()
      projects.activeWorkspace = 'alpha'
      await router.push('/settings/advanced')
      await flushPromises()
      expect(health()).toBe('Healthy')

      await router.push('/settings')
      projects.activeWorkspace = 'beta'
      expect(get).not.toHaveBeenCalledWith('/api/agent-assets?workspace=beta')
      await router.push('/settings/advanced')
      await flushPromises()
      expect(health()).toBe('Healthy')
      expect(get).not.toHaveBeenCalledWith('/api/agent-assets?workspace=beta')
      for (const path of ['/api/local/status', '/api/settings/routines', '/api/workspace-move']) {
        expect(calledUrls(get).filter(url => url === path), path).toHaveLength(1)
      }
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

    it('#other-devices scrolls on the devices page', async () => {
      const { wrapper } = await mountSettings('/settings/devices#other-devices')
      try {
        await flushPromises()
        const spy = vi.mocked(Element.prototype.scrollIntoView)
        const targets = spy.mock.contexts.filter(el => (el as Element).id === 'other-devices')
        expect(targets).toHaveLength(1)
      } finally {
        wrapper.unmount()
      }
    })

    it.each(['skills', 'subagents', 'commands', 'mcp'])('#%s scrolls to its section on the extensions page', async id => {
      const { wrapper } = await mountSettings(`/settings/extensions#${id}`)
      try {
        await flushPromises()
        const spy = vi.mocked(Element.prototype.scrollIntoView)
        expect(spy.mock.contexts.some(el => (el as Element).id === id)).toBe(true)
      } finally {
        wrapper.unmount()
      }
    })

    it('scrolls the tray Settings link to This Mac on General', async () => {
      ;(globalThis as Record<string, unknown>).__CIAOBOT_DESKTOP__ = true
      const { wrapper } = await mountSettings('/settings#settings-this-mac')
      try {
        const spy = vi.mocked(Element.prototype.scrollIntoView)
        expect(spy.mock.contexts).toContain(wrapper.get('#settings-this-mac').element)
      } finally {
        wrapper.unmount()
      }
    })

    it('#appearance scrolls to the appearance card on the general page', async () => {
      const { wrapper } = await mountSettings('/settings#appearance')
      try {
        await flushPromises()
        const spy = vi.mocked(Element.prototype.scrollIntoView)
        expect(spy.mock.contexts.filter(el => (el as Element).id === 'appearance')).toHaveLength(1)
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

    it('#restart-host scrolls on the advanced page', async () => {
      const { wrapper } = await mountSettings('/settings/advanced#restart-host')
      try {
        await flushPromises()
        const spy = vi.mocked(Element.prototype.scrollIntoView)
        const targets = spy.mock.contexts.filter(el => (el as Element).id === 'restart-host')
        expect(targets).toHaveLength(1)
      } finally {
        wrapper.unmount()
      }
    })

    it('#settings-ciaobot-folder scrolls to the Ciaobot folder card on the advanced page', async () => {
      const { wrapper } = await mountSettings('/settings/advanced#settings-ciaobot-folder', ROUTINES)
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
