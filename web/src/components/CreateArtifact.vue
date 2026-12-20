<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useEventListener, useIntervalFn } from '@vueuse/core'
import { useRouter } from 'vue-router'
import { t } from '@/i18n'
import { api } from '../lib/api'
import { artifactUrl, createArtifact, managedArtifactId, type Artifact } from '../lib/artifacts'
import { apiErrorMessage } from '../lib/errorMessage'
import { askPrompt } from '../lib/prompt'
import { useProjectStore } from '../stores/projects'
import { useFileViewerStore } from '../stores/fileViewer'

const props = defineProps<{ path: string; chatId?: string; modal?: boolean }>()
const emit = defineEmits<{ published: [] }>()
const projects = useProjectStore()
const viewer = useFileViewerStore()
const router = useRouter()
const busy = ref(false)
const managed = computed(() => managedArtifactId(props.path))

// Chat completion already refreshes both viewers. A scheduled publish or a
// change from another device has no local turn, so watch the content revision.
watch([managed, () => projects.activeWorkspace], ([id, workspace], _, onCleanup) => {
  if (!id) return
  let revision = ''
  let live = true
  let reading = false
  async function check() {
    if (!live || reading || document.hidden) return
    reading = true
    try {
      const row = await api.get<Artifact>(artifactUrl(workspace, id))
      if (!live) return
      if (revision && row.revision !== revision) emit('published')
      revision = row.revision
    } catch {
      // Keep the working viewer open; a later read can still catch up.
    } finally { reading = false }
  }
  const { pause } = useIntervalFn(check, 30000)
  const stop = useEventListener(document, 'visibilitychange', check)
  onCleanup(() => { live = false; pause(); stop() })
  void check()
}, { immediate: true })

async function manage() {
  const id = managed.value
  if (!id || (props.modal && !await viewer.close())) return
  await router.push({ path: `/artifacts/${id}`, query: { manage: '1' } })
}

async function create() {
  const { path, chatId } = props
  const file = path.replace(/:\d+$/, '')
  const workspace = projects.activeWorkspace
  const from = router.currentRoute.value
  const current = () => workspace === projects.activeWorkspace && from === router.currentRoute.value
    && path === props.path && (!props.modal || (viewer.isOpen && viewer.path === path))
  const title = await askPrompt(t('Save a copy of this HTML file to Home.'), {
    title: t('Create artifact'), value: file.split('/').pop()?.replace(/\.html?$/i, ''),
  })
  if (!title || !current()) return
  busy.value = true
  try {
    // The import endpoint uses the HTML viewer's resolver for relative paths.
    // The pin endpoint only supports exact paths and would reject short links.
    const project = chatId && projects.projectFor(chatId)
    const item = await createArtifact(workspace, title, {
      path: file, origin_chat_id: chatId || undefined, project_id: project ? project.project_id : undefined,
    })
    if (!current() || (props.modal && !await viewer.close())) return
    await router.push(`/artifacts/${item.id}`)
  } catch (e) {
    projects.pushErrorToast(t('Could not create artifact'), apiErrorMessage(e))
  } finally { busy.value = false }
}
</script>

<template>
  <button v-if="managed" type="button" class="btn-small" @click="manage">{{ t('Manage') }}</button>
  <button v-else type="button" class="btn-small" :disabled="busy" @click="create">{{ t('Create artifact') }}</button>
</template>

<style scoped>
button { margin-left: auto; min-height: var(--touch); padding-inline: var(--space-2); }
</style>
