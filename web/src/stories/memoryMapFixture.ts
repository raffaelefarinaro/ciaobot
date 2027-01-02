import type { Component } from 'vue'
import type { MapView, MemoryGraphEntryCoverage } from '../stores/memoryMap'
import { topicDemo } from './memoryTopicFixture'
import type { SharedMapGraph } from '../lib/memoryBrainGraph'
import { useMemoryMapStore } from '../stores/memoryMap'
import { useProjectStore } from '../stores/projects'
import type { FixtureRoute } from './fixtureBoundary'
import { UNSURE_FIXTURE_ITEMS, unsureFixtureList } from './unsureFixture'
import { skillFixtureList } from './skillsFixture'
import { mountConnected, type ConnectedFixture } from './mountConnected'

/**
 * Synthetic fixtures for the Memory map workshop stories (slice B14). Names,
 * paths and payloads are `storybook-*` only: no real workspace, vault path,
 * token or user text. Every read is an exact declared route; everything else
 * the owners try fails closed at the preview boundary.
 */

export const mapWorkspace = 'storybook-alpha'
export const secondWorkspace = 'storybook-beta'

const response = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

/** A declare-able response that never resolves: the request is held until teardown. */
const held = (): Promise<never> => new Promise(() => {})

// ── Synthetic vault graph ────────────────────────────────────────────────────

type SyntheticNode = {
  id: string
  title: string
  type: string
  tags: string[]
  aliases: string[]
  description: string
  workspace: string
  degree: number
  mtime: number
  updated: string
  stale: boolean
  age_days: number | null
  threshold_days: number | null
  entry_coverage?: MemoryGraphEntryCoverage | null
}

type SyntheticGraph = { nodes: SyntheticNode[]; edges: Array<{ source: string; target: string }> }

const MTIME = 1_764_000_000

function makeNode(
  id: string,
  title: string,
  type: string,
  degree: number,
  extra: Partial<SyntheticNode> = {},
): SyntheticNode {
  return {
    id, title, type,
    tags: extra.tags ?? [],
    aliases: extra.aliases ?? [],
    description: extra.description ?? '',
    workspace: mapWorkspace,
    degree,
    mtime: extra.mtime ?? MTIME,
    updated: extra.updated ?? '2026-11-01',
    stale: extra.stale ?? false,
    age_days: extra.age_days === undefined ? 18 : extra.age_days,
    threshold_days: extra.threshold_days ?? null,
    entry_coverage: extra.entry_coverage ?? null,
  }
}

const factsCoverage: MemoryGraphEntryCoverage = {
  entries: 4, checked: 3, exempt: 0, unverified: 1, uncovered: 1, stale: 1,
  coverage_ratio: 0.75, fully_verified: false, more_stale_entries: 0,
  stale_entries: [{
    identity: 'storybook-fact-1', fact_id: 'fixture-revision', excerpt: 'Storybook fact recorded in the vault.',
    reason: 'no-stamp', detail: 'Never stamped.', age_days: null, last_verified: '', own_date: false,
  }],
}

/** The hub id, reused by the tile's neighbour stories. */
export const mapHubId = 'storybook-vault/Storybook hub.md'
export const mapNoteIds = {
  person: 'storybook-vault/Storybook person.md',
  project: 'storybook-vault/Storybook project.md',
  reference: 'storybook-vault/Storybook reference.md',
  meeting: 'storybook-vault/Storybook meeting notes.md',
  archive: 'storybook-vault/Storybook archive.md',
  readingList: 'storybook-vault/Storybook reading list.md',
  facts: 'storybook-vault/Storybook facts audit.md',
} as const

/**
 * The small synthetic vault: 11 notes, one stale note, one orphan, one undated
 * note and one note with facts nobody re-checked. Consistent by construction:
 * every node's degree is counted from the edge list.
 */
