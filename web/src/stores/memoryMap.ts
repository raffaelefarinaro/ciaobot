import { defineStore } from 'pinia'
import { computed, reactive, ref, watch } from 'vue'
import { api } from '../lib/api'
import { formatAgeDays } from '../lib/relativeTime'
import { useProjectStore } from './projects'

/** Starting position for a new node, derived from its id so the same notes
 * settle into the same layout on every load. */
export function seededOffset(id: string, axis: string): number {
  let h = 2166136261
  for (const ch of `${axis}:${id}`) h = Math.imul(h ^ ch.charCodeAt(0), 16777619)
  return (((h >>> 0) / 4294967296) - 0.5) * 800
}

export interface MemoryGraphNode {
  id: string
  title: string
  type: string
  tags: string[]
  aliases: string[]
  description: string
  workspace: string
  degree: number
  /** Epoch seconds from the server, ordering the recently-written entry points. */
  mtime: number
  /** Frontmatter `updated:` (YYYY-MM-DD) — when the facts were last verified. */
  updated: string
  /**
   * True when the note's age passes its type's staleness horizon, computed
   * server-side by the same detector the audit and daily curation consume.
   * Event types (logs, journals) never go stale and are never flagged.
   */
  stale: boolean
  /** Days since last verification; null when the note carries no usable date. */
  ageDays: number | null
  /** The note type's staleness horizon in days, from the server's table;
   * null when the note has no usable date or the server is older. */
  thresholdDays?: number | null
  /**
   * What the entry-level detector found inside this note's own list items, or
   * null for a node whose body could not be read (and for a note the review
   * queue would never show, which the map has always left unflagged).
   *
   * This is why the map cannot stop at `stale`: a note is not the unit a person
   * keeps current. Re-stamping a person note last week clears `stale` while the
   * employer's name in it was last checked in 2019, and a map that could only
   * answer the file-level question would show that note as clean.
   *
   * It never *raises* `stale` — the flag is the whole-note verdict, and the
   * care run's `stale_entry` worklist is where an overdue bullet becomes a plan.
   * It reports beside it, so a mixed note is visibly mixed.
   */
  entryCoverage?: MemoryGraphEntryCoverage | null
  // simulation state, owned by the canvas but persisted here so the graph
  // does not re-scatter every time the sidebar touches the store.
  x: number
  y: number
  vx: number
  vy: number
}

/** One note's per-entry freshness and coverage, as the map reports it. */
export interface MemoryGraphEntryCoverage {
  /** List items the parse found in the note. */
  entries: number
  /** How many of them were judged (the rest are exempt event records). */
  checked: number
  /** Entries deliberately not judged: event records and event sections. */
  exempt: number
  /** Judged entries nobody ever stamped: no `[verified:]`, or an unusable one. */
  unverified: number
  /** Runs of note text that are not entries at all — prose, a table, a quote. */
  uncovered: number
  /**
   * Whether this note's *type* never ages out — a `log`, a `journal`, a
   * `Workspace/` queue.
   *
   * Carried so a client can say so, because `uncovered` on a journal is a
   * different statement from `uncovered` on a person note: the first is a record
   * of what happened and is not meant to be verified at all, the second is a
   * fact nobody has read. Without it the only way to tell them apart is to keep
   * a second copy of the exempt set in the browser, which is the one thing the
   * server-side `never_queued`/`is_stale_exempt_type` pair exists to avoid.
   *
   * Optional because a server older than this client does not send it, and
   * absent means "not exempt" — which is what such a server means, since every
   * note it reports has a horizon.
   */
  note_exempt?: boolean
  /** Judged entries whose own date is past the horizon. */
  stale: number
  /** Share of the note read as entries, 0–1. */
  coverage_ratio: number
  /**
   * Every in-scope assertion is covered AND current.
   *
   * Deliberately stricter than "no stale entry": one fresh bullet must not put a
   * clean badge on a note whose second bullet is two years old, or on a note
   * whose facts live in a paragraph nothing here read.
   */
  fully_verified: boolean
  /** The first few overdue entries, so a mixed note says which. */
  stale_entries: MemoryGraphEntryFinding[]
  /** How many further overdue entries the list left out. */
  more_stale_entries: number
}

