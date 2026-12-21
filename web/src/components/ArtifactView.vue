<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useIntervalFn } from '@vueuse/core'
import { useRoute, useRouter } from 'vue-router'
import { t } from '@/i18n'
import { api } from '../lib/api'
import { artifactRefreshFailed, artifactUrl, createArtifact, type Artifact, type ArtifactChanges, type ArtifactRevision } from '../lib/artifacts'
import { askConfirm } from '../lib/confirm'
import { askPrompt } from '../lib/prompt'
import { apiErrorMessage } from '../lib/errorMessage'
import { formatTime } from '../lib/time'
import { useProjectStore } from '../stores/projects'
import { useFileViewerStore } from '../stores/fileViewer'
import AppIcon from './AppIcon.vue'
import ArtifactGallery from './ArtifactGallery.vue'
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
const query = ref('')
const project = computed({
  get: () => typeof route.query.project_id === 'string' ? route.query.project_id : '',
  set: value => { void router.replace({ query: { ...route.query, project_id: value || undefined } }) },
})
const item = ref<Artifact>()
const panel = ref<'files' | 'activity' | 'manage' | ''>('')
const busy = ref(false)
const loadError = ref('')
const actionError = ref('')
const resume = ref(false)
const history = ref<ArtifactRevision[]>()
const historyError = ref('')
const endpoint = (suffix = '') => artifactUrl(props.workspace, props.artifactId, suffix)
const linked = computed(() => projects.workspaceProjects.find(p => p.project_id === item.value?.project_id))
const enabled = computed(() => item.value?.schedules.some(s => s.enabled))
let read = 0
let timelineRead = 0

onBeforeUnmount(() => { ++read })

async function create(project: string) {
  const from = router.currentRoute.value
  const current = () => projects.activeWorkspace === props.workspace && from === router.currentRoute.value
  const title = await askPrompt(t('Artifact title'), { title: t('New artifact') })
  if (!title || !current()) return
  actionError.value = ''
  busy.value = true
  try {
    const created = await createArtifact(props.workspace, title, project ? { project_id: project } : undefined)
    if (current()) await router.push(`/artifacts/${created.id}`)
  } catch (e) {
    actionError.value = apiErrorMessage(e)
  } finally { busy.value = false }
}

// This address is a landing route. Replace it so Back returns to the library
// or Home instead of reopening the conversation.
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
  if (await router.replace(destination)) throw new Error(failed)
  if (props.mobile && router.currentRoute.value.path === destination && projects.activeWorkspace === props.workspace
    && projects.pinnedFileFor(id) === path && !files.isOpen) {
    await files.openSharedPin(path, id)
  }
}