export function syntheticVault(): SyntheticGraph {
  const edges = [
    { source: mapHubId, target: mapNoteIds.person },
    { source: mapHubId, target: mapNoteIds.project },
    { source: mapHubId, target: mapNoteIds.reference },
    { source: mapHubId, target: 'storybook-vault/Storybook idea.md' },
    { source: mapHubId, target: 'storybook-vault/Storybook colleague.md' },
    { source: mapHubId, target: mapNoteIds.archive },
    { source: mapHubId, target: mapNoteIds.readingList },
    { source: mapHubId, target: mapNoteIds.facts },
    { source: mapNoteIds.reference, target: mapNoteIds.meeting },
    { source: mapNoteIds.person, target: mapNoteIds.project },
  ]
  const degree = new Map<string, number>()
  for (const edge of edges) {
    for (const id of [edge.source, edge.target]) degree.set(id, (degree.get(id) ?? 0) + 1)
  }
  const d = (id: string): number => degree.get(id) ?? 0
  return {
    nodes: [
      makeNode(mapHubId, 'Storybook hub', 'hub', d(mapHubId), { updated: '2026-10-20', age_days: 30 }),
      makeNode(mapNoteIds.person, 'Storybook person', 'person', d(mapNoteIds.person), { tags: ['self'], updated: '2026-11-10', age_days: 9 }),
      makeNode(mapNoteIds.project, 'Storybook project', 'project', d(mapNoteIds.project), { updated: '2026-05-01', age_days: 202, stale: true, threshold_days: 30 }),
      makeNode(mapNoteIds.reference, 'Storybook reference', 'reference', d(mapNoteIds.reference), { updated: '2026-09-15', age_days: 65 }),
      makeNode(mapNoteIds.meeting, 'Storybook meeting notes', 'log', d(mapNoteIds.meeting), { updated: '', age_days: null, mtime: 0 }),
      makeNode('storybook-vault/Storybook idea.md', 'Storybook idea', 'idea', 1),
      makeNode('storybook-vault/Storybook colleague.md', 'Storybook colleague', 'person', d('storybook-vault/Storybook colleague.md'), { tags: ['colleague'] }),
      makeNode('storybook-vault/Storybook orphan.md', 'Storybook orphan', 'note', 0, { updated: '2026-11-05', age_days: 14 }),
      makeNode(mapNoteIds.archive, 'Storybook archive', 'note', d(mapNoteIds.archive), { updated: '2026-10-28', age_days: 22 }),
      makeNode(mapNoteIds.readingList, 'Storybook reading list', 'note', d(mapNoteIds.readingList)),
      makeNode(mapNoteIds.facts, 'Storybook facts audit', 'note', d(mapNoteIds.facts), { entry_coverage: factsCoverage }),
    ],
    edges,
  }
}

/**
 * A vault dense enough to cross the label gate (more than 40 visible notes), so
 * the fit-scale view renders without on-canvas titles: the zoomed-out state.
 */
export function denseSyntheticVault(): SyntheticGraph {
  const ids: string[] = []
  for (let i = 1; i <= 44; i += 1) ids.push(`storybook-vault/Storybook note ${i}.md`)
  const edges: SyntheticGraph['edges'] = []
  for (let i = 1; i <= 24; i += 1) edges.push({ source: ids[0], target: ids[i] })
  for (let i = 1; i + 1 <= 43; i += 4) edges.push({ source: ids[i], target: ids[i + 1] })
  const degree = new Map<string, number>()
  for (const edge of edges) {
    for (const id of [edge.source, edge.target]) degree.set(id, (degree.get(id) ?? 0) + 1)
  }
  return {
    nodes: ids.map((id, index) => makeNode(id, `Storybook note ${index + 1}`, ['note', 'project', 'resource', 'person'][index % 4], degree.get(id) ?? 0, {
      stale: index % 11 === 0,
      threshold_days: index % 11 === 0 ? 30 : null,
      age_days: index % 11 === 0 ? 202 : 12,
    })),
    edges,
  }
}

// ── Synthetic categories ─────────────────────────────────────────────────────

type SyntheticEntityRow = {
  id: string; label: string; kind: 'entity' | 'note'; folder: string; description: string
  aliases: string[]; enabled: boolean; builtin: boolean
  core: boolean; hidden: boolean; note_count: number
}

const entityTypesRows: SyntheticEntityRow[] = [
  { id: 'person', label: 'Storybook people', kind: 'entity', folder: 'Storybook people',
    description: 'Synthetic record-of-a-thing category for the workshop.',
    aliases: ['storybook folk'], enabled: true, builtin: true, core: true, hidden: false, note_count: 3 },
  { id: 'project', label: 'Storybook projects', kind: 'entity', folder: 'Storybook projects',
    description: 'Synthetic project category for the workshop.',
    aliases: [], enabled: true, builtin: true, core: false, hidden: false, note_count: 2 },
  { id: 'storybook-custom', label: 'Storybook custom type', kind: 'note', folder: 'Storybook notes',
    description: 'A synthetic category the workshop can edit and save.',
    aliases: ['storybook type'], enabled: true, builtin: false, core: false, hidden: false, note_count: 1 },
  { id: 'storybook-agent-type', label: 'Storybook agent type', kind: 'note', folder: 'Storybook agent',
    description: 'A synthetic agent-written type the Categories page never lists.',
    aliases: [], enabled: true, builtin: false, core: false, hidden: true, note_count: 0 },
]

