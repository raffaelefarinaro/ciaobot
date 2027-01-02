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

  it('lists This Mac under Preferences in the Mac app', async () => {
    vi.stubGlobal('__CIAOBOT_DESKTOP__', true)
    try {
      const wrapper = await mountSettingsSidebar('/settings')
      expect(wrapper.get('.settings-nav-list a[href="/settings/advanced#settings-this-mac"]').text()).toBe('This Mac')
      expect(wrapper.find('.settings-nav-list input').exists()).toBe(false)
      wrapper.unmount()
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
