<script setup lang="ts">
import { computed, defineAsyncComponent, h, nextTick, ref, watch } from 'vue'
import { storeToRefs } from 'pinia'
import { t } from '@/i18n'
import { useArtifactIndex } from '../composables/useArtifactIndex'
import { useArtifactActions } from '../composables/useArtifactActions'
import { offerUndo } from '../lib/listUndo'
import { useHomePinOrderStore } from '../stores/homePinOrder'
import { artifactRefreshFailed, type Artifact } from '../lib/artifacts'
import { apiErrorMessage } from '../lib/errorMessage'
import { formatTime } from '../lib/time'
import { TASK_COLUMNS } from '../lib/taskBoard'
import { useProjectStore } from '../stores/projects'
import { useTaskSignalsStore } from '../stores/taskSignals'
import AppIcon from './AppIcon.vue'
import SkeletonLoader from './SkeletonLoader.vue'

export interface HomePin {
  key: string
  kind: 'Artifact' | 'Chat' | 'Task'
  title: string
  detail: string
  meta: string
  path: string
  timestamp?: string
  artifact?: Artifact
}
const HomePinMenu = defineAsyncComponent(() => import('./HomePinMenu.vue'))
const HomeArtifactPicker = defineAsyncComponent({
  loader: () => import('./HomeArtifactPicker.vue'),
  delay: 0,
  loadingComponent: () => h(SkeletonLoader, { label: t('Loading…'), count: 2 }),
  errorComponent: () => h('p', { role: 'alert' }, t('Could not load artifacts.')),
})
const props = defineProps<{ workspace: string }>()
const emit = defineEmits<{ pins: [ids: string[]] }>()
const projects = useProjectStore()
const tasks = useTaskSignalsStore()
const { items, loading, loadError, load, busy, pending } = useArtifactIndex(props, 'home')
const artifactActions = useArtifactActions(props.workspace)
const pinOrder = useHomePinOrderStore()
const { order, keys } = storeToRefs(pinOrder)
const { setPinned } = pinOrder
watch(items, (artifacts, _, cleanup) => {
  if (!artifacts) return
  pinOrder.index = { workspace: props.workspace, artifacts }
  cleanup(() => { pinOrder.index = undefined })
}, { immediate: true })
const picker = ref<HTMLDialogElement>()
const add = ref<HTMLButtonElement>()
const picking = ref<symbol>()
const actionError = ref('')
const strip = ref<HTMLElement>()
const dragging = ref('')
const taskError = computed(() => tasks.healthWorkspace === props.workspace && tasks.health.error)
const tasksLoading = computed(() => !taskError.value && tasks.loadedWorkspace !== props.workspace)
const choices = computed(() => {
  const rows: HomePin[] = []
  for (const a of items.value ?? []) {
    if (a.archived || (!a.saved && (!picking.value || pending.has(a.id)))) continue
    const failed = a.schedules?.some(s => artifactRefreshFailed(s.status))
    rows.push({ key: `artifact:${a.id}`, artifact: a, kind: 'Artifact', title: a.title,
      detail: a.summary, path: `/artifacts/${a.id}`,
      timestamp: failed ? undefined : a.updated_at,
      meta: failed ? t('Last update failed') : formatTime(a.updated_at) })
  }
  for (const chat of projects.activeChatsAll) {
    const id = chat.chat_id
    if (!picking.value && !keys.value.has(`chat:${id}`)) continue
    const project = projects.projectFor(id)
    if (project?.workspace !== props.workspace || chat.local === false) continue
    const status = projects.chatNeedsYou(id) ? t('Needs you') : projects.chatUnread(id) ? t('Unread')
      : projects.chatIsRunning(id) ? t('Working') : ''
    const timestamp = status ? undefined : chat.last_activity_at || chat.created_at
    rows.push({ key: `chat:${id}`, kind: 'Chat', title: chat.title, path: `/chat/${id}`, timestamp,
      detail: projects.chatPendingQuestion(id) || (projects.chatFailed(id) && chat.last_error) || projects.chatLastSnippet(id) || project.name,
      meta: status || formatTime(timestamp) })
  }
  if (tasks.loadedWorkspace === props.workspace) {
    for (const task of tasks.tasks) {
      // Pinned lists active tasks: completed tasks drop out of the picker and
      // Home, while their stored keys stay so reopening a task restores it.
      if (task.status === 'done') continue
      if (!picking.value && !keys.value.has(`task:${task.id}`)) continue
      rows.push({ key: `task:${task.id}`, kind: 'Task', title: task.title, path: `/tasks/${task.id}`,
        detail: task.attempt_summary || task.attempt_detail,
        meta: [t(TASK_COLUMNS.find(c => c.status === task.status)?.label ?? 'Task'), task.due].filter(Boolean).join(' · ') })
    }
  }
  return rows
})
function pinned(row: HomePin) {
  return row.artifact ? row.artifact.saved : keys.value.has(row.key)
}
const pins = computed(() => {
  const rank = new Map([...keys.value].map((key, i) => [key, i]))
  return choices.value.filter(pinned).sort((a, b) => (rank.get(a.key) ?? Infinity) - (rank.get(b.key) ?? Infinity))
})
watch(() => pins.value.filter(p => p.kind === 'Chat').map(p => p.key.slice(5)), ids => emit('pins', ids), { immediate: true })
const available = computed(() => choices.value.filter(p => !pinned(p)))

