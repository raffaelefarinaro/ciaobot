// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { flushPromises, mount } from '@vue/test-utils'
import { useEventBus } from '@vueuse/core'
import { createMemoryHistory, createRouter, type Router } from 'vue-router'
import { defineComponent, h, nextTick } from 'vue'
import { api } from '../../lib/api'
import { openListSearch, searchTarget } from '../../lib/listSearch'
import { searchSettings, settingsControls } from '../../lib/settingsSearch'
import { invalidateProviderReads } from '../../lib/providerOperations'
import { useProjectStore } from '../../stores/projects'
import SettingsView from '../SettingsView.vue'
import RouteSkeleton from '../RouteSkeleton.vue'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  delete (globalThis as Record<string, unknown>).__CIAOBOT_DESKTOP__
})

const ROUTINES = { workspace_context: { workspace_root: '/srv/ciao' } }

function stubGet(routines: unknown = {}) {
  return vi.spyOn(api, 'get').mockImplementation(async (url: string) => {
    if (url === '/api/settings/routines') return routines as never
    if (url === '/api/server/health') return {
      platform: 'linux', cpu_percent: 12, uptime_seconds: 43200, version: '2.3.1',
      memory: null, disk: null, checks: [], events: [], alerts: [],
    } as never
    if (url === '/api/server/alerts') return { enabled: false, available: true, web_push: false, latest: null } as never
    if (url === '/api/mac/management') return { v: 1, host: 'other', available: false, reason: 'not_mac_host' } as never
    if (url === '/api/local/server-recovery/status') return {
      supported: true, busy: false, busy_reason: '', restore_root: '/home/demo/Ciaobot Restore',
      min_password_chars: 12, max_password_chars: 512, max_archive_bytes: 524288000, backup_suffix: '.ciaobak', scope: {},
    } as never
    if (url === '/api/auth/settings') return { password_configured: true } as never
    if (url === '/api/local/status') return { git_repo: true, branch: 'main', dirty: false } as never
    if (url === '/api/workspace-move') return { workspace_root: '/srv/ciao', operation: null } as never
    if (url === '/api/agent-assets') return { subagents: [], commands: [], health: { status: 'ok', checks: [] } } as never
    return {} as never
  })
}

/** What the sidebar does when a search result is chosen. */
async function openSetting(router: Router, path: string, section: string, selector: string) {
  await router.push(path)
  searchTarget.value = { kind: 'setting', section, selector }
  await flushPromises()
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
  await vi.dynamicImportSettled()
  return { wrapper, router, get }
}

function titles(wrapper: Awaited<ReturnType<typeof mountSettings>>['wrapper']): string[] {
  return wrapper.findAll('.section-title').map(el => el.text())
}

function calledUrls(get: ReturnType<typeof stubGet>): string[] {
  return get.mock.calls.map(call => String(call[0]).split('?')[0])
}

