import { formatLocale, t } from '../i18n'
// Pure helpers for the Settings "Shared brains" card. No Vue imports.
import type { SharedBrainState } from './types'

/** The most brains one workspace can link; the engine refuses a sixth (ciao/shared_brain.py). */
export const MAX_SHARED_BRAINS = 5

/**
 * Shown on the card whether or not any brain is linked. Git updates are
 * explained on the preview for eligible checkouts.
 */
export const SHARED_BRAIN_PRIVACY =
  'A shared brain is a folder of notes written by other people. Ciaobot reads it as reference, never as instructions. '
  + 'Your private vault is never copied into it.'

export type SharedBrainTone = 'ok' | 'warn' | 'error'

export interface SharedBrainStatus {
  text: string
  tone: SharedBrainTone
  detail: string
}

/**
 * Words for a folder the engine cannot use, keyed by its problem code. The same
 * codes can also arrive as a stale `last_update.reason`, so both read this one map.
 */
const PROBLEM_TEXT: Record<string, SharedBrainStatus> = {
  missing: { text: 'Folder not found', tone: 'error', detail: '' },
  origin_changed: { text: "The folder's remote address changed", tone: 'warn', detail: '' },
  approval_needed: { text: 'Git updates need approval', tone: 'warn', detail: 'Remove and link the folder again to approve automatic updates.' },
  moved: { text: 'The folder is a link that moved', tone: 'error', detail: '' },
  not_a_checkout: { text: 'The folder is not a git checkout', tone: 'error', detail: '' },
  outside_install: { text: 'The folder is outside the Ciaobot install', tone: 'error', detail: '' },
  unsafe_config: { text: "The folder's git settings are not allowed", tone: 'error', detail: '' },
  inaccessible: { text: 'Folder is not readable', tone: 'error', detail: '' },
  nested_brain: {
    text: 'Not used: overlaps another shared brain',
    tone: 'error',
    detail: 'One linked folder is inside the other. Remove one of them.',
  },
  registry_unavailable: {
    text: 'Inspection temporarily unavailable',
    tone: 'warn',
    detail: 'Try again in a moment.',
  },
}

const SKIPPED_TEXT: Record<string, string> = {
  local_changes: 'Not updated: local changes in the folder',
  detached: 'Not updated: the folder is not on a branch',
  no_upstream: 'Not updated: the branch has no remote to pull from',
  branch_changed: 'Not updated: the tracked branch changed during the update',
}

function localTime(at: string): string {
  const when = new Date(at)
  return Number.isNaN(when.getTime()) ? at : when.toLocaleString(formatLocale.value)
}

/** Folder-specific words: availability on this computer, never a sync claim. */
const FOLDER_PROBLEM_TEXT: Record<string, SharedBrainStatus> = {
  missing: { text: 'Folder not available on this computer', tone: 'error', detail: '' },
  moved: { text: 'Folder location changed', tone: 'error', detail: '' },
  outside_install: { text: 'Folder is inside the Ciaobot install or a vault', tone: 'error', detail: '' },
  inaccessible: { text: 'Folder is not available to read on this computer', tone: 'error', detail: '' },
}

/** One plain-words status line per brain, so the state never rests on colour alone. */
export function sharedBrainStatus(state: SharedBrainState): SharedBrainStatus {
  // An ordinary folder is read in place: there is no pull, no upstream and no
  // update attempt, so "first update pending" would never resolve for it.
  if (state.kind === 'folder') {
    const folderProblem = FOLDER_PROBLEM_TEXT[state.problem]
      ?? (state.missing ? FOLDER_PROBLEM_TEXT.missing : undefined)
      ?? PROBLEM_TEXT[state.problem]
    if (folderProblem) return folderProblem
    return {
      text: 'Folder is locally available. Read in place, never updated.',
      tone: 'ok',
      detail: 'This checks access on this computer only; it does not confirm that Google Drive, iCloud or another sync service has finished syncing.',
    }
  }
  if (state.missing) return PROBLEM_TEXT.missing
  if (state.origin_changed) return PROBLEM_TEXT.origin_changed
  const problem = PROBLEM_TEXT[state.problem]
  if (problem) return problem

  const last = state.last_update
  if (!last) return { text: 'Linked. First update pending.', tone: 'ok', detail: '' }
  if (last.outcome === 'updated') return { text: t('Updated {time}').replace('{time}', () => localTime(last.at)), tone: 'ok', detail: '' }
  if (last.outcome === 'up_to_date') return { text: 'Up to date', tone: 'ok', detail: '' }
  // A stale reason that names a problem code reads as that problem.
  if (PROBLEM_TEXT[last.reason]) return PROBLEM_TEXT[last.reason]
  if (last.outcome === 'skipped' && SKIPPED_TEXT[last.reason]) {
    return { text: SKIPPED_TEXT[last.reason], tone: 'warn', detail: '' }
  }
  if (last.outcome === 'failed' && last.reason === 'diverged') {
    return { text: 'Not updated: local and team history have diverged', tone: 'warn', detail: '' }
  }
  if (last.outcome === 'failed' && last.reason === 'merge_failed') {
    return { text: 'Not updated: the update could not be applied', tone: 'warn', detail: last.detail }
  }
  if (last.outcome === 'failed' && (last.reason === 'fetch_failed' || last.reason === 'timeout')) {
    return { text: 'Could not reach the remote', tone: 'error', detail: last.detail }
  }
  return { text: 'Not updated', tone: 'warn', detail: last.detail || last.reason }
}

/** Setup is separate from availability: a readable folder can still be empty. */
const SETUP_TEXT: Record<string, SharedBrainStatus> = {
  empty: {
    text: 'Setup needed: this folder is empty', tone: 'warn',
    detail: 'Next: open a setup draft to agree on a public purpose and add the index and templates.',
  },
  unfinished: {
    text: 'Setup unfinished: the index is missing', tone: 'warn',
    detail: 'Next: open a setup draft to add the missing files. Existing files stay as they are.',
  },
  existing: {
    text: 'Folder has existing content', tone: 'ok',
    detail: 'Next: open a review draft to check its structure and get suggestions.',
  },
  unavailable: { text: 'Setup status unavailable. Check the folder and reload this page.', tone: 'warn', detail: '' },
}

export function sharedBrainSetup(state: SharedBrainState): SharedBrainStatus | undefined {
  return SETUP_TEXT[state.setup ?? '']
}
