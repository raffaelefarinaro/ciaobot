import { computed } from 'vue'
import { t } from '../i18n'
import { parseTaskHref } from '../lib/appLinks'
import { TASK_COLUMNS } from '../lib/taskRows'
import { useTaskSignalsStore } from '../stores/taskSignals'
import type { MentionTask } from './useMentionPicker'

/** The project store loads and refreshes the active workspace's board signals.
 * A chat in another pane must never redirect that shared read to its workspace. */
export function useMentionTasks(chatWorkspace: () => string | undefined, activeWorkspace: () => string) {
  const signals = useTaskSignalsStore()
  return computed<MentionTask[]>(() => {
    const workspace = chatWorkspace()
    if (!workspace || workspace !== activeWorkspace()
      || workspace !== signals.loadedWorkspace || workspace !== signals.healthWorkspace
      || signals.health.status !== 'ready') return []

    const results: MentionTask[] = []
    for (const { id, title, status } of signals.tasks) {
      if (!title.trim() || parseTaskHref(`/tasks/${id}`) !== id) continue
      const column = TASK_COLUMNS.find(c => c.status === status)
      if (column) results.push({ id, title: title.trim(), lane: t(column.label) })
    }
    return results
  })
}
