import type { Meta, StoryObj } from '@storybook/vue3-vite'
import SharedBrainMap from '../components/SharedBrainMap.vue'

const nodes = [
  { id: 'own-1', title: 'Reading notes', type: 'note', degree: 1 },
  { id: 'own-2', title: 'Project plan', type: 'project', degree: 1 },
]
const graph = {
  workspace: 'storybook-alpha',
  brains: [
    { id: 'team', name: 'Storybook team', kind: 'folder', status: 'available', truncated: false,
      nodes: [
        { id: 'team-1', title: 'Team guide', type: 'reference', degree: 1 },
        { id: 'team-2', title: 'Project handbook', type: 'project', degree: 1 },
      ], edges: [{ source: 'team-1', target: 'team-2' }] },
    { id: 'research', name: 'Storybook research', kind: 'folder', status: 'available', truncated: false,
      nodes: [{ id: 'research-1', title: 'Research index', type: 'note', degree: 0 }], edges: [] },
    { id: 'old', name: 'Storybook archive', kind: 'git', status: 'disabled', truncated: false, nodes: [], edges: [] },
  ],
  connections: [{ source: 'storybook-alpha', target: 'team' }, { source: 'storybook-alpha', target: 'research' }],
  citations: [
    { source: 'own-2', target: 'team-1' }, { source: 'team-2', target: 'research-1' },
    { source: 'own-1', target: 'research-1' },
  ],
  citations_truncated: false,
}
const meta = {
  title: 'Memory map/SharedBrainMap',
  component: SharedBrainMap,
  args: { workspace: 'storybook-alpha', nodes, edges: [{ source: 'own-1', target: 'own-2' }] },
  parameters: { fixture: { routes: [{
    method: 'GET', path: '/api/vault/shared-brain-graph?workspace=storybook-alpha',
    respond: () => new Response(JSON.stringify(graph), { headers: { 'Content-Type': 'application/json' } }),
  }] } },
} satisfies Meta<typeof SharedBrainMap>
export default meta
type Story = StoryObj<typeof meta>
export const Populated: Story = {}
