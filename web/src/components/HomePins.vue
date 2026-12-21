<script setup lang="ts">
import { computed, defineAsyncComponent, h, nextTick, ref, watch } from 'vue'
import { storeToRefs } from 'pinia'
import { DropdownMenuContent, DropdownMenuItem, DropdownMenuPortal, DropdownMenuRoot, DropdownMenuTrigger } from 'reka-ui'
import { useResizeObserver, useStorage } from '@vueuse/core'
import { t } from '@/i18n'
import { useArtifactIndex } from '../composables/useArtifactIndex'
import { useHomePinOrderStore } from '../stores/homePinOrder'
import { artifactPreview, artifactRefreshFailed, type Artifact } from '../lib/artifacts'
import { apiErrorMessage } from '../lib/errorMessage'
import { formatTime } from '../lib/time'
import { TASK_COLUMNS } from '../lib/taskBoard'
import { useProjectStore } from '../stores/projects'
import { useTaskSignalsStore } from '../stores/taskSignals'
import AppIcon from './AppIcon.vue'
import DockedWindow from './DockedWindow.vue'
import ActivityGlyph from './ActivityGlyph.vue'
import SkeletonLoader from './SkeletonLoader.vue'

export interface HomePin {
  key: string
  kind: 'Artifact' | 'Chat' | 'Task'
  title: string
  detail: string
  meta: string
  path: string
  working?: boolean
  artifact?: Artifact
}
const HomeArtifactPicker = defineAsyncComponent({
  loader: () => import('./HomeArtifactPicker.vue'),
  delay: 0,
  loadingComponent: () => h(SkeletonLoader, { label: t('Loading…'), count: 2 }),
  errorComponent: () => h('p', { role: 'alert' }, t('Could not load artifacts.')),
})
const props = defineProps<{ workspace: string; wide?: boolean; rail?: HTMLElement }>()
const emit = defineEmits<{ pins: [ids: string[]] }>()
const projects = useProjectStore()
const tasks = useTaskSignalsStore()
const { items, loading, loadError, load, busy, toggle } = useArtifactIndex(props)
const pinOrder = useHomePinOrderStore()
const { order, keys } = storeToRefs(pinOrder)
const { setPinned } = pinOrder
const expanded = useStorage(`${pinOrder.scope}.expanded`, false)
watch(items, (artifacts, _, cleanup) => {
  if (!artifacts) return
  pinOrder.index = { workspace: props.workspace, artifacts }
  cleanup(() => { pinOrder.index = undefined })
})
const picker = ref<HTMLDialogElement>()
const add = ref<HTMLButtonElement>()
const picking = ref<symbol>()
const actionError = ref('')
const strip = ref<HTMLElement>()
const capacity = ref(1)
const dragging = ref('')
let keyboardOpen = false
function onPinMenuOpen(event: Event) {
  if (!keyboardOpen) return
  keyboardOpen = false
  // Vue can skip Reka's roving-focus listener when the capture listener
  // stamps the focus event in the same millisecond as the menu mounted.
  const first = (event.target as HTMLElement).querySelector<HTMLElement>('[role="menuitem"]:not([data-disabled])')
  if (!first) return
  event.preventDefault()
  first.focus({ preventScroll: true })
}
// The dock keeps its folded body mounted. Re-key only the dropdown roots
// when moving the strip so a portalled menu cannot outlive its visible anchor.
watch(() => props.wide, async () => {
  const active = document.activeElement
  const buttons = strip.value?.querySelectorAll<HTMLButtonElement>('.dots')
  if (!buttons || picking.value) return
  const index = [...buttons].findIndex(button => button === active
    || (button.ariaExpanded === 'true' && active?.closest('.pin-menu')))
  if (index < 0) return
  await nextTick()
  if (document.activeElement !== document.body || picking.value) return
  const trigger = strip.value?.querySelectorAll<HTMLButtonElement>('.dots')[index]
  const target = trigger?.getClientRects().length ? trigger : add.value
  target?.focus()
})
const taskError = computed(() => tasks.healthWorkspace === props.workspace && tasks.health.error)
const tasksLoading = computed(() => !taskError.value && tasks.loadedWorkspace !== props.workspace)
const choices = computed(() => {
  const rows: HomePin[] = []
  for (const a of items.value ?? []) {
    if (a.archived || (!a.saved && !picking.value)) continue
    rows.push({ key: `artifact:${a.id}`, artifact: a, kind: 'Artifact', title: a.title,
      detail: a.summary, path: `/artifacts/${a.id}`,
      meta: a.schedules?.some(s => artifactRefreshFailed(s.status)) ? t('Last update failed')
        : t('Last updated {time}').replace('{time}', formatTime(a.updated_at)) })
  }
  for (const chat of projects.activeChatsAll) {
    const id = chat.chat_id
    if (!picking.value && !keys.value.has(`chat:${id}`)) continue
    const project = projects.projectFor(id)
    if (project?.workspace !== props.workspace || chat.local === false) continue
    const working = projects.chatIsRunning(id)
    rows.push({ key: `chat:${id}`, kind: 'Chat', title: chat.title, path: `/chat/${id}`, working,
      detail: projects.chatPendingQuestion(id) || (projects.chatFailed(id) && chat.last_error) || projects.chatLastSnippet(id) || project.name,
      meta: projects.chatNeedsYou(id) ? t('Needs you') : projects.chatUnread(id) ? t('Unread')
        : working ? t('Working') : formatTime(chat.last_activity_at || chat.created_at) })
  }
  if (tasks.loadedWorkspace === props.workspace) {
    for (const task of tasks.tasks) {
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
const compact = computed(() => !props.wide && !expanded.value)
if (typeof ResizeObserver === 'function') {
  useResizeObserver(strip, ([entry]) => {
    const width = entry.contentRect.width
    capacity.value = Math.max(1, Math.floor((width - 76) / 142))
  })
}
const visible = computed(() => compact.value ? pins.value.slice(0, capacity.value) : pins.value)
async function showMore() {
  const firstHidden = visible.value.length
  expanded.value = true
  await nextTick()
  strip.value?.querySelectorAll<HTMLElement>('.open')[firstHidden]?.focus()
}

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
  const trigger = strip.value?.querySelectorAll<HTMLButtonElement>('.dots')[index]
  trigger?.focus({ preventScroll: true })
  actionError.value = ''
  try {
    if (row.artifact && !await toggle(row.artifact)) return
    if (projects.activeWorkspace !== props.workspace || !add.value?.isConnected) return
    // Keep references to temporarily unavailable rows. Artifact membership
    // always comes from the server; only its position is local.
    setPinned(row.key, !removing, pins.value.map(p => p.key))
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
function projectName(a: Artifact) {
  return projects.workspaceProjects.find(p => p.project_id === a.project_id)?.name
}
</script>

<template>
  <!-- Reparenting an open native dialog removes it from the modal top layer
       and blurs the search field. Only move the pin controls across the pane. -->
  <Teleport :to="rail" :disabled="!wide || !rail">
    <DockedWindow class="home-pins" :class="{ bar: compact && pins.length && !loadError && !taskError && items }"
      :title="t('Pinned')" collapsible :inline="!wide">
      <template #head="{ closed }">
        <button v-if="pins.length && !closed" class="btn-icon"
          :aria-label="expanded ? t('Collapse pinned previews') : t('Expand pinned previews')"
          :aria-expanded="expanded" @click="expanded = !expanded">
          <AppIcon :name="expanded ? 'list' : 'grid'" />
        </button>
        <button ref="add" class="btn-small" :aria-label="t('Add')" aria-haspopup="dialog" @click="openPicker"><span aria-hidden="true">＋</span><span>{{ t('Add') }}</span></button>
      </template>
      <p v-if="loadError" role="alert">{{ t('Could not load artifacts.') }} {{ loadError }}
        <button class="btn-small" @click="load">{{ t('Retry') }}</button>
      </p>
      <p v-if="taskError" role="alert">{{ t('Could not load tasks.') }}
        <button class="btn-small" @click="tasks.reload(workspace)">{{ t('Retry') }}</button>
      </p>
      <p v-if="actionError && !picking" role="alert">{{ actionError }}</p>
      <SkeletonLoader v-if="!items && !loadError" :label="t('Loading artifacts…')" variant="custom">
        <div class="sk-block" />
      </SkeletonLoader>
      <div ref="strip" :class="{ compact, expanded, list: wide && !expanded }">
        <article v-for="(row, i) in visible" :key="row.key" draggable="true"
          @dragstart.stop="dragging = row.key; $event.dataTransfer?.setData('application/x-ciao-pin', row.key)"
          @dragend="dragging = ''" @dragover.prevent.stop @drop.prevent.stop="move(dragging, i)">
          <RouterLink class="open" :to="row.path" :title="row.title" draggable="false">
            <span v-if="expanded && row.artifact" class="thumbnail" aria-hidden="true">
              <iframe :src="artifactPreview(workspace, row.artifact, true)" sandbox="" loading="lazy"
                tabindex="-1" inert :title="row.title" />
            </span>
            <span class="type"><ActivityGlyph v-if="row.working" kind="working" />
              <AppIcon v-else :name="row.artifact ? 'doc' : row.kind === 'Chat' ? 'comment' : 'task'" />
              {{ t(row.kind) }}</span>
            <strong>{{ row.title }}</strong>
            <span v-if="expanded && row.detail" class="detail">{{ row.detail }}</span>
            <time :class="{ 'sr-only': compact }">{{ row.meta }}</time>
          </RouterLink>
          <DropdownMenuRoot v-if="!compact" :key="wide ? 'rail' : 'inline'" :modal="false">
            <DropdownMenuTrigger class="btn-icon dots" :aria-label="t('More actions for {title}').replace('{title}', () => row.title)"
              @keydown.enter.space.down="keyboardOpen = true" @pointerdown="keyboardOpen = false">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <circle cx="5" cy="12" r="1.6" /><circle cx="12" cy="12" r="1.6" /><circle cx="19" cy="12" r="1.6" />
              </svg>
            </DropdownMenuTrigger>
            <DropdownMenuPortal>
              <DropdownMenuContent class="context-menu pin-menu" align="end" :side-offset="4" :collision-padding="8"
                @open-auto-focus="onPinMenuOpen">
                <DropdownMenuItem v-if="row.artifact" as-child>
                  <RouterLink :to="row.path">{{ t('Open chat') }}</RouterLink>
                </DropdownMenuItem>
                <DropdownMenuItem v-if="i" as="button" type="button" @select="move(row.key, i - 1)">
                  {{ t('Move up') }}
                </DropdownMenuItem>
                <DropdownMenuItem v-if="i < pins.length - 1" as="button" type="button" @select="move(row.key, i + 1)">
                  {{ t('Move down') }}
                </DropdownMenuItem>
                <DropdownMenuItem as="button" type="button" :disabled="!!row.artifact && (!!busy || loading)" @select="change(row, i)">
                  {{ t('Remove from Home') }}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenuPortal>
          </DropdownMenuRoot>
          <RouterLink v-if="expanded && row.artifact && projectName(row.artifact)" class="project-link"
            :to="`/project/${row.artifact.project_id}`">{{ projectName(row.artifact) }}</RouterLink>
        </article>
        <button v-if="visible.length < pins.length" class="btn-small more" @click="showMore">
          {{ t('+{n} more').replace('{n}', String(pins.length - visible.length)) }}
        </button>
      </div>
    </DockedWindow>
  </Teleport>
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
.home-pins { min-width: 0; color: var(--fg); overflow-wrap: anywhere; }
.home-pins.docked-window { padding-bottom: 0; }
.home-pins.docked-window .expanded { padding-bottom: var(--space-3); }
header, .type, .compact { display: flex; gap: var(--space-2); align-items: center; }
header { flex-wrap: wrap; }
h2 { margin: 0 auto 0 0; font-size: var(--text-sm); color: var(--fg2); }
.home-pins :deep(.docked-window-head-end) { gap: 0; font-family: inherit; }
.home-pins :deep(.inline-head) { display: flex; align-items: center; justify-content: space-between; }
.home-pins :deep(.inline-head h2) { margin: 0; color: var(--fg2); font-size: var(--text-sm); }
.home-pins .btn-small[aria-haspopup], .more { background: transparent; border: 0; color: var(--fg2); padding-inline: var(--space-1); }
.home-pins button[aria-haspopup]:hover, .more:hover { color: var(--accent); }
button, .project-link { min-height: var(--touch); min-width: var(--touch); white-space: normal; }
.project-link { grid-column: 1 / -1; display: flex; align-items: center; color: var(--accent); font-size: var(--text-sm); }
article { min-width: 0; display: grid; grid-template-columns: minmax(0,1fr) auto; border-top: 1px solid var(--border); }
.pin-menu { max-height: var(--reka-popper-available-height); overflow-wrap: anywhere; }
.pin-menu a { display: flex; align-items: center; min-height: var(--touch); padding-inline: var(--space-4); color: var(--fg); text-decoration: none; }
.pin-menu [data-disabled] { color: var(--fg3); cursor: default; }
.dots { align-self: start; }
.open { display: grid; min-width: 0; grid-template-columns: minmax(0,1fr); gap: var(--space-1); padding: var(--space-2) 0; color: inherit; text-decoration: none; }
.open:hover strong { color: var(--accent); }
.type, time, .detail { color: var(--fg2); font-size: var(--text-sm); }
.type { gap: var(--space-1); }
strong, .detail { display: -webkit-box; overflow: hidden; -webkit-box-orient: vertical; -webkit-line-clamp: 2; }
.bar { display: flex; align-items: center; border-block: 1px solid var(--border); padding-block: var(--space-1); gap: var(--space-1); }
.list article:first-child, .docked-window .expanded article:first-child { border-top: 0; }
.list .open { grid-template-columns: auto minmax(0, 1fr); column-gap: var(--space-3); padding-block: var(--space-3); }
.list .type { grid-row: span 2; font-size: 0; gap: 0; }
.list strong { font-size: var(--text-base); font-weight: 600; }
.list .dots { align-self: center; }
.bar :deep(.inline-head) { display: contents; }
.bar :deep(.docked-window-head-end) { order: 2; }
.compact { flex: 1; min-width: 0; gap: var(--space-1); }
.compact article { flex: 1; border: 0; }
.compact .open { min-height: var(--touch); display: flex; align-items: center; padding: 0 var(--space-1); }
.compact strong { display: block; font-weight: 500; font-size: var(--text-sm); white-space: nowrap; text-overflow: ellipsis; }
.compact .type { font-size: 0; gap: 0; }
.more { max-width: 40%; font-size: var(--text-sm); }
@container (max-width: 26rem) {
  .bar button[aria-haspopup] span:last-child { display: none; }
}
@container (max-width: 21rem) {
  .bar :deep(.inline-head h2) { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
}
.expanded { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 14rem), 1fr)); gap: var(--space-3); }
.thumbnail { position: relative; aspect-ratio: 1; overflow: hidden; border: 1px solid var(--border); border-radius: var(--radius); background: white; }
iframe { position: absolute; width: 300%; height: 300%; transform: scale(.333333); transform-origin: top left; pointer-events: none; border: 0; }
.sk-block { height: 4rem; }
dialog { margin: auto; width: min(30rem,92vw); max-height: 75dvh; padding: var(--space-4); background: var(--bg); color: var(--fg); border: 1px solid var(--border); border-radius: var(--radius); }
dialog::backdrop { background: rgb(0 0 0 / 45%); }
</style>
