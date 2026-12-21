<script setup lang="ts">
import { computed, defineAsyncComponent, h, ref, watch } from 'vue'
import { useEventListener, useStorage } from '@vueuse/core'
import { t } from '@/i18n'
import { api } from '../lib/api'
import { artifactPreview, artifactRefreshFailed, artifactUrl, type Artifact } from '../lib/artifacts'
import { apiErrorMessage } from '../lib/errorMessage'
import { formatTime } from '../lib/time'
import { useProjectStore } from '../stores/projects'
import AppIcon from './AppIcon.vue'
import SkeletonLoader from './SkeletonLoader.vue'

const HomeArtifactPicker = defineAsyncComponent({
  loader: () => import('./HomeArtifactPicker.vue'),
  delay: 0,
  loadingComponent: () => h(SkeletonLoader, { label: t('Loading artifacts…'), count: 2 }),
  errorComponent: () => h('p', { role: 'alert' }, t('Could not load artifacts.')),
})

const props = defineProps<{ workspace: string; home?: boolean; query?: string; project?: string }>()
defineEmits<{ clear: [] }>()
const projects = useProjectStore()
const projectNames = computed(() => new Map(projects.workspaceProjects.map(p => [p.project_id, p.name])))
const list = useStorage('ciao.artifacts.list', false)
const items = ref<Artifact[] | null>(null)
const archived = ref(false)
const loading = ref(false)
const loadError = ref('')
const actionError = ref('')
const busy = ref('')
const picker = ref<HTMLDialogElement>()
const add = ref<HTMLButtonElement>()
const picking = ref<symbol>()
function openPicker() {
  picking.value = Symbol()
  picker.value?.showModal()
}
function dismiss() {
  if (!picking.value || projects.activeWorkspace !== props.workspace || !add.value?.isConnected) return
  picking.value = undefined
  actionError.value = ''
  picker.value?.close()
  add.value.focus()
}
const available = computed(() => items.value?.filter(a => !a.archived && !a.saved) ?? [])
const visible = computed(() => {
  const term = props.query?.trim().toLocaleLowerCase()
  return items.value?.filter(a => props.home
    ? a.saved && !a.archived
    : a.archived === archived.value && (!props.project || props.project === a.project_id)
      && (!term || `${a.title} ${a.summary}`.toLocaleLowerCase().includes(term))) ?? []
})
function failed(item: Artifact) {
  return item.schedules?.some(schedule => artifactRefreshFailed(schedule.status))
}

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
  if (busy.value || loading.value) return
  const session = picking.value
  const currentPicker = () => session === picking.value && picker.value?.open && projects.activeWorkspace === props.workspace
  busy.value = item.id
  actionError.value = ''
  try {
    const updated = await api.patch<Artifact>(artifactUrl(props.workspace, item.id), { saved: !item.saved })
    const current = items.value?.find(a => a.id === item.id)
    if (current) Object.assign(current, updated)
    // Persist the result across dismiss/reopen, but only its owner can close or report an error.
    if (currentPicker()) dismiss()
  } catch (e) {
    if (!props.home || currentPicker()) actionError.value = apiErrorMessage(e)
  } finally { busy.value = '' }
}
</script>

