import { describe, expect, it } from 'vitest'
import type { MemoryGraphNode } from '../stores/memoryMap'
import { isJournal, memoryTopics } from './memoryTopics'

function note(id: string, type = 'note'): MemoryGraphNode {
  return Object.freeze({
    id, title: id, type, tags: [], aliases: [], description: '', workspace: 'work',
    degree: 0, mtime: 0, updated: '', stale: false, ageDays: null, x: 0, y: 0, vx: 0, vy: 0,
  })
}

const link = (source: string, target: string) => Object.freeze({ source, target })

describe('memoryTopics', () => {
  it('recognizes stock and legacy journal types', () => {
    for (const type of ['journal', 'project-log', 'log', 'hackathon-log']) {
      expect(isJournal(note('entry', type))).toBe(true)
    }
    expect(isJournal(note('2026-11-01', 'project'))).toBe(false)
  })

  it('handles empty graphs, dangling links, self links and a single pair', () => {
    expect(memoryTopics([], [])).toEqual([])
    const a = note('a')
    const b = note('b')
    const c = note('c')
    expect(memoryTopics([c], [link('c', 'c'), link('c', 'missing')])).toEqual([
      { id: 'unlinked', kind: 'unlinked', title: '', nodes: [c] },
    ])
    const groups = memoryTopics([c, b, a], [link('b', 'a')])
    expect(groups.map(g => [g.kind, g.nodes])).toEqual([['topic', [a, b]], ['unlinked', [c]]])
    expect(groups[0].nodes[0]).toBe(a)
  })

  it('separates linked neighborhoods despite a bridge, shared journal and index', () => {
    const ids = ['a', 'b', 'c', 'd', 'e', 'f']
    const nodes = Object.freeze([
      ...ids.map(id => note(id, id === 'a' || id === 'f' ? 'project' : 'note')),
      note('Index'), note('daily', 'journal'),
    ])
    const edges = Object.freeze([
      link('a', 'b'), link('b', 'c'), link('c', 'a'), link('c', 'd'),
      link('d', 'e'), link('e', 'f'), link('f', 'd'),
      ...ids.flatMap(id => [link('daily', id), link(id, 'Index')]),
    ])
    const groups = memoryTopics(nodes, edges)
    expect(groups.map(g => g.title).sort()).toEqual(['a', 'f'])
    expect(groups.find(g => g.title === 'a')!.nodes.filter(n => ids.includes(n.id)).map(n => n.id))
      .toEqual(['a', 'b', 'c'])
    expect(memoryTopics([...nodes].reverse(), [link('d', 'c'), ...[...edges].reverse()])).toEqual(groups)
  })

  it('reserves space for unrelated overflow and unlinked notes without losing any', () => {
    const nodes = Array.from({ length: 41 }, (_, i) => note(String(i)))
    const edges = Array.from({ length: 20 }, (_, i) => link(String(2 * i), String(2 * i + 1)))
    const groups = memoryTopics(nodes, edges)
    expect(groups).toHaveLength(10)
    expect(groups.slice(-2).map(g => g.kind)).toEqual(['other', 'unlinked'])
    expect(new Set(groups.map(g => g.id)).size).toBe(10)
    expect(groups.flatMap(g => g.nodes.map(n => n.id)).sort()).toEqual(nodes.map(n => n.id).sort())
  })

  it('folds overflow into directly linked topics when possible', () => {
    const nodes = Array.from({ length: 55 }, (_, i) => note(String(i).padStart(2, '0')))
    const edges = nodes.flatMap((node, i) =>
      nodes.slice(i + 1, i - i % 5 + 5).map(other => link(node.id, other.id)))
    edges.push(link('00', '45'), link('05', '50'))
    const groups = memoryTopics(nodes, edges)
    expect(groups.every(g => g.kind === 'topic')).toBe(true)
    expect(groups.find(g => g.nodes.includes(nodes[0]))!.nodes).toContain(nodes[45])
    expect(groups.find(g => g.nodes.includes(nodes[5]))!.nodes).toContain(nodes[50])
  })

  it('bounds a connected 10k-note graph', () => {
    const nodes = Array.from({ length: 10000 }, (_, i) => note(String(i)))
    const edges = nodes.slice(1).map((node, i) => link(nodes[i].id, node.id))
    const groups = memoryTopics(nodes, edges)
    expect(groups.length).toBeLessThanOrEqual(10)
    expect(groups.filter(g => g.kind === 'topic').length).toBeGreaterThan(1)
    expect(new Set(groups.flatMap(g => g.nodes)).size).toBe(nodes.length)
  })
})
