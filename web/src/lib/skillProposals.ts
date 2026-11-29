/**
 * Memory · Skills: the open skill-edit proposals as
 * `GET /api/memory/skill-proposals` answers them (`ciao/skill_proposals.py`).
 * Pure helpers, no Vue.
 */
import { proposalSources, type Proposal, type ProposalKind } from './proposalReview'

export interface SkillProposalItem {
  /** Vault-relative: `Workspace/Proposals/<slug>.md`. */
  path: string
  /** SHA-256 of the exact proposal bytes returned by the queue read. */
  revision?: string
  identity?: string
  /** The file as the file viewer opens it. */
  open_path: string
  /** The file holds credential-shaped text: only its path, status and date are sent. */
  withheld: boolean
  type: ProposalKind
  target: string
  title: string
  summary: string
  rationale: string
  proposed_change: string
  evidence: string[]
  created: string
  status: 'draft' | 'ready' | 'applied' | 'rejected'
  body: string
  /** What `ciao proposal-check` finds wrong with the file; empty when it is valid. */
  problems: string[]
}

export interface SkillProposalList {
  workspace: string
  found: boolean
  folder_state?: 'available' | 'missing' | 'unreadable'
  items: SkillProposalItem[]
  counts: { waiting: number }
  /** Proposal-named files that could not be read safely (a link, too large). */
  skipped: number
  truncated: boolean
}

/** The item as the shared proposal detail reads it. */
export function skillProposal(item: SkillProposalItem): Proposal {
  return {
    kind: item.type,
    target: item.target,
    title: item.title,
    summary: item.summary,
    rationale: item.rationale,
    proposedChange: item.proposed_change,
    evidence: item.evidence,
    status: item.status,
    created: item.created,
    body: item.body,
  }
}

/**
 * Home's *At a glance* line: the open proposals still waiting, or none in
 * words. `skipped` files and a truncated list mean the count is a floor, not a
 * confirmed zero, so the wording says which files were not read and uses
 * "at least" when some are waiting.
 */
export function waitingSuggestionWords(list: SkillProposalList): string {
  if (!list.found) return 'No waiting suggestions found; the proposals folder was not read.'
  const waiting = list.counts.waiting
  const reasons: string[] = []
  if (list.skipped) {
    reasons.push(`${list.skipped} proposal ${list.skipped === 1 ? 'file' : 'files'} could not be read`)
  }
  if (list.truncated) reasons.push('the list is truncated')
  if (!waiting) {
    if (reasons.length) return `No waiting suggestions in the files read; ${reasons.join(' and ')}.`
    return 'No skill suggestions waiting.'
  }
  const count = `${waiting} skill suggestion${waiting === 1 ? '' : 's'} waiting for a decision`
  if (reasons.length) return `At least ${count}; ${reasons.join(' and ')}.`
  return `${count}.`
}

/** The row's title: the proposal's own, else its file name. */
export function skillTitle(item: SkillProposalItem): string {
  return item.title || item.path.split('/').pop() || item.path
}

/** The row's muted line: the skill, and how many chats the evidence names. */
export function skillRowSub(item: SkillProposalItem): string {
  if (item.withheld) return 'Holds credential-shaped text: not shown'
  const chats = proposalSources(item.evidence).filter(s => s.kind === 'chat').length
  return [item.target, chats ? `from ${chats} ${chats === 1 ? 'chat' : 'chats'}` : ''].filter(Boolean).join(' · ')
}