/** One overdue entry, named in a map node. */
export interface MemoryGraphEntryFinding {
  /** Revision-bound token, present only when the server can stamp this fact. */
  fact_id?: string
  identity: string
  excerpt: string
  /** `aged` | `no-stamp` | `unusable-stamp`. */
  reason: string
  detail: string
  age_days: number | null
  /** `YYYY-MM-DD`, or '' when there is no date at all. */
  last_verified: string
  /** True when this is the entry's own date, false when it inherited the note's. */
  own_date: boolean
}

export interface MemoryGraphEdge { source: string; target: string }

export const MEMORY_TYPE_META: Record<string, { label: string; color: string }> = {
  'person-self': { label: 'You', color: '#eab676' },
  'person-family': { label: 'Family & partner', color: '#f2789f' },
  'person-friend': { label: 'Friends', color: '#f2a65a' },
  'person-colleague': { label: 'Colleagues', color: '#7dc4e4' },
  'person-external': { label: 'External contacts', color: '#9aa5b1' },
  'person-person': { label: 'Other people', color: '#b48ead' },
  project: { label: 'Projects', color: '#7aa2f7' },
  'project-log': { label: 'Project logs', color: '#5f7fd6' },
  resource: { label: 'Resources', color: '#38bdae' },
  reference: { label: 'References', color: '#e0af68' },
  note: { label: 'Notes', color: '#9099b2' },
  log: { label: 'Logs', color: '#6b7280' },
  idea: { label: 'Ideas', color: '#f7768e' },
  place: { label: 'Places', color: '#73daca' },
  plan: { label: 'Plans', color: '#7c82e0' },
  analysis: { label: 'Analysis', color: '#61dafb' },
  document: { label: 'Documents', color: '#c99b6a' },
  hub: { label: 'Workspace hubs', color: '#ffffff' },
  'skill-proposal': { label: 'Skill proposals', color: '#576079' },
}

function personSubtype(tags: string[]): string {
  const t = new Set(tags)
  if (t.has('self')) return 'self'
  if (t.has('family')) return 'family'
  if (t.has('friend')) return 'friend'
  if (t.has('customer') || t.has('external')) return 'external'
  if (t.has('scandit') || t.has('colleague')) return 'colleague'
  return 'person'
}
export function catKeyFor(n: { type: string; tags: string[] }): string {
  if (n.type === 'person') return 'person-' + personSubtype(n.tags)
  return n.type || 'note'
}
export function categoryColorFor(key: string): string {
  return MEMORY_TYPE_META[key]?.color || '#8892a6'
}
export function categoryLabelFor(n: { type: string; tags: string[] }): string {
  return MEMORY_TYPE_META[catKeyFor(n)]?.label || (n.type || 'note')
}

function matchesSearch(n: MemoryGraphNode, term: string): boolean {
  const t = term.toLowerCase()
  return (
    n.title.toLowerCase().includes(t) ||
    n.aliases.some(a => a.toLowerCase().includes(t)) ||
    n.tags.some(tag => tag.toLowerCase().includes(t))
  )
}

/**
 * Vault graph data and filter state for the Memory Map (`/memory`).
 *
 * Shared between `MemoryMapView` (the canvas/list surface) and
 * `ProjectSidebar` (the section list, search and categories
 * controls that live in the sidebar for memory mode) — the same split used
 * for schedules/loops via `useTaskStore`. The active workspace is not owned
 * here: it follows `useProjectStore().activeWorkspace`, the one switcher
 * shared with every other view, so the graph reloads on any workspace
 * change (sidebar toggle, number-key shortcut, etc.) regardless of which
 * component triggered it.
 */
