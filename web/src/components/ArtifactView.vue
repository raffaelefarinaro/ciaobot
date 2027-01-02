<script setup lang="ts">
import { vUnfold } from './workflowMotion'
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { useIntervalFn } from '@vueuse/core'
import { useRoute, useRouter } from 'vue-router'
import { t } from '@/i18n'
import { api } from '../lib/api'
import { artifactPreview, artifactRefreshFailed, artifactUrl, createArtifact, type Artifact, type ArtifactChanges, type ArtifactRevision } from '../lib/artifacts'
import { askConfirm } from '../lib/confirm'
import { askPrompt } from '../lib/prompt'
import { apiErrorMessage } from '../lib/errorMessage'
import { formatTime } from '../lib/time'
import { useProjectStore } from '../stores/projects'
import { useFileViewerStore } from '../stores/fileViewer'
import { useArtifactIndexes } from '../composables/useArtifactIndex'
import { useArtifactActions } from '../composables/useArtifactActions'
import ListSearch from './ListSearch.vue'
import AppIcon from './AppIcon.vue'
import ArtifactGallery from './ArtifactGallery.vue'
import ArtifactLink from './ArtifactLink.vue'
import ArtifactSkeleton from './ArtifactSkeleton.vue'
import PaneHeader from './PaneHeader.vue'

// ChatLayout keys this surface by workspace and id. Late reads can only update
// the instance that started them, even across a workspace change.
const props = defineProps<{
  workspace: string
  artifactId: string
  manage?: boolean
  mobile?: boolean
}>()
const emit = defineEmits<{ 'open-sidebar': []; opening: [] }>()
const projects = useProjectStore()
const files = useFileViewerStore()
const router = useRouter()
const route = useRoute()
const project = computed({
  get: () => typeof route.query.project_id === 'string' ? route.query.project_id : '',
  set: value => { void router.replace({ query: { ...route.query, project_id: value || undefined } }) },
})
const snapshot = ref<Artifact>()
const preview = ref<HTMLIFrameElement>()
const panel = ref<'files' | 'activity' | 'manage' | ''>('')
const trigger = ref<HTMLButtonElement>()
const closeButton = ref<HTMLButtonElement>()
const working = ref(false)
const actions = useArtifactActions(props.workspace)
const busy = computed(() => working.value || actions.locked(props.artifactId))
const loadError = ref('')
const actionError = ref('')
const resume = ref(false)
const history = ref<ArtifactRevision[]>()
const historyError = ref('')
const endpoint = (suffix = '') => artifactUrl(props.workspace, props.artifactId, suffix)
const index = useArtifactIndexes().forWorkspace(props.workspace)
const item = computed(() => snapshot.value && index.display(snapshot.value))
const discussionId = computed(() => item.value?.chat_id || item.value?.origin_chat_id || '')
const pending = computed(() => index.pending.has(props.artifactId))
const linked = computed(() => projects.workspaceProjects.find(p => p.project_id === item.value?.project_id))
const enabled = computed(() => item.value?.schedules.some(s => s.enabled))
let read = 0
let timelineRead = 0

onBeforeUnmount(() => { ++read })
watch(index.changed, result => {
  if (!result || result.id !== props.artifactId) return
  ++read
  if (snapshot.value?.archived !== result.archived) {
    dismiss()
    resume.value = false
  }
  snapshot.value = result
}, { flush: 'sync' })

async function create(project: string) {
  const from = router.currentRoute.value
  const current = () => projects.activeWorkspace === props.workspace && from === router.currentRoute.value
  const title = await askPrompt(t('Artifact title'), { title: t('New artifact') })
  if (!title || !current()) return
  actionError.value = ''
  working.value = true
  try {
    const created = await createArtifact(props.workspace, title, project ? { project_id: project } : undefined)
    index.update(created.id, created)
    if (current()) await router.push(`/artifacts/${created.id}`)
  } catch (e) {
    actionError.value = apiErrorMessage(e)
  } finally { working.value = false }
}

function discuss() {
  const artifact = item.value
  if (!artifact || artifact.archived) return
  const from = router.currentRoute.value
  return run(async () => {
    const ticket = read
    await openChat(discussionId.value, () => ticket === read && projects.activeWorkspace === props.workspace &&
      router.currentRoute.value === from)
  })
}

