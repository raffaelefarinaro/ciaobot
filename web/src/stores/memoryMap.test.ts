// @vitest-environment jsdom

import { beforeEach, describe, expect, test, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { api } from '../lib/api'

vi.mock('../lib/api', () => ({
  api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), del: vi.fn() },
}))
import { useMemoryMapStore, isMemorySection, memorySectionPath, MEMORY_SECTIONS, type MemoryGraphNode } from './memoryMap'

beforeEach(() => {
  setActivePinia(createPinia())
})

const flushMicrotasks = () => new Promise<void>(resolve => setTimeout(resolve, 0))

function node(id: string, degree: number, extra: Partial<MemoryGraphNode> = {}): MemoryGraphNode {
  return {
    id,
    title: id,
    type: 'note',
    tags: [],
    aliases: [],
    description: '',
    workspace: 'work',
    degree,
    mtime: 0,
    updated: '',
    stale: false,
    ageDays: null,
    x: 0,
    y: 0,
    vx: 0,
    vy: 0,
    ...extra,
  }
}

/** A path a — b — c — d, plus a disconnected orphan. */
function seedChain() {
  const mm = useMemoryMapStore()
  mm.nodes = [
    node('a', 1),
    node('b', 2),
    node('c', 2),
    node('d', 1),
    node('orphan', 0, { mtime: 999 }),
  ]
  mm.edges = [
    { source: 'a', target: 'b' },
    { source: 'b', target: 'c' },
    { source: 'c', target: 'd' },
  ]
  mm.resetCategories()
  return mm
}

describe('visibility', () => {
  test('opens on the map', () => {
    const mm = useMemoryMapStore()
    expect(mm.section).toBe('map')
    expect(mm.view).toBe('topics')
  })

  test('the whole vault is visible by default — there is no local scope', () => {
    const mm = seedChain()
    expect(mm.visibleNodes).toHaveLength(5)
  })

  test('selecting a node never hides the rest of the vault', () => {
    // Connectivity to the selection is shown by highlighting, not filtering:
    // the canvas dims everything that is not the selected note or its direct
    // neighbours, but the nodes stay in the layout.
    const mm = seedChain()
    mm.handleNodeClick('b')
    expect(mm.selectedId).toBe('b')
    expect(mm.visibleNodes).toHaveLength(5)
  })

  test('clicking a node selects it and asks the canvas to focus it', () => {
    const mm = seedChain()
    mm.handleNodeClick('c')
    expect(mm.selectedId).toBe('c')
    expect(mm.focusSignal.id).toBe('c')
    expect(mm.focusSignal.seq).toBe(1)
  })

  test('a canvas click pans without magnifying — the dot was already visible', () => {
    const mm = seedChain()
    mm.handleNodeClick('c')
    expect(mm.focusSignal.magnify).toBe(false)
  })

  test('focusing from a sidebar list magnifies, since the note is off-view', () => {
    const mm = seedChain()
    mm.requestFocus('d')
    expect(mm.focusSignal.id).toBe('d')
    expect(mm.focusSignal.magnify).toBe(true)
    expect(mm.selectedId).toBe('d')
  })

  test('a focus asked for before navigating here survives the trip', () => {
    const mm = useMemoryMapStore()
    // Set while the map is unmounted and its graph unloaded: `requestFocus`
    // would bump a signal nobody hears, and the graph load clears selectedId.
    mm.requestFocusOnOpen('memory-vault/People/D.md')
    mm.nodes = [node('memory-vault/People/D.md', 0)]

    expect(mm.consumePendingFocus()).toBe('memory-vault/People/D.md')
    // Drained: a second visit to /memory must not re-fly to an old note.
    expect(mm.consumePendingFocus()).toBeNull()
  })

  test('a workspace-relative path resolves to the node id the graph uses', () => {
    const mm = useMemoryMapStore()
    mm.nodes = [node('/root/memory-vault/People/D.md', 0)]

    mm.requestFocusOnOpen('personal/memory-vault/People/D.md')
    expect(mm.consumePendingFocus()).toBe('/root/memory-vault/People/D.md')

    mm.requestFocusOnOpen('People/Nobody.md')
    expect(mm.consumePendingFocus()).toBeNull()
  })

})