async function refresh() {
  if (!props.artifactId || busy.value) return
  const ticket = ++read
  const from = router.currentRoute.value
  const current = () => ticket === read && projects.activeWorkspace === props.workspace && router.currentRoute.value === from
  loadError.value = ''
  try {
    const result = await api.get<Artifact>(endpoint())
    if (!current()) return
    if (!props.manage && !result.archived && !item.value) return await openChat(result.chat_id || result.origin_chat_id, current)
    if (!item.value) panel.value = 'manage'
    item.value = result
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

async function run(action: () => Promise<void>) {
  if (busy.value || projects.activeWorkspace !== props.workspace) return
  ++read
  busy.value = true
  actionError.value = ''
  try { await action() }
  catch (e) { actionError.value = apiErrorMessage(e) }
  finally { busy.value = false }
}

function dismiss() {
  if (panel.value && panel.value !== 'manage') panel.value = 'manage'
  else return false
  return true
}
defineExpose({ title: computed(() => item.value?.title), dismiss })

function change(fields: ArtifactChanges) {
  return run(async () => {
    item.value = await api.patch<Artifact>(endpoint(), fields)
    if ('archived' in fields) {
      panel.value = 'manage'
      resume.value = false
      if (!fields.archived && !props.manage && router.currentRoute.value.path === `/artifacts/${props.artifactId}`
        && projects.activeWorkspace === props.workspace) await router.replace({ query: { manage: '1' } })
    }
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
async function archive() {
  if (await askConfirm(t('This archives the artifact and its update chats, removes it from Home and pauses linked schedules.'), {
    title: t('Archive artifact?'), confirmLabel: t('Archive'),
  })) await change({ archived: true })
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
    item.value = await api.post<Artifact>(endpoint('/restore'), { revision: row.revision, expected_revision })
    panel.value = 'manage'
  })
}
</script>

<template>
    <main class="artifact-main">
      <PaneHeader page-tag="Artifacts" compact-desktop @open-sidebar="$emit('open-sidebar')" />
      <section v-if="!artifactId" class="library">
        <ArtifactGallery :key="workspace" :workspace="workspace" :query="query" :project="project" @clear="query = ''; project = ''">
          <template #filters>
            <div class="filters">
              <input v-model="query" type="search" :aria-label="t('Search artifacts')" :placeholder="t('Search artifacts')" />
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
          <template #loading="{ list, archived }"><ArtifactSkeleton :list="list" :archived="archived" /></template>
        </ArtifactGallery>
      </section>
      <template v-else>
        <div class="controls">
          <div class="line">
            <RouterLink to="/artifacts" class="quiet"><AppIcon name="grid" />{{ t('Artifacts') }}</RouterLink>
            <template v-if="item && !item.archived">
              <button class="quiet pushed" :aria-pressed="item.saved" :disabled="busy"
                :title="item.saved ? t('Remove from Home') : t('Save to Home')" @click="change({ saved: !item.saved })">
                <AppIcon v-if="item.saved" name="check" />{{ item.saved ? t('Saved') : t('Save to Home') }}
              </button>
              <RouterLink class="btn-small" :to="`/artifacts/${item.id}`">
                <AppIcon name="comment" />{{ t('Open chat') }}
              </RouterLink>
            </template>
          </div>
          <p v-if="loadError" role="alert">{{ loadError }} <button class="btn-small" @click="refresh">{{ t('Retry') }}</button></p>
          <ArtifactSkeleton v-else-if="!item" detail />
          <p v-if="actionError" role="alert">{{ actionError }}</p>
          <template v-if="item">
            <h1>{{ item.title }}</h1>
            <div class="facts">
              <strong v-if="item.archived">{{ t('Archived') }}</strong>
              <span>{{ t('Updated') }} {{ formatTime(item.updated_at) }}</span>
              <RouterLink v-if="linked" :to="`/project/${linked.project_id}`">{{ linked.name }}</RouterLink>
            </div>
            <div class="line tools">
              <button class="quiet" :aria-expanded="panel === 'files'" @click="panel = panel === 'files' ? '' : 'files'">
                <AppIcon name="folder" />{{ t('Files') }}
              </button>
              <RouterLink v-if="!item.archived" class="quiet" :to="{ path: '/schedules', query: { artifact_id: item.id } }">
                <AppIcon name="clock" />{{ t('Keep updated') }}
              </RouterLink>
              <button class="quiet" :aria-expanded="panel === 'activity'" @click="panel = panel === 'activity' ? '' : 'activity'">
                <AppIcon name="activity" />{{ t('Activity') }}
              </button>
              <button class="quiet" :aria-expanded="panel === 'manage'" @click="panel = panel === 'manage' ? '' : 'manage'">
                {{ t('Manage') }}
              </button>
              <button class="btn-icon" :disabled="busy" :aria-label="t('Refresh')" :title="t('Refresh')" @click="refresh">
                <AppIcon name="refresh" />
              </button>
            </div>
            <div v-for="schedule in item.schedules" :key="schedule.id" class="line schedule">
              <RouterLink :to="`/schedules/${schedule.id}`">{{ schedule.name }}</RouterLink>
              <span v-if="!schedule.enabled">{{ t('Paused') }}</span>
              <span v-if="schedule.last_checked">{{ t('Last checked') }} {{ formatTime(schedule.last_checked) }}</span>
              <span v-if="schedule.status" :class="{ danger: artifactRefreshFailed(schedule.status) }">{{ schedule.status }}</span>
              <span v-if="schedule.enabled && schedule.next_run">{{ t('Next run') }} {{ formatTime(schedule.next_run) }}</span>
              <RouterLink v-if="schedule.last_chat_id" :to="`/chat/${schedule.last_chat_id}`">{{ t('Last run') }}</RouterLink>
            </div>
            <section v-if="panel === 'files'" class="drawer">
              <h2>{{ t('Files') }}</h2>
              <p>{{ item.folder }}</p>
              <button v-for="file in item.files" :key="file" class="quiet file" @click="files.open(`${item.folder}/${file}`)">
                <AppIcon name="file" />{{ file }}
              </button>
            </section>
            <section v-if="panel === 'activity'" class="drawer">
              <h2>{{ t('Activity') }}</h2>
              <p v-if="item.summary">{{ item.summary }}</p>
              <RouterLink v-if="item.origin_chat_id" class="quiet" :to="`/chat/${item.origin_chat_id}`">{{ t('Source chat') }}</RouterLink>
              <h2>{{ t('Revision history') }}</h2>
              <p v-if="historyError" role="alert">{{ historyError }} <button class="btn-small" @click="loadHistory">{{ t('Retry') }}</button></p>
              <ArtifactSkeleton v-else-if="!history" history :archived="item.archived" />
              <p v-else-if="!history.length">{{ t('No previous revisions.') }}</p>
              <div v-for="row in history" :key="row.revision" class="line revision">
                <time :datetime="row.updated_at">{{ formatTime(row.updated_at) }}</time>
                <span>{{ row.summary }}</span>
                <button v-if="!item.archived" class="btn-small pushed" :disabled="busy" @click="restore(row)">{{ t('Restore revision') }}</button>
              </div>
            </section>
            <section v-if="panel === 'manage'" class="drawer">
              <template v-if="item.archived">
                <label v-if="item.schedules.length" class="line"><input v-model="resume" type="checkbox" />{{ t('Resume schedules on restore') }}</label>
                <button class="btn-small" :disabled="busy" @click="change({ archived: false, resume_schedules: resume })">{{ t('Restore artifact') }}</button>
                <p v-if="item.schedules.length">{{ t('Remove linked schedules before deleting this artifact.') }}
                  <RouterLink class="quiet" to="/schedules">{{ t('Automations') }}</RouterLink>
                </p>
                <button v-else class="quiet danger" :disabled="busy" @click="remove">{{ t('Delete permanently') }}</button>
              </template>
              <template v-else>
                <label class="line">{{ t('Project') }}
                  <select :value="item.project_id" :disabled="busy || enabled" @change="relink">
                    <option value="">{{ t('No project') }}</option>
                    <option v-for="project in projects.workspaceProjects" :key="project.project_id" :value="project.project_id">{{ project.name }}</option>
                  </select>
                </label>
                <p>{{ enabled ? t('Pause linked schedules to change projects.') : t('Changing projects leaves the previous chat in its original project.') }}</p>
                <button class="quiet" :disabled="busy" @click="rename">{{ t('Rename') }}</button>
                <button class="quiet" :disabled="busy" @click="archive">{{ t('Archive') }}</button>
              </template>
            </section>
          </template>
        </div>
      </template>
    </main>
</template>

<style scoped>
.artifact-main { display: flex; flex: 1; min-width: 0; min-height: 0; flex-direction: column; }
.filters { display: flex; flex-wrap: wrap; gap: var(--space-2); margin: var(--space-2) 0 var(--space-4); }
.filters > * { flex: 1 1 180px; min-width: 0; max-width: 100%; min-height: var(--touch); padding-inline: var(--space-3); font-size: var(--text-lg); background: var(--bg2); color: var(--fg); border: 1px solid var(--border); border-radius: var(--radius); }
.filters input { flex-grow: 2; }
.library { width: 100%; max-width: var(--page-max); margin: 0 auto; padding: var(--space-5) var(--page-gutter); overflow: auto; }
.controls { width: 100%; max-width: 820px; margin: 0 auto; padding: var(--space-4) var(--page-gutter); overflow: auto; overflow-wrap: anywhere; }
h1 { font-size: calc(var(--text-lg) * 1.45); line-height: 1.25; letter-spacing: -0.02em; margin: var(--space-2) 0; }
h2 { font-size: var(--text-lg); margin: var(--space-3) 0; }
.line, .facts { display: flex; align-items: center; flex-wrap: wrap; gap: 0 var(--space-2); }
.facts, .schedule, p, time { color: var(--fg2); font-size: var(--text-sm); line-height: 1.55; }
.schedule, .revision, .drawer { border-top: 1px solid var(--border); }
.schedule a, .facts a { display: inline-flex; align-items: center; min-height: var(--touch); }
.pushed { margin-left: auto; }
.quiet, .btn-small { display: inline-flex; align-items: center; justify-content: center; gap: var(--space-1); min-height: var(--touch); min-width: var(--touch); }
.quiet { cursor: pointer; background: transparent; border: none; padding: 0 var(--space-1); font-size: var(--text-sm); font-weight: 600; color: var(--fg2); text-decoration: none; }
.quiet:hover, .quiet[aria-expanded=true], .quiet[aria-pressed=true] { color: var(--accent); }
.file { display: flex; text-align: left; }
.danger, [role=alert] { color: var(--error-text); }
button:disabled { color: var(--fg3); cursor: not-allowed; }
select { max-width: 100%; min-height: var(--touch); background: var(--bg2); color: var(--fg); font-size: var(--text-lg); }
label { min-height: var(--touch); }
.drawer { padding-block: var(--space-3); }
@container chat-pane (max-width: 480px) {
  .tools { gap: 0; justify-content: space-between; }
  .tools .quiet :deep(.app-icon) { display: none; }
}
</style>
