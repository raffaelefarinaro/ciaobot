// @vitest-environment jsdom


import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { createMemoryHistory, createRouter } from 'vue-router'
import { flushPromises, mount } from '@vue/test-utils'
import ProjectSidebar from '../ProjectSidebar.vue'
import { useProjectStore } from '../../stores/projects'
import { workspaceLabel } from '../../lib/workspaceLabel'
import { SETTINGS_NAV_GROUPS, SETTINGS_RESOURCES } from '../../lib/settingsNav'

vi.mock('../../lib/api', () => ({
  api: { get: vi.fn().mockResolvedValue({ rows: [] }), post: vi.fn(), patch: vi.fn(), del: vi.fn() },
}))

async function mountSettingsSidebar(path: string) {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/:pathMatch(.*)*', component: { template: '<div />' } }],
  })
  await router.push(path)
  await router.isReady()
  const wrapper = mount(ProjectSidebar, {
    attachTo: document.body,
    props: { collapsed: false, mode: 'settings' },
    global: { plugins: [router] },
  })
  await flushPromises()
  await vi.waitFor(() => expect(wrapper.find('nav[aria-label="Settings sections"]').exists()).toBe(true))
  await vi.dynamicImportSettled()
  return wrapper
}

describe('ProjectSidebar settings nav', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    const store = useProjectStore()
    store.workspaces = [
      { name: 'personal', vault_root: '/tmp/p', default_provider: 'claude' },
      { name: 'work', vault_root: '/tmp/w', default_provider: 'claude', color: 'violet' },
    ]
    store.activeWorkspace = 'work'
  })

  afterEach(() => {
    document.body.innerHTML = ''
    vi.restoreAllMocks()
  })

  it('renders labelled preferences, tools, workspace, system and resource groups', async () => {
    const wrapper = await mountSettingsSidebar('/settings/providers')
    const groups = wrapper.findAll('.settings-nav-list [role="group"]')
    expect(groups).toHaveLength(5)

    const headings = groups.map(g => g.find('h2'))
    expect(headings[0].text()).toBe('Preferences')
    expect(headings[2].text()).toContain(workspaceLabel('work'))
    const mark = headings[2].find('.workspace-scope-mark')
    expect(mark.exists()).toBe(true)
    expect(mark.text()).toBe('2')
    expect(headings[2].attributes('data-workspace-color')).toBeTruthy()
    expect(headings.map(h => h.text())).not.toContain('Settings')

    groups.forEach((group, i) => {
      expect(group.attributes('aria-labelledby')).toBe(headings[i].attributes('id'))
      const hrefs = group.findAll('a').map(a => a.attributes('href'))
      expect(hrefs).toEqual([...SETTINGS_NAV_GROUPS[i].items.filter(item => !['voice', 'mac'].includes(item.id)).map(item => item.to), ...(i === 4 ? SETTINGS_RESOURCES.map(item => item.href) : [])])
    })

    const active = wrapper.findAll('a.settings-nav-item.active')
    expect(active).toHaveLength(1)
    expect(active[0].attributes('href')).toBe('/settings/providers')
    expect(active[0].attributes('aria-current')).toBe('page')
    wrapper.unmount()
  })

  it('indexes workspace controls and omits Mac-only controls in browsers', async () => {
    const wrapper = await mountSettingsSidebar('/settings')
    try {
      const search = wrapper.get('.settings-nav-list input[type="search"]')
      for (const term of ['Default harness', 'Thinking', 'Permission mode', 'Session insights']) {
        await search.setValue(term)
        expect(wrapper.get('.settings-nav-list a[href="/settings/workspace#settings-chats-and-models"]').text()).toContain(term)
      }
      for (const term of ['Install Updates Automatically', 'Show in menu bar', 'New chat from anywhere', 'Keep this Mac awake', 'Hide Dock icon', 'Widget workspace']) {
        await search.setValue(term)
        expect(wrapper.findAll('.settings-nav-list a')).toHaveLength(0)
      }
    } finally {
      wrapper.unmount()
    }
  })

  it('finds This Mac controls under Preferences in the Mac app', async () => {
    vi.stubGlobal('__CIAOBOT_DESKTOP__', true)
    vi.stubGlobal('webkit', { messageHandlers: { ciaobotAppSettings: { postMessage: async () => ({
      v: 1, notifications: null, keepAwake: false, hideDockIcon: true, widgetWorkspace: { choices: ['work'], selected: null },
    }) } } })
    try {
      const wrapper = await mountSettingsSidebar('/settings')
      const search = wrapper.get('.settings-nav-list input[type="search"]')
      await search.setValue('New chat from anywhere')
      expect(wrapper.find('.settings-nav-list a').exists()).toBe(false)
      await search.setValue('Install Updates Automatically')
      expect(wrapper.find('.settings-nav-list a').exists()).toBe(false)
      for (const term of ['Keep this Mac awake', 'Hide Dock icon', 'Widget workspace']) {
        await search.setValue(term)
        expect(wrapper.get('.settings-nav-list a[href="/settings/advanced#settings-this-mac"]').text()).toContain(term)
      }
      wrapper.unmount()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('matches controls, shows their destination and clears an empty result', async () => {
    const wrapper = await mountSettingsSidebar('/settings/extensions#mcp')
    expect(wrapper.get('a.settings-nav-item.active').text()).toBe('Connections (MCP)')
    const input = wrapper.get('.settings-nav-list input[type="search"]')
    await input.setValue('  FoNT  ')
    const results = wrapper.findAll('.settings-nav-list a')
    expect(results).toHaveLength(4)
    expect(results[1].text()).toContain('Colour themePreferences › Appearance & language')
    expect(results[0].text()).toContain('Font size')
    expect(results[0].text()).toContain('Appearance')
    await input.setValue('zzz')
    expect(wrapper.get('.settings-nav-list [role="status"]').text()).toBe('No matching settings.')
    await input.trigger('keydown', { key: 'Escape' })
    expect(wrapper.findAll('.settings-nav-item.active')).toHaveLength(1)
    wrapper.unmount()
  })
})