describe('sections', () => {
  test('Categories is a section, and it lives at its own address', () => {
    expect(MEMORY_SECTIONS).toContain('categories')
    expect(memorySectionPath('categories')).toBe('/memory/categories')
    expect(isMemorySection('categories')).toBe(true)
  })

  test('the sections are the map, categories, the Unsure list, Skills, Changes and Workspace care', () => {
    expect(MEMORY_SECTIONS).toEqual(['map', 'categories', 'queue', 'unsure', 'skills', 'activity', 'changes', 'care'])
    expect(memorySectionPath('activity')).toBe('/memory/activity')
    expect(memorySectionPath('skills')).toBe('/memory/skills')
    expect(memorySectionPath('changes')).toBe('/memory/changes')
    expect(memorySectionPath('care')).toBe('/memory/care')
    expect(memorySectionPath('unsure')).toBe('/memory/unsure')
    // The queues and ledgers that used to sit beside them are gone.
    for (const gone of ['review', 'retired', 'history', 'import']) expect(isMemorySection(gone)).toBe(false)
  })

  test('the retired Import section is not a section', () => {
    expect(isMemorySection('import')).toBe(false)
    expect(memorySectionPath('unsure')).toBe('/memory/unsure')
  })

  test('the map returns to whichever drawing was on screen', () => {
    const mm = useMemoryMapStore()
    mm.mapView = 'list'
    mm.setSection('map')
    expect(mm.view).toBe('list')
    mm.setSection('unsure')
    expect(mm.view).toBe('page')
    mm.setSection('map')
    expect(mm.view).toBe('list')
  })
})

describe('orphans', () => {
  test('hideOrphans drops unlinked notes from the graph', () => {
    const mm = seedChain()
    expect(mm.visibleNodes.map(n => n.id)).toContain('orphan')
    mm.toggleHideOrphans()
    expect(mm.visibleNodes.map(n => n.id)).not.toContain('orphan')
  })

  test('the unlinked list stays populated while they are hidden from the graph', () => {
    // The list is the actionable half of the feature: hiding them from the
    // layout must not also hide the work item.
    const mm = seedChain()
    mm.toggleHideOrphans()
    expect(mm.orphanNotes.map(n => n.id)).toEqual(['orphan'])
  })
})

describe('staleness', () => {
  test('staleNotes ranks the oldest unverified note first', () => {
    const mm = useMemoryMapStore()
    mm.nodes = [
      node('mid', 1, { stale: true, ageDays: 100 }),
      node('fresh', 0),
      node('old', 1, { stale: true, ageDays: 400 }),
    ]
    mm.edges = []
    mm.resetCategories()
    expect(mm.staleNotes.map(n => n.id)).toEqual(['old', 'mid'])
    expect(mm.staleNotes).not.toContain(mm.nodesById.get('fresh'))
  })

  test('the unchecked filter keeps only notes past their horizon, and toggles back', () => {
    const mm = useMemoryMapStore()
    mm.nodes = [
      node('mid', 1, { stale: true, ageDays: 100 }),
      node('fresh', 0),
      node('old', 1, { stale: true, ageDays: 400 }),
    ]
    mm.edges = []
    mm.resetCategories()
    // The figure the button shows is computed before this filter, so it keeps
    // saying how many notes there are while the filter is on.
    mm.toggleStaleFilter()
    expect(mm.staleFilter).toBe(true)
    expect(mm.visibleNodes.map(n => n.id).sort()).toEqual(['mid', 'old'])
    expect(mm.staleNotes).toHaveLength(2)
    mm.toggleStaleFilter()
    expect(mm.visibleNodes).toHaveLength(3)
  })

  test('the unchecked filter cannot outlive the notes it filters to', () => {
    const mm = useMemoryMapStore()
    mm.nodes = [
      node('old', 1, { stale: true, ageDays: 400, type: 'project' }),
      node('mid', 1, { stale: true, ageDays: 100, type: 'note' }),
      node('fresh', 0, { type: 'note' }),
    ]
    mm.edges = []
    mm.resetCategories()
    mm.toggleStaleFilter()
    expect(mm.staleFilter).toBe(true)

    // One unchecked note left in view: the filter stays on.
    mm.toggleCategory('project')
    expect(mm.staleNotes.map(n => n.id)).toEqual(['mid'])
    expect(mm.staleFilter).toBe(true)

    // None left: the filter is off, so the notes come back rather than an empty map.
    mm.toggleCategory('note')
    expect(mm.staleNotes).toHaveLength(0)
    expect(mm.staleFilter).toBe(false)
    mm.resetCategories()
    expect(mm.visibleNodes).toHaveLength(3)

    // Reset puts the filter away too, with unchecked notes still present.
    mm.toggleStaleFilter()
    expect(mm.staleFilter).toBe(true)
    mm.resetCategories()
    expect(mm.staleFilter).toBe(false)
    expect(mm.visibleNodes).toHaveLength(3)
  })

  test('ageLabelOf stays quiet about notes with no usable date', () => {
    const mm = useMemoryMapStore()
    expect(mm.ageLabelOf(node('a', 0, { ageDays: 400 }))).toBe('1.1y')
    expect(mm.ageLabelOf(node('b', 0, { ageDays: 45 }))).toBe('1mo')
    expect(mm.ageLabelOf(node('c', 0, { ageDays: 3 }))).toBe('3d')
    expect(mm.ageLabelOf(node('d', 0, { ageDays: null, mtime: 0 }))).toBe('')
  })
})


