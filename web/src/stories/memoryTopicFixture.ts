import type { SharedMapBrain, SharedMapGraph } from '../lib/memoryBrainGraph'

// The first note names the project; the remaining subjects anchor its related
// notes. Counts exclude journals. The local vault has 484 notes + 351 journals.
type Topic = [count: number, journals: number, ...subjects: string[]]
const work: Topic[] = [
  [73, 48, 'Retail', 'Store operations', 'Shelf audit', 'Stock counts', 'Checkout', 'Store pilot', 'Price checks', 'Field research'],
  [68, 38, 'AI vision', 'AI vision platform', 'Model quality', 'Training data', 'Mis-scans', 'Image capture', 'On-device AI', 'Benchmarks'],
  [61, 59, 'Product strategy', 'Product roadmap', 'Pricing', 'Q4 planning', 'Market analysis', 'Portfolio', 'Launch plan', 'Positioning'],
  [104, 61, 'Smart Label Capture', 'Label recognition', 'Retail trials', 'Barcode capture', 'Demo app', 'Release slides', 'Accuracy report'],
  [64, 37, 'Developer tools', 'Mobile SDK', 'Android samples', 'iOS samples', 'API design', 'Developer docs', 'Release notes', 'Integration guide'],
  [65, 57, 'Customer insights', 'Customer research', 'Interview guide', 'Pilot results', 'Feedback themes', 'Survey', 'Account reviews', 'Win analysis'],
  [49, 51, 'Team & planning', 'Team planning', 'Sprint review', 'Design sync', 'Hiring plan', 'Team goals', 'Workshop', 'Retrospective'],
]
const engineering: Topic[] = [
  [58, 12, 'Mobile SDK', 'SDK architecture', 'Capture API', 'Android integration', 'iOS integration'],
  [42, 9, 'AI models', 'Model registry', 'Label classifier', 'Accuracy tests', 'Vision pipeline'],
  [27, 7, 'Documentation', 'SDK documentation', 'Migration guide', 'Integration examples'],
]
const sales: Topic[] = [
  [45, 18, 'Retail accounts', 'Account plans', 'Retail opportunities', 'Store rollout'],
  [31, 10, 'Pilots', 'Pilot tracker', 'Trial feedback', 'Pilot metrics'],
  [25, 8, 'Sales enablement', 'Sales playbook', 'Demo guide', 'Launch deck'],
]
const formats = [
  'brief', 'open questions', 'review checklist', 'requirements', 'research notes',
  'decision log', 'field observations', 'examples', 'workshop notes', 'rollout plan',
  'risks', 'follow-up', 'feedback', 'next steps', 'Q4 review',
]

type Note = SharedMapBrain['nodes'][number]

function buildBrain(id: string, name: string, topics: Topic[], bridges: number[][]): SharedMapBrain {
  const nodes: Note[] = []
  const edges: SharedMapBrain['edges'] = []
  function link(source: Note, target: Note) {
    edges.push({ source: source.id, target: target.id })
    source.degree++
    target.degree++
  }
  const groups = topics.map(([count, journals, ...subjects], topic) => {
    const group: Note[] = []
    for (let i = 0; i < count + journals; i++) {
      const journal = i >= count
      const date = new Date(Date.UTC(2026, 10, 19 - (i - count))).toISOString().slice(0, 10)
      const subject = subjects[journal ? 1 + (i - count) % (subjects.length - 1) : i % subjects.length]
      const title = journal ? `${date} · ${subject}`
        : i < subjects.length ? subject : `${subject} · ${formats[Math.floor(i / subjects.length) - 1]}`
      const type = journal ? 'journal' : i === 0 ? 'project' : ['note', 'reference', 'document'][i % 3]
      const node = {
        id: id === 'work' ? `storybook-vault/${journal ? 'Journal' : 'Projects'}/${subjects[0]}/${title}.md`
          : `${id}-${topic}-${i}`,
        title, type, degree: 0,
      }
      group.push(node)
      nodes.push(node)
    }
    // Leave one standalone document per local topic. Mix links to nearby
    // notes with longer links across the project and dated journal references.
    const linked = id === 'work' ? count - 1 : count
    for (let i = 0; i < linked; i++) {
      for (const step of [1, 2, Math.floor(linked / 7), Math.floor(linked / 3)]) link(group[i], group[(i + step) % linked])
    }
    for (let i = 0; i < journals; i++) link(group[count + i], group[1 + i % (subjects.length - 1)])
    return group
  })
  for (const [a, b] of bridges) link(groups[a][1], groups[b][2])
  return { id, name, status: 'available', truncated: false, nodes, edges }
}

export function topicDemo(workspace: string) {
  const local = buildBrain('work', 'Work', work, [
    [0, 1], [0, 3], [0, 5], [1, 3], [1, 4], [2, 3], [2, 5], [2, 6], [3, 4], [3, 5], [4, 6], [5, 6],
  ])
  const triangle = [[0, 1], [0, 2], [1, 2]]
  const eng = buildBrain('engineering', 'Engineering', engineering, triangle)
  const field = buildBrain('sales', 'Sales', sales, triangle)
  function cite(from: SharedMapBrain, title: string, to: SharedMapBrain, target: string) {
    return { source: from.nodes.find(n => n.title === title)!.id, target: to.nodes.find(n => n.title === target)!.id }
  }
  const shared: SharedMapGraph = {
    workspace, brains: [eng, field],
    connections: [eng, field].map(brain => ({ source: workspace, target: brain.id })),
    citations: [
      cite(local, 'Label recognition', eng, 'Label classifier'),
      cite(local, 'Barcode capture', eng, 'Capture API'),
      cite(local, 'Image capture', eng, 'Vision pipeline'),
      cite(local, 'Integration guide', eng, 'Integration examples'),
      cite(local, 'Pilot results', field, 'Pilot metrics'),
      cite(local, 'Store pilot', field, 'Store rollout'),
      cite(local, 'Release slides', field, 'Launch deck'),
      cite(field, 'Demo guide', eng, 'Migration guide'),
    ],
    citations_truncated: false,
  }
  return { local, shared }
}
