import { api } from './api'
import { artifactUrl, type Artifact } from './artifacts'
import { scheduleInWorkspace } from './automationWorkspace'
import type { SearchScope } from './listSearch'
import type { Schedule } from './types'
import { useProjectStore } from '../stores/projects'
import { useTaskStore } from '../stores/tasks'
import { useArtifactIndexes } from '../composables/useArtifactIndex'

export interface SearchItem {
  id: string
  title: string
  project_title: string
  archived: boolean
  snippet: string
}

// Use the same workspace boundaries as the lists. Never send the search
// text to an automation, or open an artifact chat while finding its title.
export async function loadListResults(scope: Extract<SearchScope, 'artifacts' | 'automations'>, workspace: string): Promise<SearchItem[]> {
  const store = useProjectStore()
  const projects = new Map(store.projects.filter(p => p.workspace === workspace).map(p => [p.project_id, p.name]))
  if (scope === 'artifacts') {
    const { pending } = useArtifactIndexes().forWorkspace(workspace)
    const { artifacts } = await api.get<{ artifacts: Artifact[] }>(artifactUrl(workspace))
    return artifacts.filter(a => !pending.has(a.id)).map(a => ({
      id: a.id, title: a.title, project_title: projects.get(a.project_id) || '',
      snippet: a.summary, archived: a.archived,
    }))
  }
  const tasks = useTaskStore()
  const schedules = await api.get<Schedule[]>('/api/schedules')
  return schedules.filter(row => !tasks.pendingScheduleDeletes.has(row.schedule_id)
    && scheduleInWorkspace(row, workspace, store.chats, store.projects))
    .map(row => ({
      id: row.schedule_id, title: row.title || row.prompt.split('\n')[0],
      project_title: projects.get(row.web_project_id || '') || row.context_label,
      snippet: row.prompt, archived: false,
    }))
}
