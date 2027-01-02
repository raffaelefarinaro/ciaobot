// @vitest-environment jsdom

/**
 * Memory's sections live in the sidebar, the way Settings' tabs do.
 *
 * The page used to carry a Review/Map switch and a tab row of its own while
 * Settings listed its sections here — two navigation patterns for one app.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Mock } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createPinia, setActivePinia } from 'pinia'
import { createMemoryHistory, createRouter } from 'vue-router'
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import ProjectSidebar from '../ProjectSidebar.vue'
import { useProjectStore } from '../../stores/projects'
import { api } from '../../lib/api'
import { useMemoryMapStore } from '../../stores/memoryMap'
import { useHomeQueueStore } from '../../stores/homeQueue'
import { useNotificationInboxStore } from '../../stores/notificationInbox'
import { useHousekeepingStore } from '../../stores/housekeeping'
import { useTaskStore } from '../../stores/tasks'
import { useTaskSignalsStore } from '../../stores/taskSignals'
import type { SourceHealth } from '../../lib/sourceHealth'

const apiGet = api.get as unknown as Mock

vi.mock('../../lib/api', () => ({
  api: { get: vi.fn().mockResolvedValue({ rows: [] }), post: vi.fn(), patch: vi.fn(), del: vi.fn() },
}))

async function mountSidebar(
  mode: 'chat' | 'memory' = 'memory',
  extra: { collapsed?: boolean } = {},
  path = '/',
) {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', component: { template: '<div />' } },
      { path: '/memory/:section?', name: 'memory', alias: '/memory-alias/:section?', component: { template: '<div />' } },
    ],
  })
  await router.push(path)
  await router.isReady()
  return mount(ProjectSidebar, {
    attachTo: document.body,
    props: { collapsed: extra.collapsed ?? false, mode },
    global: { plugins: [router] },
  })
}

describe('ProjectSidebar memory section', () => {
  beforeEach(() => {
    apiGet.mockClear()
    setActivePinia(createPinia())
    const store = useProjectStore()
    store.workspaces = [
      { name: 'personal', vault_root: '/tmp/p', default_provider: 'claude' },
      { name: 'work', vault_root: '/tmp/w', default_provider: 'claude' },
    ]
    store.activeWorkspace = 'personal'
  })

  afterEach(() => {
    document.body.innerHTML = ''
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('makes no review requests of its own and carries no count on the Memory link while nothing waits', async () => {
    useMemoryMapStore().setSection('unsure')
    const wrapper = await mountSidebar()

    // An Unsure list that has not answered (or has nothing waiting) adds no count.
    const memoryLink = wrapper.get('a[href="/memory"]')
    expect(memoryLink.attributes('data-count')).toBeUndefined()
    expect(memoryLink.attributes('aria-label')).toBe('memory')
    expect(apiGet.mock.calls.map(([path]) => path)).not.toContain('/api/proposals')
    expect(apiGet.mock.calls.some(([path]) => String(path).startsWith('/api/vault/review'))).toBe(false)
    // The workspace scope is one dropdown at the top of the rail now, not a
    // per-mode row of pills.
    const workspaceTrigger = wrapper.get('.workspace-scope-trigger')
    expect(workspaceTrigger.text()).toContain('Personal')
    await workspaceTrigger.trigger('click')
    // No counts at the workspace level: the options carry name and key only.
    const workspaceOptions = wrapper.findAll('.workspace-scope-option')
    expect(workspaceOptions[0].find('.badge').exists()).toBe(false)
    expect(workspaceOptions[1].find('.badge').exists()).toBe(false)

    // No stat tiles and no proposal filters: the section list carries the
    // counts, and Suggested filters itself.
    expect(wrapper.findAll('.mm-stat')).toHaveLength(0)
    expect(wrapper.find('.mm-search').exists()).toBe(false)
  })

  it('marks workspaces with their key number and offers a new workspace', async () => {
    const wrapper = await mountSidebar()
    await wrapper.get('.workspace-scope-trigger').trigger('click')
    const options = wrapper.findAll('.workspace-scope-option')
    // Number tiles replace both the initial and the keycap on the right.
    expect(options[0].get('.workspace-scope-mark').text()).toBe('1')
    expect(options[1].get('.workspace-scope-mark').text()).toBe('2')
    expect(wrapper.find('.workspace-scope-menu .sidebar-keycap').exists()).toBe(false)
    const create = wrapper.get('.workspace-scope-new')
    expect(create.text()).toContain('New workspace')
    expect(create.attributes('href')).toBe('/settings/workspace#new-workspace')
  })

  it('keeps the workspace footer after, and outside, the contextual scroller', async () => {
    const wrapper = await mountSidebar('memory')
    const context = wrapper.get('.sidebar-context').element
    const footer = wrapper.get('.workspace-scope').element
    expect(context.parentElement).toBe(footer.parentElement)
    expect(context.nextElementSibling).toBe(footer)
    expect(context.contains(footer)).toBe(false)
    const trigger = wrapper.get('.workspace-scope-trigger')
    expect(trigger.attributes('aria-haspopup')).toBe('menu')
    expect(trigger.attributes('aria-expanded')).toBe('false')
    expect(trigger.attributes('aria-controls')).toBe('workspace-scope-menu')
    await trigger.trigger('click')
    expect(trigger.attributes('aria-expanded')).toBe('true')
    expect(wrapper.get('#workspace-scope-menu').attributes('role')).toBe('menu')
    wrapper.unmount()
  })

  it('remeasures the menu for viewport changes and releases its listeners on close', async () => {
    const viewport = new EventTarget() as VisualViewport
    Object.defineProperties(viewport, { offsetTop: { value: 0, configurable: true }, height: { value: 800, configurable: true } })
    vi.stubGlobal('visualViewport', viewport)
    const add = vi.spyOn(viewport, 'addEventListener')
    const remove = vi.spyOn(viewport, 'removeEventListener')
    const wrapper = await mountSidebar('memory')
    const sidebar = wrapper.get('.sidebar').element
    const trigger = wrapper.get('.workspace-scope-trigger')
    vi.spyOn(sidebar, 'getBoundingClientRect').mockReturnValue({ top: 10, bottom: 800 } as DOMRect)
    const triggerRect = vi.spyOn(trigger.element, 'getBoundingClientRect').mockReturnValue({ top: 400 } as DOMRect)
    await trigger.trigger('click')
    await nextTick()
    await nextTick()
    expect(wrapper.get('.workspace-scope-menu').attributes('style')).toContain('378px')
    Object.defineProperty(viewport, 'offsetTop', { value: 50, configurable: true })
    viewport.dispatchEvent(new Event('scroll'))
    await nextTick()
    await nextTick()
    expect(wrapper.get('.workspace-scope-menu').attributes('style')).toContain('338px')
    Object.defineProperty(viewport, 'height', { value: 250, configurable: true })
    // The visual bottom now lies above the old trigger: constrain the sidebar
    // before reading its newly positioned trigger.
    triggerRect.mockReturnValue({ top: 240 } as DOMRect)
    viewport.dispatchEvent(new Event('resize'))
    await nextTick()
    await nextTick()
    expect(wrapper.get('.sidebar').attributes('style')).toContain('290px')
    expect(wrapper.get('.workspace-scope-menu').attributes('style')).toContain('178px')
    triggerRect.mockReturnValue({ top: 200 } as DOMRect)
    window.dispatchEvent(new Event('resize'))
    await nextTick()
    await nextTick()
    expect(wrapper.get('.workspace-scope-menu').attributes('style')).toContain('138px')
    expect(add).toHaveBeenCalledWith('scroll', expect.any(Function))
    await wrapper.get('.workspace-scope-menu').trigger('keydown', { key: 'Escape' })
    expect(remove).toHaveBeenCalledWith('scroll', expect.any(Function))
    wrapper.unmount()
    vi.unstubAllGlobals()
  })

  it.each(['Escape', 'Tab', 'outside', 'selection', 'settings', 'new-workspace', 'collapse', 'unmount'])(
    'cleans up viewport listeners after %s, without duplicating them on reopen',
    async (close) => {
      const viewport = new EventTarget() as VisualViewport
      Object.defineProperties(viewport, { offsetTop: { value: 0 }, height: { value: 800 } })
      vi.stubGlobal('visualViewport', viewport)
      const add = vi.spyOn(viewport, 'addEventListener')
      const remove = vi.spyOn(viewport, 'removeEventListener')
      const windowAdd = vi.spyOn(window, 'addEventListener')
      const windowRemove = vi.spyOn(window, 'removeEventListener')
      vi.spyOn(useProjectStore(), 'switchWorkspace').mockResolvedValue(true)
      const wrapper = await mountSidebar()
      await wrapper.get('.workspace-scope-trigger').trigger('click')
      await wrapper.get('.workspace-scope-menu').trigger('keydown', { key: 'Escape' })
      await wrapper.get('.workspace-scope-trigger').trigger('click')
      expect(add.mock.calls.filter(([type]) => type === 'resize')).toHaveLength(2)
      expect(add.mock.calls.filter(([type]) => type === 'scroll')).toHaveLength(2)
      if (close === 'unmount') wrapper.unmount()
      else if (close === 'collapse') await wrapper.setProps({ collapsed: true })
      else if (close === 'outside') document.body.click()
      else if (close === 'selection') await wrapper.findAll('.workspace-scope-option')[1].trigger('click')
      else if (close === 'settings') await wrapper.get('.workspace-scope-link').trigger('click')
      else if (close === 'new-workspace') await wrapper.get('.workspace-scope-new').trigger('click')
      else await wrapper.get('.workspace-scope-menu').trigger('keydown', { key: close })
      await nextTick()
      expect(remove.mock.calls.filter(([type]) => type === 'resize')).toHaveLength(2)
      expect(remove.mock.calls.filter(([type]) => type === 'scroll')).toHaveLength(2)
      const callback = add.mock.calls.find(([type]) => type === 'resize')![1]
      expect(windowAdd).toHaveBeenCalledWith('resize', callback)
      expect(windowRemove).toHaveBeenCalledWith('resize', callback)
      if (close !== 'unmount') {
        expect(wrapper.find('.workspace-scope-menu').exists()).toBe(false)
        expect(wrapper.get('.sidebar').attributes('style') ?? '').not.toContain('max-height')
        wrapper.unmount()
      }
    },
  )

  it('closes without forcing focus or page scrolling when the sidebar leaves the visual viewport', async () => {
    const viewport = new EventTarget() as VisualViewport
    Object.defineProperties(viewport, { offsetTop: { value: 0 }, height: { value: 800 } })
    vi.stubGlobal('visualViewport', viewport)
    const wrapper = await mountSidebar()
    const bounds = vi.spyOn(wrapper.get('.sidebar').element, 'getBoundingClientRect')
      .mockReturnValue({ top: 0, bottom: 800 } as DOMRect)
    await wrapper.get('.workspace-scope-trigger').trigger('click')
    const focused = document.activeElement
    const focus = vi.spyOn(wrapper.get<HTMLElement>('.workspace-scope-trigger').element, 'focus')
    bounds.mockReturnValue({ top: -900, bottom: -100 } as DOMRect)
    viewport.dispatchEvent(new Event('scroll'))
    await nextTick()
    expect(wrapper.find('.workspace-scope-menu').exists()).toBe(false)
    expect(focus).not.toHaveBeenCalled()
    expect(document.activeElement).not.toBe(focused)
    wrapper.unmount()
  })

  it('lists Workspace settings and New workspace after the options', async () => {
    const wrapper = await mountSidebar()
    await wrapper.get('.workspace-scope-trigger').trigger('click')
    const menu = wrapper.get('.workspace-scope-menu')
    const items = menu.findAll('[role="menuitem"]')
    expect(items.slice(-2).map(i => i.text().replace(/^\+\s*/, ''))).toEqual(
      ['Workspace settings', 'New workspace'],
    )
    expect(items.slice(-2).map(i => i.attributes('href'))).toEqual(
      ['/settings/workspace', '/settings/workspace#new-workspace'],
    )
    expect(items.map(i => i.text())).not.toContain('Manage workspaces')
    // A separator sits between the workspace options and the two entries.
    const children = Array.from(menu.element.children)
    const separator = children.findIndex(el => el.getAttribute('role') === 'separator')
    expect(separator).toBeGreaterThan(0)
    expect(children[separator + 1]).toBe(items[items.length - 2].element)
    expect(children[separator - 1]).toBe(items[items.length - 3].element)
    wrapper.unmount()
  })

  it('arrow keys reach the settings entries', async () => {
    const wrapper = await mountSidebar()
    const trigger = wrapper.get<HTMLButtonElement>('.workspace-scope-trigger')
    await trigger.trigger('click')
    await nextTick()
    const menu = wrapper.get('.workspace-scope-menu')
    const items = menu.findAll<HTMLElement>('[role="menuitem"]')

    await menu.trigger('keydown', { key: 'End' })
    expect(document.activeElement).toBe(items[items.length - 1].element)
    expect(items[items.length - 1].text()).toContain('New workspace')
    await menu.trigger('keydown', { key: 'ArrowUp' })
    expect(document.activeElement).toBe(items[items.length - 2].element)
    expect(items[items.length - 2].text()).toBe('Workspace settings')
    await menu.trigger('keydown', { key: 'End' })
    await menu.trigger('keydown', { key: 'ArrowDown' })
    expect(document.activeElement).toBe(items[0].element)

    await menu.trigger('keydown', { key: 'Escape' })
    await nextTick()
    expect(wrapper.find('.workspace-scope-menu').exists()).toBe(false)
    expect(document.activeElement).toBe(trigger.element)
    wrapper.unmount()
  })

  it('choosing a settings entry closes the menu', async () => {
    const wrapper = await mountSidebar()
    await wrapper.get('.workspace-scope-trigger').trigger('click')
    const settings = wrapper.findAll('[role="menuitem"]').find(i => i.text() === 'Workspace settings')
    expect(settings).toBeTruthy()
    await settings!.trigger('click')
    await nextTick()
    expect(wrapper.find('.workspace-scope-menu').exists()).toBe(false)
    wrapper.unmount()
  })

  it.each([
    ['chat', true],
    ['memory', false],
  ] as const)('switches workspace from the %s view with transition %s', async (mode, transition) => {
    const store = useProjectStore()
    const switchWorkspace = vi.spyOn(store, 'switchWorkspace').mockResolvedValue(true)
    const wrapper = await mountSidebar(mode)
    await wrapper.get('.workspace-scope-trigger').trigger('click')
    await wrapper.findAll('.workspace-scope-option')[1].trigger('click')
    // From a chat the switch lands on the new workspace's Home; a view with
    // no chat to leave stays put. Neither opens one of its chats.
    expect(switchWorkspace).toHaveBeenCalledWith('work', { transition })
    wrapper.unmount()
  })

  it('opens the workspace scope as a keyboard menu and restores focus', async () => {
    const wrapper = await mountSidebar()
    const trigger = wrapper.get<HTMLButtonElement>('.workspace-scope-trigger')

    await trigger.trigger('click')
    await nextTick()
    const menu = wrapper.get('.workspace-scope-menu')
    const options = menu.findAll<HTMLButtonElement>('[role="menuitem"]')
    expect(document.activeElement).toBe(options[0].element)

    await menu.trigger('keydown', { key: 'ArrowDown' })
    expect(document.activeElement).toBe(options[1].element)

    await menu.trigger('keydown', { key: 'Escape' })
    await nextTick()
    expect(wrapper.find('.workspace-scope-menu').exists()).toBe(false)
    expect(document.activeElement).toBe(trigger.element)
    wrapper.unmount()
  })

  it('lists Memory\'s sections like Settings\' tabs, each a route', async () => {
    const wrapper = await mountSidebar()

    const nav = wrapper.get('nav[aria-label="Memory sections"]')
    expect(nav.findAll('.sidebar-list-label').map(h => h.text())).toEqual(['Explore'])
    const items = nav.findAll('.memory-nav-item')
    expect(items.map(i => i.attributes('href'))).toEqual([
      '/memory/queue', '/memory/activity', '/memory/changes', '/memory/care', '/memory/map', '/memory/categories',
      'https://www.raffaelefarinaro.com/ciaobot/memory.html',
    ])
    expect(items[0].text()).toContain('Queue')
    expect(items[1].text()).toContain('Captured activity')
    expect(items[2].text()).toContain('Changes')
    // Explore holds the map, then the list of what the map is drawing.
    expect(items[3].text()).toContain('Workspace care')
    expect(items[4].text()).toContain('Map')
    expect(items[5].text()).toContain('Categories')
    // The queue is clear; Changes, Workspace care and Categories never carry counts.
    for (const i of [0, 1, 2, 3, 5]) expect(items[i].find('.memory-nav-count').exists()).toBe(false)
    expect(items[0].attributes('aria-label')).toBe('Queue')
    expect(items[1].attributes('aria-label')).toBe('Captured activity')
    expect(items[2].attributes('aria-label')).toBe('Changes')
    // How memory works is the last row: a quiet link to the site that opens outside the app.
    const help = items[6]
    expect(help.element.tagName).toBe('A')
    expect(help.text()).toContain('How memory works')
    expect(help.attributes('target')).toBe('_blank')
    expect(help.attributes('rel')).toBe('noopener noreferrer')
    expect(help.attributes('aria-label')).toBe('How memory works, opens the website in a new tab')
    expect(help.attributes('aria-current')).toBeUndefined()
  })

  it('offers a Manage link from the map\'s category chips to the category list', async () => {
    // The chips filter the drawing; the list of kinds the vault keeps is a
    // different thing, and it is editable.
    useMemoryMapStore().setSection('map')
    const wrapper = await mountSidebar()
    const manage = wrapper.get('.mm-row-links a')
    expect(manage.text()).toBe('Manage')
    expect(manage.attributes('href')).toBe('/memory/categories')
  })

  it('counts waiting Unsure lines on Queue and the Memory link and follows the list', async () => {
    const list = (waiting: number, workspace = 'personal') => ({
      workspace, path: `memory-vault/${workspace}/Workspace/Unsure.md`, found: true, items: [],
      counts: { waiting, ticked: 2 },
    })
    apiGet.mockImplementation(async (path: string) => {
      if (path.startsWith('/api/memory/unsure')) return list(3)
      if (path.startsWith('/api/memory/proposals')) return { workspace: 'personal', found: true, items: [], counts: { waiting: 0 }, skipped: 0, truncated: false }
      if (path.startsWith('/api/memory/managed-queue')) return { workspace: 'personal', actionable_proposals: 0, questions: [] }
      return { rows: [] }
    })
    useMemoryMapStore().setSection('queue')
    const wrapper = await mountSidebar()
    await vi.waitFor(() => expect(wrapper.get('a[href="/memory"]').attributes('data-count')).toBe('3'))

    expect(apiGet).toHaveBeenCalledWith('/api/memory/unsure?workspace=personal')
    expect(wrapper.get('a[href="/memory"]').attributes('aria-label')).toBe('memory — 3 waiting in Queue')
    const row = wrapper.get('a[href="/memory/queue"]')
    expect(row.get('.memory-nav-count').text()).toBe('3')
    expect(row.attributes('aria-label')).toBe('Queue, 3 waiting')

    // A row action answers the list as written; the count follows it, and 0 hides it.
    const { useUnsureStore } = await import('../../stores/unsure')
    useUnsureStore().list = list(0)
    await nextTick()
    expect(wrapper.get('a[href="/memory"]').attributes('data-count')).toBeUndefined()
    expect(wrapper.get('a[href="/memory/queue"]').find('.memory-nav-count').exists()).toBe(false)
    apiGet.mockResolvedValue({ rows: [] })
  })

  it('counts each actionable source once and refreshes after a decision', async () => {
    const unsure = { workspace: 'personal', path: 'memory-vault/personal/Workspace/Unsure.md', found: true, items: [], counts: { waiting: 2, ticked: 0 } }
    const skills = { workspace: 'personal', found: true, items: [], counts: { waiting: 3 }, skipped: 0, truncated: false }
    let managed = 4
    apiGet.mockImplementation(async (path: string) => {
      if (String(path).startsWith('/api/memory/unsure')) return unsure
      if (String(path).startsWith('/api/memory/proposals')) return skills
      if (path.startsWith('/api/memory/managed-queue')) return {
        workspace: 'personal', actionable_proposals: managed, questions: [
          { status: 'open', item_id: 'bound', binding_current: true },
          { status: 'open', item_id: 'old', binding_current: false },
          { status: 'open' }, { status: 'answered' },
        ],
      }
      return { rows: [] }
    })
    const wrapper = await mountSidebar()
    await vi.waitFor(() => expect(wrapper.get('a[href="/memory"]').attributes('data-count')).toBe('11'))
    expect(apiGet).toHaveBeenCalledWith('/api/memory/proposals?workspace=personal')
    const row = wrapper.get('a[href="/memory/queue"]')
    expect(row.get('.memory-nav-count').text()).toBe('11')
    expect(row.attributes('aria-label')).toBe('Queue, 11 waiting')
    expect(wrapper.get('a[href="/memory/activity"]').find('.memory-nav-count').exists()).toBe(false)
    managed--
    await useHomeQueueStore().refresh('personal', { force: true })
    expect(row.get('.memory-nav-count').text()).toBe('10')
    apiGet.mockResolvedValue({ rows: [] })
  })

  it('qualifies partial managed counts, ignores superseded reads and recovers on refresh', async () => {
    let resolve!: (value: unknown) => void
    const pending = new Promise(res => { resolve = res })
    let state = 'pending'
    apiGet.mockImplementation(async (path: string) => {
      const base = { workspace: 'personal', found: true, items: [], counts: { waiting: 1 } }
      if (path.startsWith('/api/memory/unsure') || path.startsWith('/api/memory/proposals')) return base
      if (!path.startsWith('/api/memory/managed-queue')) return { rows: [] }
      if (state === 'pending') return pending
      if (state === 'failed' || path.includes('questions_after')) throw new Error('Offline')
      return { workspace: 'personal', actionable_proposals: 2, questions: [],
        next_questions_after: state === 'partial' ? 'more' : null }
    })
    const wrapper = await mountSidebar()
    const queue = useHomeQueueStore()
    const count = () => wrapper.get('a[href="/memory"]').attributes('data-count')
    await vi.waitFor(() => expect(count()).toBe('2+'))
    state = 'partial'
    await queue.refresh('personal', { force: true })
    expect(count()).toBe('4+')
    resolve({ workspace: 'personal', actionable_proposals: 20, questions: [] })
    await nextTick()
    expect(count()).toBe('4+')
    state = 'failed'
    await queue.refresh('personal')
    expect(count()).toBe('2+')
    state = 'ready'
    await queue.refresh('personal')
    expect(count()).toBe('4')
    wrapper.unmount()
    apiGet.mockResolvedValue({ rows: [] })
  })

  it.each(['/memory/queue', '/memory/queue/', '/memory-alias/queue'])(
    'pauses its bound proposal read on %s until the active workspace is verified', async path => {
    const projects = useProjectStore()
    projects.bootstrapped = true
    const wrapper = await mountSidebar('memory', {}, `${path}?workspace=personal&proposal=Workspace/Proposals/a.md`)
    const proposalReads = () => apiGet.mock.calls.map(([path]) => path).filter(path => String(path).startsWith('/api/memory/proposals'))
    expect(proposalReads()).toEqual([])

    projects.workspaceRegistryStatus = 'error'
    await nextTick()
    expect(proposalReads()).toEqual([])

    projects.workspaceRegistryStatus = 'ready'
    await nextTick()
    expect(proposalReads()).toEqual(['/api/memory/proposals?workspace=personal'])
    wrapper.unmount()
  })

  it('does not present a partial or another workspace’s count as the queue total', async () => {
    const unsure = { workspace: 'personal', path: '', found: true, items: [], counts: { waiting: 2, ticked: 0 } }
    const skills = { workspace: 'personal', found: true, items: [], counts: { waiting: 3 }, skipped: 1, truncated: false }
    apiGet.mockImplementation(async (path: string) => {
      if (path.startsWith('/api/memory/unsure')) return unsure
      if (path.startsWith('/api/memory/proposals')) return skills
      return { rows: [] }
    })
    const wrapper = await mountSidebar()
    await vi.waitFor(() => expect(wrapper.get('a[href="/memory/queue"]').get('.memory-nav-count').text()).toBe('5+'))
    expect(wrapper.get('a[href="/memory/queue"]').attributes('aria-label')).toContain('at least 5')
    const { useMemoryProposalsStore } = await import('../../stores/skillProposals')
    useMemoryProposalsStore().list = { ...skills, workspace: 'other', skipped: 0 }
    await nextTick()
    expect(wrapper.get('a[href="/memory/queue"]').get('.memory-nav-count').text()).toBe('2+')
  })

  it('counts Unsure normally when the proposal folder is genuinely absent', async () => {
    apiGet.mockImplementation(async (path: string) => {
      if (path.startsWith('/api/memory/unsure')) return { workspace: 'personal', items: [], counts: { waiting: 2, ticked: 0 } }
      if (path.startsWith('/api/memory/proposals')) return { workspace: 'personal', found: false, folder_state: 'missing', items: [], counts: { waiting: 0 }, skipped: 0, truncated: false }
      if (path.startsWith('/api/memory/managed-queue')) return { workspace: 'personal', actionable_proposals: 0, questions: [] }
      return { rows: [] }
    })
    const wrapper = await mountSidebar()
    await vi.waitFor(() => expect(wrapper.get('a[href="/memory/queue"]').get('.memory-nav-count').text()).toBe('2'))
    expect(wrapper.get('a[href="/memory/queue"]').attributes('aria-label')).toBe('Queue, 2 waiting')
  })

  it('shows no map count until the selected workspace\'s graph has loaded', async () => {
    // Switching to an uncached workspace leaves the previous graph's nodes in
    // place while the new one loads; its count must not appear under the new
    // workspace.
    const mm = useMemoryMapStore()
    mm.nodes = [{ id: 'n', title: 'n', type: 'note', tags: [], aliases: [], description: '', workspace: 'work', degree: 0, mtime: 0, updated: '', stale: false, ageDays: null, x: 0, y: 0, vx: 0, vy: 0 }] as never
    mm.loadedWorkspace = 'work'
    const wrapper = await mountSidebar()
    const map = wrapper.get('a[href="/memory/map"]')
    expect(map.find('.memory-nav-count').exists()).toBe(false)

    mm.loadedWorkspace = 'personal'
    await nextTick()
    expect(map.get('.memory-nav-count').text()).toBe('1')
  })

  it('loads the map\'s filters in the sidebar row shape', async () => {
    const mm = useMemoryMapStore()
    mm.setSection('map')
    mm.loading = true
    const wrapper = await mountSidebar()
    const skeleton = wrapper.get('.mm-sidebar-scroll .sidebar-skeleton')
    expect(skeleton.text()).toBe('Loading vault graph…')
    expect(skeleton.attributes('aria-label')).toBeUndefined()
    expect(skeleton.findAll('.sidebar-row--placeholder').length).toBeGreaterThan(0)
    expect(wrapper.find('.mm-sidebar-scroll input').attributes('disabled')).toBeDefined()
  })

  it('draws the sections as sidebar rows with no bold for the open one', async () => {
    useMemoryMapStore().setSection('queue')
    const wrapper = await mountSidebar()
    const current = wrapper.get('.memory-nav-item[aria-current="page"]')
    expect(current.classes()).toEqual(expect.arrayContaining(['sidebar-row', 'active']))
    expect(current.get('.sidebar-row-title').text()).toBe('Queue')
    const source = readFileSync(join(__dirname, '..', 'ProjectSidebar.vue'), 'utf8')
    expect(source).not.toMatch(/\.memory-nav-item\.active\s*\{[^}]*font-weight/)
    expect(source).not.toMatch(/\.settings-nav-item\s*\{/)
  })

  it('marks the section on screen as the current page', async () => {
    useMemoryMapStore().setSection('queue')
    const wrapper = await mountSidebar()
    const current = wrapper.get('.memory-nav-item[aria-current="page"]')
    expect(current.text()).toContain('Queue')
  })

  it('leaves any view switch to the Memory page header', async () => {
    const wrapper = await mountSidebar()
    expect(wrapper.find('.view-toggle').exists()).toBe(false)
  })

  it('shows the map\'s search and categories only under Map', async () => {
    // They filter the map and nothing else; beside another section they would
    // filter nothing on screen.
    const mm = useMemoryMapStore()
    mm.setSection('unsure')
    const wrapper = await mountSidebar()
    expect(wrapper.find('.mm-search').exists()).toBe(false)

    mm.setSection('map')
    await nextTick()
    expect(wrapper.find('.mm-search').exists()).toBe(true)
  })

  it('does not render the memory section for other modes', async () => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/:pathMatch(.*)*', component: { template: '<div />' } }],
    })
    await router.push('/settings')
    await router.isReady()
    const wrapper = mount(ProjectSidebar, {
      attachTo: document.body,
      props: { collapsed: false, mode: 'settings' },
      global: { plugins: [router] },
    })

    try {
      expect(wrapper.find('nav[aria-label="Settings sections"]').exists()).toBe(true)
      expect(wrapper.find('.mm-search').exists()).toBe(false)
    } finally {
      wrapper.unmount()
    }
  })
})

