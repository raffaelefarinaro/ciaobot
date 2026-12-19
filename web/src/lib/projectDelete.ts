import type { ProjectDeleteReport } from './types'
import { t } from '../i18n'

/**
 * The confirmation text for deleting a project.
 *
 * One builder for both places that can delete a project (the sidebar's `•••`
 * menu and the project page), so the two cannot drift into saying different
 * things about what is about to be lost. A vault-backed project loses a
 * folder of notes from disk, and a link that pointed into it is cleaned up
 * rather than left dangling — both belong in the dialog, because neither is
 * obvious from a button labelled "Delete".
 *
 * The dialog renders the message with `white-space: pre-line`, so the
 * newlines are paragraph breaks.
 */

export interface ProjectDeleteTarget {
  name: string
  vault_folder: string
}

export function projectDeleteMessage(project: ProjectDeleteTarget, chatCount: number): string {
  const lines: string[] = [t('Delete "{name}"?').replace('{name}', () => project.name)]
  if (project.vault_folder) {
    lines.push(
      t('Its vault folder projects/active/{folder}/ is deleted, and the links to its notes are cleaned up.').replace('{folder}', () => project.vault_folder),
    )
  }
  lines.push(
    chatCount === 1
      ? t('Its 1 chat is archived.')
      : t('Its {n} chats are archived.').replace('{n}', String(chatCount)),
  )
  lines.push(t('This cannot be undone.'))
  return lines.join('\n\n')
}

/**
 * The toast body after a delete: what the cleanup actually removed.
 *
 * The dialog said what would happen; this says what did, so a user who
 * deleted a folder of notes knows how much of it was there.
 */
export function projectDeleteToastBody(report: ProjectDeleteReport): string {
  if (!report.vault_entry_removed) {
    return t('The project and its chats are gone.')
  }
  const parts = [
    report.removed_notes === 1
      ? t('1 note removed')
      : t('{n} notes removed').replace('{n}', String(report.removed_notes)),
    report.removed_files === 1
      ? t('1 file removed')
      : t('{n} files removed').replace('{n}', String(report.removed_files)),
  ]
  if (report.edited_backlinks.length) {
    parts.push(
      report.edited_backlinks.length === 1
        ? t('1 link cleaned')
        : t('{n} links cleaned').replace('{n}', String(report.edited_backlinks.length)),
    )
  }
  return `${parts.join(', ')}.`
}
