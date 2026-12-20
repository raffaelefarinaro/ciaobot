<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useEventListener, useStorage } from '@vueuse/core'
import { useRoute, useRouter } from 'vue-router'
import { t } from '@/i18n'
import { api } from '../lib/api'
import { artifactPreview, artifactRefreshFailed, artifactUrl, createArtifact, type Artifact } from '../lib/artifacts'
import { apiErrorMessage } from '../lib/errorMessage'
import { askPrompt } from '../lib/prompt'
import { formatTime } from '../lib/time'
import { useProjectStore } from '../stores/projects'
import AppIcon from './AppIcon.vue'

const props = defineProps<{ workspace: string; home?: boolean }>()
const projects = useProjectStore()
const projectNames = computed(() => new Map(projects.workspaceProjects.map(p => [p.project_id, p.name])))
const router = useRouter()
const route = useRoute()
const query = ref('')
const project = computed({
  get: () => typeof route.query.project_id === 'string' ? route.query.project_id : '',
  set: value => { void router.replace({ query: { ...route.query, project_id: value || undefined } }) },
})
const list = useStorage('ciao.artifacts.list', false)
const items = ref<Artifact[] | null>(null)
const archived = ref(false)
const loading = ref(false)
const loadError = ref('')
const actionError = ref('')
const busy = ref('')
const visible = computed(() => {
  const term = query.value.trim().toLocaleLowerCase()
  return items.value?.filter(a => props.home
    ? a.saved && !a.archived
    : a.archived === archived.value && (!project.value || project.value === a.project_id)
      && (!term || `${a.title} ${a.summary}`.toLocaleLowerCase().includes(term))) ?? []
})
function failed(item: Artifact) {
  return item.schedules?.some(schedule => artifactRefreshFailed(schedule.status))
}

async function load() {
  if (loading.value || busy.value) return
  loading.value = true
  loadError.value = ''
  try {
    const result = await api.get<{ artifacts: Artifact[] }>(artifactUrl(props.workspace))
    items.value = result.artifacts
  } catch (e) {
    loadError.value = apiErrorMessage(e)
  } finally { loading.value = false }
}
onMounted(load)
function refreshVisible() {
  if (!document.hidden) void load()
}
useEventListener(window, 'focus', refreshVisible)
useEventListener(document, 'visibilitychange', refreshVisible)

async function create() {
  const title = await askPrompt(t('Artifact title'), { title: t('New artifact') })
  if (!title || projects.activeWorkspace !== props.workspace) return
  actionError.value = ''
  busy.value = 'new'
  const from = router.currentRoute.value
  try {
    const item = await createArtifact(props.workspace, title, project.value ? { project_id: project.value } : undefined)
    if (projects.activeWorkspace === props.workspace && from === router.currentRoute.value) {
      await router.push(`/artifacts/${item.id}`)
    }
  } catch (e) {
    actionError.value = apiErrorMessage(e)
  } finally { busy.value = '' }
}

async function toggle(item: Artifact) {
  busy.value = item.id
  actionError.value = ''
  try {
    const updated = await api.patch<Artifact>(artifactUrl(props.workspace, item.id), { saved: !item.saved })
    const current = items.value?.find(a => a.id === item.id)
    if (current) Object.assign(current, updated)
  } catch (e) {
    actionError.value = apiErrorMessage(e)
  } finally { busy.value = '' }
}
</script>

<template>
  <section v-if="!home || visible.length || loadError" class="art-gallery" :aria-label="home ? t('Saved to Home') : t('Artifacts')">
    <header>
      <h2>{{ home ? t('Saved to Home') : t('Artifacts') }}</h2>
      <button v-if="!home" class="btn-small" :aria-pressed="archived" @click="archived = !archived">
        {{ archived ? t('Show active') : t('Archived') }}
      </button>
      <button v-if="visible.length" class="btn-icon" :title="list ? t('Grid view') : t('List view')"
        :aria-label="list ? t('Grid view') : t('List view')" @click="list = !list">
        <AppIcon :name="list ? 'grid' : 'list'" :size="18" />
      </button>
      <RouterLink v-if="home" class="btn-small" to="/artifacts">{{ t('Add') }}</RouterLink>
      <button v-else-if="!archived" class="btn-primary btn-small" :disabled="!!busy" @click="create">{{ t('New artifact') }}</button>
    </header>
    <div v-if="!home" class="filters">
      <input v-model="query" type="search" :aria-label="t('Search artifacts')" :placeholder="t('Search artifacts')" />
      <select v-model="project" :aria-label="t('Project')">
        <option value="">{{ t('All projects') }}</option>
        <option v-for="option in projects.workspaceProjects" :key="option.project_id" :value="option.project_id">{{ option.name }}</option>
      </select>
    </div>
    <p v-if="loadError" role="alert">{{ t('Could not load artifacts.') }} {{ loadError }}
      <button class="btn-small" @click="load">{{ t('Retry') }}</button>
    </p>
    <p v-else-if="loading && !items" role="status">{{ t('Loading artifacts…') }}</p>
    <p v-else-if="!home && !visible.length && (query || project)" class="hint">
      {{ t('No matching artifacts.') }} <button class="btn-small" @click="query = ''; project = ''">{{ t('Clear filters') }}</button>
    </p>
    <p v-else-if="!visible.length" class="hint">{{ archived ? t('No archived artifacts.') : t('Create an artifact here or open an HTML file in chat and choose Create artifact.') }}</p>
    <p v-if="actionError" role="alert">{{ actionError }}</p>
    <div :class="list ? 'rows' : 'tiles'">
      <div v-for="item in visible" :key="item.id" class="entry">
        <RouterLink class="open" :to="`/artifacts/${item.id}`" :title="item.title">
          <span v-if="!list" class="thumbnail" aria-hidden="true">
            <iframe :src="artifactPreview(workspace, item, true)" sandbox="" loading="lazy"
              tabindex="-1" inert :title="item.title" />
          </span>
          <span class="description">
            <strong>{{ item.title }}</strong>
            <span v-if="failed(item)" class="failed"><AppIcon name="warning" />{{ t('Last update failed') }}</span>
            <span v-if="item.summary" class="summary">{{ item.summary }}</span>
          </span>
          <time :datetime="item.updated_at">{{ t('Last updated {time}').replace('{time}', formatTime(item.updated_at)) }}</time>
        </RouterLink>
        <RouterLink v-if="projectNames.has(item.project_id)" class="project-link"
          :to="`/project/${item.project_id}`" :title="projectNames.get(item.project_id)">
          <span><AppIcon name="folder" :size="14" /><span>{{ projectNames.get(item.project_id) }}</span></span>
        </RouterLink>
        <RouterLink v-if="!home && !item.archived" class="manage"
          :to="{ path: `/artifacts/${item.id}`, query: { manage: '1' } }">{{ t('Manage') }}</RouterLink>
        <button v-if="!home && !item.archived" class="save" :disabled="!!busy || loading" :aria-pressed="item.saved"
          :aria-label="`${item.saved ? t('Remove from Home') : t('Save to Home')}: ${item.title}`"
          @click="toggle(item)">
          <AppIcon v-if="item.saved" name="check" />{{ item.saved ? t('Saved') : t('Save to Home') }}
        </button>
      </div>
    </div>
  </section>
