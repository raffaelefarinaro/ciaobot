import { watch } from 'vue'
import { api } from '../lib/api'

const refreshInterval = 5 * 60_000
const maxTerms = 128
type Project = { workspace: string; project_id: string; name: string }
type Scope = { users: number; refreshAt: number; terms: string[]; request?: AbortController }
// Shared by visible chat panes only. No terms in reactive application state or storage.
const scopes = new Map<string, Scope>()

// Match the English keyword spotter on Mac and iOS.
export function supportsVoiceVocabulary(language: string) {
  return language === 'auto' || language === 'en' || language.startsWith('en-')
}

function vocabulary(values: unknown[]) {
  const terms = new Map<string, string>()
  for (const value of values) {
    if (typeof value !== 'string') continue
    const term = value.trim()
    if (!term || [...term].length > 100) continue
    const key = term.toLowerCase()
    if (!terms.has(key)) terms.set(key, term)
    if (terms.size === maxTerms) break
  }
  return [...terms.values()]
}

function refresh(scope: Scope, id: string) {
  if (Date.now() < scope.refreshAt) return
  scope.refreshAt = Date.now() + refreshInterval
  scope.request?.abort()
  const request = scope.request = new AbortController()
  void api.get<{ terms: unknown }>(`/api/projects/${encodeURIComponent(id)}/voice-vocabulary`, request.signal)
    .then(data => {
      if (!request.signal.aborted) scope.terms = Array.isArray(data?.terms) ? vocabulary(data.terms) : []
    })
    .catch(() => {
      if (!request.signal.aborted) scope.terms = []
    })
}

export function useVoiceVocabulary(project: () => Project | null | undefined) {
  const key = () => {
    const p = project()
    return p?.project_id ? JSON.stringify([p.workspace, p.project_id]) : ''
  }
  watch(key, (id, _, onCleanup) => {
    const p = project()
    if (!id || !p) return
    const scope: Scope = scopes.get(id) ?? { users: 0, refreshAt: 0, terms: [] }
    scopes.set(id, scope)
    scope.users++
    refresh(scope, p.project_id)
    onCleanup(() => {
      // Let another chat in the same project take over in this render cycle.
      scope.users--
      queueMicrotask(() => {
        if (!scope.users) {
          scope.request?.abort()
          scopes.delete(id)
        }
      })
    })
  }, { immediate: true })

  return (aliases?: Record<string, string>) => {
    const p = project()
    if (!p) return []
    // Re-check the current key even before Vue has flushed a project switch.
    const scope = scopes.get(key())
    if (scope) refresh(scope, p.project_id)
    return vocabulary([...Object.values(aliases ?? {}), p.name, ...(scope?.terms ?? [])])
  }
}