function entityTypesBody(): unknown {
  return { workspace: mapWorkspace, vault: 'storybook-vault', types: entityTypesRows }
}

/**
 * The PATCH echo: the categories list as the panel will save it (the custom
 * row switched off), carrying the server's own fields.
 */
function entityTypesAfterSave(): unknown {
  return {
    workspace: mapWorkspace,
    vault: 'storybook-vault',
    types: entityTypesRows.map((row) =>
      row.id === 'storybook-custom' ? { ...row, enabled: false } : row),
  }
}

// ── Declared routes ──────────────────────────────────────────────────────────

export type GraphMode = 'loaded' | 'held' | 'error'

function graphRoute(mode: GraphMode, body: SyntheticGraph): FixtureRoute {
  return {
    method: 'GET',
    path: `/api/vault/graph?workspace=${mapWorkspace}`,
    respond: () => mode === 'held'
      ? held()
      : mode === 'error' ? response({ error: 'Synthetic vault graph unavailable' }, 503)
        : response(body),
  }
}

/**
 * The always-loaded rail reads the workspace guide. The qualified AGENTS.md
 * answers first, so the bare-name fallbacks are never requested.
 */
const workspaceGuideRoute: FixtureRoute = {
  method: 'GET',
  path: `/api/workspace-file?exact=1&path=${encodeURIComponent(`${mapWorkspace}/AGENTS.md`)}`,
  respond: () => new Response('# Storybook guide\n\nSynthetic workspace guide for the workshop. It holds no real facts.\n', {
    status: 200,
    headers: { 'Content-Type': 'text/plain' },
  }),
}

export type UnsureMode = 'loaded' | 'empty' | 'error' | 'held' | 'many'

/** The Unsure list in each mode: the thirteen-line list, none, or sixty lines. */
function unsureBody(mode: UnsureMode) {
  if (mode === 'empty') return { ...unsureFixtureList(mapWorkspace, []), found: false }
  if (mode === 'many') {
    const many = Array.from({ length: 60 }, (_, n) => {
      const base = UNSURE_FIXTURE_ITEMS[n % UNSURE_FIXTURE_ITEMS.length]
      return { ...base, id: (n.toString(16) + base.id).slice(0, 16), checked: false }
    })
    return unsureFixtureList(mapWorkspace, many)
  }
  return unsureFixtureList(mapWorkspace)
}

/**
 * Memory · Unsure's reads and its one write: the list, the care report the
 * page reads for Apply now (care never ran here), and the row action, which
 * answers the list with its first line approved.
 */
export function unsureRoutes(mode: UnsureMode = 'loaded'): FixtureRoute[] {
  const [first, ...rest] = UNSURE_FIXTURE_ITEMS
  const items = unsureBody(mode).items
  const queuePage = { workspace: mapWorkspace, questions: [], captures: [], proposals: [] }
  return [
    {
      method: 'GET',
      path: `/api/memory/managed-queue?workspace=${mapWorkspace}&actionable=1`,
      respond: () => response(queuePage),
    },
    ...items.map(item => ({
      method: 'GET' as const,
      path: `/api/memory/managed-queue?workspace=${mapWorkspace}&question_item_id=${encodeURIComponent(item.id)}&actionable=1`,
      respond: () => response(queuePage),
    })),
    {
      method: 'GET',
      path: `/api/memory/unsure?workspace=${mapWorkspace}`,
      respond: () => mode === 'held' ? held()
        : mode === 'error' ? response({ error: 'Synthetic Unsure read failure' }, 503)
          : response(unsureBody(mode)),
    },
    {
      method: 'POST',
      path: '/api/memory/unsure',
      respond: () => response(unsureFixtureList(mapWorkspace, [{ ...first, checked: true, id: 'f'.repeat(16) }, ...rest])),
    },
    {
      method: 'GET',
      path: `/api/care-report?workspace=${mapWorkspace}`,
      respond: () => response({
        status: 'missing', modified_at: '', updated: '', weekly_done: '', weekly_retry: [], interrupted_ids: [],
        nothing_due: false, malformed: false, steps: [], needs_you: [], counts: { total: 0, done: 0, blocked: 0, open: 0 },
        workspace: mapWorkspace, report_path: `memory-vault/${mapWorkspace}/Workspace/Care-Report.md`,
        unsure_path: `memory-vault/${mapWorkspace}/Workspace/Unsure.md`, schedule: null, running: null,
      }),
    },
  ]
}

