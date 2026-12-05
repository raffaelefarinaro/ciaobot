// @vitest-environment jsdom

/** The Settings rail is two labelled groups: Ciaobot, then the active workspace. */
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

  it('renders labelled engine, workspace and resource groups', async () => {
    const wrapper = await mountSettingsSidebar('/settings/providers')
    const groups = wrapper.findAll('.settings-nav-list [role="group"]')
    expect(groups).toHaveLength(3)

    const headings = groups.map(g => g.find('h2'))
    expect(headings[0].text()).toBe('Ciaobot')
    expect(headings[1].text()).toContain(workspaceLabel('work'))
    const mark = headings[1].find('.workspace-scope-mark')
    expect(mark.exists()).toBe(true)
    expect(mark.text()).toBe('2')
    expect(headings[1].attributes('data-workspace-color')).toBeTruthy()
    expect(headings.map(h => h.text())).not.toContain('Settings')

    groups.forEach((group, i) => {
      expect(group.attributes('aria-labelledby')).toBe(headings[i].attributes('id'))
      const hrefs = group.findAll('a').map(a => a.attributes('href'))
      expect(hrefs).toEqual(i < 2 ? SETTINGS_NAV_GROUPS[i].items.map(item => item.to) : SETTINGS_RESOURCES.map(item => item.href))
    })

    const active = wrapper.findAll('a.settings-nav-item.active')
    expect(active).toHaveLength(1)
    expect(active[0].attributes('href')).toBe('/settings/providers')
    expect(active[0].attributes('aria-current')).toBe('page')
    wrapper.unmount()
  })

  it('draws each section as a sidebar row, the same row as a chat', async () => {
    const wrapper = await mountSettingsSidebar('/settings/general')
    const links = wrapper.findAll('.settings-nav-list a')
    expect(links.length).toBe(SETTINGS_NAV_GROUPS.flatMap(g => g.items).length + SETTINGS_RESOURCES.length)
    for (const link of links) {
      expect(link.classes()).toContain('sidebar-row')
      expect(link.find('.sidebar-row-title').text()).toBeTruthy()
    }
    wrapper.unmount()
  })

  it('groups the workspace links beneath their workspace heading', async () => {
    const wrapper = await mountSettingsSidebar('/settings/extensions')
    const group = wrapper.findAll('.settings-nav-list [role="group"]')[1]
    const children = group.get('.settings-nav-workspace-items')
    expect(children.findAll('a').map(link => link.text())).toEqual(
      SETTINGS_NAV_GROUPS[1].items.map(item => item.label),
    )
    expect(children.get('a.active').attributes('aria-current')).toBe('page')
    wrapper.unmount()
  })

  it('lists the workspace registry as part of the workspace page, not as its own link', async () => {
    const wrapper = await mountSettingsSidebar('/settings/workspace')
    const link = wrapper.get('a[href="/settings/workspace"]')
    expect(link.attributes('aria-current')).toBe('page')
    expect(link.element.closest('[role="group"]')).toBe(wrapper.findAll('.settings-nav-list [role="group"]')[1].element)
    expect(wrapper.find('a[href="/settings/workspaces"]').exists()).toBe(false)
    wrapper.unmount()
  })
})
