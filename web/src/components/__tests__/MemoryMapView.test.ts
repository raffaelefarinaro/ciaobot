// @vitest-environment jsdom

/**
 * Keyboard and touch reachability of the Memory page.
 *
 * The list used to open a note only through a `<tr @click>`, which no keyboard
 * can reach; the canvas used mouse-only handlers. These tests pin the
 * replacements: a native title button and neighbor links that are real
 * buttons. The pointer state machine itself is covered by
 * `lib/graphGesture.test.ts`; here we assert the DOM a keyboard user drives.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { createMemoryHistory, createRouter } from 'vue-router'
import { flushPromises, mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import MemoryMapView from '../MemoryMapView.vue'
import { skillFixtureList } from '../../stories/skillsFixture'
import { unsureFixtureList } from '../../stories/unsureFixture'
import { useMemoryMapStore } from '../../stores/memoryMap'
import { useProjectStore } from '../../stores/projects'
import { searchTarget } from '../../lib/listSearch'
import { fitCameraFor, stepSimulation } from '../../lib/graphLayout'

const apiGet = vi.hoisted(() => vi.fn())
const apiPost = vi.hoisted(() => vi.fn())

vi.mock('../../lib/api', () => ({
  api: { get: apiGet, post: apiPost, patch: vi.fn(), del: vi.fn() },
}))

// Real layout maths, but observable: the camera tests below read what the
// view asked it to frame.
vi.mock('../../lib/graphLayout', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/graphLayout')>()
  return { ...actual, fitCameraFor: vi.fn(actual.fitCameraFor), stepSimulation: vi.fn(actual.stepSimulation) }
})

const Stub = { template: '<div />' }
// The note tile is the pinned-file panel, which fetches and renders the file;
// here it only has to show the slots the map fills and emit its close.
const PinnedFilePanelStub = {
  props: ['filePath', 'closeLabel', 'inMemoryMap'],
  emits: ['close'],
  template: `<div class="pfp-stub" :data-file="filePath">
    <button type="button" class="pfp-close" :aria-label="closeLabel" @click="$emit('close')">x</button>
    <slot name="lead" /><slot name="after" />
  </div>`,
}

async function mountView(path = '/memory/map') {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', component: Stub },
      { path: '/settings/workspace', component: Stub },
      { path: '/memory/:section?', component: Stub },
    ],
  })
  await router.push(path)
  await router.isReady()
  const wrapper = mount(MemoryMapView, {
    attachTo: document.body,
    global: { plugins: [router], stubs: { PinnedFilePanel: PinnedFilePanelStub } },
  })
  return Object.assign(wrapper, { router })
}

function graphPayload() {
  return {
    nodes: [
      { id: 'a', title: 'Note A', type: 'note', tags: [], aliases: [], description: '', workspace: 'personal', degree: 1, mtime: 1, updated: '2026-01-01', stale: false, age_days: 3 },
      { id: 'b', title: 'Note B', type: 'note', tags: [], aliases: [], description: '', workspace: 'personal', degree: 1, mtime: 2, updated: '2026-01-01', stale: false, age_days: 4 },
    ],
    edges: [{ source: 'a', target: 'b' }],
  }
}

function staleNotePayload() {
  const base = (over: Record<string, unknown> = {}) => ({
    tags: [], aliases: [], description: '', workspace: 'personal', degree: 1,
    mtime: 1, updated: '2025-01-01', age_days: 640, threshold_days: 30, check: null, ...over,
  })
  return {
    nodes: [
      base({ id: 'fresh', title: 'Fresh', type: 'note', stale: false, age_days: 3 }),
      base({ id: 'untouched', title: 'Untouched', type: 'note', stale: true }),
      base({ id: 'old', title: 'Old', type: 'note', stale: true, age_days: 900 }),
    ],
    edges: [],
  }
}

describe('MemoryMapView keyboard and touch access', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    apiGet.mockReset()
    apiGet.mockImplementation((url: string) => {
      if (url.includes('/api/vault/graph')) return Promise.resolve(graphPayload())
      return Promise.resolve({})
    })
    const store = useProjectStore()
    store.workspaces = [{ name: 'personal', vault_root: '/tmp/vault', default_provider: 'claude' }]
    store.activeWorkspace = 'personal'
    // jsdom has neither, and attachCanvas constructs both.
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
    HTMLCanvasElement.prototype.getContext = vi.fn(() => null) as never
    // jsdom's rAF is real but never paints here; a no-op keeps the loop quiet.
    vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1))
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
  })

  afterEach(async () => {
    document.body.innerHTML = ''
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('loads in the shared skeleton, drawn as nodes and links', async () => {
    apiGet.mockImplementation((url: string) => {
      if (url.includes('/api/vault/graph')) return new Promise(() => {})
      return Promise.resolve({})
    })
    const wrapper = await mountView()
    await nextTick()
    const skeleton = wrapper.get('.skeleton.skeleton--custom')
    expect(skeleton.find('.graph .clusters').exists()).toBe(true)
    expect(skeleton.attributes('role')).toBe('status')
    expect(skeleton.attributes('aria-label')).toBe('Loading vault graph')
    expect(wrapper.find('.mm-canvas-wrap').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('Mapping your vault')
    wrapper.unmount()
  })

  it('keeps the established Graph and List when the workspace has no shared brains', async () => {
    apiGet.mockImplementation((url: string) => {
      if (url.includes('/api/vault/shared-brain-graph')) return Promise.resolve({
        workspace: 'personal', brains: [], connections: [], citations: [], citations_truncated: false,
      })
      if (url.includes('/api/vault/graph')) return Promise.resolve(graphPayload())
      return Promise.resolve({})
    })
    const wrapper = await mountView()
    await flushPromises()
    expect(wrapper.findComponent({ name: 'MemoryTopicExplorer' }).exists()).toBe(true)
    expect(wrapper.find('.mm-canvas-wrap').exists()).toBe(false)
    expect(apiGet).toHaveBeenCalledWith('/api/vault/shared-brain-graph?workspace=personal', expect.any(AbortSignal))
    expect(wrapper.get('[aria-label="View"]').findAll('button').map(button => button.text())).toEqual(['Topics', 'Graph', 'List'])
    expect(wrapper.find('.mm-brain-notice').exists()).toBe(false)
    wrapper.unmount()
  })

  it.each([true, false])('waits for the local graph to validate a preselected note (exists: %s)', async (exists) => {
    const mm = useMemoryMapStore()
    mm.selectNode('b')
    let finishLocal!: (graph: ReturnType<typeof graphPayload>) => void
    const local = new Promise(resolve => { finishLocal = resolve })
    apiGet.mockImplementation(async (url: string) => {
      if (url.includes('shared-brain-graph')) {
        return { workspace: 'personal', brains: [], connections: [], citations: [], citations_truncated: false }
      }
      return local
    })
    const wrapper = await mountView()
    await flushPromises()
    expect(mm.loadedWorkspace).toBe('')
    expect(mm.selectedId).toBe('b')
    expect(wrapper.find('[role="dialog"]').exists()).toBe(false)

    const graph = graphPayload()
    finishLocal(exists ? graph : { nodes: graph.nodes.filter(note => note.id !== 'b'), edges: [] })
    await flushPromises()
    expect(mm.selectedId).toBe(exists ? 'b' : null)
    expect(wrapper.find('[role="dialog"]').exists()).toBe(exists)
    if (exists) {
      expect(wrapper.get('[role="dialog"]').attributes('aria-label')).toBe('Details for Note B')
    } else {
      mm.selectNode('b')
      await mm.loadGraph('personal')
      expect(mm.selectedId).toBeNull()
    }
    wrapper.unmount()
  })

  it('clears a local selection on workspace switch even when the new graph reuses its ID', async () => {
    apiGet.mockImplementation(async (url: string) => {
      if (!url.includes('shared-brain-graph')) return graphPayload()
      const workspace = new URL(url, 'http://localhost').searchParams.get('workspace')
      return { workspace, brains: [], connections: [], citations: [], citations_truncated: false }
    })
    const { wrapper, mm } = await mountList()
    await wrapper.get('[data-mm-return="a"]').trigger('click')
    expect(mm.selectedId).toBe('a')
    useProjectStore().activeWorkspace = 'other'
    await flushPromises()
    expect(mm.loadedWorkspace).toBe('other')
    expect(mm.selectedId).toBeNull()
    expect(wrapper.find('[role="dialog"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('does not reopen a same-ID local note after switching workspaces off the Map', async () => {
    apiGet.mockImplementation(async (url: string) => {
      const workspace = new URL(url, 'http://localhost').searchParams.get('workspace')
      if (url.includes('shared-brain-graph')) {
        return { workspace, brains: [], connections: [], citations: [], citations_truncated: false }
      }
      const graph = graphPayload()
      return {
        ...graph,
        nodes: graph.nodes.map(note => ({ ...note, workspace, title: `${workspace}: ${note.title}` })),
      }
    })
    const { wrapper, mm } = await mountList()
    await wrapper.get('[data-mm-return="a"]').trigger('click')
    expect(mm.selectedId).toBe('a')
    wrapper.unmount()

    useProjectStore().activeWorkspace = 'other'
    await flushPromises()
    // Nothing shows the graph off Memory, so the switch does not read it.
    expect(mm.loadedWorkspace).toBe('personal')
    expect(mm.selectedId).toBeNull()

    const { wrapper: returned } = await mountList()
    expect(returned.get('[data-mm-return="a"]').text()).toBe('other: Note A')
    expect(returned.find('[role="dialog"]').exists()).toBe(false)
    returned.unmount()
  })

  function sharedPayload() {
    const brain = (id: string, name: string, note: string) => ({
      id, name, status: 'available', truncated: false, edges: [],
      nodes: [{ id: note, title: 'Same title', type: 'reference', degree: 0 }],
    })
    return {
      workspace: 'personal',
      brains: [brain('studio', 'Studio', 'studio-note'), brain('research', 'Research', 'research-note'),
        brain('archive', 'Archive', 'archive-note'), { id: 'old', name: 'Old brain', status: 'disabled', nodes: [], edges: [], truncated: false }],
      connections: ['studio', 'research', 'archive'].map(target => ({ source: 'personal', target })),
      citations: [{ source: 'a', target: 'studio-note' }, { source: 'studio-note', target: 'research-note' },
        { source: 'missing', target: 'archive-note' }],
      citations_truncated: false,
    }
  }

  it('opens Topics with real citations only and uses the read-only shared inspector', async () => {
    apiGet.mockImplementation(async (url: string) => url.includes('shared-brain-graph') ? sharedPayload() : graphPayload())
    const wrapper = await mountView()
    await flushPromises()
    const explorer = wrapper.getComponent({ name: 'MemoryTopicExplorer' })
    expect(explorer.props('citations')).toEqual(sharedPayload().citations.slice(0, 2))
    expect(explorer.props('brains')).toHaveLength(4)
    explorer.vm.$emit('open', 'studio-note')
    await nextTick()
    expect(useMemoryMapStore().selectedId).toBe('studio-note')
    expect(wrapper.text()).toContain('Read-only')
    expect(wrapper.findComponent(PinnedFilePanelStub).exists()).toBe(false)
    wrapper.unmount()
  })

  it('opens a searched note in Topics once its brain has loaded, past the map filters', async () => {
    let shared!: () => void
    const held = new Promise<void>(resolve => { shared = resolve })
    apiGet.mockImplementation(async (url: string) => {
      if (!url.includes('shared-brain-graph')) return graphPayload()
      await held
      return sharedPayload()
    })
    const mm = useMemoryMapStore()
    mm.mapView = 'list'
    searchTarget.value = { kind: 'memory', id: 'studio-note', topic: false }
    const wrapper = await mountView()
    mm.search = 'no-match'
    await flushPromises()
    expect(searchTarget.value).not.toBeNull()
    shared()
    await flushPromises()
    expect(searchTarget.value).toBeNull()
    expect(mm.search).toBe('')
    expect(wrapper.get('.explorer .current').text()).toContain(sharedPayload().brains[0].nodes[0].title)
    searchTarget.value = { kind: 'memory', id: 'deleted', topic: false }
    await flushPromises()
    expect(searchTarget.value).toBeNull()
    wrapper.unmount()
  })

  it('retries a failed scan, distinguishes filtering from empty, and restores all topics', async () => {
    apiGet.mockImplementation(async (url: string) => {
      if (url.includes('shared-brain-graph')) return { workspace: 'personal', brains: [], citations: [], connections: [] }
      throw new Error('offline')
    })
    const wrapper = await mountView()
    await flushPromises()
    expect(wrapper.get('.mm-empty').text()).toContain('offline')
    apiGet.mockResolvedValueOnce(graphPayload())
    await wrapper.get('.mm-empty button').trigger('click')
    await flushPromises()
    const mm = useMemoryMapStore()
    mm.search = 'no-match'
    await nextTick()
    expect(wrapper.get('.mm-empty').text()).toContain('No notes match')
    await wrapper.get('.mm-empty button').trigger('click')
    expect(mm.visibleNodes).toHaveLength(2)
    expect(wrapper.findComponent({ name: 'MemoryTopicExplorer' }).exists()).toBe(true)
    wrapper.unmount()
  })

  it('mounts all sources on the same canvas and lists only note-level relationships', async () => {
    useMemoryMapStore().mapView = 'graph'
    apiGet.mockImplementation((url: string) => Promise.resolve(url.includes('/api/vault/shared-brain-graph') ? sharedPayload() : graphPayload()))
    const wrapper = await mountView()
    await flushPromises()
    expect(wrapper.findAll('canvas')).toHaveLength(1)
    const fit = vi.mocked(fitCameraFor).mock.calls.at(-1)![0]
    expect(fit.filter(node => node.id).map(node => node.id)).toEqual(['a', 'b', 'studio-note', 'research-note', 'archive-note'])
    expect(wrapper.get('.mm-canvas-note').text()).toContain('Note citation')
    expect(wrapper.find('select[aria-label*="Citation"]').exists()).toBe(false)

    await wrapper.get('[aria-label="View"] button:last-child').trigger('click')
    const details = wrapper.get<HTMLDetailsElement>('.mm-map-relationships')
    details.element.open = true
    await details.trigger('toggle')
    expect(details.text()).toContain('Archive · Linked in Settings · Read-only')
    expect(details.text()).toContain('Old brain · Disabled in Settings')
    expect(details.text()).toContain('Local vault · personal: Note A → Studio: Same title')
    expect(details.text()).toContain('Studio: Same title → Research: Same title')
    expect(details.text()).not.toContain('→ Archive:')

    const mm = useMemoryMapStore()
    expect(mm.categoryList.find(cat => cat.key === 'reference')?.count).toBe(3)
    await wrapper.get<HTMLSelectElement>('#mm-orphan-filter').setValue('hide')
    expect(wrapper.find('[data-mm-return="archive-note"]').exists()).toBe(false)
    const shared = wrapper.get('[data-mm-return="research-note"]')
    expect(shared.attributes('aria-label')).toBe('View Same title (Research)')
    ;(shared.element as HTMLElement).focus()
    await shared.trigger('click')
    const tile = wrapper.get('[role="dialog"]')
    expect(tile.text()).toContain('Research · References · Read-only')
    expect(tile.find('.pfp-stub').exists()).toBe(false)
    expect(tile.findAll('button').map(button => button.text())).toEqual(['Close note'])
    await tile.get('button').trigger('click')
    await flushPromises()
    expect(document.activeElement).toBe(shared.element)

    mm.toggleCategory('reference')
    await nextTick()
    expect(details.text()).toContain('No citations between the notes shown.')
    expect(wrapper.find('[data-mm-return="research-note"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('ignores a shared scan from the previous workspace', async () => {
    let finishPersonal!: (value: ReturnType<typeof sharedPayload>) => void
    const personal = new Promise(resolve => { finishPersonal = resolve })
    apiGet.mockImplementation((url: string) => {
      if (url.includes('shared-brain-graph?workspace=personal')) return personal
      if (url.includes('shared-brain-graph?workspace=other')) return Promise.resolve({
        workspace: 'other', brains: [], connections: [], citations: [], citations_truncated: false,
      })
      return Promise.resolve(graphPayload())
    })
    const wrapper = await mountView()
    await flushPromises()
    useProjectStore().activeWorkspace = 'other'
    await flushPromises()
    finishPersonal(sharedPayload())
    await flushPromises()
    expect(apiGet).toHaveBeenCalledWith('/api/vault/shared-brain-graph?workspace=other', expect.any(AbortSignal))
    expect(wrapper.findComponent({ name: 'MemoryTopicExplorer' }).props('citations')).toEqual([])
    expect(useMemoryMapStore().visibleSharedNodes).toEqual([])
    wrapper.unmount()
  })

  it('drops shared notes on a workspace event and ignores a superseded same-workspace scan', async () => {
    const store = useProjectStore()
    const registration = { name: 'Studio', path: '/synthetic/studio', identity: 'studio', kind: 'folder' as const, enabled: true }
    store.workspaces[0].shared_brains = [registration]
    let socket!: { onmessage: (event: { data: string }) => void }
    vi.stubGlobal('WebSocket', class {
      readyState = 0
      constructor() { socket = this as unknown as typeof socket }
      close() {}
    })
    let registry = store.workspaces[0]
    let finishOld!: (value: ReturnType<typeof sharedPayload>) => void
    let oldSignal: AbortSignal | undefined
    let scans = 0
    apiGet.mockImplementation(async (url: string, signal?: AbortSignal) => {
      if (url === '/api/workspaces') return { workspaces: [registry], active: 'personal' }
      if (url === '/api/projects') return []
      if (!url.includes('shared-brain-graph')) return graphPayload()
      scans++
      if (scans === 1) return sharedPayload()
      if (scans === 3) {
        oldSignal = signal
        return new Promise(resolve => { finishOld = resolve })
      }
      return { ...sharedPayload(), brains: [], citations: [], connections: [] }
    })
    const { wrapper, mm } = await mountList()
    expect(wrapper.find('[data-mm-return="studio-note"]').exists()).toBe(true)
    await wrapper.get('[data-mm-return="studio-note"]').trigger('click')
    expect(mm.selectedId).toBe('studio-note')
    store.connectEventsWs()

    socket.onmessage({ data: JSON.stringify({ type: 'workspaces_changed', workspace: 'elsewhere' }) })
    await nextTick()
    expect(wrapper.find('[data-mm-return="studio-note"]').exists()).toBe(true)
    expect(scans).toBe(1)
    registry = { ...registry, shared_brains: [] }
    socket.onmessage({ data: JSON.stringify({ type: 'workspaces_changed', workspace: 'personal' }) })
    await nextTick()
    expect(wrapper.find('[data-mm-return="studio-note"]').exists()).toBe(false)
    expect(mm.selectedId).toBeNull()
    expect(scans).toBe(1)
    await vi.waitFor(() => expect(scans).toBe(2))

    // A same-workspace reconfiguration updates the registry projection.
    registry = { ...registry, shared_brains: [{ ...registration, enabled: false }] }
    store.workspaces = [registry]
    await flushPromises()
    expect(scans).toBe(3)
    expect(wrapper.find('[data-mm-return="studio-note"]').exists()).toBe(false)

    // Another client unlinks it. Invalidate on the event, ahead of the
    // debounced registry response, even though the workspace name is unchanged.
    registry = { ...registry, shared_brains: [] }
    socket.onmessage({ data: JSON.stringify({ type: 'workspaces_changed' }) })
    expect(oldSignal?.aborted).toBe(true)
    finishOld(sharedPayload())
    await flushPromises()
    expect(wrapper.find('[data-mm-return="studio-note"]').exists()).toBe(false)
    await vi.waitFor(() => expect(scans).toBe(4))
    expect(wrapper.text()).not.toContain('Loading shared brains')
    wrapper.unmount()
  })

  it('counts citation-only local and shared notes as linked and counts only real orphans', async () => {
    apiGet.mockImplementation(async (url: string) => {
      if (url.includes('shared-brain-graph')) return sharedPayload()
      const { nodes } = graphPayload()
      return { nodes: nodes.map(node => ({ ...node, degree: 0 })), edges: [] }
    })
    const { wrapper } = await mountList()
    const stats = wrapper.get('.mm-toolbar-stats')
    expect(stats.text()).toContain('5 notes')
    expect(stats.text()).toContain('2 links')
    expect(stats.text()).toContain('2 unlinked')
    const ids = () => wrapper.findAll('.mm-title-btn').map(button => button.attributes('data-mm-return')).sort()
    const filter = wrapper.get<HTMLSelectElement>('#mm-orphan-filter')
    await filter.setValue('hide')
    expect(ids()).toEqual(['a', 'research-note', 'studio-note'])
    expect(stats.text()).toContain('3 notes')
    expect(stats.text()).toContain('2 unlinked')
    await filter.setValue('only')
    expect(ids()).toEqual(['archive-note', 'b'])
    wrapper.unmount()
  })

  it('repaints filters without moving settled clusters or running physics again', async () => {
    apiGet.mockImplementation(async (url: string) => url.includes('shared-brain-graph') ? sharedPayload() : graphPayload())
    // Advance within frames for the warmup budget and between frames for cooling.
    let frameTime = 0
    vi.spyOn(performance, 'now').mockImplementation(() => ++frameTime)
    let frame: FrameRequestCallback | undefined
    vi.stubGlobal('requestAnimationFrame', vi.fn((callback: FrameRequestCallback) => { frame = callback; return 1 }))
    const runFrame = () => {
      const callback = frame
      frame = undefined
      frameTime += 50
      callback?.(frameTime)
    }
    const { wrapper, mm } = await mountGraph()
    const layout = vi.mocked(stepSimulation)
    runFrame()
    expect(layout).toHaveBeenCalled()
    // Settle the current run before changing filters.
    for (let n = 0; frame && n < 120; n++) runFrame()
    expect(frame).toBeUndefined()
    layout.mockClear()
    vi.mocked(fitCameraFor).mockClear()
    for (const search of ['same', 'same title', '']) {
      mm.search = search
      await nextTick()
      runFrame()
    }
    mm.toggleCategory('reference')
    await nextTick()
    runFrame()
    await wrapper.get<HTMLSelectElement>('#mm-orphan-filter').setValue('only')
    runFrame()
    expect(layout.mock.calls.length).toBe(0)
    expect(fitCameraFor).not.toHaveBeenCalled()
    mm.edges = []
    await nextTick()
    runFrame()
    expect(layout).toHaveBeenCalled()
    wrapper.unmount()
  })

  it('restores an attached graph before consuming same-route file focus from List', async () => {
    useMemoryMapStore().mapView = 'graph'
    HTMLCanvasElement.prototype.getContext = vi.fn(() => ({})) as never
    const wrapper = await mountView()
    await flushPromises()
    const mm = useMemoryMapStore()
    mm.markGraphWarm()
    const firstCanvas = wrapper.get('canvas').element
    await wrapper.findAll('button').find(b => b.text() === 'List')!.trigger('click')
    await nextTick()
    expect(wrapper.find('canvas').exists()).toBe(false)
    const originalConsume = mm.consumePendingFocus.bind(mm)
    const consume = vi.spyOn(mm, 'consumePendingFocus').mockImplementation(() => {
      expect(wrapper.get('canvas').element.isConnected).toBe(true)
      return originalConsume()
    })
    mm.requestFocusOnOpen('b')
    // The file handoff must not be consumed while the graph is detached.
    expect(consume).not.toHaveBeenCalled()
    await flushPromises()
    expect(wrapper.find('canvas').exists()).toBe(true)
    expect(wrapper.get('canvas').element).not.toBe(firstCanvas)
    expect(mm.selectedId).toBe('b')
    expect(mm.pendingFocus).toBeNull()
    wrapper.unmount()
  })

  async function mountList() {
    const wrapper = await mountView()
    await flushPromises()
    const mm = useMemoryMapStore()
    mm.view = 'list'
    await nextTick()
    return { wrapper, mm }
  }

  /** Mount the graph surface with the canvas attached so pointer handlers are
   * live, and place the two nodes at known world positions. The camera frames a
   * zero-sized canvas, so it stays at the origin with DEFAULT_SCALE (0.55); a
   * node at world (x, 0) therefore lands at screen x * 0.55. */
  async function mountGraph() {
    useMemoryMapStore().mapView = 'graph'
    const wrapper = await mountView()
    await flushPromises()
    const mm = useMemoryMapStore()
    mm.view = 'graph'
    await nextTick()
    const a = mm.nodes.find(n => n.id === 'a')!
    const b = mm.nodes.find(n => n.id === 'b')!
    a.x = 0; a.y = 0; a.vx = 0; a.vy = 0
    b.x = 100; b.y = 0; b.vx = 0; b.vy = 0
    return { wrapper, mm, a, b }
  }

  const SCALE = 0.55
  function pointerDown(canvas: HTMLCanvasElement, pointerId: number, worldX: number, worldY = 0, isPrimary = true, pointerType = 'touch') {
    canvas.dispatchEvent(new PointerEvent('pointerdown', {
      bubbles: true, pointerId, isPrimary, pointerType,
      clientX: worldX * SCALE, clientY: worldY * SCALE,
    }))
  }
  function pointerMove(canvas: HTMLCanvasElement, pointerId: number, worldX: number, worldY = 0) {
    canvas.dispatchEvent(new PointerEvent('pointermove', {
      bubbles: true, pointerId, clientX: worldX * SCALE, clientY: worldY * SCALE,
    }))
  }
  function pointerUp(canvas: HTMLCanvasElement, pointerId: number, worldX: number, worldY = 0, isPrimary = true, pointerType = 'touch') {
    canvas.dispatchEvent(new PointerEvent('pointerup', {
      bubbles: true, pointerId, isPrimary, pointerType,
      clientX: worldX * SCALE, clientY: worldY * SCALE,
    }))
  }
  /** Dispatch at raw CSS-pixel coordinates, for DPR-sensitive target tests. */
  function pointerTapAtCss(canvas: HTMLCanvasElement, cssX: number, cssY: number, pointerType = 'touch') {
    for (const type of ['pointerdown', 'pointerup'] as const) {
      canvas.dispatchEvent(new PointerEvent(type, {
        bubbles: true, pointerId: 1, isPrimary: true, pointerType,
        clientX: cssX, clientY: cssY,
      }))
    }
  }

  it('opens a note from a native title button, not just a row click', async () => {
    const { wrapper, mm } = await mountList()
    const titles = wrapper.findAll('.mm-title-btn')
    expect(titles).toHaveLength(2)
    expect(titles[0].attributes('aria-label')).toBe('Open Note A')

    await titles[0].trigger('click')
    expect(mm.selectedId).toBe('a')
    wrapper.unmount()
  })

  it('exposes the selected state on the title control', async () => {
    const { wrapper, mm } = await mountList()
    const first = wrapper.findAll('.mm-title-btn')[0]
    expect(first.attributes('aria-pressed')).toBe('false')
    mm.selectNode('a')
    await nextTick()
    expect(wrapper.findAll('.mm-title-btn')[0].attributes('aria-pressed')).toBe('true')
    wrapper.unmount()
  })

  it('offers no path finder anywhere: rows, tile and canvas carry no start/end', async () => {
    const { wrapper, mm } = await mountList()
    expect(wrapper.find('.mm-path-btn').exists()).toBe(false)
    expect(wrapper.find('.mm-row-menu-btn').exists()).toBe(false)
    mm.selectNode('a')
    await nextTick()
    expect(wrapper.text()).not.toMatch(/start path|end path/i)
    expect('pathStart' in mm).toBe(false)
    wrapper.unmount()
  })

  it('puts the vault numbers in the toolbar, with no rail beside the map', async () => {
    const { wrapper } = await mountList()
    expect(wrapper.find('.page-rail').exists()).toBe(false)
    const stats = wrapper.get('.mm-toolbar-stats').text()
    expect(stats).toContain('2 notes')
    expect(stats).toContain('1 link')
    expect(stats).not.toContain('1 links')
    // One orphan menu replaces the two toggle buttons.
    const filter = wrapper.get<HTMLSelectElement>('#mm-orphan-filter')
    expect(filter.findAll('option').map(o => o.text())).toEqual(['All notes', 'Linked only', 'Orphans only'])
    await filter.setValue('only')
    expect(useMemoryMapStore().orphanFilter).toBe('only')
    // The notes figure follows the filter; links and unlinked stay the vault's
    // own totals, so "Orphans only" does not claim the vault has no links.
    const filtered = wrapper.get('.mm-toolbar-stats').text()
    expect(filtered).toContain('0 notes')
    expect(filtered).toContain('1 link')
    wrapper.unmount()
  })

  it('opens the selected note in the docked tile, with its links under it', async () => {
    const { wrapper, mm } = await mountList()
    mm.selectNode('a')
    await nextTick()
    const tile = wrapper.get('.mm-tile')
    expect(tile.get('.pfp-stub').attributes('data-file')).toBe('a')
    expect(tile.get('.pfp-close').attributes('aria-label')).toBe('Close note')
    const link = tile.get('.mm-tile-link')
    expect(link.attributes('aria-label')).toBe('Show Note B on the map')
    await link.trigger('click')
    expect(mm.selectedId).toBe('b')
    wrapper.unmount()
  })

  it('returns focus to the title control after the detail panel closes', async () => {
    const { wrapper } = await mountList()
    const first = wrapper.findAll('.mm-title-btn')[0]
    ;(first.element as HTMLElement).focus()
    await first.trigger('click')
    await nextTick()

    await wrapper.find('.pfp-close').trigger('click')
    await flushPromises()
    await nextTick()
    await nextTick()

    expect(document.activeElement).toBe(first.element)
    wrapper.unmount()
  })

  it('drops the stored return control when the selection moves to another note', async () => {
    // The return control is recorded by activateRow/openNeighbor, but the
    // selection also moves through the canvas, focusNode, openNoteFile, the
    // pending-focus hand-off and the sidebar's requestFocus — none of which
    // touch it. A leftover entry pointed at Note A's title button, which is
    // still mounted in the list, so closing Note B's panel threw focus onto
    // the wrong note's control.
    const { wrapper, mm } = await mountList()
    const first = wrapper.findAll('.mm-title-btn')[0]
    ;(first.element as HTMLElement).focus()
    await first.trigger('click')
    await nextTick()
    expect(mm.selectedId).toBe('a')

    // The sidebar (or a canvas tap) moves the panel to Note B.
    mm.requestFocus('b')
    await nextTick()
    expect(mm.selectedId).toBe('b')

    const close = wrapper.find('.pfp-close')
    ;(close.element as HTMLElement).focus()
    await close.trigger('click')
    await flushPromises()
    await nextTick()
    await nextTick()

    // Note A's title button is still mounted in the list, so the stale entry
    // would have been restored to it. Focus belongs to the note that was
    // actually on screen.
    expect(document.activeElement).not.toBe(first.element)
    expect(document.activeElement).toBe(wrapper.findAll('.mm-title-btn')[1].element)
    wrapper.unmount()
  })

  it('keeps dragging the first finger\'s node when a second pointer lands on another node', async () => {
    const { wrapper, a, b } = await mountGraph()
    const canvas = wrapper.find('canvas').element as HTMLCanvasElement

    // First finger grabs node A and starts dragging it.
    pointerDown(canvas, 1, 0)
    pointerMove(canvas, 1, 20)
    expect(a.x).toBeCloseTo(20)

    // Second finger lands on node B. The gesture model rejects it, and the
    // component must not adopt B as the drag target.
    pointerDown(canvas, 2, 100)
    // The first finger keeps dragging A, not B...
    pointerMove(canvas, 1, 40)
    expect(a.x).toBeCloseTo(40)
    expect(b.x).toBe(100)

    // ...and the ignored pointer's release must not clear A.
    pointerUp(canvas, 2, 100)
    pointerMove(canvas, 1, 60)
    expect(a.x).toBeCloseTo(60)
    expect(b.x).toBe(100)

    pointerUp(canvas, 1, 60)
    wrapper.unmount()
  })

  it('does not let an ignored second pointer drag the node it landed on', async () => {
    const { wrapper, a, b } = await mountGraph()
    const canvas = wrapper.find('canvas').element as HTMLCanvasElement

    pointerDown(canvas, 1, 0)
    pointerMove(canvas, 1, 20)
    pointerDown(canvas, 2, 100)

    // Moving the second finger must never move B, and must not move A either.
    pointerMove(canvas, 2, 130)
    expect(b.x).toBe(100)
    expect(a.x).toBeCloseTo(20)

    pointerUp(canvas, 2, 130)
    // The first gesture is still live and can finish normally.
    pointerMove(canvas, 1, 45)
    expect(a.x).toBeCloseTo(45)
    expect(b.x).toBe(100)
    pointerUp(canvas, 1, 45)
    wrapper.unmount()
  })

  it('still selects a node on a clean tap after an ignored pointer is gone', async () => {
    const { wrapper, mm } = await mountGraph()
    const canvas = wrapper.find('canvas').element as HTMLCanvasElement

    pointerDown(canvas, 1, 0)
    pointerUp(canvas, 1, 0)
    expect(mm.selectedId).toBe('a')

    // A later gesture from another pointer behaves normally.
    pointerDown(canvas, 2, 100, 0, false)
    pointerUp(canvas, 2, 100, 0, false)
    expect(mm.selectedId).toBe('a')

    pointerDown(canvas, 3, 100)
    pointerUp(canvas, 3, 100)
    expect(mm.selectedId).toBe('b')
    wrapper.unmount()
  })

  it('gives a touch tap a 44px target outside the painted node', async () => {
    const { wrapper, mm } = await mountGraph()
    const canvas = wrapper.find('canvas').element as HTMLCanvasElement

    // World 30 from node A is outside its painted hit radius at fit scale
    // (~12 world units) but inside the touch floor (~40 world units).
    pointerDown(canvas, 1, 30, 0, true, 'touch')
    pointerUp(canvas, 1, 30, 0, true, 'touch')
    expect(mm.selectedId).toBe('a')
    wrapper.unmount()
  })

  it('keeps the precise painted target for a mouse click', async () => {
    const { wrapper, mm } = await mountGraph()
    const canvas = wrapper.find('canvas').element as HTMLCanvasElement

    pointerDown(canvas, 1, 30, 0, true, 'mouse')
    pointerUp(canvas, 1, 30, 0, true, 'mouse')
    // A mouse keeps the painted hit area: 30 world units from the node misses.
    expect(mm.selectedId).toBeNull()
    wrapper.unmount()
  })

  it('keeps the touch target 44 CSS px at high DPR, not 44 device px', async () => {
    // The component multiplies pointer coordinates by devicePixelRatio before
    // screenToWorld, and camera.scale is device-pixel based, so a 44 CSS-pixel
    // token has to be converted to device pixels too. Without that, the target
    // shrinks to 44/dpr CSS px — the exact bug this pins at DPR 3.
    vi.stubGlobal('devicePixelRatio', 3)
    const { wrapper, mm, b } = await mountGraph()
    // Move B out of the way so the only possible hit is A.
    b.x = 100000
    const canvas = wrapper.find('canvas').element as HTMLCanvasElement

    // 15 CSS px right of node A: inside the fixed 22 CSS px radius, outside the
    // buggy 22/3 ≈ 7.3 CSS px radius and outside the painted node.
    pointerTapAtCss(canvas, 15, 0, 'touch')
    expect(mm.selectedId).toBe('a')
    wrapper.unmount()
  })

  it('returns focus to the graph region when a neighbor link unmounts', async () => {
    const { wrapper, mm } = await mountGraph()
    // Open A so its neighbor list (with B) renders in the detail panel.
    mm.selectNode('a')
    await nextTick()

    const neighbor = wrapper.find('.mm-tile-link')
    expect(neighbor.exists()).toBe(true)
    ;(neighbor.element as HTMLElement).focus()
    await neighbor.trigger('click')
    await nextTick()
    // The panel now shows B, so the link that opened it is gone.
    expect(mm.selectedId).toBe('b')

    await wrapper.find('.pfp-close').trigger('click')
    await flushPromises()
    await nextTick()
    await nextTick()

    // No list title exists in graph view, so focus lands on the graph region
    // rather than the document body.
    const canvasWrap = wrapper.find('.mm-canvas-wrap').element
    expect(document.activeElement).toBe(canvasWrap)
    expect(document.activeElement).not.toBe(document.body)
    wrapper.unmount()
  })

})

