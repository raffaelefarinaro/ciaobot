import { ref, watch } from 'vue'
import { useEventListener } from '@vueuse/core'
import { api } from '../lib/api'
import { artifactUrl, type Artifact } from '../lib/artifacts'
import { apiErrorMessage } from '../lib/errorMessage'
import { useProjectStore } from '../stores/projects'

// Both consumers are keyed by workspace. Refresh in place; never let a read
// overtake a save, or let a late save affect another picker session.
export function useArtifactIndex(props: { workspace: string }) {
  const projects = useProjectStore()
  const items = ref<Artifact[] | null>(null)
  const loading = ref(false)
  const loadError = ref('')
  const busy = ref('')
  async function load() {
    if (!projects.bootstrapped || loading.value || busy.value) return
    loading.value = true
    loadError.value = ''
    try {
      const result = await api.get<{ artifacts: Artifact[] }>(artifactUrl(props.workspace))
      items.value = result.artifacts
    } catch (e) {
      loadError.value = apiErrorMessage(e)
    } finally { loading.value = false }
  }
  watch(() => projects.bootstrapped, ready => { if (ready) void load() }, { immediate: true })
  function refreshVisible() {
    if (!document.hidden) void load()
  }
  useEventListener(window, 'focus', refreshVisible)
  useEventListener(document, 'visibilitychange', refreshVisible)

  async function toggle(item: Artifact) {
    if (busy.value || loading.value) return false
    busy.value = item.id
    try {
      const updated = await api.patch<Artifact>(artifactUrl(props.workspace, item.id), { saved: !item.saved })
      const current = items.value?.find(a => a.id === item.id)
      if (current) Object.assign(current, updated)
      return true
    } finally { busy.value = '' }
  }
  return { items, loading, loadError, busy, load, toggle }
}
