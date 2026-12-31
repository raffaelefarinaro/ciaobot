import { onScopeDispose } from 'vue'
import { t } from '@/i18n'
import { api } from '../lib/api'
import { artifactUrl, type Artifact, type ArtifactChanges } from '../lib/artifacts'
import { offerUndo } from '../lib/listUndo'
import { apiErrorMessage } from '../lib/errorMessage'
import { useProjectStore } from '../stores/projects'
import { useArtifactIndexes } from './useArtifactIndex'

/** The index outlives each route, as do the toast callbacks. Never capture
 * a selected row or read the current workspace to construct a later write. */
export function useArtifactActions(workspace: string) {
  const projects = useProjectStore()
  const index = useArtifactIndexes().forWorkspace(workspace)
  let mounted = true
  onScopeDispose(() => { mounted = false })
  const writing = (id: string) => index.writing.has(id) || index.busy.value === id
  const locked = (id: string) => !!id && (index.pending.has(id) || writing(id))
  function check(id: string, version: number | undefined, committing = false) {
    if (projects.activeWorkspace !== workspace || index.versions.get(id) !== version ||
        writing(id) || (!committing && index.pending.has(id))) {
      throw new Error(t('The artifact or workspace changed. Try again.'))
    }
  }
  async function patch(id: string, fields: ArtifactChanges) {
    index.writing.add(id)
    try {
      await index.write(api.patch<Artifact>(artifactUrl(workspace, id), fields))
    } finally {
      index.writing.delete(id)
    }
  }
  async function pin(item: Artifact, undoHomeOrder?: () => void) {
    const { id, saved, title } = item
    if (locked(id) || item.archived || projects.activeWorkspace !== workspace) return
    try {
      if (undoHomeOrder) {
        // The Home picker serialises its saves and shares its busy state with the menu.
        if (!await index.toggle(item)) return
      } else {
        await patch(id, { saved: !saved })
      }
    } catch (error) {
      if (projects.activeWorkspace !== workspace) return
      if (mounted) throw error
      projects.pushErrorToast(t('Could not complete action'), apiErrorMessage(error))
      return
    }
    if (projects.activeWorkspace !== workspace) return
    const version = index.versions.get(id)
    offerUndo({
      key: `artifact:${workspace}:${id}:pin`,
      title: saved ? t('Unpinned from Home') : t('Pinned to Home'),
      body: title,
      undo: async () => {
        check(id, version)
        await patch(id, { saved })
        if (projects.activeWorkspace === workspace) undoHomeOrder?.()
      },
    })
    return true
  }
  // Restoring clears the server's record of which schedules archive paused.
  // Defer both directions: a compensating archive cannot recover that record.
  function setArchived({ id, title, archived }: Artifact, target: boolean, resume = false) {
    if (archived === target || locked(id) || projects.activeWorkspace !== workspace) return
    const version = index.versions.get(id)
    const action = target ? 'archive' : 'restore'
    index.pending.set(id, action)
    offerUndo({
      key: `artifact:${workspace}:${id}:${action}`,
      title: target ? title : t('Artifact restored'),
      body: target ? t('This archives the artifact and its update chats, removes it from Home and pauses linked schedules.') : title,
      undo: () => { index.pending.delete(id) },
      commit: async () => {
        try {
          check(id, version, true)
          await patch(id, target ? { archived: true } : { archived: false, resume_schedules: resume })
        } finally {
          index.pending.delete(id)
        }
      },
    })
  }
  return { locked, pin, setArchived }
}