export type SkillsMode = 'loaded' | 'empty'

/** Memory · Skills' one read: the open skill-edit proposals. */
export function skillsRoutes(mode: SkillsMode = 'loaded'): FixtureRoute[] {
  return [{
    method: 'GET',
    path: `/api/memory/proposals?workspace=${mapWorkspace}`,
    respond: () => response(mode === 'empty' ? skillFixtureList(mapWorkspace, []) : skillFixtureList(mapWorkspace)),
  }]
}

/** The Memory pages' reads: the guide the Always loaded window reads, and Unsure's. */
export function memoryPageRoutes(unsure: UnsureMode = 'loaded'): FixtureRoute[] {
  return [workspaceGuideRoute, ...unsureRoutes(unsure)]
}

const noteFileBody = (title: string): string =>
  `# ${title}\n\nSynthetic note body recorded for the workshop stories. It holds no real facts.\n`

/** The selected note's own file, read by the tile's PinnedFilePanel. */
function noteFileRoute(id: string): FixtureRoute {
  return {
    method: 'GET',
    path: `/api/workspace-file?path=${encodeURIComponent(id)}&display=normal`,
    respond: () => response(noteFileBody(id.split('/').pop() ?? id)),
  }
}

/** Markdown paths back the tile's wiki-link rendering; one shared read. */
const markdownPathsRoute: FixtureRoute = {
  method: 'GET',
  path: '/api/vault-markdown-paths',
  respond: () => response({ paths: [] }),
}

/** The exact declared reads and writes for one MemoryMapView story. */
export function syntheticSharedGraph(local: SyntheticGraph, populated = false): SharedMapGraph {
  if (!populated) return { workspace: mapWorkspace, brains: [], connections: [], citations: [], citations_truncated: false }
  const brains = [
    { id: 'studio', name: 'Studio handbook', count: 26 },
    { id: 'research', name: 'Research library', count: 17 },
    { id: 'archive', name: 'Design archive', count: 12 },
  ].map(brain => {
    const nodes = Array.from({ length: brain.count }, (_, index) => ({
      id: `${brain.id}-${index}`, title: `${brain.name} note ${index + 1}`,
      type: ['note', 'project', 'resource', 'document', 'reference'][index % 5], degree: 0,
    }))
    const edges = nodes.slice(1).map((node, index) => {
      const parent = nodes[Math.floor(index / 3)]
      parent.degree++
      node.degree++
      return { source: parent.id, target: node.id }
    })
    return { ...brain, status: 'available' as const, truncated: false, nodes, edges }
  })
  return {
    workspace: mapWorkspace, brains,
    connections: brains.map(brain => ({ source: mapWorkspace, target: brain.id })),
    citations: [
      { source: local.nodes[0].id, target: 'studio-0' },
      { source: local.nodes[12].id, target: 'research-1' },
      { source: 'studio-3', target: 'research-7' },
    ],
    citations_truncated: false,
  }
}

export function mapRoutes(options: {
  graph: GraphMode; dense?: boolean; shared?: boolean; topics?: boolean; sharedMode?: GraphMode
  notes?: string[]; unsure?: UnsureMode; skills?: SkillsMode
}): FixtureRoute[] {
  const demo = options.topics ? topicDemo(mapWorkspace) : undefined
  const local: SyntheticGraph = demo ? {
    edges: demo.local.edges,
    nodes: demo.local.nodes.map(({ id, title, type, degree }, index) => {
      const journal = type === 'journal'
      const today = Date.UTC(2026, 10, 19)
      const modified = journal ? Date.parse(title.slice(0, 10)) : today - (index % 37) * 86400000
      const age = (today - modified) / 86400000
      return makeNode(id, title, type, degree, {
        updated: new Date(modified).toISOString().slice(0, 10), mtime: modified / 1000,
        age_days: age, stale: !journal && age >= 30, threshold_days: journal ? null : 30,
      })
    }),
  } : (options.dense ? denseSyntheticVault : syntheticVault)()
  const routes: FixtureRoute[] = [
    graphRoute(options.graph, local),
    { method: 'GET', path: `/api/vault/shared-brain-graph?workspace=${mapWorkspace}`,
      respond: () => options.sharedMode === 'held' ? held()
        : options.sharedMode === 'error' ? response({ error: 'Synthetic shared graph unavailable' }, 503)
          : response(demo?.shared ?? syntheticSharedGraph(local, options.shared)) },
    ...memoryPageRoutes(options.unsure),
  ]
  if (options.skills) routes.push(...skillsRoutes(options.skills))
  if (options.notes?.includes(mapNoteIds.facts)) {
    routes.push({
      method: 'POST',
      path: `/api/memory/confirm-fact?workspace=${mapWorkspace}`,
      respond: () => {
        const note = local.nodes.find(n => n.id === mapNoteIds.facts)!
        note.entry_coverage = { ...factsCoverage, stale: 0, unverified: 0, stale_entries: [] }
        return response({ ok: true })
      },
    })
  }
  for (const id of demo ? local.nodes.map(n => n.id) : options.notes ?? []) routes.push(noteFileRoute(id))
  routes.push(markdownPathsRoute)
  return routes
}

