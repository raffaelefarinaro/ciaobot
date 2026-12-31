import type { Page } from '@playwright/test'

export function answerSharedGraph(page: Page) {
  return page.route('**/api/vault/shared-brain-graph?*', route => route.fulfill({ json: {
    workspace: 'alpha',
    brains: [{
      id: 'team', name: 'Team brain', status: 'available', truncated: false,
      nodes: [{ id: 'team-guide', title: 'Team guide', type: 'reference', degree: 0 }], edges: [],
    }],
    connections: [{ source: 'alpha', target: 'team' }],
    citations: [{ source: 'memory-vault/alpha/Projects/Launch.md', target: 'team-guide' }],
    citations_truncated: false,
  } }))
}