async function openChat(previousId: string, current: () => boolean) {
  const previous = previousId && projects.chatById(previousId)
  const initialPin = previous ? projects.pinnedFileFor(previousId) : undefined
  const initialRevision = previous ? projects.chatPinRevision(previousId) : undefined
  const { chat_id: id, path } = await api.post<{ chat_id: string; path: string }>(endpoint('/chat'))
  if (!current()) return
  const failed = t('Could not open the artifact chat. Try again.')
  if (!id || !path) throw new Error(failed)
  await projects.ensureChatInfo(id)
  if (!current()) return
  const chat = projects.chatById(id)
  if (!chat || chat.archived || chat.local === false || projects.projectFor(id)?.workspace !== props.workspace) {
    throw new Error(failed)
  }
  // A newly created chat is already pinned. Reopening a discussion after a
  // different file took its place uses the ordinary revision-checked write.
  // Never retry a conflict or open over a newer pin delivered by the socket.
  if (projects.isChatPinPending(id)) throw new Error(failed)
  const pin = projects.pinnedFileFor(id)
  if (pin !== path) {
    if (previous && previousId === id && (pin !== initialPin || projects.chatPinRevision(id) !== initialRevision)) throw new Error(failed)
    if (!await projects.pinFile(id, path)) throw new Error(failed)
  }
  if (!current()) return
  if (projects.pinnedFileFor(id) !== path) throw new Error(failed)
  emit('opening')
  const destination = `/chat/${encodeURIComponent(id)}`
  if (await router.push(destination)) throw new Error(failed)
  if (props.mobile && router.currentRoute.value.path === destination && projects.activeWorkspace === props.workspace
    && projects.pinnedFileFor(id) === path && !files.isOpen) {
    await files.openSharedPin(path, id)
  }
}

async function refresh() {
  if (!props.artifactId || working.value || (item.value && busy.value)) return
  const ticket = ++read
  const from = router.currentRoute.value
  const current = () => ticket === read && projects.activeWorkspace === props.workspace && router.currentRoute.value === from
  loadError.value = ''
  try {
    const result = await api.get<Artifact>(endpoint())
    if (!current()) return
    const manage = props.manage && !item.value
    if (result.archived !== item.value?.archived) resume.value = false
    snapshot.value = result
    if (manage && !pending.value) await openPanel()
  } catch (e) {
    if (ticket === read) loadError.value = apiErrorMessage(e)
  }
}
watch(() => projects.bootstrapped, ready => { if (ready) void refresh() }, { immediate: true })
useIntervalFn(() => {
  if (item.value && !document.hidden && !loadError.value) void refresh()
}, 30000)

async function loadHistory() {
  const ticket = ++timelineRead
  historyError.value = ''
  history.value = undefined
  try {
    const result = await api.get<{ history: ArtifactRevision[] }>(endpoint('/history'))
    if (ticket === timelineRead) history.value = result.history
  } catch (e) {
    if (ticket === timelineRead) historyError.value = apiErrorMessage(e)
  }
}
watch([panel, () => item.value?.revision], () => {
  if (panel.value === 'activity') void loadHistory()
})

async function run(action: () => Promise<unknown>) {
  if (busy.value || projects.activeWorkspace !== props.workspace) return
  ++read
  working.value = true
  actionError.value = ''
  try { await action() }
  catch (e) { actionError.value = apiErrorMessage(e) }
  finally { working.value = false }
}

async function openPanel() {
  panel.value = 'manage'
  await nextTick()
  closeButton.value?.focus()
}
function dismiss() {
  if (!panel.value) return false
  panel.value = ''
  trigger.value?.focus()
  return true
}
defineExpose({ title: computed(() => item.value?.title), dismiss })

function change(fields: ArtifactChanges) {
  return run(async () => {
    await index.write(api.patch<Artifact>(endpoint(), fields))
  })
}
async function rename() {
  const title = await askPrompt(t('Artifact title'), { title: t('Rename artifact'), value: item.value?.title, confirmLabel: t('Rename') })
  if (title && title !== item.value?.title) await change({ title })
}
function relink(event: Event) {
  const select = event.target as HTMLSelectElement
  const project_id = select.value
  select.value = item.value?.project_id || ''
  void change({ project_id })
}
function setArchived(target: boolean) {
  if (!item.value || busy.value) return
  actionError.value = ''
  actions.setArchived(item.value, target, resume.value)
  dismiss()
}
async function remove() {
  if (!item.value?.archived || item.value.schedules.length) return
  if (!await askConfirm(t('All files and revision history will be permanently deleted. This cannot be undone.'), {
    title: t('Delete {title}?').replace('{title}', () => item.value!.title),
    confirmLabel: t('Delete permanently'), destructive: true,
  })) return
  const from = router.currentRoute.value
  await run(async () => {
    await api.del(`${endpoint()}&confirm=${encodeURIComponent(props.artifactId)}`)
    index.update(props.artifactId)
    if (router.currentRoute.value === from && projects.activeWorkspace === props.workspace) await router.replace('/artifacts')
  })
}
async function restore(row: ArtifactRevision) {
  const expected_revision = item.value?.revision
  if (!expected_revision) return
  if (!await askConfirm(t('Replace the current HTML and JSON? Images and the README stay unchanged.'), {
    title: t('Restore revision from {date}?').replace('{date}', formatTime(row.updated_at)), confirmLabel: t('Restore revision'),
  })) return
  await run(async () => {
    await index.write(api.post<Artifact>(endpoint('/restore'), { revision: row.revision, expected_revision }))
    dismiss()
  })
}
</script>

