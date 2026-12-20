import { computed, ref, watch } from 'vue'
import { api } from '../lib/api'
import { artifactUrl, type Artifact } from '../lib/artifacts'
import { t } from '../i18n'
import { useProjectStore } from '../stores/projects'

/** Read only while choosing a destination or viewing one artifact's routines. */
export function useScheduleArtifacts(workspace: () => string) {
  const projects = useProjectStore()
  const artifacts = ref<Artifact[]>([])
  const loading = ref(false)
  const failed = ref(false)
  const attempt = ref(0)
  watch([workspace, attempt], async ([name], _, onCleanup) => {
    artifacts.value = []
    failed.value = false
    loading.value = !!name
    if (!name) return
    let current = true
    onCleanup(() => { current = false })
    try {
      const result = await api.get<{ artifacts: Artifact[] }>(artifactUrl(name))
      if (current) artifacts.value = result.artifacts.filter(a => !a.archived)
    } catch {
      if (current) failed.value = true
    } finally {
      if (current) loading.value = false
    }
  }, { immediate: true, flush: 'sync' })

  const group = computed(() => ({
    label: t('Artifacts'),
    items: artifacts.value.map(a => {
      const project = projects.projects.find(p => p.workspace === workspace() && p.project_id === a.project_id)
      const title = a.title || a.id
      return { key: `artifact:${a.id}`, label: project ? `${project.name} / ${title}` : title }
    }),
  }))
  return { artifacts, group, loading, failed, retry: () => { attempt.value++ } }
}