function openPicker() {
  actionError.value = ''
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
function onPickerKeydown(event: KeyboardEvent) {
  // Chromium otherwise consumes the first Escape to clear a nonempty search.
  if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented) return
  event.preventDefault()
  dismiss()
}
async function change(row: HomePin, index = -1) {
  if ((row.artifact && busy.value) || projects.activeWorkspace !== props.workspace) return
  const session = picking.value
  const removing = pinned(row)
  const { workspace } = props
  const { key } = row
  const position = [...keys.value].indexOf(key)
  function undoHomeOrder() {
    if (projects.activeWorkspace !== workspace) return
    // Restore only this key, preserving unrelated pins and moves since the action.
    const next = [...keys.value].filter(k => k !== key)
    if (position >= 0) next.splice(position, 0, key)
    order.value = next
  }
  const trigger = strip.value?.querySelectorAll<HTMLButtonElement>('.dots')[index]
  trigger?.focus({ preventScroll: true })
  actionError.value = ''
  try {
    if (row.artifact && !await artifactActions.pin(row.artifact, undoHomeOrder)) return
    if (projects.activeWorkspace !== props.workspace || !add.value?.isConnected) return
    // Keep references to temporarily unavailable rows. Artifact membership
    // always comes from the server; only its position is local.
    setPinned(row.key, !removing, pins.value.map(p => p.key))
    if (!row.artifact) offerUndo({
      key: `home:${workspace}:${key}`,
      title: removing ? t('Unpinned from Home') : t('Pinned to Home'),
      body: row.title,
      undo: undoHomeOrder,
    })
    if (session !== picking.value) return
    if (session) dismiss()
    else if (trigger) {
      await nextTick()
      // An artifact save can finish after the user has moved elsewhere.
      if (document.activeElement !== trigger && document.activeElement !== document.body) return
      const dots = strip.value?.querySelectorAll<HTMLButtonElement>('.dots')
      ;(dots?.[index] ?? dots?.[index - 1] ?? add.value)?.focus()
    }
  } catch (e) {
    if (session === picking.value) actionError.value = apiErrorMessage(e)
  }
}
function move(key: string, to: number) {
  const sorted = pins.value.map(p => p.key)
  const from = sorted.indexOf(key)
  if (from < 0 || to < 0 || to >= sorted.length || from === to) return
  sorted.splice(to, 0, ...sorted.splice(from, 1))
  const all = new Set([...keys.value, ...sorted])
  const present = new Set(sorted)
  let i = 0
  order.value = [...all].map(k => present.has(k) ? sorted[i++] : k)
  dragging.value = ''
  void nextTick(() => strip.value?.querySelectorAll<HTMLButtonElement>('.dots')[to]?.focus())
}
</script>

