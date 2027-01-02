import { t } from '../i18n'
import type { MemoryGraphEdge, MemoryGraphNode } from '../stores/memoryMap'

export interface MemoryTopic {
  id: string
  title: string
  nodes: MemoryGraphNode[]
  kind: 'topic' | 'other' | 'unlinked'
}

const MAX_GROUPS = 10
const journals = new Set(['journal', 'log', 'project-log', 'hackathon-log'])

export function isJournal(node: MemoryGraphNode): boolean {
  return journals.has(node.type)
}

function isGeneric(node: MemoryGraphNode): boolean {
  return node.type === 'hub' || node.type === 'workspace' || node.tags.includes('self')
    || /^(index|home|overview|readme|workspace|contents|untitled)$/i.test(node.title.trim())
}

type Links = Map<number, number>

function add(links: Links, target: number, weight: number) {
  links.set(target, (links.get(target) ?? 0) + weight)
}

// Louvain with canonical traversal and bounded work per level. Collapsed internal
// links count twice in degree, but don't change the gain when moving a group.
function communities(graph: Links[]): number[] {
  const membership = graph.map((_, i) => i)
  for (let level = 0; level < 10; level++) {
    const group = graph.map((_, i) => i)
    const degree = graph.map(links => {
      let sum = 0
      for (const weight of links.values()) sum += weight
      return sum
    })
    const total = degree.reduce((sum, value) => sum + value, 0)
    if (!total) break
    const volume = degree.slice()
    for (let pass = 0; pass < 12; pass++) {
      let moved = false
      for (let i = 0; i < graph.length; i++) {
        if (!degree[i]) continue
        const weights: Links = new Map()
        for (const [j, weight] of graph[i]) {
          if (i !== j) add(weights, group[j], weight)
        }
        const old = group[i]
        volume[old] -= degree[i]
        let best = old
        let gain = (weights.get(old) ?? 0) - degree[i] * volume[old] / total
        for (const [candidate, weight] of weights) {
          const next = weight - degree[i] * volume[candidate] / total
          if (next > gain + 1e-10) {
            best = candidate
            gain = next
          }
        }
        group[i] = best
        volume[best] += degree[i]
        if (best !== old) moved = true
      }
      if (!moved) break
    }
    const ids = new Map<number, number>()
    const compact = group.map(id => {
      if (!ids.has(id)) ids.set(id, ids.size)
      return ids.get(id)!
    })
    if (ids.size === graph.length) break
    for (let i = 0; i < membership.length; i++) membership[i] = compact[membership[i]]
    const next = Array.from({ length: ids.size }, () => new Map<number, number>())
    graph.forEach((links, i) => {
      for (const [j, weight] of links) add(next[compact[i]], compact[j], weight)
    })
    graph = next
  }
  return membership
}

/** One brain at a time. Preserve the original node objects for canvas selection. */
export function memoryTopics(
  nodes: readonly MemoryGraphNode[], edges: readonly MemoryGraphEdge[],
): MemoryTopic[] {
  const notes = [...nodes].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  const index = new Map(notes.map((node, i) => [node.id, i]))
  const neighbors = notes.map(() => new Set<number>())
  for (const { source, target } of edges) {
    const a = index.get(source)
    const b = index.get(target)
    if (a === undefined || b === undefined || a === b) continue
    neighbors[a].add(b)
    neighbors[b].add(a)
  }
  // Broad indexes and daily recaps connect otherwise unrelated subjects.
  const influence = notes.map((node, i) =>
    (isJournal(node) || isGeneric(node) ? 0.1 : 1) / Math.sqrt(Math.max(1, neighbors[i].size / 8)))
  const graph = neighbors.map((links, i) => {
    const weighted: Links = new Map()
    for (const j of [...links].sort((a, b) => a - b)) weighted.set(j, influence[i] * influence[j])
    return weighted
  })
  const group = communities(graph)
  const unlinked: MemoryGraphNode[] = []
  const members = new Map<number, number[]>()
  group.forEach((id, i) => {
    if (!graph[i].size) {
      unlinked.push(notes[i])
      return
    }
    if (!members.has(id)) members.set(id, [])
    members.get(id)!.push(i)
  })

  const ranked = [...members.values()].sort((a, b) => b.length - a.length)
  const limit = MAX_GROUPS - Number(unlinked.length > 0)
  const kept = ranked.slice(0, ranked.length > limit ? limit - 1 : limit)
  const destinations = new Map(kept.map(indices => [group[indices[0]], indices]))
  const other: number[] = []
  // Only fold into a visible community on direct evidence. Don't propagate
  // assignments through a chain of already folded communities.
  for (const indices of ranked.slice(kept.length)) {
    const weights: Links = new Map()
    for (const i of indices) {
      for (const [j, weight] of graph[i]) {
        if (destinations.has(group[j])) add(weights, group[j], weight)
      }
    }
    let strongest = 0
    let destination = other
    for (const [id, weight] of weights) {
      if (weight > strongest) {
        strongest = weight
        destination = destinations.get(id)!
      }
    }
    destination.push(...indices)
  }

  const result: MemoryTopic[] = kept.map(indices => {
    let representative = indices[0]
    let best = -Infinity
    for (const i of indices) {
      if (group[i] !== group[indices[0]]) break
      const node = notes[i]
      let internal = 0
      for (const [j, weight] of graph[i]) {
        if (group[i] === group[j]) internal += weight
      }
      // Prefer a named, locally central note over a bridge or a dated log.
      const score = (isJournal(node) || isGeneric(node) || !node.title.trim() ? -1 : 0)
        + internal / (1 + graph[i].size) + (node.type === 'project' ? 0.15 : 0)
      if (score > best) {
        representative = i
        best = score
      }
    }
    const node = notes[representative]
    return { id: `topic:${node.id}`, title: node.title.trim() || node.id, kind: 'topic',
      nodes: indices.map(i => notes[i]) }
  })
  result.sort((a, b) => b.nodes.length - a.nodes.length)
  if (other.length) result.push({ id: 'other', title: '', kind: 'other', nodes: other.map(i => notes[i]) })
  if (unlinked.length) result.push({ id: 'unlinked', title: '', kind: 'unlinked', nodes: unlinked })
  return result
}

/** The topics as Memory names them. `hasLinks` may know of links outside `edges`. */
export function namedTopics(
  nodes: readonly MemoryGraphNode[], edges: readonly MemoryGraphEdge[], hasLinks: (node: MemoryGraphNode) => boolean,
): MemoryTopic[] {
  const topics = memoryTopics(nodes, edges)
  for (const item of topics) {
    if (item.kind === 'other') item.title = t('Other topics')
    if (item.kind === 'unlinked') item.title = item.nodes.some(hasLinks) ? t('Other notes') : t('Unlinked')
  }
  return topics
}

export function noteMatches(node: MemoryGraphNode, term: string): boolean {
  return [node.title, ...node.aliases, ...node.tags, node.description].some(text => text.toLocaleLowerCase().includes(term))
}