/**
 * List sorting.
 *
 * Every case here is a column that sorted a different value from the one its
 * cell renders, which `aria-sort` then described as sorted. None of it had
 * coverage, so CI would not have caught any of them.
 */
describe('MemoryMapView list sorting', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    apiGet.mockReset()
    apiGet.mockImplementation((url: string) => {
      if (url.includes('/api/vault/graph')) return Promise.resolve(sortPayload())
      return Promise.resolve({})
    })
    const store = useProjectStore()
    store.workspaces = [{ name: 'personal', vault_root: '/tmp/vault', default_provider: 'claude' }]
    store.activeWorkspace = 'personal'
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
    HTMLCanvasElement.prototype.getContext = vi.fn(() => null) as never
    vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1))
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
  })

  afterEach(async () => {
    document.body.innerHTML = ''
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  const nowSec = Math.floor(Date.now() / 1000)

  function sortPayload() {
    return {
      nodes: [
        // Lowercase title: a code-point sort puts it after every capital.
        { id: 'apple', title: 'apple notes', type: 'note', tags: [], aliases: [], description: '', workspace: 'personal', degree: 1, mtime: nowSec, updated: '2026-01-01', stale: false, age_days: 10 },
        { id: 'zebra', title: 'Zebra notes', type: 'note', tags: [], aliases: [], description: '', workspace: 'personal', degree: 1, mtime: nowSec, updated: '2026-01-01', stale: false, age_days: 20 },
        // No `updated:` — ageDays null, but a three-year-old mtime, so the
        // Checked cell still shows an age.
        { id: 'old', title: 'Ancient note', type: 'note', tags: [], aliases: [], description: '', workspace: 'personal', degree: 1, mtime: nowSec - 3 * 365 * 86400, updated: '', stale: false, age_days: null },
        // A person subtype and a log: the Type cell shows 'Colleagues' and
        // 'Logs', which order the opposite way from the raw 'person'/'log'.
        { id: 'mo', title: 'Mo', type: 'person', tags: ['colleague'], aliases: [], description: '', workspace: 'personal', degree: 0, mtime: nowSec, updated: '2026-01-01', stale: false, age_days: 1 },
        { id: 'logbook', title: 'Daily log', type: 'log', tags: [], aliases: [], description: '', workspace: 'personal', degree: 0, mtime: nowSec, updated: '2026-01-01', stale: false, age_days: 2 },
      ],
      edges: [{ source: 'apple', target: 'zebra' }],
    }
  }

  async function mountSortableList() {
    const wrapper = await mountView()
    await flushPromises()
    const mm = useMemoryMapStore()
    mm.view = 'list'
    await nextTick()
    return { wrapper, mm }
  }

  function titles(wrapper: ReturnType<typeof mount>): string[] {
    return wrapper.findAll('.mm-title-btn').map((b) => b.text())
  }

  function sortButton(wrapper: ReturnType<typeof mount>, label: string) {
    return wrapper.findAll('.mm-sort').find((b) => b.text().startsWith(label))!
  }

  it('sorts titles case-insensitively', async () => {
    // Name is the default sort key, so the list is already sorted ascending.
    const { wrapper } = await mountSortableList()

    const order = titles(wrapper)
    // 'apple notes' must not be exiled below every capitalised title.
    expect(order.indexOf('Ancient note')).toBeLessThan(order.indexOf('apple notes'))
    expect(order.indexOf('apple notes')).toBeLessThan(order.indexOf('Zebra notes'))
  })

  it('opens the Age column oldest-first, for triage', async () => {
    const { wrapper } = await mountSortableList()
    await sortButton(wrapper, 'Age').trigger('click')
    await nextTick()

    // The three-year-old note is the stalest, so it leads on the first click.
    expect(titles(wrapper)[0]).toBe('Ancient note')
  })

  it('orders the Type column by the label its cell renders', async () => {
    // Sorting the raw `type` put 'log' before 'person', so the six person
    // subtypes — which the cell names 'Colleagues', 'Family & partner', … —
    // came out in an order the column never showed.
    const { wrapper } = await mountSortableList()
    await sortButton(wrapper, 'Type').trigger('click')
    await nextTick()

    const order = titles(wrapper)
    expect(order.indexOf('Mo')).toBeLessThan(order.indexOf('Daily log'))
  })

  it('ranks an undated note by the age its cell displays', async () => {
    const { wrapper } = await mountSortableList()
    const checked = sortButton(wrapper, 'Age')
    await checked.trigger('click')
    await nextTick()
    await checked.trigger('click') // newest-first
    await nextTick()

    // Sorting on ageDays alone pinned it last in BOTH directions, below notes
    // whose cells showed a far more recent age.
    expect(titles(wrapper).at(-1)).toBe('Ancient note')
  })
})