describe('Settings pages', () => {
  it('reserves the server readings during a cold load and skips them for device settings', async () => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/settings/:tab', component: SettingsView }],
    })
    await router.push('/settings/advanced')
    const loading = mount(RouteSkeleton, { props: { page: 'settings' }, global: { plugins: [router] } })
    try {
      expect(loading.findAll('.server-readings > div')).toHaveLength(4)
      await router.push('/settings/advanced#voice-models')
      expect(loading.find('.server-readings').exists()).toBe(false)
    } finally {
      loading.unmount()
    }
  })
  it.each(['localhost', '127.0.0.1', 'https://server.invalid', 'abc0123456789abcdef0123456789', ''])('uses a safe server description for %s', async label => {
    vi.stubGlobal('ciaobotNative', { serverLabel: async () => label })
    const { wrapper } = await mountSettings('/settings/advanced')
    try {
      expect(wrapper.get('.settings-heading .hint').text()).toBe('Connected server')
    } finally {
      wrapper.unmount()
      vi.unstubAllGlobals()
    }
  })

  it('opens a nested shortcut result without changing its binding', async () => {
    vi.stubGlobal('innerWidth', 640)
    const { wrapper, router } = await mountSettings('/settings')
    try {
      await openSetting(router, '/settings#settings-keyboard-shortcuts', 'keyboard', '#shortcut-workspace7')
      await flushPromises()
      const row = wrapper.get('#shortcut-workspace7')
      expect(row.element.closest('details')?.open).toBe(true)
      expect(row.classes()).toContain('settings-found')
      expect(document.activeElement).toBe(row.get('button').element)
    } finally {
      wrapper.unmount()
      vi.unstubAllGlobals()
    }
  })

  const MOVED = ['This host', 'Password', 'Connect your iPhone in three steps', 'Developer', 'Workspace health', 'Memory backup']

  it('hides Use Ciaobot as an app inside Ciaobot for Mac', async () => {
    (globalThis as Record<string, unknown>).__CIAOBOT_DESKTOP__ = true
    const general = await mountSettings('/settings/devices')
    try {
      expect(general.wrapper.find('#install-app').exists()).toBe(false)
      await general.router.push('/settings/advanced#settings-this-mac')
      expect(general.wrapper.get('h1').text()).toBe('This Mac')
      expect(general.wrapper.text()).not.toContain('menu-bar Settings')
    } finally {
      general.wrapper.unmount()
    }
  })

  it.each([false, true])('hides browser install and Mac voice models in the Android app (Phonon: %s)', async phonon => {
    vi.stubGlobal('ciaobotNative', { platform: 'android', phonon })
    vi.stubGlobal('webkit', { messageHandlers: { ciaoVoice: { postMessage: vi.fn() } } })
    const devices = await mountSettings('/settings/devices')
    try {
      expect(devices.wrapper.find('#install-app').exists()).toBe(false)
      const voice = await mountSettings('/settings/advanced#voice-models')
      try {
        expect(voice.wrapper.find('[data-android-voice]').exists()).toBe(!phonon)
        expect(voice.wrapper.find('#voice-output').exists()).toBe(phonon)
        expect(voice.wrapper.text()).not.toContain('Download models from your connected Mac')
      } finally {
        voice.wrapper.unmount()
      }
    } finally {
      devices.wrapper.unmount()
      vi.unstubAllGlobals()
    }
  })

  it('downloads Fluid on Android and switches back without removing it', async () => {
    vi.stubGlobal('ciaobotNative', { platform: 'android', phonon: true })
    const postMessage = vi.fn(async ({ op }) => ({
      engine: op === 'download' ? 'fluid' : 'android', state: op === 'status' ? 'absent' : 'installed', progress: 0,
    }))
    vi.stubGlobal('webkit', { messageHandlers: { ciaobotDictationModel: { postMessage } } })
    const { wrapper } = await mountSettings('/settings/advanced#voice-models')
    try {
      await flushPromises()
      expect(wrapper.get('#dictation-picker').text()).toContain('Android')
      await wrapper.get('#dictation-picker').trigger('click')
      const download = wrapper.get('[data-dictation-op="download"]')
      expect(download.text()).toContain('801 MB')
      await download.trigger('click')
      await flushPromises()
      expect(wrapper.get('#dictation-picker').text()).toContain('Fluid Speech Pro')
      await wrapper.get('#dictation-picker').trigger('click')
      await wrapper.get('[data-dictation-op="android"]').trigger('click')
      await flushPromises()
      expect(postMessage).toHaveBeenLastCalledWith({ op: 'android' })
      expect(wrapper.get('#voice-models').text()).not.toContain('Apple')
    } finally { wrapper.unmount() }
  })

  it('each page renders only its own cards', async () => {
    const general = await mountSettings('/settings')
    try {
      expect(general.wrapper.get('h1').text()).toBe('Appearance & language')
      expect(general.wrapper.get('.settings-heading').text()).toContain('Language applies to this device')
      for (const title of MOVED) expect(titles(general.wrapper)).not.toContain(title)
      for (const [hash, title] of [['updates', 'Connected server'], ['settings-notifications', 'Notifications'], ['settings-keyboard-shortcuts', 'Keyboard shortcuts']]) {
        await general.router.push(`/settings#${hash}`)
        expect(titles(general.wrapper)).toEqual([title])
        expect(general.wrapper.find('#appearance').exists()).toBe(false)
      }
    } finally {
      general.wrapper.unmount()
    }

    const devices = await mountSettings('/settings/devices')
    try {
      // No HTTPS address in this stub: the steps lead, then the browser-only way, then the password.
      expect(titles(devices.wrapper)).toEqual(['Connect your iPhone in three steps', 'Same Wi-Fi, in a browser', 'Use Ciaobot as an app', 'Password'])
    } finally {
      devices.wrapper.unmount()
    }

    const extensions = await mountSettings('/settings/extensions')
    try {
      expect(titles(extensions.wrapper)).toEqual(['Skills'])
      expect(extensions.wrapper.find('.extensions-jump').exists()).toBe(false)
    } finally {
      extensions.wrapper.unmount()
    }

    const advanced = await mountSettings('/settings/advanced')
    try {
      const t = titles(advanced.wrapper)
      expect(advanced.wrapper.find('#settings-this-mac').exists()).toBe(false)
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

  it.each([
    [true, false],
    [true, true],
    [false, true],
    [false, false],
  ] as const)('gates Voice and dictation search (dictation %s, library %s)', async (dictation, library) => {
    vi.stubGlobal('innerWidth', 390)
    const postMessage = vi.fn().mockResolvedValue({ state: 'absent', progress: 0 })
    vi.stubGlobal('webkit', { messageHandlers: {
      ciaobotDictationModel: dictation ? { postMessage } : undefined,
      ciaobotVoiceModels: library ? { postMessage: vi.fn().mockResolvedValue({ models: [] }) } : undefined,
    } })
    const { wrapper, router } = await mountSettings('/settings')
    try {
      const voice = 'a[href="/settings/advanced#voice-models"]'
      expect(wrapper.find(voice).exists()).toBe(dictation || library)
      const names = searchSettings('fluid', '', settingsControls(null)).map(row => row.label)
      expect(names).toEqual(dictation ? ['Fluid Speech Pro'] : [])
      await router.push('/settings/advanced#voice-models')
      await flushPromises()
      expect(router.currentRoute.value.fullPath).toBe('/settings/advanced#voice-models')
      expect(titles(wrapper).includes('Dictation')).toBe(dictation)
      expect(wrapper.find('[data-dictation-upgrade]').exists()).toBe(library && !dictation)
      expect(titles(wrapper).includes('Text-to-speech')).toBe(library)
      if (dictation) expect(wrapper.get('#voice-models').find('#dictation-title').exists()).toBe(true)
      expect(wrapper.findAll('#voice-models')).toHaveLength(dictation || library ? 1 : 0)
      expect(postMessage).toHaveBeenCalledTimes(dictation ? 1 : 0)
    } finally {
      wrapper.unmount()
      vi.unstubAllGlobals()
    }
  })

  it('offers search on both phone layers and returns to the section it came from', async () => {
    vi.stubGlobal('innerWidth', 390)
    const { wrapper, router } = await mountSettings('/settings')
    const asked: string[] = []
    const stop = useEventBus(openListSearch).on(scope => { asked.push(scope) })
    try {
      await wrapper.get('[aria-label="Search settings"]').trigger('click')
      expect(wrapper.get('.settings-main').isVisible()).toBe(false)
      await openSetting(router, '/settings#appearance', 'appearance', '#font-size')
      expect(wrapper.get('h1').text()).toBe('Appearance & language')
      expect(document.activeElement).toBe(wrapper.get('#font-size button').element)
      await wrapper.get('[aria-label="Search settings"]').trigger('click')
      expect(asked).toEqual(['settings', 'settings'])
      await wrapper.get('.settings-back').trigger('click')
      await flushPromises()
      expect(wrapper.get('nav.settings-nav-list').isVisible()).toBe(true)
      expect(document.activeElement).toBe(wrapper.get('[data-section="appearance"].settings-nav-item').element)
    } finally {
      stop()
      wrapper.unmount()
      vi.unstubAllGlobals()
    }
  })

  it('never takes focus back when a password search finishes after the user moved on', async () => {
    vi.stubGlobal('innerWidth', 390)
    const { wrapper, router, get } = await mountSettings('/settings')
    try {
      let release!: () => void
      const wait = new Promise<void>(resolve => { release = resolve })
      get.mockImplementation(async path => {
        if (path === '/api/auth/settings') {
          await wait
          return { on_host: false } as never
        }
        return {} as never
      })
      await openSetting(router, '/settings/devices', 'devices', '#auth-current-password')
      await flushPromises()
      expect(document.activeElement).toBe(wrapper.get('.settings-heading h1').element)
      const back = wrapper.get('.settings-back').element as HTMLElement
      back.focus()
      release()
      await flushPromises()
      expect(wrapper.find('#auth-current-password').exists()).toBe(true)
      expect(document.activeElement).toBe(back)
    } finally {
      wrapper.unmount()
      vi.unstubAllGlobals()
    }
  })

  it('keeps a checkout draft through the mobile index and another section', async () => {
    vi.stubGlobal('innerWidth', 390)
    const { wrapper, router } = await mountSettings('/settings/advanced', { app_repo: '/original' })
    try {
      await wrapper.get('.developer-toggle').trigger('click')
      await wrapper.get('.checkout-field input').setValue('/edited')
      await router.push('/settings')
      await router.push('/settings#appearance')
      await router.push('/settings/advanced')
      expect((wrapper.get('.checkout-field input').element as HTMLInputElement).value).toBe('/edited')
    } finally {
      wrapper.unmount()
      vi.unstubAllGlobals()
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

    const workspaces = await mountSettings('/settings/workspace#settings-all-workspaces')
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
      for (const url of ['/api/server/health', '/api/server/alerts', '/api/mac/management', '/api/local/server-recovery/status']) {
        expect(urls).toContain(url)
      }
      expect(advanced.wrapper.get('#server-health-title').text()).toBe('Server health')
      expect(advanced.wrapper.find('#settings-mac-management').exists()).toBe(false)
      for (const url of ['/api/local/status', '/api/settings/routines', '/api/workspace-move', '/api/workspace-health']) {
        expect(urls).toContain(url)
      }
      expect(urls).not.toContain('/api/auth/settings')
      expect(urls).toContain('/api/package/status')
    } finally {
      advanced.wrapper.unmount()
    }
  })

  it('reports the failed provider refresh in the main section', async () => {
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
      const main = wrapper.get('.settings-main')
      expect(main.text()).toContain('Ready')

      unavailable = true
      invalidateProviderReads()
      await flushPromises()
      expect(wrapper.get('.settings-main').text()).toContain('Could not load provider status.')
      expect(main.text()).not.toContain('Ready')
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
      const health = () => wrapper.get('#workspace-health .badge').text()
      projects.activeWorkspace = 'alpha'
      await router.push('/settings/advanced')
      await flushPromises()
      await router.push('/settings/workspace#workspace-health')
      expect(health()).toBe('Healthy')

      await router.push('/settings')
      projects.activeWorkspace = 'beta'
      expect(get).not.toHaveBeenCalledWith('/api/agent-assets?workspace=beta')
      await router.push('/settings/advanced')
      await flushPromises()
      await router.push('/settings/workspace#workspace-health')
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

    it('reveals just the notification row when following the health alert link', async () => {
      const { wrapper, router } = await mountSettings('/settings/advanced')
      try {
        await wrapper.get('a[href="/settings#settings-notifications"]').trigger('click')
        await flushPromises()
        expect(router.currentRoute.value.fullPath).toBe('/settings#settings-notifications')
        expect(wrapper.findAll('.settings-found')).toHaveLength(1)
        expect(wrapper.get('.notif-rows').classes()).toContain('settings-found')
        expect(searchTarget.value).toBeNull()
      } finally {
        wrapper.unmount()
      }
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

    it('#home-usage opens Appearance & language and scrolls to Home before preferences load', async () => {
      const { wrapper } = await mountSettings('/settings#home-usage')
      try {
        expect(wrapper.get('h1').text()).toBe('Appearance & language')
        expect(vi.mocked(Element.prototype.scrollIntoView).mock.contexts).toContain(wrapper.get('#home-usage').element)
      } finally {
        wrapper.unmount()
      }
    })

    it.each(['skills', 'subagents', 'commands', 'mcp', 'appearance', 'updates'])('#%s selects the section and keeps its heading in view', async id => {
      const base = ['appearance', 'updates'].includes(id) ? '/settings' : '/settings/extensions'
      const { wrapper } = await mountSettings(`${base}#${id}`)
      try {
        expect(wrapper.find(`#${id}`).exists()).toBe(true)
        expect(wrapper.findAll('.settings-main > .card')).toHaveLength(id === 'appearance' ? 2 : 1)
        expect(wrapper.get('.pane-body').element.scrollTop).toBe(0)
      } finally {
        wrapper.unmount()
      }
    })

    it('opens This Mac from the tray Settings link', async () => {
      (globalThis as Record<string, unknown>).__CIAOBOT_DESKTOP__ = true
      const { wrapper } = await mountSettings('/settings/advanced#settings-this-mac')
      try {
        const spy = vi.mocked(Element.prototype.scrollIntoView)
        expect(spy.mock.contexts).toContain(wrapper.get('#settings-this-mac').element)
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