<template>
  <section v-if="!home || !items || visible.length || available.length || picking || loadError" class="art-gallery" :aria-label="home ? t('Saved to Home') : t('Artifacts')">
    <header>
      <h2>{{ home ? t('Saved to Home') : t('Artifacts') }}</h2>
      <button v-if="!home" class="btn-small" :aria-pressed="archived" @click="archived = !archived">
        {{ archived ? t('Show active') : t('Archived') }}
      </button>
      <button v-if="visible.length || (!items && !loadError)" class="btn-icon" :title="list ? t('Grid view') : t('List view')"
        :aria-label="list ? t('Grid view') : t('List view')" @click="list = !list">
        <AppIcon :name="list ? 'grid' : 'list'" :size="18" />
      </button>
      <button v-if="home && items" ref="add" class="btn-small btn-primary" aria-haspopup="dialog"
        @click="openPicker"><span aria-hidden="true">＋</span>{{ t('Add') }}</button>
      <slot v-else-if="!archived" name="create" :disabled="!!busy || !projects.bootstrapped" />
    </header>
    <slot name="filters" />
    <p v-if="loadError" role="alert">{{ t('Could not load artifacts.') }} {{ loadError }}
      <button class="btn-small" @click="load">{{ t('Retry') }}</button>
    </p>
    <slot v-else-if="!items" name="loading" :list="list" :archived="archived">
      <SkeletonLoader :label="t('Loading artifacts…')" variant="custom">
        <div :class="list ? 'rows' : 'tiles'">
          <div v-for="n in 2" :key="n" class="entry">
            <span v-if="!list" class="sk-block thumbnail" />
            <span class="sk-line sk-line--title" />
            <span class="sk-line sk-line--sub" />
          </div>
        </div>
      </SkeletonLoader>
    </slot>
    <p v-else-if="!home && !visible.length && (query || project)" class="hint">
      {{ t('No matching artifacts.') }} <button class="btn-small" @click="$emit('clear')">{{ t('Clear filters') }}</button>
    </p>
    <p v-else-if="!visible.length && !home" class="hint">{{ archived ? t('No archived artifacts.') : t('Create an artifact here or open an HTML file in chat and choose Create artifact.') }}</p>
    <slot name="create-error" />
    <p v-if="actionError && !picking" role="alert">{{ actionError }}</p>
    <dialog v-if="home && items" ref="picker" :aria-label="t('Add to Home')" @keydown.stop @cancel.prevent="dismiss">
      <header>
        <h2>{{ t('Add to Home') }}</h2>
        <button class="btn-icon" :aria-label="t('Close')" @click="dismiss"><AppIcon name="close" /></button>
      </header>
      <p v-if="actionError" role="alert">{{ actionError }}</p>
      <HomeArtifactPicker v-if="picking" :items="available" :busy="!!busy || loading" @save="toggle" />
    </dialog>
    <div v-if="visible.length" :class="list ? 'rows' : 'tiles'">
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

<style scoped src="./artifactLayout.css"></style>
<style scoped>
.art-gallery { container-type: inline-size; }
dialog { margin: auto; width: min(30rem, 92vw); max-height: 75dvh; padding: var(--space-4); background: var(--bg); color: var(--fg); border: 1px solid var(--border); border-radius: var(--radius); }
dialog::backdrop { background: rgb(0 0 0 / 45%); }
header, .save { display: flex; align-items: center; gap: var(--space-2); }
header { flex-wrap: wrap; margin-bottom: var(--space-2); }
h2 { font-size: var(--text-lg); margin: 0 auto 0 0; }
button, .btn-small { min-height: var(--touch); min-width: var(--touch); }
a { min-width: 0; }
.entry a { display: flex; min-height: var(--touch); color: var(--fg); text-decoration: none; border-radius: var(--radius); }
.entry a:hover, .save:hover, .save[aria-pressed=true] { color: var(--accent); }
.entry .project-link, .entry .manage { display: inline-flex; align-items: center; max-width: 100%; min-width: var(--touch); font-size: var(--text-sm); }
.project-link > span { display: inline-flex; max-width: 100%; align-items: center; gap: var(--space-1); padding: 4px var(--space-2); border-radius: var(--radius); background: color-mix(in srgb, var(--accent) 11%, var(--bg2)); color: var(--accent); font-weight: 600; }
.project-link > span > span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.project-link svg { flex-shrink: 0; }
.project-link:hover > span { text-decoration: underline; text-underline-offset: 3px; }
.entry .manage { color: var(--fg2); margin-inline-end: var(--space-2); font-weight: 600; }
.tiles .project-link { display: flex; width: fit-content; }
.tiles .save { display: inline-flex; }
.thumbnail { position: relative; display: block; aspect-ratio: 1; overflow: hidden; margin-bottom: var(--space-1); border-radius: var(--radius); border: 1px solid var(--border); }
.open .thumbnail { background: white; }
a:hover .thumbnail { border-color: var(--accent); }
iframe { position: absolute; inset: 0; width: 300%; height: 300%; transform: scale(0.333333); transform-origin: top left; pointer-events: none; border: none; }
strong { display: block; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; font-size: var(--text-base); }
.failed, .summary { margin-top: var(--space-1); font-size: var(--text-sm); line-height: 1.45; }
.failed { display: flex; gap: var(--space-1); align-items: center; color: var(--error-text); }
.summary { display: -webkit-box; overflow: hidden; overflow-wrap: anywhere; -webkit-line-clamp: 2; -webkit-box-orient: vertical; color: var(--fg2); }
time { font-size: var(--text-sm); color: var(--fg2); font-variant-numeric: tabular-nums; text-wrap: pretty; }
.save { cursor: pointer; color: var(--fg2); background: transparent; border: none; font-size: var(--text-sm); font-weight: 600; }
.save:disabled { cursor: not-allowed; color: var(--fg3); }
</style>
