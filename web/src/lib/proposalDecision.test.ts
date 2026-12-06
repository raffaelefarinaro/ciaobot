// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { decideQueueProposal } from './proposalDecision'

afterEach(() => vi.unstubAllGlobals())

it('forwards a kind or status conflict from the confined decision endpoint', async () => {
  const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response('{"error":"The proposal changed"}', { status: 409 }))
  vi.stubGlobal('fetch', fetchMock)
  await expect(decideQueueProposal({ workspace: 'work', path: 'Workspace/Proposals/a.md', kind: 'guide-edit', revision: 'a'.repeat(64), identity: '1:2', op: 'reject' })).rejects.toThrow()
  expect(fetchMock).toHaveBeenCalledTimes(1)
  expect(String(fetchMock.mock.calls[0][0])).toBe('/api/memory/proposal-decision')
})
