import { computed, type ComputedRef } from 'vue'
import { useProjectStore } from '../stores/projects'
import { useTaskStore } from '../stores/tasks'
import { scheduleInWorkspace } from '../lib/automationWorkspace'
import type { Schedule } from '../lib/types'

/** The selected workspace's automations: what the sidebar lists, the overview shows and the title rail walks. */
export function useWorkspaceSchedules(artifactId?: () => string): ComputedRef<Schedule[]> {
  const store = useProjectStore()
  const taskStore = useTaskStore()
  return computed(() => {
    const target = artifactId?.()
    return taskStore.schedules.filter(s => !taskStore.pendingScheduleDeletes.has(s.schedule_id)
      && (!target || s.artifact_id === target)
      && scheduleInWorkspace(s, store.activeWorkspace, store.chats, store.projects))
  })
}