const READY_AT = '2026-10-26T10:00:00.000Z'
const readyHealth = (): SourceHealth => ({ status: 'ready', lastSuccessAt: READY_AT, error: '' })

// Real stores, seeded the way the inbox store reads them: N unread chats in the
// one personal project, every source ready.
function seedInbox(unread: number) {
  const projects = useProjectStore()
  projects.projects = [
    { project_id: 'p-personal', name: 'General', workspace: 'personal' },
  ] as unknown as typeof projects.projects
  projects.activeWorkspace = 'personal'
  projects.activeChatId = null
  projects.chats = Array.from({ length: unread }, (_, i) => ({
    chat_id: `c${i}`,
    project_id: 'p-personal',
    title: `Chat ${i}`,
    archived: false,
    local: true,
    last_activity_at: '2026-10-26T09:00:00Z',
    last_read_at: '',
  })) as unknown as typeof projects.chats
  projects.chatsHealth = readyHealth()
  const signals = useTaskSignalsStore()
  signals.healthWorkspace = 'personal'
  signals.health = readyHealth()
  const housekeeping = useHousekeepingStore()
  housekeeping.actionsHealth = readyHealth()
  useTaskStore().schedulesLoaded = true
}

describe('notifications bell', () => {
  beforeEach(() => {
    apiGet.mockClear()
    setActivePinia(createPinia())
    const store = useProjectStore()
    store.workspaces = [
      { name: 'personal', vault_root: '/tmp/p', default_provider: 'claude' },
    ]
    store.activeWorkspace = 'personal'
  })

  afterEach(() => {
    document.body.innerHTML = ''
    vi.restoreAllMocks()
  })

  it('zero_count_has_no_numeral_and_plain_name', async () => {
    seedInbox(0)
    const wrapper = await mountSidebar('chat')
    const bell = wrapper.get('.notif-bell')
    expect(wrapper.find('.notif-bell-count').exists()).toBe(false)
    expect(bell.attributes('aria-label')).toBe('Notifications, none')
    wrapper.unmount()
  })

  it('count_and_99_plus', async () => {
    seedInbox(3)
    const wrapper = await mountSidebar('chat')
    let bell = wrapper.get('.notif-bell')
    expect(bell.get('.notif-bell-count').text()).toBe('3')
    expect(bell.attributes('aria-label')).toBe('Notifications, 3 items')
    wrapper.unmount()

    seedInbox(100)
    const big = await mountSidebar('chat')
    bell = big.get('.notif-bell')
    expect(bell.get('.notif-bell-count').text()).toBe('99+')
    expect(bell.attributes('aria-label')).toBe('Notifications, 100 items')
    big.unmount()
  })

  it('partial_status_indicator', async () => {
    seedInbox(1)
    const projects = useProjectStore()
    projects.chatsHealth = { status: 'stale', lastSuccessAt: READY_AT, error: 'x' }
    const wrapper = await mountSidebar('chat')
    expect(wrapper.find('.notif-bell-ring').exists()).toBe(true)
    expect(wrapper.get('.notif-bell').attributes('aria-label'))
      .toBe('Notifications, 1 item. Some sources could not be fully checked')

    projects.chatsHealth = { status: 'checking', lastSuccessAt: '', error: '' }
    await nextTick()
    expect(wrapper.find('.notif-bell-ring').exists()).toBe(false)
    wrapper.unmount()
  })

  it('collapsed_rail_has_the_bell', async () => {
    seedInbox(100)
    const wrapper = await mountSidebar('chat', { collapsed: true })
    expect(wrapper.find('.nav-links').exists()).toBe(false)
    const bell = wrapper.get('.notif-bell')
    expect(bell.attributes('aria-label')).toBe('Notifications, 100 items')
    expect(bell.get('.notif-bell-count').text()).toBe('99+')
    wrapper.unmount()
  })

  it('sidebar_never_calls_inbox_reads', async () => {
    seedInbox(1)
    const inbox = useNotificationInboxStore()
    const init = vi.spyOn(inbox, 'init')
    const refresh = vi.spyOn(inbox, 'refresh')
    const retry = vi.spyOn(inbox, 'retry')
    const wrapper = await mountSidebar('chat')
    await wrapper.get('.notif-bell').trigger('click')
    expect(init).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
    expect(retry).not.toHaveBeenCalled()
    wrapper.unmount()
  })
})