/**
 * Section navigation: one level, in the sidebar.
 *
 * The page used to carry a Review/Map switch in its header and a tab bar
 * under it, while Settings listed its sections in the sidebar. The sections
 * are routes now (/memory/<section>), listed in the sidebar; the page itself
 * only names where you are. These pin the routes, the panels each one shows,
 * and the absence of the old header switch and tab row.
 */
describe('MemoryMapView sections', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    apiGet.mockReset()
    apiPost.mockReset()
    apiGet.mockImplementation((url: string) => {
      if (url.startsWith('/api/memory/managed-queue')) return Promise.resolve({ workspace: 'personal', questions: [], captures: [], proposals: [] })
      if (url.startsWith('/api/memory/unsure')) return Promise.resolve(unsureFixtureList('personal', []))
      if (url.startsWith('/api/memory/proposals')) return Promise.resolve(skillFixtureList('personal', []))
      if (url.includes('/api/vault/graph')) return Promise.resolve(graphPayload())
      if (url.startsWith('/api/memory/entity-types')) {
        return Promise.resolve({
          workspace: 'personal', vault: '/tmp/vault',
          types: [{
            id: 'customer', label: 'Customer', kind: 'entity', folder: 'Customers',
            description: 'Someone we do business with.', aliases: ['client'],
            enabled: true, builtin: false, note_count: 2,
          }],
        })
      }
      return Promise.resolve({})
    })
    const store = useProjectStore()
    store.workspaces = [{ name: 'personal', vault_root: '/tmp/vault', default_provider: 'claude' }]
    store.activeWorkspace = 'personal'
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
    HTMLCanvasElement.prototype.getContext = vi.fn(() => null) as never
    vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1))
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
  })

  afterEach(() => {
    document.body.innerHTML = ''
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  async function mountSection(section: string) {
    const path = section === 'unsure' || section === 'skills'
      ? `/memory/queue?section=${section}` : `/memory/${section}`
    const wrapper = await mountView(path)
    await flushPromises()
    await nextTick()
    await flushPromises()
    return { wrapper, mm: useMemoryMapStore() }
  }

  it('shows both sources in one queue and expands one row at a time', async () => {
    const base = apiGet.getMockImplementation()!
    apiGet.mockImplementation((url: string) => {
      if (url.startsWith('/api/memory/unsure')) return Promise.resolve(unsureFixtureList('personal'))
      if (url.startsWith('/api/memory/proposals')) return Promise.resolve(skillFixtureList('personal'))
      return base(url)
    })
    const { wrapper } = await mountSection('queue')
    expect(wrapper.get('.pane-header').text()).toContain('Memory · Queue')
    expect(wrapper.get('[data-queue-count]').text()).toBe('15')
    expect(wrapper.get('[data-unsure-row]').attributes('aria-expanded')).toBe('true')
    const selector = wrapper.get('[data-skills-row]')
    expect(selector.isVisible()).toBe(true)
    await selector.trigger('keydown', { key: 'a' })
    expect(apiPost).not.toHaveBeenCalled()
    await selector.trigger('click')
    await flushPromises()
    expect(wrapper.router.currentRoute.value.fullPath).toBe('/memory/queue')
    expect(wrapper.findAll('.rq-row[aria-expanded="true"]')).toHaveLength(1)
    expect(selector.attributes('aria-expanded')).toBe('true')
    expect(wrapper.get('.pd-change-count').text()).toBe('+2 −1')
    expect(apiGet).toHaveBeenCalledWith('/api/memory/unsure?workspace=personal')
    expect(apiGet).toHaveBeenCalledWith('/api/memory/proposals?workspace=personal')
    await selector.trigger('click')
    expect(wrapper.findAll('.rq-row[aria-expanded="true"]')).toHaveLength(0)
    wrapper.unmount()
  })

  it('moves keyboard focus to the expanded proposal after skipping the last finding', async () => {
    const base = apiGet.getMockImplementation()!
    apiGet.mockImplementation((url: string) => {
      if (url.startsWith('/api/memory/unsure')) return Promise.resolve(unsureFixtureList('personal', unsureFixtureList('personal').items.slice(0, 1)))
      if (url.startsWith('/api/memory/proposals')) return Promise.resolve(skillFixtureList('personal'))
      return base(url)
    })
    const { wrapper } = await mountSection('queue')
    const finding = wrapper.get<HTMLButtonElement>('[data-unsure-row]')
    finding.element.focus()
    await finding.trigger('keydown', { key: 's' })
    await flushPromises()
    expect(document.activeElement).toBe(wrapper.get('[data-skills-row][aria-expanded="true"]').element)
    wrapper.unmount()
  })

  it('never shows an empty queue during a delayed or incomplete proposal read', async () => {
    const base = apiGet.getMockImplementation()!
    let resolve!: (value: unknown) => void
    const pending = new Promise(done => { resolve = done })
    apiGet.mockImplementation((url: string) => url.startsWith('/api/memory/proposals') ? pending : base(url))
    const { wrapper } = await mountSection('queue')
    expect(wrapper.find('.rq-skeleton').exists()).toBe(true)
    expect(wrapper.text()).not.toContain('Nothing else is waiting.')
    resolve({ ...skillFixtureList('personal', []), truncated: true })
    await flushPromises()
    expect(wrapper.get('[data-queue-count]').text()).toBe('—')
    expect(wrapper.text()).not.toContain('Nothing else is waiting.')
    wrapper.unmount()
  })

  it('has no tab row and no mode switch; the header names the section', async () => {
    const { wrapper } = await mountSection('unsure')
    expect(wrapper.findAll('[role="tablist"]')).toHaveLength(0)
    const header = wrapper.get('.pane-header')
    expect(header.find('.memory-mode-actions').exists()).toBe(false)
    expect(header.text()).toContain('Memory · Queue')
    wrapper.unmount()
  })

  it('shows the Unsure list on /memory/unsure, read through /api/memory/unsure', async () => {
    const base = apiGet.getMockImplementation()!
    apiGet.mockImplementation((url: string) => {
      if (url.startsWith('/api/memory/unsure')) {
        return Promise.resolve({
          workspace: 'personal', path: 'memory-vault/personal/Workspace/Unsure.md', found: true,
          counts: { waiting: 1, ticked: 1 },
          items: [
            { id: 'a'.repeat(16), checked: false, kind: '', qualifier: '', title: 'Do you prefer tea?', text: 'Do you prefer tea?', reason: 'one mention', source: 'chat-1', date: '2026-11-01', raw: '- [ ] Do you prefer tea? — unsure because one mention; source: chat-1; 2026-11-01', malformed: false },
            { id: 'b'.repeat(16), checked: true, kind: '', qualifier: '', title: 'Ada is a client.', text: 'Ada is a client.', reason: 'two notes disagree', source: 'chat-2', date: '2026-11-02', raw: '- [x] Ada is a client. — unsure because two notes disagree; source: chat-2; 2026-11-02', malformed: false },
          ],
        })
      }
      return base(url)
    })
    const { wrapper, mm } = await mountSection('unsure')
    expect(mm.section).toBe('queue')
    expect(apiGet).toHaveBeenCalledWith('/api/memory/unsure?workspace=personal')
    const panel = wrapper.get('.mu')
    expect(panel.findAll('.rq-row-title').map(t => t.text())).toEqual(['Do you prefer tea?'])
    await panel.get('.mu-group-title').trigger('click')
    expect(panel.findAll('.rq-row-title').map(t => t.text())).toEqual(['Do you prefer tea?', 'Ada is a client.'])
    expect(panel.text()).toContain('Previously checked')
    expect(wrapper.get('.mq-budget summary').text()).toBe('Always loaded')
    expect(wrapper.find('.mm-review-rail').exists()).toBe(false)
    wrapper.unmount()
  })

  it('says so when the workspace has no Unsure list yet', async () => {
    const base = apiGet.getMockImplementation()!
    apiGet.mockImplementation((url: string) => (url.startsWith('/api/memory/unsure')
      ? Promise.resolve({ workspace: 'personal', path: 'memory-vault/personal/Workspace/Unsure.md', found: false, items: [], counts: { waiting: 0, ticked: 0 } })
      : base(url)))
    const { wrapper } = await mountSection('unsure')
    expect(wrapper.get('.rq-list-empty').text()).toBe('Nothing else is waiting.')
    expect(wrapper.find('.rq-row').exists()).toBe(false)
    wrapper.unmount()
  })

  it('opens the only proposal on the default Queue when Unsure is empty', async () => {
    const base = apiGet.getMockImplementation()!
    apiGet.mockImplementation((url: string) => (url.startsWith('/api/memory/proposals')
      ? Promise.resolve({
        workspace: 'personal', found: true, counts: { waiting: 1 }, skipped: 0, truncated: false,
        items: [{
          path: 'Workspace/Proposals/ask-dates.md', open_path: 'memory-vault/personal/Workspace/Proposals/ask-dates.md',
          withheld: false, type: 'skill-edit', target: 'weekly-summary', title: 'Ask for the dates first', summary: '',
          rationale: '', proposed_change: 'Ask first.', evidence: [], created: '2026-11-26', status: 'draft', body: '', problems: [],
        }],
      })
      : base(url)))
    const { wrapper, mm } = await mountSection('queue')
    expect(wrapper.get('[data-queue-count]').text()).toBe('1')
    expect(wrapper.get('[data-skills-row]').attributes('aria-expanded')).toBe('true')
    expect(wrapper.text()).not.toContain('Nothing else is waiting.')
    expect(mm.section).toBe('queue')
    expect(wrapper.get('.pane-header').text()).toContain('Memory · Queue')
    expect(apiGet).toHaveBeenCalledWith('/api/memory/proposals?workspace=personal')
    expect(wrapper.get('.msk').findAll('.rq-row-title').map(t => t.text())).toEqual(['Ask for the dates first'])
    expect(wrapper.find('.mm-review-rail').exists()).toBe(false)
    wrapper.unmount()
  })

  it('shows the category list on /memory/categories', async () => {
    const { wrapper, mm } = await mountSection('categories')
    expect(mm.section).toBe('categories')
    expect(wrapper.get('.pane-header').text()).toContain('Memory · Categories')
    // The panel, for the active workspace: one row per effective entry.
    expect(wrapper.findAll('.cat-row')).toHaveLength(1)
    expect(wrapper.text()).toContain('Customer')
    // Configuration, not a queue: the always-loaded budget rail is not beside
    // it, and neither is the map's canvas.
    expect(wrapper.find('.mm-review-rail').exists()).toBe(false)
    expect(wrapper.find('.mm-body').exists()).toBe(false)
    wrapper.unmount()
  })

  it('follows the route when the sidebar moves to another section', async () => {
    const { wrapper, mm } = await mountSection('unsure')
    await wrapper.router.push('/memory/map')
    await flushPromises()
    expect(mm.section).toBe('map')
    expect(wrapper.find('.mm-toolbar').exists()).toBe(true)
    expect(wrapper.find('.mm-review-wrap').exists()).toBe(false)
    wrapper.unmount()
  })

  it('sends bare /memory to the section last visited', async () => {
    const mm = useMemoryMapStore()
    mm.setSection('categories')
    const wrapper = await mountView('/memory')
    await flushPromises()
    expect(wrapper.router.currentRoute.value.path).toBe('/memory/categories')
    wrapper.unmount()
  })

  it('names the workspace only in the sidebar scope, not in the Unsure body', async () => {
    const { wrapper } = await mountSection('unsure')
    const body = wrapper.get('.mm-review-wrap .page-main').text()
    expect(body.toLowerCase()).not.toContain('personal')
    wrapper.unmount()
  })

  it('loads the Always loaded budget only when expanded below Queue', async () => {
    const guide = '# Guide\n\n<!-- ciao:memory:start -->\nPrefers short briefs\n<!-- ciao:memory:end -->\n'
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input), 'http://localhost').searchParams.get('path')
      return path === 'personal/AGENTS.md'
        ? { ok: true, status: 200, text: async () => guide } as unknown as Response
        : { ok: false, status: 404, text: async () => '' } as unknown as Response
    }))
    // The count uses the viewer's locale (`toLocaleString()`), so pin one here:
    // otherwise the machine's decides, and en-CH renders 3000 as `3'000`.
    const toLocaleString = Number.prototype.toLocaleString
    vi.spyOn(Number.prototype, 'toLocaleString').mockImplementation(
      function (this: number, locales?: Intl.LocalesArgument, options?: Intl.NumberFormatOptions) {
        return toLocaleString.call(this, locales ?? 'en-US', options)
      },
    )
    const { wrapper } = await mountSection('unsure')
    const rail = wrapper.get('.mq-budget')
    expect(rail.find('.guide-budget').exists()).toBe(false)
    await rail.trigger('toggle')
    await flushPromises()
    // The vault's numbers live on the map's toolbar now.
    expect(rail.find('.rail-kv').exists()).toBe(false)
    expect(rail.get('.guide-budget-path').text()).toBe('personal/AGENTS.md')
    const regions = rail.findAll('.guide-region')
    expect(regions[0]!.get('.guide-region-name').text()).toBe('Agent memory')
    // 20 chars of entry plus the trailing newline, against the 3000 default cap.
    expect(regions[0]!.get('.guide-region-count').text()).toBe('21 / 3,000')
    expect(regions[0]!.get('[role="meter"]').attributes('aria-valuenow')).toBe('21')
    wrapper.unmount()
  })
})

