import { defineStore } from 'pinia'
import { computed, ref, watch } from 'vue'
import { useProjectStore } from './projects'

/**
 * What a peek shows. A union, so a later kind (a schedule, a chat) adds a member
 * and its own surface, not a second overlay.
 */
export type TaskDeleteReview = { revision: string; workspace: string }
export type PeekTarget = {
  kind: 'task' | 'schedule' | 'schedule-draft'; id: string; workspace: string; deleteReview?: TaskDeleteReview
}

/**
 * The target a link opened over the current view.
 *
 * The store holds the target and nothing else. The surface that a target mounts
 * (`TaskWorkspaceSurface` in overlay mode) owns the read, the editor, resolution
 * and delegation; a read kept beside it here was a second authority that could
 * show one record while the user edited another.
 *
 * The workspace is the one on screen when the overlay opened: a switch is
 * awaited through the workspace guard first, so the target only ever names a
 * task in the workspace being drawn.
 */
export const useItemPeekStore = defineStore('itemPeek', () => {
  const projectStore = useProjectStore()

  const target = ref<PeekTarget | null>(null)
  const isOpen = computed(() => target.value !== null)

  let closeGuard: (() => Promise<boolean>) | null = null
  let opening = 0
  function setCloseGuard(guard: (() => Promise<boolean>) | null): void {
    closeGuard = guard
  }

  function open(kind: PeekTarget['kind'], id: string, deleteReview?: TaskDeleteReview): void | Promise<void> {
    const current = target.value
    const workspace = projectStore.activeWorkspace
    // A task that links to itself, or a second click on its own link, must not
    // reset the editor the user is typing in: the surface already shows it and
    // replacing the target would remount the form.
    if (current && current.kind === kind && current.id === id && current.workspace === workspace
        && current.deleteReview?.revision === deleteReview?.revision
        && current.deleteReview?.workspace === deleteReview?.workspace) return
    const next = { kind, id, workspace, ...(deleteReview ? { deleteReview } : {}) }
    const sequence = ++opening
    if (current && closeGuard) {
      return closeGuard().then(ok => {
        if (ok && sequence === opening && projectStore.activeWorkspace === workspace) target.value = next
      })
    }
    target.value = next
  }

  function openTask(id: string, deleteReview?: TaskDeleteReview) { return open('task', id, deleteReview) }
  function openSchedule(id: string) { return open('schedule', id) }
  function openScheduleDraft(id: string) { return open('schedule-draft', id) }
  function close(): void {
    target.value = null
  }

  // Cleanup for a workspace change that bypassed the switch guard — a rename,
  // an archive, an external change. A guarded switch closes the overlay before
  // `activeWorkspace` moves; this is the fallback that never leaves a task from
  // another workspace open.
  watch(() => projectStore.activeWorkspace, () => close())

  return {
    target,
    isOpen,
    openTask,
    openSchedule,
    openScheduleDraft,
    setCloseGuard,
    close,
  }
})
