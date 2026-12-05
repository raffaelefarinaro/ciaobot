import type { MemoryGraphEdge } from '../stores/memoryMap'
import type { SimNode } from './graphLayout'

export interface SharedMapBrain {
  id: string
  name: string
  status: 'available' | 'disabled' | 'unavailable'
  truncated: boolean
  nodes: Array<Pick<SimNode, 'id' | 'degree'> & { title: string; type: string }>
  edges: MemoryGraphEdge[]
}

export interface SharedMapGraph {
  workspace: string
  brains: SharedMapBrain[]
  connections: MemoryGraphEdge[]
  citations: MemoryGraphEdge[]
  citations_truncated: boolean
}

/** Pack independent force layouts into rows. Coordinates remain relative to
 * each simulation's origin, so opening a brain never scatters the local vault. */
export function placeBrainClusters(groups: readonly SimNode[][], aspect: number) {
  const gap = 92
  const bounds = groups.map(nodes => {
    let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity
    for (const node of nodes) {
      left = Math.min(left, node.x)
      right = Math.max(right, node.x)
      top = Math.min(top, node.y)
      bottom = Math.max(bottom, node.y)
    }
    return { cx: (left + right) / 2, top, width: Math.max(right - left, 96), height: bottom - top }
  })
  const columns = Math.max(2, Math.round(Math.sqrt(groups.length * aspect)))
  const placements: Array<{ x: number; y: number; labelX: number; labelY: number; labelWidth: number }> = []
  let y = 0
  for (let start = 0; start < bounds.length; start += columns) {
    const row = bounds.slice(start, start + columns)
    let x = -row.reduce((width, box) => width + box.width + gap, -gap) / 2
    for (const box of row) {
      const labelX = x + box.width / 2
      placements.push({ x: labelX - box.cx, y: y - box.top, labelX, labelY: y - 52, labelWidth: box.width + gap / 2 })
      x += box.width + gap
    }
    y += Math.max(...row.map(box => box.height)) + gap + 32
  }
  return placements
}