export type CategoriesMode = 'loaded' | 'held' | 'error' | 'empty'
export type CategoriesPatchMode = 'echo' | 'held' | 'error'

/** Declared reads and writes for one MemoryCategoriesPanel story. */
export function categoriesRoutes(options: {
  mode: CategoriesMode
  patch?: CategoriesPatchMode
  /** The stale story reads a second workspace and fails. */
  failingSecondWorkspace?: boolean
}): FixtureRoute[] {
  const respondAlpha = (): Response | Promise<never> => {
    if (options.mode === 'held') return held()
    if (options.mode === 'error') return response({ error: 'Synthetic categories unavailable' }, 503)
    return response(options.mode === 'empty' ? { workspace: mapWorkspace, vault: 'storybook-vault', types: [] } : entityTypesBody())
  }
  const routes: FixtureRoute[] = [{
    method: 'GET',
    path: `/api/memory/entity-types?workspace=${mapWorkspace}`,
    respond: respondAlpha,
  }]
  if (options.failingSecondWorkspace) {
    routes.push({
      method: 'GET',
      path: `/api/memory/entity-types?workspace=${secondWorkspace}`,
      respond: () => response({ error: 'Synthetic categories unavailable' }, 503),
    })
  }
  const patchMode: CategoriesPatchMode = options.patch ?? 'echo'
  routes.push({
    method: 'PATCH',
    path: `/api/memory/entity-types?workspace=${mapWorkspace}`,
    respond: () => patchMode === 'held'
      ? held()
      : patchMode === 'error' ? response({ error: 'Synthetic categories write refused' }, 503)
        : response(entityTypesAfterSave()),
  })
  return routes
}

// ── Routers ──────────────────────────────────────────────────────────────────

// ── Connected mounts ─────────────────────────────────────────────────────────

export type MapFixtureOptions = {
  section?: 'unsure' | 'skills' | 'queue'
  view?: MapView
  selectedId?: string
}

/** Mounts the production MemoryMapView section owner into the preview's boundary. */
export function mountMapFixture(host: HTMLElement, component: Component, options: MapFixtureOptions = {}): ConnectedFixture {
  const source = options.section === 'queue' ? undefined : options.section
  const inertDestination = { render: () => null }
  return mountConnected(host, {
    component,
    entry: {
      path: '/memory/:section?',
      location: options.section ? `/memory/queue${source ? `?section=${source}` : ''}` : '/memory/map',
    },
    routerRoutes: [
      { path: '/', component: inertDestination },
      { path: '/chat/:chatId', component: inertDestination },
    ],
    seed: (pinia) => {
      useProjectStore(pinia).activeWorkspace = mapWorkspace
      const mm = useMemoryMapStore(pinia)
      if (options.view) {
        mm.section = 'map'
        mm.view = options.view
        mm.mapView = options.view
      }
      if (options.selectedId) mm.selectedId = options.selectedId
    },
  })
}

export type CategoriesFixtureOptions = {
  initialWorkspace?: string
}

/** Mounts the production MemoryCategoriesPanel owner into the preview's boundary. */
export function mountCategoriesFixture(host: HTMLElement, component: Component, options: CategoriesFixtureOptions = {}): ConnectedFixture {
  return mountConnected(host, {
    component,
    seed: (pinia) => {
      useProjectStore(pinia).activeWorkspace = options.initialWorkspace ?? mapWorkspace
    },
  })
}