<template>
  <section class="home-pins" :aria-label="t('Pinned')">
    <div class="home-pins-head">
      <h2 v-if="pins.length" class="rail-title">{{ t('Pinned') }}</h2>
      <button ref="add" :class="pins.length ? 'btn-icon' : 'btn-small'" aria-haspopup="dialog"
        :aria-label="pins.length ? t('Add') : t('Pin something')" :title="t('Add to Home')" @click="openPicker">
        <span aria-hidden="true">＋</span><span v-if="!pins.length">{{ t('Pin something') }}</span>
      </button>
    </div>
    <p v-if="loadError" role="alert">{{ t('Could not load artifacts.') }} {{ loadError }}
      <button class="btn-small" @click="load">{{ t('Retry') }}</button>
    </p>
    <p v-if="taskError" role="alert">{{ t('Could not load tasks.') }}
      <button class="btn-small" @click="tasks.reload(workspace)">{{ t('Retry') }}</button>
    </p>
    <p v-if="actionError && !picking" role="alert">{{ actionError }}</p>
    <span v-if="!loadError && (!items || (!pins.length && tasksLoading))" class="sr-only" role="status"
      :aria-label="items ? t('Loading tasks') : t('Loading artifacts…')" />
    <div ref="strip" class="list">
      <article v-for="(row, i) in pins" :key="row.key" draggable="true"
        @dragstart.stop="dragging = row.key; $event.dataTransfer?.setData('application/x-ciao-pin', row.key)"
        @dragend="dragging = ''" @dragover.prevent.stop @drop.prevent.stop="move(dragging, i)">
        <RouterLink class="open" :to="row.path" :title="row.artifact?.summary || row.title" draggable="false">
          <span class="sr-only">{{ t(row.kind) }}</span>
          <strong>{{ row.title }}</strong>
          <time v-if="row.timestamp && row.meta" class="meta" :datetime="row.timestamp"
            :aria-label="(row.artifact ? t('Last updated {time}') : t('Last activity {time}')).replace('{time}', row.meta)">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
              <circle cx="12" cy="12" r="9.5" /><path d="M12 6v6l4 2" />
            </svg>{{ row.meta }}
          </time>
          <span v-else class="meta" :class="{ failed: row.artifact }">{{ row.meta }}</span>
        </RouterLink>
        <HomePinMenu :row="row" :index="i" :count="pins.length" :busy="!!busy || loading || (!!row.artifact && artifactActions.locked(row.artifact.id))"
          @move="move(row.key, $event)" @remove="change(row, i)" />
      </article>
    </div>
  </section>
  <dialog ref="picker" :aria-label="t('Add to Home')" @keydown.stop="onPickerKeydown" @cancel.prevent="dismiss">
    <header>
      <h2>{{ t('Add to Home') }}</h2>
      <button class="btn-icon" :aria-label="t('Close')" @click="dismiss"><AppIcon name="close" /></button>
    </header>
    <p v-if="actionError" role="alert">{{ actionError }}</p>
    <HomeArtifactPicker v-if="picking" :items="available" :busy="!!busy"
      :artifacts-loading="loading" :artifact-error="!!loadError"
      :tasks-loading="tasksLoading" :task-error="!!taskError"
      @retry-artifacts="load" @retry-tasks="tasks.reload(workspace)" @save="change" />
  </dialog>
</template>

<style scoped>
.home-pins { min-width: 0; margin-inline: -10px; padding-inline: 10px; color: var(--fg); overflow-wrap: anywhere; }
.home-pins-head { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); min-height: var(--touch); }
.home-pins-head .rail-title { margin: 0; }
.home-pins-head .btn-icon { color: var(--accent); font-size: var(--text-lg); margin-inline-end: -10px; }
dialog > header { display: flex; gap: var(--space-2); align-items: center; }
.home-pins .btn-small[aria-haspopup] { background: transparent; border: 0; color: var(--fg2); padding-inline: var(--space-1); }
.home-pins button[aria-haspopup]:hover { color: var(--accent); }
button { min-height: var(--touch); min-width: var(--touch); white-space: normal; }
article { position: relative; margin-inline: calc(-1 * var(--space-2)); border-radius: var(--radius); }
article:hover, article:focus-within { background: var(--bg3); }
.open { display: grid; gap: 3px; padding: 7px var(--space-2) 9px; color: inherit; text-decoration: none; }
.meta { display: flex; gap: var(--space-1); align-items: center; margin-inline-end: var(--touch); color: var(--fg2); font-size: var(--text-xs); line-height: 1.4; }
.failed { color: var(--warning); }
strong { display: -webkit-box; overflow: hidden; -webkit-box-orient: vertical; -webkit-line-clamp: 2; font-size: var(--text-sm); font-weight: 550; letter-spacing: -.015em; line-height: 1.35; }
@media (any-pointer: coarse) {
  .open { padding-block: 10px; }
}
dialog { margin: auto; width: min(30rem,92vw); max-height: 75dvh; padding: var(--space-4); background: var(--bg); color: var(--fg); border: 1px solid var(--border); border-radius: var(--radius); }
dialog::backdrop { background: rgb(0 0 0 / 45%); }
</style>
