import { computed, reactive, ref, shallowRef, watch } from 'vue'
import { defineStore } from 'pinia'
import { useEventListener } from '@vueuse/core'
import { api } from '../lib/api'
import { artifactUrl, type Artifact } from '../lib/artifacts'
import { apiErrorMessage } from '../lib/errorMessage'
import { useProjectStore } from '../stores/projects'

const HOME_FRESH_MS = 60_000

function createIndex(workspace: string) {
  const items = ref<Artifact[] | null>(null)
  // Keep the server snapshot intact across refreshes. Undo or failure only
  // removes this overlay, exposing the latest snapshot on every surface.
  const pending = reactive(new Map<string, 'archive' | 'restore'>())
  function display(item: Artifact) {
    return pending.get(item.id) === 'restore' ? { ...item, archived: false } : item
  }
  const writing = reactive(new Set<string>())
  const changed = shallowRef<Artifact>()
  const versions = new Map<string, number>()
  const loading = ref(false)
  const loadError = ref('')
  const busy = ref('')
  let loadedAt = -Infinity
  let revision = 0
  async function load(allowCached = false) {
    if (loading.value || busy.value) return
    const age = Date.now() - loadedAt
    if (allowCached && !loadError.value && age >= 0 && age < HOME_FRESH_MS) return
    const start = revision
    loading.value = true
    loadError.value = ''
    try {
      const result = await api.get<{ artifacts: Artifact[] }>(artifactUrl(workspace))
      if (start !== revision) return
      items.value = result.artifacts
      loadedAt = Date.now()
    } catch (e) {
      if (start === revision) loadError.value = apiErrorMessage(e)
    } finally {
      loading.value = false
      if (start !== revision) void load()
    }
  }
  // A detail edit can finish while a previous Home read is still in flight.
  function update(id: string, item?: Artifact) {
    revision++
    versions.set(id, revision)
    changed.value = item
    loadedAt = -Infinity
    if (!items.value) return
    if (!item) items.value = items.value.filter(a => a.id !== id)
    else {
      const current = items.value.find(a => a.id === id)
      if (current) Object.assign(current, item)
      else items.value.push(item)
    }
  }

  // Overlapping writes from different surfaces can resolve out of order.
  // In that case only the server can tell us which version won.
  let reconcile = false
  async function write(request: Promise<Artifact>) {
    const start = revision
    const result = await request
    if (start >= (versions.get(result.id) ?? 0)) update(result.id, result)
    else {
      revision++
      loadedAt = -Infinity
      if (busy.value) reconcile = true
      else void load()
    }
    return result
  }
  async function toggle(item: Artifact) {
    if (busy.value || loading.value || pending.has(item.id) || writing.has(item.id)) return false
    busy.value = item.id
    try {
      await write(api.patch<Artifact>(artifactUrl(workspace, item.id), { saved: !item.saved }))
      return true
    } finally {
      busy.value = ''
      if (reconcile) {
        reconcile = false
        void load()
      }
    }
  }
  const visible = computed(() => pending.size
    ? items.value?.filter(a => pending.get(a.id) !== 'archive').map(display) ?? null
    : items.value)
  return { items: visible, loading, loadError, busy, load, toggle, update, write,
    pending, display, writing, changed, versions }
}

export const useArtifactIndexes = defineStore('artifactIndexes', () => {
  const indexes = new Map<string, ReturnType<typeof createIndex>>()
  function forWorkspace(workspace: string) {
    if (!indexes.has(workspace)) indexes.set(workspace, createIndex(workspace))
    return indexes.get(workspace)!
  }
  return { forWorkspace }
})

// Both surfaces are keyed by workspace. The gallery always refreshes.
export function useArtifactIndex(props: { workspace: string }, surface: 'home' | 'gallery' = 'gallery') {
  const projects = useProjectStore()
  const index = useArtifactIndexes().forWorkspace(props.workspace)
  function refresh() {
    if (projects.bootstrapped) void index.load(surface === 'home')
  }
  watch(() => projects.bootstrapped, refresh, { immediate: true })
  function refreshVisible() {
    if (!document.hidden) refresh()
  }
  useEventListener(window, 'focus', refreshVisible)
  useEventListener(document, 'visibilitychange', refreshVisible)
  return { ...index, load: () => index.load() }
}