</template>

<style scoped>
.art-gallery { container-type: inline-size; }
.filters { display: flex; flex-wrap: wrap; gap: var(--space-2); margin: var(--space-2) 0 var(--space-4); }
.filters > * { flex: 1 1 180px; min-width: 0; max-width: 100%; min-height: var(--touch); padding-inline: var(--space-3); font-size: var(--text-lg); background: var(--bg2); color: var(--fg); border: 1px solid var(--border); border-radius: var(--radius); }
.filters input { flex-grow: 2; }
header, .rows .entry, .rows .open, .save { display: flex; align-items: center; gap: var(--space-2); }
header { flex-wrap: wrap; margin-bottom: var(--space-2); }
h2 { font-size: var(--text-lg); margin: 0 auto 0 0; }
button, .btn-small { min-height: var(--touch); min-width: var(--touch); }
.tiles { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 178px), 1fr)); gap: var(--space-4); }
@container (width < 380px) {
  .tiles { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--space-3); }
  .rows .entry { flex-wrap: wrap; }
  .rows .entry .open { flex-basis: 100%; }
}
.entry, a { min-width: 0; }
.entry a { display: flex; min-height: var(--touch); color: var(--fg); text-decoration: none; border-radius: var(--radius); }
.open { flex: 1; }
.entry a:hover, .save:hover, .save[aria-pressed=true] { color: var(--accent); }
.tiles .open { flex-direction: column; gap: var(--space-1); }
.entry .project-link, .entry .manage { display: inline-flex; align-items: center; max-width: 100%; min-width: var(--touch); font-size: var(--text-sm); }
.project-link > span { display: inline-flex; max-width: 100%; align-items: center; gap: var(--space-1); padding: 4px var(--space-2); border-radius: var(--radius); background: color-mix(in srgb, var(--accent) 11%, var(--bg2)); color: var(--accent); font-weight: 600; }
.project-link > span > span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.project-link svg { flex-shrink: 0; }
.project-link:hover > span { text-decoration: underline; text-underline-offset: 3px; }
.entry .manage { color: var(--fg2); margin-inline-end: var(--space-2); font-weight: 600; }
.tiles .project-link { display: flex; width: fit-content; }
.tiles .save { display: inline-flex; }
.thumbnail { position: relative; display: block; aspect-ratio: 1; overflow: hidden; margin-bottom: var(--space-1); border-radius: var(--radius); background: white; border: 1px solid var(--border); }
a:hover .thumbnail { border-color: var(--accent); }
iframe { position: absolute; inset: 0; width: 300%; height: 300%; transform: scale(0.333333); transform-origin: top left; pointer-events: none; border: none; }
.description { min-width: 0; flex: 1; }
strong { display: block; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; font-size: var(--text-base); }
.failed, .summary { margin-top: var(--space-1); font-size: var(--text-sm); line-height: 1.45; }
.failed { display: flex; gap: var(--space-1); align-items: center; color: var(--error-text); }
.summary { display: -webkit-box; overflow: hidden; overflow-wrap: anywhere; -webkit-line-clamp: 2; -webkit-box-orient: vertical; color: var(--fg2); }
time { font-size: var(--text-sm); color: var(--fg2); font-variant-numeric: tabular-nums; text-wrap: pretty; }
.rows .entry { border-bottom: 1px solid var(--border); padding-block: var(--space-2); flex-wrap: wrap; }
.rows .open { flex-basis: min(100%, 300px); flex-wrap: wrap; }
.rows .description { flex-basis: 130px; }
.save { cursor: pointer; color: var(--fg2); background: transparent; border: none; font-size: var(--text-sm); font-weight: 600; }
.save:disabled { cursor: not-allowed; color: var(--fg3); }
</style>