<template>
    <main class="artifact-main">
      <PaneHeader page-tag="Artifacts" compact-desktop @open-sidebar="$emit('open-sidebar')" />
      <section v-if="!artifactId" class="library">
        <ArtifactGallery :key="workspace" :workspace="workspace" :project="project" @clear="project = ''">
          <template #filters>
            <div class="filters">
              <ListSearch scope="artifacts" />
              <select v-model="project" :aria-label="t('Project')">
                <option value="">{{ t('All projects') }}</option>
                <option v-for="option in projects.workspaceProjects" :key="option.project_id" :value="option.project_id">{{ option.name }}</option>
              </select>
            </div>
          </template>
          <template #create="{ disabled }">
            <button class="btn-primary btn-small" :disabled="busy || disabled" @click="create(project)">{{ t('New artifact') }}</button>
          </template>
          <template #create-error><p v-if="actionError" role="alert">{{ actionError }}</p></template>
        </ArtifactGallery>
      </section>
      <template v-else>
        <div class="controls">
          <p v-if="loadError" role="alert">{{ loadError }} <button class="btn-small" @click="refresh">{{ t('Retry') }}</button>
            <RouterLink v-if="!item" class="quiet" to="/artifacts">{{ t('Artifacts') }}</RouterLink>
          </p>
          <ArtifactSkeleton v-else-if="!item" detail />
          <p v-if="actionError" role="alert">{{ actionError }}</p>
          <template v-if="item">
            <header class="toolbar">
              <RouterLink to="/artifacts" class="quiet" :aria-label="t('Artifacts')" :title="t('Artifacts')"><AppIcon name="list" :size="18" /></RouterLink>
              <div class="identity">
                <h1>
                  <template v-if="item.archived">{{ item.title }}</template>
                  <button v-else class="quiet title" :disabled="busy" :title="t('Rename artifact')" @click="rename">
                    <span>{{ item.title }}</span><AppIcon name="edit" />
                  </button>
                </h1>
                <div class="facts">
                  <strong v-if="item.archived">{{ t('Archived') }}</strong>
                  <RouterLink v-if="linked" :to="`/project/${linked.project_id}`"><AppIcon name="folder" />{{ linked.name }}</RouterLink>
                  <time :datetime="item.updated_at">{{ t('Last updated {time}').replace('{time}', formatTime(item.updated_at)) }}</time>
                </div>
              </div>
              <div class="line tools">
                <template v-if="!item.archived">
                  <button class="quiet" :aria-pressed="item.saved" :disabled="busy"
                    :aria-label="item.saved ? t('Unpin from Home') : t('Pin to Home')"
                    :title="item.saved ? t('Unpin from Home') : t('Pin to Home')" @click="run(() => actions.pin(item!))">
                    <AppIcon name="pin" :size="18" />
                  </button>
                  <button class="btn-small" :disabled="busy" @click="discuss">
                    <AppIcon name="comment" />{{ discussionId ? t('Open chat') : t('Start chat') }}
                  </button>
                </template>
                <template v-else>
                  <label v-if="item.schedules.length" class="line"><input v-model="resume" type="checkbox" />{{ t('Resume schedules on restore') }}</label>
                  <button class="btn-small" :disabled="busy" @click="setArchived(false)">{{ t('Restore artifact') }}</button>
                </template>
                <button ref="trigger" class="btn-small" :disabled="pending" :aria-expanded="!!panel" @click="panel ? dismiss() : openPanel()">
                  {{ t('Manage') }}
                </button>
              </div>
            </header>
            <ArtifactLink :key="artifactPreview(workspace, item)" :frame="preview" />
            <div class="workbench">
              <iframe ref="preview" sandbox="allow-scripts" referrerpolicy="no-referrer" :title="item.title" :src="artifactPreview(workspace, item)" />
              <aside v-if="panel" :aria-label="t('Manage')">
                <div class="line panel-heading">
                  <h2>{{ t('Manage') }}</h2>
                  <button class="quiet pushed" :disabled="busy" :aria-label="t('Refresh')" :title="t('Refresh')" @click="refresh">
                    <AppIcon name="refresh" />
                  </button>
                  <button ref="closeButton" class="quiet" :aria-label="t('Close')" @click="dismiss"><AppIcon name="close" /></button>
                </div>
                <button class="quiet disclosure" :aria-expanded="panel === 'files'" @click="panel = panel === 'files' ? 'manage' : 'files'">
                  <AppIcon name="folder" />{{ t('Files') }}<AppIcon class="pushed" name="chevron" />
                </button>
                <section v-if="panel === 'files'" v-unfold class="drawer">
                  <p>{{ item.folder }}</p>
                  <button v-for="file in item.files" :key="file" class="quiet file" @click="files.open(`${item.folder}/${file}`)">
                    <AppIcon name="file" />{{ file }}
                  </button>
                </section>
                <button class="quiet disclosure" :aria-expanded="panel === 'activity'" @click="panel = panel === 'activity' ? 'manage' : 'activity'">
                  <AppIcon name="activity" />{{ t('Activity') }}<AppIcon class="pushed" name="chevron" />
                </button>
                <section v-if="panel === 'activity'" v-unfold class="drawer">
                  <p v-if="item.summary">{{ item.summary }}</p>
                  <RouterLink v-if="item.origin_chat_id" class="quiet" :to="`/chat/${item.origin_chat_id}`">{{ t('Source chat') }}</RouterLink>
                  <h3>{{ t('Revision history') }}</h3>
                  <p v-if="historyError" role="alert">{{ historyError }} <button class="btn-small" @click="loadHistory">{{ t('Retry') }}</button></p>
                  <ArtifactSkeleton v-else-if="!history" history :archived="item.archived" />
                  <p v-else-if="!history.length">{{ t('No previous revisions.') }}</p>
                  <div v-for="row in history" :key="row.revision" class="line revision">
                    <time :datetime="row.updated_at">{{ formatTime(row.updated_at) }}</time>
                    <span>{{ row.summary }}</span>
                    <button v-if="!item.archived" class="btn-small pushed" :disabled="busy" @click="restore(row)">{{ t('Restore revision') }}</button>
                  </div>
                </section>
                <section v-if="!item.archived || item.schedules.length" class="settings">
                  <h3>{{ t('Automatic updates') }}</h3>
                  <RouterLink v-if="!item.archived" class="quiet" :to="{ path: '/schedules', query: { artifact_id: item.id } }">
                    <AppIcon name="clock" />{{ t('Keep updated') }}
                  </RouterLink>
                  <div v-for="schedule in item.schedules" :key="schedule.id" class="line schedule">
                    <RouterLink :to="`/schedules/${schedule.id}`">{{ schedule.name }}</RouterLink>
                    <span v-if="!schedule.enabled">{{ t('Paused') }}</span>
                    <span v-if="schedule.last_checked">{{ t('Last checked') }} {{ formatTime(schedule.last_checked) }}</span>
                    <span v-if="schedule.status" :class="{ danger: artifactRefreshFailed(schedule.status) }">{{ schedule.status }}</span>
                    <span v-if="schedule.enabled && schedule.next_run">{{ t('Next run') }} {{ formatTime(schedule.next_run) }}</span>
                    <RouterLink v-if="schedule.last_chat_id" :to="`/chat/${schedule.last_chat_id}`">{{ t('Last run') }}</RouterLink>
                  </div>
                </section>
                <section v-if="!item.archived" class="settings">
                  <label class="line">{{ t('Project') }}
                    <select :value="item.project_id" :disabled="busy || enabled" @change="relink">
                      <option value="">{{ t('No project') }}</option>
                      <option v-for="project in projects.workspaceProjects" :key="project.project_id" :value="project.project_id">{{ project.name }}</option>
                    </select>
                  </label>
                  <p>{{ enabled ? t('Pause linked schedules to change projects.') : t('Changing projects leaves the previous chat in its original project.') }}</p>
                </section>
                <footer class="settings">
                  <button v-if="!item.archived" class="quiet" :disabled="busy" @click="setArchived(true)"><AppIcon name="archive" />{{ t('Archive') }}</button>
                  <p v-else-if="item.schedules.length">{{ t('Remove linked schedules before deleting this artifact.') }}
                    <RouterLink class="quiet" to="/schedules">{{ t('Automations') }}</RouterLink>
                  </p>
                  <button v-else class="quiet danger" :disabled="busy" @click="remove">{{ t('Delete permanently') }}</button>
                </footer>
              </aside>
            </div>
          </template>
        </div>
      </template>
    </main>