// ── A note whose age has passed its type's limit ────────────────────────────
//
// The map's `stale` flag is the age rule. There is no check state to clear it:
// the tile names the age and the rule, and nothing links to a queue.

describe('MemoryMapView stale notes', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    useMemoryMapStore().mapView = 'graph'
    apiGet.mockReset()
    apiGet.mockImplementation((url: string) => {
      if (url.includes('/api/vault/graph')) return Promise.resolve(staleNotePayload())
      return Promise.resolve({})
    })
    const store = useProjectStore()
    store.workspaces = [{ name: 'personal', vault_root: '/tmp/vault', default_provider: 'claude' }]
    store.activeWorkspace = 'personal'
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
    HTMLCanvasElement.prototype.getContext = vi.fn(() => null) as never
    vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1))
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
  })

  afterEach(async () => {
    document.body.innerHTML = ''
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  async function selectNote(id: string) {
    const wrapper = await mountView('/memory/map')
    await flushPromises()
    await nextTick()
    useMemoryMapStore().selectNode(id)
    await nextTick()
    await flushPromises()
    return wrapper
  }

  it('calls a note past its limit out, with the rule and no link', async () => {
    const wrapper = await selectNote('untouched')

    const callout = wrapper.get('.mm-tile .mm-tile-stale')
    expect(callout.text()).toContain('Due for review. Note age:')
    expect(callout.text()).toContain('waits 30 days between reviews')
    expect(callout.find('a').exists()).toBe(false)
    wrapper.unmount()
  })

  it('leaves a fresh note without a callout', async () => {
    const wrapper = await selectNote('fresh')

    expect(wrapper.find('.mm-tile-stale').exists()).toBe(false)
    wrapper.unmount()
  })

  it('counts the stale notes in the toolbar and offers them as a filter', async () => {
    const wrapper = await mountView('/memory/map')
    await flushPromises()
    await nextTick()

    const mm = useMemoryMapStore()
    expect(mm.staleNotes.map(n => n.title)).toEqual(['Old', 'Untouched'])
    const button = wrapper.get('button.mm-toolbar-stale')
    expect(button.text()).toContain('2')
    expect(button.attributes('aria-pressed')).toBe('false')
    // The accessible name starts with the visible words (label in name).
    expect(button.attributes('aria-label')).toBe('2 due for review: show only these notes')
    expect(button.attributes('title')).toContain('Recently reviewed notes are excluded')

    await button.trigger('click')
    expect(mm.staleFilter).toBe(true)
    expect(button.attributes('aria-pressed')).toBe('true')
    expect(button.attributes('aria-label')).toBe('2 due for review: show all notes')
    // Two notes of the vault's three are on screen: the notes figure follows
    // the filter, the unchecked figure keeps saying how many there are.
    expect(wrapper.get('.mm-toolbar-stats').text()).toContain('2 notes')
    expect(button.text()).toContain('2')
    expect(mm.visibleNodes.map(n => n.id).sort()).toEqual(['old', 'untouched'])

    await button.trigger('click')
    expect(mm.staleFilter).toBe(false)
    expect(mm.visibleNodes).toHaveLength(3)
    wrapper.unmount()
  })

  it('keeps the camera framing when the unchecked filter turns on and off', async () => {
    const wrapper = await mountView('/memory/map')
    await flushPromises()
    await nextTick()
    const fit = vi.mocked(fitCameraFor)
    const framed = () => fit.mock.calls.at(-1)![0].map(n => n.id).sort()
    expect(framed()).toEqual(['fresh', 'old', 'untouched'])

    fit.mockClear()
    await wrapper.get('button.mm-toolbar-stale').trigger('click')
    await flushPromises()
    expect(fit).not.toHaveBeenCalled()

    fit.mockClear()
    await wrapper.get('button.mm-toolbar-stale').trigger('click')
    await flushPromises()
    expect(fit).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('keeps the button while the filter is on and drops the filter with the last unchecked note', async () => {
    const wrapper = await mountView('/memory/map')
    await flushPromises()
    await nextTick()
    const mm = useMemoryMapStore()
    await wrapper.get('button.mm-toolbar-stale').trigger('click')
    expect(mm.staleFilter).toBe(true)

    // Every unchecked note is a plain note: leaving that category out leaves
    // no unchecked note, so nothing could turn the filter off by hand.
    mm.toggleCategory('note')
    await nextTick()
    expect(mm.staleNotes).toHaveLength(0)
    expect(mm.staleFilter).toBe(false)
    expect(wrapper.find('button.mm-toolbar-stale').exists()).toBe(false)
    wrapper.unmount()
  })
})
