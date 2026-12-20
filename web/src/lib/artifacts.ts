import { api } from './api'

export interface ArtifactRevision {
  revision: string
  updated_at: string
  summary: string
}

export interface Artifact extends ArtifactRevision {
  id: string
  title: string
  folder: string
  files: string[]
  origin_chat_id: string
  chat_id: string
  project_id: string
  archived: boolean
  saved: boolean
  schedules: {
    id: string
    name: string
    enabled: boolean
    last_checked: string
    next_run?: string | null
    last_chat_id: string
    status: string
  }[]
}

export type ArtifactChanges = Partial<Pick<Artifact, 'title' | 'project_id' | 'saved' | 'archived'>>
  & { resume_schedules?: boolean }

export function artifactUrl(workspace: string, id = '', suffix = '') {
  return `/api/artifacts${id ? '/' + encodeURIComponent(id) : ''}${suffix}?workspace=${encodeURIComponent(workspace)}`
}

export function artifactPreview(workspace: string, item: Artifact, thumbnail = false) {
  return artifactUrl(workspace, item.id, '/preview') + `&revision=${encodeURIComponent(item.revision)}${thumbnail ? '&thumbnail=1' : ''}`
}

export function createArtifact(workspace: string, title: string, source?: {
  path?: string; origin_chat_id?: string; project_id?: string
}) {
  return api.post<Artifact>('/api/artifacts', { workspace, title, ...source })
}

export function artifactRefreshFailed(status: string) {
  return ['error', 'failed', 'missing-chat'].includes(status)
}

/** Only the managed entry page has artifact controls. Other HTML remains importable. */
export function managedArtifactId(path: string) {
  return /(?:^|\/)Artifacts\/(?:active|archived)\/([A-Za-z0-9_-]{1,80})\/index\.html(?::\d+)?$/.exec(path)?.[1]
}
