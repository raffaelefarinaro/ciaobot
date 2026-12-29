/**
 * Approve and Reject for one Queue proposal. Neither writes a skill, a guide or a
 * note:
 *
 * - Approve opens a new chat in General with the proposal pinned and
 *   sends `approveDraft` after navigation; the change is made in that attended
 *   chat, with the person.
 * - Reject and Undo use the engine's workspace-confined decision operation.
 */
import { startFileDiscussion } from './fileDiscussion'
import { approveDraft, type Proposal } from './proposalReview'
import type { useProjectStore } from '../stores/projects'
import type { ChatInfo } from './types'
import { api } from './api'

type ProjectStore = ReturnType<typeof useProjectStore>

export interface QueueDecisionReceipt {
  previous_status: 'draft' | 'ready'
  revision: string
  identity: string
  receipt: string
}

/** The engine resolves the workspace and refuses stale, linked or replaced files. */
export function decideQueueProposal(input: {
  workspace: string
  path: string
  kind: Proposal['kind']
  revision: string
  op: 'reject' | 'undo'
  previous_status?: string
  identity?: string
  receipt?: string
}): Promise<QueueDecisionReceipt> {
  return api.post<QueueDecisionReceipt>('/api/memory/proposal-decision', input)
}

/** Prepare the attended chat that makes the change; null on failure (a toast says why). */
export function approveProposal(
  store: ProjectStore,
  { openPath, proposal, title, workspace, stillCurrent, navigate }: { openPath: string; proposal: Proposal; title: string; workspace: string; stillCurrent: () => boolean; navigate: (id: string) => Promise<boolean> },
): Promise<ChatInfo | null> {
  return startFileDiscussion(store, {
    path: openPath,
    seed: approveDraft(proposal.kind, openPath),
    title: `${proposal.kind === 'automation' || proposal.kind === 'interaction-preference' ? 'Review' : 'Approve'}: ${title.slice(0, 60)}`,
    workspace,
    stillCurrent,
    sendNow: navigate,
  })
}
