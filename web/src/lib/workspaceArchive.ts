import { t } from '../i18n'
import type { ArchivedWorkspace } from './types'

/**
 * Wording for archiving a workspace (All workspaces or Overview → Archive).
 *
 * Archiving replaced a delete that merged the workspace's notes into the
 * primary one, so the confirmation has to say plainly what happens and what
 * does not: nothing is deleted, nothing is merged, and it can come back.
 */
export function archiveConfirmMessage(name: string): string {
  return (
    t('Archive workspace {name}? It leaves the sidebar and Ciaobot stops using its notes and memory. Its chats are archived and its automations are set aside. A restore brings back its files, settings and automations (paused until you re-enable them), but not its chat list. Files are kept in .archived-workspaces/ in your Ciaobot folder, and you can restore it under Settings, Workspace.')
      .replace('{name}', () => name)
  )
}

function listOrNone(values: string[] | null | undefined, unset: string): string {
  if (values == null) return unset
  return values.length ? values.join(', ') : t('none')
}

/**
 * Confirmation shown before a restore.
 *
 * The archive's metadata travels through git sync with the notes, so it may
 * have been edited on another device. The server validates every field and
 * this lists what it will apply, so the settings that grant access are seen
 * before anything is restored.
 */
export function restoreConfirmMessage(item: ArchivedWorkspace): string {
  const lines = [t('Restore workspace {name} with these settings?').replace('{name}', () => item.name), '']
  lines.push(item.schedules === 1
    ? t('Automations: 1 automation, restored paused. Re-enable them in Automations.')
    : t('Automations: {n} automations, restored paused. Re-enable them in Automations.').replace('{n}', String(item.schedules)))
  if (item.schedules_dropped) {
    lines.push(item.schedules_dropped === 1
      ? t('1 automation in the archive did not pass validation and will not be restored.')
      : t('{n} automations in the archive did not pass validation and will not be restored.').replace('{n}', String(item.schedules_dropped)))
  }
  lines.push(t('Extra tools denied: {tools}').replace('{tools}', () => listOrNone(item.disallowed_tools, t('workspace default'))))
  lines.push(`${t('Agent CLI/Runtime')}: ${item.default_provider || 'claude'}`)
  return lines.join('\n')
}

/** Toast after a restore, naming how many automations came back paused. */
export function restoredMessage(name: string, paused: number): string {
  const tail = paused
    ? ` ${paused === 1
      ? t('1 automation restored paused; re-enable it in Automations.')
      : t('{n} automations restored paused; re-enable them in Automations.').replace('{n}', String(paused))}`
    : ''
  return t('Workspace "{name}" restored.').replace('{name}', () => name) + tail
}
