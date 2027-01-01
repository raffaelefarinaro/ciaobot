import { t } from '../i18n'
import { useMemoryMapStore, type MemoryGraphEdge, type MemoryGraphNode } from '../stores/memoryMap'
import type { SearchItem } from './listSearchResults'
import { loadSharedBrains, sharedBrainNotes } from './memoryBrainGraph'
import { isJournal, namedTopics, noteMatches } from './memoryTopics'

/** The notes and topics of the workspace and its shared brains, from the two
 *  reads the Memory map makes. `failed` means the shared brains are missing. */
export async function loadMemoryIndex(workspace: string) {
  const map = useMemoryMapStore()
  // Shares the map's cache, so opening a result does not read the vault again.
  const [, shared] = await Promise.all([
    map.ensureGraph(workspace),
    loadSharedBrains(workspace).catch(() => null),
  ])
  if (map.loadedWorkspace !== workspace || map.loadError) throw new Error('Could not load the vault graph')
  const cited = new Set(shared?.citations.flatMap(({ source, target }) => [source, target]))
  const hasLinks = (node: MemoryGraphNode) => node.degree > 0 || cited.has(node.id)
  const brain = (name: string, nodes: MemoryGraphNode[], edges: MemoryGraphEdge[]) => {
    const notes = nodes.filter(node => !isJournal(node))
    const ids = new Set(notes.map(node => node.id))
    const inside = edges.filter(({ source, target }) => ids.has(source) && ids.has(target))
    return { name, nodes, topics: namedTopics(notes, inside, hasLinks) }
  }
  const brains = [brain(workspace, map.nodes, map.edges)]
  for (const item of shared?.brains ?? []) {
    if (item.status === 'available') brains.push(brain(item.name, sharedBrainNotes(item, workspace), item.edges))
  }
  function search(query: string): SearchItem[] {
    const term = query.toLocaleLowerCase()
    const row = (id: string, title: string, context: string, topic: boolean): SearchItem => ({
      id: `${topic ? 'topic' : 'note'}:${id}`, title, project_title: context, archived: false, snippet: '',
      path: '/memory/map', target: { kind: 'memory', id, topic },
    })
    return [
      ...brains.flatMap(({ name, nodes }) => nodes.filter(node => noteMatches(node, term))
        .map(node => row(node.id, node.title, `${name} · ${isJournal(node) ? t('Journal') : t('Note')}`, false))),
      // A topic ID is local to its brain, so a member note stands for it.
      ...brains.flatMap(({ name, topics }) => topics.filter(topic => topic.title.toLocaleLowerCase().includes(term))
        .map(topic => row(topic.nodes[0].id, topic.title, `${name} · ${t('Topic')}`, true))),
    ]
  }
  return { search, failed: !shared }
}
