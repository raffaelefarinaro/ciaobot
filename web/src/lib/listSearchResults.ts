import { api } from './api'
import { artifactUrl, type Artifact } from './artifacts'
import { scheduleInWorkspace } from './automationWorkspace'
import type { SearchScope, SearchTarget } from './listSearch'
import { projectChatStatus } from './projectChatStatus'
import type { ChatArchivePage, Schedule } from './types'
import { useProjectStore } from '../stores/projects'
import { useTaskStore } from '../stores/tasks'
import { useArtifactIndexes } from '../composables/useArtifactIndex'

export interface SearchItem {
  id: string
  title: string
  /** Where it lives: a project, a settings section or a brain. */
  project_title: string
  archived: boolean
  snippet: string
  path?: string
  target?: SearchTarget
  external?: boolean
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

/** Every archived chat of a project. The endpoint has no title filter. */
export async function loadProjectArchive(projectId: string): Promise<ChatArchivePage['items']> {
  const items: ChatArchivePage['items'] = []
  let total: number
  do {
    const page = await api.get<ChatArchivePage>(
      `/api/projects/${encodeURIComponent(projectId)}/chats?archived=1&limit=100&offset=${items.length}`)
    if (!Array.isArray(page?.items) || !Number.isSafeInteger(page.total)) throw new Error('malformed archive page')
    total = page.total
    if (!page.items.length && items.length < total) throw new Error('incomplete archive page')
    items.push(...page.items)
  } while (items.length < total)
  return items
}

/** A project's open chats by title or current status. Transcript search skips
 *  internal projects and needs two characters; this does neither. */
export function matchProjectChats(projectId: string, query: string): SearchItem[] {
  const store = useProjectStore()
  const term = query.toLocaleLowerCase()
  const matches = (text: string) => text.toLocaleLowerCase().includes(term)
  return store.projectChats(projectId).flatMap(chat => {
    const status = projectChatStatus(store, chat)
    if (!matches(chat.title) && !matches(status)) return []
    return [{ id: chat.chat_id, title: chat.title, project_title: '', archived: false, snippet: matches(status) ? status : '' }]
  })
}

export async function loadSettingsIndex(workspace: string) {
  const { loadSettingsDetails, readMacControls, searchSettings, settingsControls } = await import('./settingsSearch')
  const { workspaceLabel } = await import('./workspaceLabel')
  const mac = await readMacControls()
  const search = (index: ReturnType<typeof settingsControls>) => (query: string): SearchItem[] =>
    searchSettings(query, workspaceLabel(workspace), index).map(row => ({
      id: row.id, title: row.label, project_title: row.context, archived: false, snippet: '', path: row.to, external: row.external,
      target: row.external ? undefined : { kind: 'setting', section: row.section, selector: row.selector },
    }))
  return {
    search: search(settingsControls(mac)),
    /** With the rows that depend on what this engine and workspace have. */
    detailed: async () => {
      const { rows, failed } = await loadSettingsDetails(workspace)
      return { search: search(settingsControls(mac, rows)), failed }
    },
  }
}
