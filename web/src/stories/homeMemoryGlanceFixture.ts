import type { SkillProposalList } from '../lib/skillProposals'
import { changesFeed, emptyChangesFeed } from '../lib/changesFeedFixture'
import type { FixtureRoute } from './fixtureBoundary'
import { held, json } from './homeWindowsFixture'

/** The rendered Home memory-glance fixture states: waiting, clear, held loading, HTTP failure and partial reads. */
export type GlanceState = 'waiting' | 'clear' | 'loading' | 'failed' | 'partial'

/** Synthetic workspaces only: no real workspace names, paths or tokens. */
export const glanceWorkspaces = ['storybook-alpha', 'storybook-beta'] as const

function suggestions(waiting: number, workspace: string): SkillProposalList {
  return { workspace, found: true, items: [], counts: { waiting }, skipped: 0, truncated: false }
}

function respondSuggestions(state: GlanceState, workspace: string): Response | Promise<never> {
  if (state === 'loading') return held()
  if (state === 'failed') return json({ error: 'Synthetic skill suggestions unavailable' }, 503)
  if (state === 'partial') return json({ ...suggestions(0, workspace), skipped: 2, truncated: true })
  const waiting = state === 'clear' || workspace === glanceWorkspaces[1] ? 0 : 2
  return json(suggestions(waiting, workspace))
}

function respondChanges(state: GlanceState, workspace: string): Response | Promise<never> {
  if (state === 'loading') return held()
  if (state === 'failed') return json({ error: 'Synthetic changes unavailable' }, 503)
  if (state === 'partial') return json({ ...emptyChangesFeed, workspace, undo_log: 'unreadable' })
  const clear = state === 'clear' || workspace === glanceWorkspaces[1]
  return json(clear ? { ...emptyChangesFeed, workspace } : { ...changesFeed, workspace })
}

/**
 * Exact declared reads: the Skills proposals and Changes feed for each
 * synthetic workspace. The second workspace is empty, so the switcher shows a
 * real zero state without inventing a response.
 */
export function glanceRoutes(state: GlanceState): FixtureRoute[] {
  return glanceWorkspaces.flatMap(workspace => [
    {
      method: 'GET' as const,
      path: `/api/memory/skill-proposals?workspace=${workspace}`,
      respond: () => respondSuggestions(state, workspace),
    },
    {
      method: 'GET' as const,
      path: `/api/memory/changes?workspace=${workspace}`,
      respond: () => respondChanges(state, workspace),
    },
  ])
}