</template>

<style scoped>
.artifact-main { display: flex; flex: 1; min-width: 0; min-height: 0; flex-direction: column; }
.filters { display: flex; flex-wrap: wrap; gap: var(--space-2); margin: var(--space-2) 0 var(--space-4); }
.filters select { flex: 1 1 180px; min-width: 0; padding-inline: var(--space-3); border: 1px solid var(--border); border-radius: var(--radius); }
.library { width: 100%; max-width: var(--page-max); margin: 0 auto; padding: var(--space-5) var(--page-gutter); overflow: auto; }
.controls { flex: 1; min-height: 0; display: flex; flex-direction: column; overflow: auto; overflow-wrap: anywhere; container: artifact / inline-size; }
.toolbar { display: flex; align-items: center; gap: var(--space-2); padding: var(--space-2) var(--space-4); border-bottom: 1px solid var(--border); }
.identity { flex: 1; min-width: 0; }
h1, h2 { font-size: var(--text-lg); line-height: 1.25; margin: 0; }
h3, label { font-size: var(--text-sm); font-weight: 600; margin: 0; }
.identity .title { max-width: 100%; padding: 0; font: inherit; color: var(--fg); }
.title span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.title :deep(svg) { color: var(--fg2); flex: none; }
.tools { justify-content: flex-end; }
.tools [aria-pressed=true] :deep(svg) { fill: currentColor; }
.workbench { flex: 1; display: flex; min-height: min(18rem, 65%); }
iframe { flex: 1; min-width: 0; min-height: 0; border: none; background: white; }
aside { width: min(24rem, 44%); overflow: auto; padding-inline: var(--space-4); border-left: 1px solid var(--border); }
.panel-heading { position: sticky; top: 0; background: var(--bg); padding-block: var(--space-1); z-index: 1; }
.settings, .revision { padding-block: var(--space-3); border-top: 1px solid var(--border); }
.settings select { width: 100%; margin-top: var(--space-2); padding-inline: var(--space-2); border: 1px solid var(--border); border-radius: var(--radius); }
.settings p, .drawer p { margin: var(--space-2) 0; }
.quiet.disclosure { width: 100%; justify-content: flex-start; gap: var(--space-2); border-top: 1px solid var(--border); color: var(--fg); }
.disclosure[aria-expanded=true] :deep(.pushed) { transform: rotate(90deg); }
.line, .facts { display: flex; align-items: center; flex-wrap: wrap; gap: 0 var(--space-2); }
.facts, .schedule, p, time { color: var(--fg2); font-size: var(--text-sm); line-height: 1.55; }
.schedule a, .facts a { display: inline-flex; gap: var(--space-1); align-items: center; min-height: var(--touch); }
.facts a { max-width: 100%; }
.pushed { margin-left: auto; }
.quiet, .btn-small { display: inline-flex; align-items: center; justify-content: center; gap: var(--space-1); min-height: var(--touch); min-width: var(--touch); }
.quiet { cursor: pointer; background: transparent; border: none; padding: 0 var(--space-1); font-size: var(--text-sm); font-weight: 600; color: var(--fg2); text-decoration: none; }
.quiet:hover, .quiet[aria-expanded=true], .quiet[aria-pressed=true] { color: var(--accent); }
.file { display: flex; text-align: left; max-width: 100%; overflow-wrap: anywhere; }
.danger, [role=alert] { color: var(--error-text); }
button:disabled { color: var(--fg3); cursor: not-allowed; }
select { max-width: 100%; min-height: var(--touch); background: var(--bg2); color: var(--fg); font-size: var(--text-lg); }
label { min-height: var(--touch); }
.drawer { padding-block: var(--space-3); }
@media (pointer: fine) {
  .identity .title, .facts a { min-height: 1.5rem; }
}
@container artifact (max-width: 740px) {
  .toolbar { flex-wrap: wrap; gap: 0; padding: var(--space-1) var(--space-2); }
  .tools { width: 100%; }
  .workbench { flex-direction: column; }
  iframe { width: 100%; }
  aside { width: 100%; height: 73%; border-left: none; border-top: 1px solid var(--border); }
}
</style>
