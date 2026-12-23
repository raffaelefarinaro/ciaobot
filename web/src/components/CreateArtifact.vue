<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useEventListener, useIntervalFn } from '@vueuse/core'
import { useRouter } from 'vue-router'
import { t } from '@/i18n'
import { api } from '../lib/api'
import { artifactUrl, createArtifact, managedArtifactId, type Artifact } from '../lib/artifacts'
import { apiErrorMessage } from '../lib/errorMessage'
import { askPrompt } from '../lib/prompt'
import { useProjectStore } from '../stores/projects'
import { useFileViewerStore } from '../stores/fileViewer'
import { useArtifactIndexes } from '../composables/useArtifactIndex'

const props = defineProps<{ path: string; chatId?: string; modal?: boolean }>()
const emit = defineEmits<{ published: []; 'artifact-title': [title: string] }>()
const projects = useProjectStore()
const viewer = useFileViewerStore()
const indexes = useArtifactIndexes()
const router = useRouter()
const busy = ref(false)
const managed = computed(() => managedArtifactId(props.path))
let mounted = true
onBeforeUnmount(() => { mounted = false })

// Chat completion already refreshes both viewers. A scheduled publish or a
// change from another device has no local turn, so watch the content revision.
watch([managed, () => projects.activeWorkspace], ([id, workspace], _, onCleanup) => {
  emit('artifact-title', '')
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
      emit('artifact-title', row.title)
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
  const inChat = chatId && from.path === `/chat/${encodeURIComponent(chatId)}`
  const initialPin = chatId && projects.pinnedFileFor(chatId)
  const initialRevision = chatId && projects.chatPinRevision(chatId)
  const current = () => mounted && workspace === projects.activeWorkspace && from === router.currentRoute.value
    && path === props.path && chatId === props.chatId && (!props.modal || (viewer.isOpen && viewer.path === path && !viewer.isDirty))
  const title = await askPrompt(inChat
    ? t('Save a copy to Home and pin it in this chat. The original file stays unchanged.')
    : t('Save a copy of this HTML file to Home.'), {
    title: t('Create artifact'), value: file.split('/').pop()?.replace(/\.html?$/i, ''),
  })
  if (!title || !current()) return
  busy.value = true
  let saved = false
  try {
    // The import endpoint uses the HTML viewer's resolver for relative paths.
    // The pin endpoint only supports exact paths and would reject short links.
    const project = chatId && projects.projectFor(chatId)
    const item = await createArtifact(workspace, title, {
      path: file, origin_chat_id: chatId || undefined, project_id: project ? project.project_id : undefined,
    })
    indexes.forWorkspace(workspace).update(item.id, item)
    saved = true
    if (!current()) return
    if (inChat && chatId) {
      const target = await api.post<{ chat_id: string; path: string }>(artifactUrl(workspace, item.id, '/chat'))
      if (!current()) return
      const failed = t('Could not open the artifact chat. Try again.')
      if (!target.chat_id || managedArtifactId(target.path) !== item.id) throw new Error(failed)
      if (target.chat_id !== chatId) {
        // Scheduled runs and other artifact-owned chats cannot host this copy.
        if (props.modal && !await viewer.close()) return
        await router.push(`/artifacts/${item.id}`)
        return
      }
      if (projects.isChatPinPending(chatId) || projects.pinnedFileFor(chatId) !== initialPin
        || projects.chatPinRevision(chatId) !== initialRevision) throw new Error(failed)
      // A shared preview normally closes when a remote pin changes. Keep this
      // one open until the local write succeeds, without reopening a closed tab.
      const shared = props.modal && viewer.sharedPinChatId === chatId
      if (shared) viewer.sharedPinChatId = ''
      if (!await projects.pinFile(chatId, target.path) || projects.pinnedFileFor(chatId) !== target.path) {
        if (shared && current()) {
          if (projects.pinnedFileFor(chatId) === initialPin) viewer.sharedPinChatId = chatId
          else await viewer.close()
        }
        throw new Error(failed)
      }
      if (props.modal && current()) await viewer.openSharedPin(target.path, chatId)
      return
    }
    if (props.modal && !await viewer.close()) return
    await router.push(`/artifacts/${item.id}`)
  } catch (e) {
    if (workspace === projects.activeWorkspace) projects.pushErrorToast(saved ? t('Saved to Home') : t('Could not create artifact'), apiErrorMessage(e))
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