/** The memory page's sections, in sidebar order. */
export const MEMORY_SECTIONS = ['map', 'categories', 'queue', 'unsure', 'skills', 'changes', 'care'] as const
export type MemorySection = typeof MEMORY_SECTIONS[number]
export function isMemorySection(value: unknown): value is MemorySection {
  return typeof value === 'string' && (MEMORY_SECTIONS as readonly string[]).includes(value)
}
/** Where a section lives. */
export function memorySectionPath(section: MemorySection): string {
  return `/memory/${section}`
}
export const useMemoryMapStore = defineStore('memoryMap', () => {
  const nodes = ref<MemoryGraphNode[]>([])
  const sharedMapNodes = ref<MemoryGraphNode[]>([])
  const sharedCitationDegrees = ref(new Map<string, number>())
  const edges = ref<MemoryGraphEdge[]>([])
  const loading = ref(false)
  const loadError = ref('')
  const search = ref('')
  const activeCats = reactive(new Set<string>())
  const selectedId = ref<string | null>(null)
  /**
   * Orphans are 21% of a real vault and have no edges, so in the layout they
   * only feel centering and repulsion — they push the connected structure
   * apart while carrying no relational information themselves. Hiding them is
   * the single biggest legibility win available from a toggle, but showing
   * *only* them is the to-do view for linking or deleting.
   */
  const orphanFilter = ref<'all' | 'hide' | 'only'>('all')
  // Backward-compat: existing UI/tests address `hideOrphans` as a boolean.
  const hideOrphans = computed({
    get: () => orphanFilter.value === 'hide',
    set: (v: boolean) => { orphanFilter.value = v ? 'hide' : 'all' },
  })
  /**
   * The toolbar's "unchecked" figure is the door to the notes behind it: on,
   * the drawing and the list keep only notes past their type's review
   * horizon. Off by default, and the count itself is computed before this
   * filter so the button keeps saying how many there are while it is on.
   */
  const staleFilter = ref(false)
  /**
   * Which surface the memory page shows. The switcher itself lives in the
   * sidebar next to the workspace toggle, so this state is shared between
   * `ProjectSidebar` (the buttons) and `MemoryMapView` (the surfaces).
   */
  const view = ref<'graph' | 'list' | 'page'>('graph')
  /**
   * Which rendering the map surface uses. Graph and list are two drawings of
   * one thing — the same notes, the same workspace, the same filters — so the
   * sidebar offers `Memory | Review` and this choice lives in the map's own
   * toolbar beside the other view controls. Kept separate from `view` so
   * leaving Review returns to the drawing that was on screen before it.
   */
  const mapView = ref<'graph' | 'list'>('graph')
  /**
   * Which of the memory page's sections is on screen. The sidebar lists
   * them the way it lists Settings' tabs, and each one is a route
   * (`/memory/<section>`), so back/forward and deep links land on the same
   * place. `view` stays as the map's own state; `setSection` keeps it in step.
   */
  const section = ref<MemorySection>('map')
  function setSection(next: MemorySection) {
    section.value = next
    view.value = next === 'map' ? mapView.value : 'page'
  }
  // Bumped whenever something outside the canvas (the sidebar's "most
  // connected" list, a neighbor link) asks the canvas to pan/zoom onto a
  // node. The canvas owns camera state and only needs to watch this signal.
  //
  // `magnify` separates the two reasons to focus. A name in a sidebar list is
  // a note the user cannot see on the canvas, so the camera zooms in far
  // enough for its title to be painted; a click on a dot is a note they are
  // already looking at, and zooming there would throw away the overview on
  // every click.
  const focusSignal = reactive<{ id: string | null; seq: number; magnify: boolean }>(
    { id: null, seq: 0, magnify: true },
  )

  const nodesById = computed(() => {
    const map = new Map<string, MemoryGraphNode>()
    nodes.value.forEach(n => map.set(n.id, n))
    return map
  })
  const adjacency = computed(() => {
    const map = new Map<string, string[]>()
    nodes.value.forEach(n => map.set(n.id, []))
    edges.value.forEach(e => {
      map.get(e.source)?.push(e.target)
      map.get(e.target)?.push(e.source)
    })
    return map
  })

  const categoryList = computed(() => {
    const counts = new Map<string, number>()
    for (const n of [...nodes.value, ...sharedMapNodes.value]) {
      const key = catKeyFor(n)
      counts.set(key, (counts.get(key) || 0) + 1)
    }
    return [...counts.entries()]
      .map(([key, count]) => ({ key, count, label: MEMORY_TYPE_META[key]?.label || key, color: categoryColorFor(key) }))
      .sort((a, b) => b.count - a.count)
  })

  function passesFilters(n: MemoryGraphNode): boolean {
    if (!activeCats.has(catKeyFor(n))) return false
    if (search.value.trim() && !matchesSearch(n, search.value)) return false
    const linked = mapDegreeOf(n) > 0
    if (orphanFilter.value === 'hide' && !linked) return false
    if (orphanFilter.value === 'only' && linked) return false
    if (staleFilter.value && !n.stale) return false
    return true
  }

  const visibleNodes = computed(() => nodes.value.filter(passesFilters))
  const visibleSharedNodes = computed(() => sharedMapNodes.value.filter(passesFilters))
  function mapDegreeOf(n: MemoryGraphNode) {
    return n.degree + (sharedCitationDegrees.value.get(n.id) ?? 0)
  }
  function setSharedMapNodes(incoming: MemoryGraphNode[], citations: MemoryGraphEdge[] = []) {
    const known = new Set(categoryList.value.map(c => c.key))
    const degrees = new Map<string, number>()
    for (const { source, target } of citations) {
      degrees.set(source, (degrees.get(source) ?? 0) + 1)
      degrees.set(target, (degrees.get(target) ?? 0) + 1)
    }
    sharedCitationDegrees.value = degrees
    sharedMapNodes.value = incoming
    for (const category of categoryList.value) {
      if (!known.has(category.key)) activeCats.add(category.key)
    }
  }
  const visibleIds = computed(() => new Set(visibleNodes.value.map(n => n.id)))
  const visibleEdgeCount = computed(
    () => edges.value.filter(e => visibleIds.value.has(e.source) && visibleIds.value.has(e.target)).length,
  )
  const mapUnlinkedCount = computed(() =>
    [...nodes.value, ...sharedMapNodes.value].filter(n => mapDegreeOf(n) === 0).length,
  )
  const mostConnected = computed(() =>
    [...visibleNodes.value].sort((a, b) => b.degree - a.degree).slice(0, 6).filter(n => n.degree > 0),
  )
  /**
   * Notes nothing links to. Listed rather than merely counted, because in a
   * vault this is a to-do list: each one is either worth linking up or worth
   * deleting, and neither is actionable from a number alone.
   */
  const orphanNotes = computed(() =>
    nodes.value
      .filter(n => mapDegreeOf(n) === 0 && activeCats.has(catKeyFor(n)))
      .sort((a, b) => b.mtime - a.mtime),
  )
  /**
   * Notes whose facts have gone unverified past the review horizon. Same
   * to-do-list shape as orphans: each one is worth re-checking, correcting,
   * or deleting — and the daily curation routine works from the same list,
   * so what shows here is exactly what that run will touch.
   */
  const staleNotes = computed(() =>
    nodes.value
      .filter(n => n.stale && activeCats.has(catKeyFor(n)))
      .sort((a, b) => (b.ageDays ?? 0) - (a.ageDays ?? 0)),
  )
  // The button that turns the filter off only exists while some note is
  // unchecked; with none left (categories removed, another workspace loaded)
  // an on filter would hide every note with nothing on screen to clear it.
  watch(() => staleNotes.value.length, (n) => { if (n === 0) staleFilter.value = false }, { flush: 'sync' })
  /**
   * Notes holding at least one *fact* nobody has re-checked, which is not the
   * same list and is the reason this view cannot stop at `staleNotes`.
   *
   * A person note re-stamped last week is absent from `staleNotes` and belongs
   * here with a fact from 2019 in it. Listed rather than counted for the same
   * reason orphans are: each one is a bullet somebody has to go and decide
   * about, and the care run's `stale_entry` worklist is built from exactly these
   * entries.
   */
  const entryStaleNotes = computed(() =>
    nodes.value
      .filter(
        n => (n.entryCoverage?.stale_entries.length ?? 0) > 0 && activeCats.has(catKeyFor(n)),
      )
      .sort((a, b) => (b.entryCoverage?.stale ?? 0) - (a.entryCoverage?.stale ?? 0)),
  )
  /** Entry points for the local view, most recently written first. */
  const recentNotes = computed(() => [...nodes.value].sort((a, b) => b.mtime - a.mtime).slice(0, 6))
  const selectedNode = computed(() => (selectedId.value ? nodesById.value.get(selectedId.value) || null : null))

  /**
   * Compact age for list rows and the detail panel: "5mo" style, or an empty
   * string when the note carries no usable date at all.
   */
  function ageLabelOf(n: MemoryGraphNode): string {
    if (n.ageDays === null && !n.updated && !n.mtime) return ''
    const days = n.ageDays ?? Math.floor((Date.now() / 1000 - n.mtime) / 86400)
    return formatAgeDays(days)
  }

  function neighborsOf(id: string): MemoryGraphNode[] {
    return (adjacency.value.get(id) || []).map(nid => nodesById.value.get(nid)).filter(Boolean) as MemoryGraphNode[]
  }

  /**
   * One snapshot per workspace, kept for the life of the session.
   *
   * The map used to be rebuilt from scratch on every visit: a full re-fetch
   * (the server reads and parses every note in every vault), a full skeleton,
   * and a full force-layout warmup — for a graph that had not changed since
   * the user left the page thirty seconds earlier. Snapshots hold the same
   * node objects the canvas mutates, so a workspace you have already looked
   * at comes back instantly, with its settled layout intact.
   */
  interface GraphSnapshot {
    nodes: MemoryGraphNode[]
    edges: MemoryGraphEdge[]
    signature: string
    /** The canvas has already run a layout warmup on these positions. */
    warm: boolean
  }
  const graphCache = new Map<string, GraphSnapshot>()
  const loadedWorkspace = ref('')
  /**
   * Ticket for the newest in-flight graph request; older responses are dropped.
   *
   * Every load races the workspace switcher (and the background revalidation
   * ensureGraph fires). A slow /api/vault/graph for the workspace the user has
   * just left used to publish anyway, overwriting `nodes`/`loadedWorkspace`
   * with the abandoned scope's graph — the map then showed the wrong vault
   * until something else forced a reload.
   */
  let graphRequestSeq = 0
  /** Whether the current positions are settled, i.e. the canvas can skip the
   * warmup and go straight to the short settle. */
  const graphIsWarm = ref(false)
  function markGraphWarm() {
    graphIsWarm.value = true
    const snap = graphCache.get(loadedWorkspace.value)
    if (snap) snap.warm = true
  }

  /** Cheap identity of a graph's content, to tell a no-op refresh from a real
   * change without diffing every field.
   *
   * Entry coverage is in the signature because a refresh that only changes it
   * *is* a real change: a bullet was checked, or an un-stamped one was added,
   * and the detail panel has to show it. Leaving it out is how "the same graph"
   * would swallow a verification that just landed and leave the map calling a
   * note current while the note holds a fact it does not. */
  function signatureOf(ns: { id: string; updated: string; degree: number; stale: boolean; entryCoverage?: MemoryGraphEntryCoverage | null }[], es: MemoryGraphEdge[]): string {
    const nodePart = ns.map(n => {
      const cov = n.entryCoverage
      const covPart = cov
        ? `${cov.stale}/${cov.unverified}/${cov.uncovered}/${cov.fully_verified ? 1 : 0}/${cov.stale_entries.map(e => e.fact_id || e.identity).join(',')}`
        : '-'
      return `${n.id}|${n.updated}|${n.degree}|${n.stale ? 1 : 0}|${covPart}`
    }).join('\n')
    return `${ns.length}:${es.length}\n${nodePart}`
  }

  function adopt(workspace: string, snap: GraphSnapshot) {
    nodes.value = snap.nodes
    edges.value = snap.edges
    loadedWorkspace.value = workspace
    graphIsWarm.value = snap.warm
    loading.value = false
    loadError.value = ''
  }

  /**
   * Show the graph for `workspace`, fetching only when we have nothing to
   * show. A workspace already in the cache is adopted immediately and then
   * revalidated in the background, so the common case (leaving the page and
   * coming back) costs no skeleton and no re-layout.
   */
  async function ensureGraph(workspace: string) {
    const cached = graphCache.get(workspace)
    if (cached && cached.nodes.length) {
      if (loadedWorkspace.value !== workspace) adopt(workspace, cached)
      void loadGraph(workspace, { background: true })
      return
    }
    await loadGraph(workspace)
  }

  async function loadGraph(workspace: string, opts?: { background?: boolean }) {
    const background = opts?.background === true
    const seq = ++graphRequestSeq
    if (!background) loading.value = true
    loadError.value = ''
    try {
      const data = await api.get<{ nodes: any[]; edges: MemoryGraphEdge[] }>(
        `/api/vault/graph?workspace=${encodeURIComponent(workspace)}`,
      )
      // Superseded by a newer load (a workspace switch, or a later refresh):
      // this response describes a scope nobody is looking at, so it must not
      // touch the graph, the cache, or the spinner.
      if (seq !== graphRequestSeq) return
      const incoming: MemoryGraphNode[] = (data.nodes || []).map(n => ({
        ...n,
        tags: n.tags || [],
        aliases: n.aliases || [],
        description: n.description || '',
        mtime: typeof n.mtime === 'number' ? n.mtime : 0,
        updated: typeof n.updated === 'string' ? n.updated : '',
        stale: n.stale === true,
        ageDays: typeof n.age_days === 'number' ? n.age_days : null,
        thresholdDays: typeof n.threshold_days === 'number' ? n.threshold_days : null,
        // Absent means absent. A node whose body could
        // not be read carries no coverage, and a default object of zeroes would
        // render as "read nothing, found nothing wrong" — a claim about the note
        // rather than about this client's ability to see it.
        entryCoverage: (n.entry_coverage && typeof n.entry_coverage === 'object')
          ? { ...n.entry_coverage, stale_entries: n.entry_coverage.stale_entries || [] }
          : null,
        x: seededOffset(n.id, 'x'),
        y: seededOffset(n.id, 'y'),
        vx: 0,
        vy: 0,
      }))
      const incomingEdges = (data.edges || []).filter(e => e.source !== e.target)
      // Only an accepted local snapshot can decide a local note is missing,
      // including when nothing changed and we keep the cached layout.
      const id = selectedId.value
      if (id && !incoming.some(n => n.id === id)
          && !sharedMapNodes.value.some(n => n.workspace === workspace && n.id === id)) {
        selectNode(null)
      }
      const signature = signatureOf(incoming, incomingEdges)
      const previous = graphCache.get(workspace)
      // Nothing changed on disk: keep the layout the user is looking at rather
      // than swapping in identical data and re-settling it for no reason.
      if (previous && previous.signature === signature) {
        if (loadedWorkspace.value !== workspace) adopt(workspace, previous)
        return
      }
      // Carry positions across for notes we already had, so a refresh that adds
      // one note does not re-scatter the other five hundred.
      let carried = 0
      if (previous) {
        const prevById = new Map(previous.nodes.map(n => [n.id, n]))
        for (const n of incoming) {
          const old = prevById.get(n.id)
          if (!old) continue
          n.x = old.x
          n.y = old.y
          carried += 1
        }
      }
      const snap: GraphSnapshot = {
        nodes: incoming,
        edges: incomingEdges,
        signature,
        // Positions inherited wholesale are already settled; a graph that is
        // mostly new notes at random coordinates is not.
        warm: Boolean(previous?.warm) && carried >= incoming.length * 0.5,
      }
      const hidden = background && loadedWorkspace.value === workspace
        ? categoryList.value.filter(c => !activeCats.has(c.key))
        : []
      graphCache.set(workspace, snap)
      nodes.value = snap.nodes
      edges.value = snap.edges
      loadedWorkspace.value = workspace
      graphIsWarm.value = snap.warm
      resetCategories()
      for (const category of hidden) activeCats.delete(category.key)
    } catch (err) {
      // A silent background refresh must not replace the graph on screen with
      // an error card; the data we are showing is still the data we had. Nor
      // may a superseded load report a failure for a scope nobody is on.
      if (!background && seq === graphRequestSeq) {
        loadError.value = err instanceof Error ? err.message : 'Failed to load the vault graph.'
      }
      return false
    } finally {
      // The newest load owns the spinner; clearing it from an older one would
      // drop the skeleton while its request is still in flight.
      if (!background && seq === graphRequestSeq) loading.value = false
    }
  }

  // The graph must reflect whichever workspace is active everywhere else in
  // the app (sidebar toggle, number-key shortcut, chat header) — not a
  // workspace choice private to this view. Reloading here, rather than
  // requiring every consumer to remember to watch it, is what keeps the
  // graph from going stale/blank on a workspace switch.
  //
  // Only while something shows the graph: the store lives from boot (the
  // chat layout reads the selection), and the whole-vault read is too heavy
  // to repeat on every boot and switch for pages that never draw it. Memory
  // retains the graph while it is mounted and loads it on opening; the
  // sidebar's Map count only shows inside Memory and reads `loadedWorkspace`,
  // so it stays hidden rather than wrong until that load lands.
  const projectStore = useProjectStore()
  let graphUsers = 0
  function retainGraph(): () => void {
    graphUsers += 1
    let released = false
    return () => {
      if (released) return
      released = true
      graphUsers -= 1
    }
  }
  watch(() => projectStore.activeWorkspace, (ws) => {
    selectNode(null)
    if (graphUsers > 0) void ensureGraph(ws)
  })

  function toggleHideOrphans() {
    orphanFilter.value = orphanFilter.value === 'hide' ? 'all' : 'hide'
  }
  function toggleOnlyOrphans() {
    orphanFilter.value = orphanFilter.value === 'only' ? 'all' : 'only'
  }
  function setOrphanFilter(v: 'all' | 'hide' | 'only') {
    orphanFilter.value = v
  }
  function toggleStaleFilter() {
    staleFilter.value = !staleFilter.value
  }
  function toggleCategory(key: string) {
    if (activeCats.has(key)) activeCats.delete(key)
    else activeCats.add(key)
  }
  function isolateCategory(key: string) {
    activeCats.clear()
    activeCats.add(key)
  }
  function resetCategories() {
    activeCats.clear()
    categoryList.value.forEach(c => activeCats.add(c.key))
    staleFilter.value = false
  }
  function selectNode(id: string | null) {
    selectedId.value = id
  }
  /**
   * Select a node and ask the canvas to pan onto it.
   *
   * @param magnify Also zoom in far enough to read the note's title. Callers
   * that name the note on screen already (a canvas click) pass false.
   */
  function requestFocus(id: string, magnify = true) {
    selectedId.value = id
    focusSignal.id = id
    focusSignal.magnify = magnify
    focusSignal.seq += 1
  }
  /**
   * Map a file path onto the node id the graph knows it by.
   *
   * Node ids are the scan's rendered paths — `memory-vault/...`, or
   * `<root>/memory-vault/...` on a re-rooted install — while a path handed
   * over by another view (the file viewer's "Open in memory map") can be
   * workspace-relative. Fall back to the longest shared tail so both
   * spellings land on the same note; shortest id wins so a bare relative path
   * resolves to the least-qualified match rather than an arbitrary one.
   */
  function resolveNodeId(path: string): string | null {
    const clean = (path || '').trim().replace(/^\/+/, '').replace(/:\d+$/, '')
    if (!clean) return null
    if (nodesById.value.has(clean)) return clean
    const tail = clean.replace(/^.*?memory-vault\//, '')
    let match: string | null = null
    for (const id of nodesById.value.keys()) {
      if (id === tail || id.endsWith(`/${clean}`) || id.endsWith(`/${tail}`)) {
        if (!match || id.length < match.length) match = id
      }
    }
    return match
  }

  /**
   * A focus asked for from outside this view, held until the map can act on it.
   *
   * `requestFocus` alone cannot cross a navigation: the map is not mounted to
   * hear the signal, and the graph load that follows clears `selectedId`. The
   * view drains this once its nodes are placed.
   */
  const pendingFocus = ref<string | null>(null)
  function requestFocusOnOpen(path: string) {
    pendingFocus.value = path
  }
  /** The node id to focus, once, or null. Clears the request either way. */
  function consumePendingFocus(): string | null {
    const path = pendingFocus.value
    if (!path) return null
    pendingFocus.value = null
    return resolveNodeId(path)
  }
  /**
   * Permanently delete a note. The backend strips dangling references from
   * every note that linked to it before removing the file, so we only need
   * to mirror that locally: drop the node, drop its edges, and repair the
   * `degree` of whichever neighbors lose an edge — a full `loadGraph` reload
   * would re-randomize every node's (x, y) and re-scatter the whole canvas
   * just to remove one.
   */
  async function deleteNote(id: string) {
    await api.del(`/api/vault/note?path=${encodeURIComponent(id)}`)
    const removedEdges = edges.value.filter(e => e.source === id || e.target === id)
    edges.value = edges.value.filter(e => e.source !== id && e.target !== id)
    nodes.value = nodes.value.filter(n => n.id !== id)
    for (const e of removedEdges) {
      const neighbor = nodesById.value.get(e.source === id ? e.target : e.source)
      if (neighbor) neighbor.degree = Math.max(0, neighbor.degree - 1)
    }
    if (selectedId.value === id) selectedId.value = null
    // The cached snapshot holds the arrays we just replaced; leaving it stale
    // would resurrect the deleted note on the next visit to this workspace.
    const snap = graphCache.get(loadedWorkspace.value)
    if (snap) {
      snap.nodes = nodes.value
      snap.edges = edges.value
      snap.signature = signatureOf(nodes.value, edges.value)
    }
  }

  function handleNodeClick(id: string) {
    // Clicking a node directly on the canvas should feel the same as
    // clicking it from the sidebar or a linked-note link: it becomes
    // selected AND the camera centers on it, not just a highlight in place.
    // No magnification, though — the dot was already under the cursor.
    requestFocus(id, false)
  }

  return {
    nodes, edges, loading, loadError, search, activeCats, selectedId, focusSignal, loadedWorkspace,
    pendingFocus,
    hideOrphans, orphanFilter, view, mapView, section, setSection,
    nodesById, adjacency, categoryList, visibleNodes, visibleIds, visibleEdgeCount, mapUnlinkedCount,
    mostConnected, selectedNode, visibleSharedNodes, setSharedMapNodes, mapDegreeOf,
    orphanNotes, recentNotes, staleNotes, entryStaleNotes, ageLabelOf,
    neighborsOf, loadGraph, toggleCategory, isolateCategory, resetCategories,
    toggleHideOrphans, toggleOnlyOrphans, setOrphanFilter, staleFilter, toggleStaleFilter,
    selectNode, requestFocus, requestFocusOnOpen, consumePendingFocus, resolveNodeId,
    handleNodeClick, deleteNote,
    graphIsWarm, markGraphWarm, ensureGraph, retainGraph,
  }
})
