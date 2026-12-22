import type { UnsureList } from '../lib/unsureList'
import { changesFeed, emptyChangesFeed } from '../lib/changesFeedFixture'
import type { FixtureRoute } from './fixtureBoundary'
import { held, json } from './homeWindowsFixture'

export type GlanceState = 'waiting' | 'captured' | 'clear' | 'loading' | 'failed' | 'partial'

/** Synthetic workspaces only: no real workspace names, paths or tokens. */
export const glanceWorkspaces = ['storybook-alpha', 'storybook-beta'] as const

function respondUnsure(state: GlanceState, workspace: string): Response | Promise<never> {
  if (state === 'loading') return held()
  if (state === 'failed') return json({ error: 'Synthetic Unsure list unavailable' }, 503)
  const waiting = state === 'waiting' && workspace === glanceWorkspaces[0] ? 2 : 0
  const list: UnsureList = { workspace, path: 'Workspace/Unsure.md', found: true, items: [], counts: { waiting, ticked: 0 } }
  return json(list)
}

function respondChanges(state: GlanceState, workspace: string): Response | Promise<never> {
  if (state === 'loading') return held()
  if (state === 'failed') return json({ error: 'Synthetic changes unavailable' }, 503)
  if (state === 'partial') return json({ ...emptyChangesFeed, workspace, undo_log: 'unreadable' })
  const clear = state === 'clear' || state === 'captured' || workspace === glanceWorkspaces[1]
  return json(clear ? { ...emptyChangesFeed, workspace } : { ...changesFeed, workspace })
}

/**
 * Exact declared reads: the Queue sections and Changes feed for each
 * synthetic workspace. The second workspace is empty, so the switcher shows a
 * real zero state without inventing a response.
 */
export function glanceRoutes(state: GlanceState): FixtureRoute[] {
  return glanceWorkspaces.flatMap(workspace => [
    {
      method: 'GET' as const,
      path: `/api/memory/proposals?workspace=${workspace}`,
      respond: () => json({ workspace, found: true, counts: { waiting: state === 'waiting' && workspace === glanceWorkspaces[0] ? 1 : 0 } }),
    },
    {
      method: 'GET' as const,
      path: `/api/memory/managed-queue?workspace=${workspace}`,
      respond: () => {
        const captures = (state === 'captured' || state === 'waiting') && workspace === glanceWorkspaces[0]
          ? Array.from({ length: 25 }, (_, id) => ({ id: `capture-${id}` })) : []
        return json({ workspace, captures, next_after: state === 'captured' && captures.length ? 'more' : null, proposals: [], questions: [] })
      },
    },
    {
      method: 'GET' as const,
      path: `/api/memory/managed-queue?workspace=${workspace}&after=more`,
      respond: () => json({ workspace, captures: [{ id: 'capture-25' }], next_after: null, proposals: [], questions: [] }),
    },
    {
      method: 'GET' as const,
      path: `/api/memory/unsure?workspace=${workspace}`,
      respond: () => respondUnsure(state, workspace),
    },
    {
      method: 'GET' as const,
      path: `/api/memory/changes?workspace=${workspace}`,
      respond: () => respondChanges(state, workspace),
    },
  ])
}