describe('graph snapshots', () => {
  /** One fetched note per id, with the shape the server actually sends. */
  function payload(ids: string[]) {
    return {
      nodes: ids.map(id => ({ id, title: id, type: 'note', tags: [], aliases: [], description: '', workspace: 'work', degree: 0, mtime: 1, updated: '2026-01-01' })),
      edges: [],
    }
  }

  beforeEach(() => {
    vi.mocked(api.get).mockReset()
  })

  test('a workspace switch reads the graph only while something retains it', async () => {
    vi.mocked(api.get).mockResolvedValue(payload(['a']))
    const { useProjectStore } = await import('./projects')
    const projects = useProjectStore()
    useMemoryMapStore()
    projects.activeWorkspace = 'work'
    await flushMicrotasks()
    expect(api.get).not.toHaveBeenCalled()

    const release = useMemoryMapStore().retainGraph()
    projects.activeWorkspace = 'other'
    await flushMicrotasks()
    expect(vi.mocked(api.get).mock.calls.map(c => c[0])).toEqual(['/api/vault/graph?workspace=other'])

    release()
    release()
    projects.activeWorkspace = 'work'
    await flushMicrotasks()
    expect(api.get).toHaveBeenCalledTimes(1)
  })

  test('a second visit to the same workspace paints from cache and revalidates once', async () => {
    vi.mocked(api.get).mockResolvedValue(payload(['a', 'b']))
    const mm = useMemoryMapStore()
    await mm.ensureGraph('work')
    expect(api.get).toHaveBeenCalledTimes(1)
    expect(mm.nodes).toHaveLength(2)

    // Pretend the canvas has laid this out, and that the user moved a node.
    mm.markGraphWarm()
    mm.nodes[0].x = 123
    await mm.ensureGraph('work')

    // Adopted without a skeleton, and the settled position survived the
    // background refresh because the content signature was unchanged.
    expect(mm.loading).toBe(false)
    expect(mm.graphIsWarm).toBe(true)
    expect(mm.nodes[0].x).toBe(123)
    expect(api.get).toHaveBeenCalledTimes(2)
  })

  test('the same notes start at the same positions on every load', async () => {
    vi.mocked(api.get).mockResolvedValue(payload(['a', 'b']))
    const first = useMemoryMapStore()
    await first.loadGraph('work')
    const before = first.nodes.map(n => [n.x, n.y])
    setActivePinia(createPinia())
    const second = useMemoryMapStore()
    await second.loadGraph('work')
    expect(second.nodes.map(n => [n.x, n.y])).toEqual(before)
    expect(before[0]).not.toEqual(before[1])
  })

  test('refreshes community inputs when links change but degrees stay the same', async () => {
    const nodes = ['a', 'b', 'c', 'd'].map(id => node(id, 1))
    const mm = useMemoryMapStore()
    const edges = [{ source: 'a', target: 'c' }, { source: 'b', target: 'd' }]
    vi.mocked(api.get)
      .mockResolvedValueOnce({ nodes, edges: [{ source: 'a', target: 'b' }, { source: 'c', target: 'd' }] })
      .mockResolvedValueOnce({ nodes, edges })
    await mm.ensureGraph('work')
    await mm.loadGraph('work', { background: true })
    expect(mm.edges).toEqual(edges)
  })

  test('a changed vault replaces the graph but keeps the positions it can', async () => {
    vi.mocked(api.get).mockResolvedValue(payload(['a', 'b']))
    const mm = useMemoryMapStore()
    await mm.ensureGraph('work')
    mm.markGraphWarm()
    mm.nodes[0].x = 77

    vi.mocked(api.get).mockResolvedValue(payload(['a', 'b', 'c']))
    await mm.loadGraph('work')
    expect(mm.nodes.map(n => n.id)).toEqual(['a', 'b', 'c'])
    expect(mm.nodes[0].x).toBe(77)
  })

  test('a background refresh shows new categories and preserves explicit filters', async () => {
    const mm = useMemoryMapStore()
    const notes = [node('a', 0), node('b', 0, { type: 'resource' })]
    vi.mocked(api.get).mockResolvedValueOnce({ nodes: notes, edges: [] })
    await mm.loadGraph('work')
    mm.toggleCategory('resource')
    vi.mocked(api.get).mockResolvedValueOnce({
      nodes: [...notes, node('c', 0, { type: 'project' })], edges: [],
    })
    await mm.loadGraph('work', { background: true })
    expect(mm.visibleNodes.map(n => n.id)).toEqual(['a', 'c'])
  })

  test('returning to the displayed snapshot cancels a pending workspace spinner', async () => {
    const mm = useMemoryMapStore()
    vi.mocked(api.get).mockResolvedValue(payload(['a']))
    await mm.ensureGraph('work')
    let finish!: (value: unknown) => void
    vi.mocked(api.get).mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const abandoned = mm.ensureGraph('other')
    expect(mm.loading).toBe(true)
    await mm.ensureGraph('work')
    expect(mm.loading).toBe(false)
    finish(payload(['b']))
    await abandoned
    expect(mm.loadedWorkspace).toBe('work')
    expect(mm.nodes[0].id).toBe('a')
  })

  test('refreshes search fields and keeps the review filter when eligible notes remain', async () => {
    const mm = useMemoryMapStore()
    const entry = node('a', 1, { stale: true })
    vi.mocked(api.get).mockResolvedValueOnce({ nodes: [entry], edges: [] })
      .mockResolvedValueOnce({ nodes: [{ ...entry, aliases: ['renamed'], description: 'new context' }], edges: [] })
    await mm.ensureGraph('work')
    mm.staleFilter = true
    await mm.loadGraph('work', { background: true })
    expect(mm.staleFilter).toBe(true)
    expect(mm.nodes[0]).toMatchObject({ aliases: ['renamed'], description: 'new context' })
  })

  test('a failed background refresh leaves the visible graph and flags a retry', async () => {
    vi.mocked(api.get).mockResolvedValue(payload(['a']))
    const mm = useMemoryMapStore()
    await mm.ensureGraph('work')

    vi.mocked(api.get).mockRejectedValue(new Error('offline'))
    await mm.loadGraph('work', { background: true })
    expect(mm.refreshFailed).toBe(true)
    expect(mm.loadError).toBe('')
    expect(mm.nodes).toHaveLength(1)
  })

  test('a failed first load does surface the error', async () => {
    vi.mocked(api.get).mockRejectedValue(new Error('offline'))
    const mm = useMemoryMapStore()
    await mm.ensureGraph('work')
    expect(mm.loadError).toBe('offline')
  })

  test('a superseded load cannot repaint the workspace the user has left', async () => {
    // The graph fetch races the workspace switcher. The abandoned response
    // used to publish anyway — `nodes`/`loadedWorkspace` were overwritten with
    // the vault the user had just navigated away from, and the map showed the
    // wrong workspace until something else forced a reload.
    let releasePersonal!: (value: unknown) => void
    const personal = new Promise(r => { releasePersonal = r })
    vi.mocked(api.get).mockImplementation(((url: string) =>
      url.includes('personal') ? personal : Promise.resolve(payload(['w1']))) as never)

    const mm = useMemoryMapStore()
    const abandoned = mm.ensureGraph('personal')
    await mm.ensureGraph('work')
    expect(mm.nodes.map(n => n.id)).toEqual(['w1'])

    releasePersonal(payload(['p1', 'p2']))
    await abandoned

    expect(mm.nodes.map(n => n.id)).toEqual(['w1'])
    expect(mm.loading).toBe(false)
  })

  test('a delete survives the next visit, cache included', async () => {
    vi.mocked(api.get).mockResolvedValue(payload(['a', 'b']))
    const mm = useMemoryMapStore()
    await mm.ensureGraph('work')
    vi.mocked(api.del).mockResolvedValue(undefined as never)
    await mm.deleteNote('a')
    expect(mm.nodes.map(n => n.id)).toEqual(['b'])

    // The snapshot the next visit adopts is the post-delete one, so the note
    // does not flash back on screen before the refresh lands.
    vi.mocked(api.get).mockResolvedValue(payload(['b']))
    await mm.ensureGraph('work')
    expect(mm.nodes.map(n => n.id)).toEqual(['b'])
  })
})
