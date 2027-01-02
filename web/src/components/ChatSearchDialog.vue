<template>
  <DialogRoot :open="open" @update:open="value => !value && close()">
    <DialogPortal>
      <DialogOverlay class="chat-search-backdrop" />
      <DialogContent class="chat-search" @open-auto-focus="focusSearch" @close-auto-focus="preventDialogRestore">
        <div class="chat-search-header">
          <button v-if="step" type="button" class="btn-icon" :aria-label="t('Back')" :disabled="step.busy" @click="emit('back')"><AppIcon class="chat-search-back" name="arrow" /></button>
          <DialogTitle class="chat-search-title" :class="{ 'sr-only': !step }">{{ step?.label ?? labels[scope].title }}</DialogTitle>
        </div>
        <DialogDescription class="sr-only">{{ t('Search in {workspace}.').replace('{workspace}', () => workspace) }}</DialogDescription>
        <div class="chat-search-header">
        <label class="sr-only" for="chat-search-input">{{ fieldLabel }}</label>
        <div class="chat-search-field">
          <svg class="chat-search-glyph" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5" /><path d="m16 16 5 5" /></svg>
          <input
            id="chat-search-input" ref="input" v-model="query" :type="step?.text ? 'text' : 'search'" autocomplete="off" class="chat-search-input" :enterkeyhint="step?.text ? 'done' : undefined"
            :placeholder="fieldLabel" :role="step?.text ? undefined : 'combobox'" :aria-autocomplete="step?.text ? undefined : 'list'" :aria-haspopup="step?.text ? undefined : 'listbox'" :disabled="askBusy || step?.busy"
            :aria-expanded="step?.text ? undefined : optionCount > 0" :aria-controls="optionCount ? 'chat-search-results' : undefined"
            :aria-describedby="projectFilter ? 'chat-search-filter' : undefined"
            :aria-activedescendant="activeIndex >= 0 ? optionId(activeIndex) : undefined"
            @keydown.backspace="onBackspace" @keydown.down="onArrow($event, 1)" @keydown.up="onArrow($event, -1)" @keydown.enter="onEnter"
          />
          <button v-if="query" type="button" class="btn-icon chat-search-clear" :aria-label="t('Clear search')" :disabled="askBusy || step?.busy" @click="clearSearch"><AppIcon name="close" /></button>
        </div>
        <button type="button" class="btn-icon chat-search-close" :aria-label="t('Close')" @click="close"><AppIcon name="close" :size="18" /></button>
        </div>
        <div v-if="!step" ref="tabs" class="search-scopes">
          <button v-for="(label, key) in labels" :key="key" class="btn-chip" :class="{ active: key === effectiveScope }"
            type="button" :aria-pressed="key === effectiveScope" :disabled="askBusy" @click="switchScope(key)">{{ label.name }}</button>
        </div>
        <button v-if="projectFilter" id="chat-search-filter" type="button" class="btn-chip active chat-search-filter" :disabled="askBusy" @click="clearProject">
          <span>{{ t('Project') }}: {{ projectFilter.name }}</span><span class="sr-only">{{ t('Remove filter') }}</span><AppIcon name="close" :size="14" />
        </button>
        <div ref="body" class="chat-search-body">
        <p v-if="!step && !commandsOnly && !canSearch && !optionCount" class="chat-search-status" role="status">{{ minLength > 1 ? t('Type at least 2 characters to search.') : t('Type to search.') }}</p>
        <p v-if="step?.error" class="chat-search-status" role="alert">{{ step.error }}</p>
        <p v-if="!step?.text && (step || commandsOnly) && !optionCount" class="chat-search-status" role="status">{{ t('No matches') }}</p>
        <p v-if="askError && includesChats" class="chat-search-status" role="alert">{{ askError }}</p>
        <div v-if="optionCount" id="chat-search-results" class="chat-search-results" role="listbox" :aria-label="labels[scope].title">
          <div v-for="group in groups" :key="group.start" role="group" :aria-label="group.label">
            <div class="chat-search-group" aria-hidden="true">{{ group.label }}</div>
            <div
              v-for="(row, i) in group.rows" :id="optionId(group.start + i)" :key="row.id" role="option" class="chat-search-action"
              :class="{ 'chat-search-result--active': group.start + i === activeIndex }" :aria-selected="group.start + i === activeIndex"
              @click="choose(row)" @mousemove="activeIndex = group.start + i"
            >
              <span>{{ row.label }}</span>
              <kbd v-if="row.shortcut" class="chat-search-chip">{{ row.shortcut }}</kbd>
            </div>
          </div>
          <ul v-for="{ kind, rows, start, more } in sections" :key="kind" class="chat-search-chats" role="group" :aria-label="labels[kind].name">
            <li v-if="scope === 'all'" class="chat-search-group" aria-hidden="true">{{ !query.trim() ? t('Recent artifacts') : labels[kind].name }}</li>
            <li
              v-for="(item, index) in rows" :id="optionId(start + index)" :key="item.id" role="option" class="chat-search-result"
              :class="{ 'chat-search-result--active': start + index === activeIndex }" :aria-selected="start + index === activeIndex"
              @click="select(item, kind)" @mousemove="activeIndex = start + index"
            >
              <span class="chat-search-result-title"><template v-for="(part, i) in highlight(item.title)" :key="i"><mark v-if="part.match" class="chat-search-mark">{{ part.text }}</mark><template v-else>{{ part.text }}</template></template></span>
              <span v-if="item.project_title || item.archived" class="chat-search-meta">
                <span v-if="item.project_title" class="chat-search-project">{{ item.project_title }}</span>
                <span v-if="item.archived" class="chat-search-chip">{{ t('Archived') }}</span>
              </span>
              <span v-if="item.snippet" class="chat-search-snippet"><template v-for="(part, i) in highlight(plainText(item.snippet))" :key="i"><mark v-if="part.match" class="chat-search-mark">{{ part.text }}</mark><template v-else>{{ part.text }}</template></template></span>
            </li>
            <li
              v-if="more" :id="optionId(start + rows.length)" role="option" class="chat-search-action"
              :class="{ 'chat-search-result--active': start + rows.length === activeIndex }" :aria-selected="start + rows.length === activeIndex"
              @click="showMore(kind)" @mousemove="activeIndex = start + rows.length"
            >{{ t('Show all ({n})').replace('{n}', String(rows.length + more)) }}</li>
          </ul>
        </div>
        <p v-if="status" class="chat-search-status" role="status" aria-live="polite">{{ t(status).replace('{n}', String(resultCount)) }}</p>
        <button v-if="retryAction" type="button" class="chat-search-more chat-search-retry" @click="retry">{{ t('Try again') }}</button>
        <button v-if="includesChats && shownQuery && !optionCount && !loading && !retryAction" class="chat-search-more chat-search-ask" type="button" :disabled="askBusy" @click="ask">{{ askBusy ? t('Opening draft…') : t('Ask Ciaobot to look') }}</button>
        <p v-if="skippedLarge" class="chat-search-help">{{ t('Some large transcripts were skipped. A title match may still appear.') }}</p>
        </div>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>

<script setup lang="ts">
import { t } from '../i18n'
import { DialogContent, DialogDescription, DialogOverlay, DialogPortal, DialogRoot, DialogTitle } from 'reka-ui'
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { api } from '../lib/api'
import { highlightSegments, plainText } from '../lib/searchText'
import { prefersReducedMotion } from '../lib/motion'
import { useProjectStore } from '../stores/projects'
import AppIcon from './AppIcon.vue'

import type { SearchScope, SearchTarget } from '../lib/listSearch'
import { loadListResults, loadProjectArchive, loadSettingsIndex, matchProjectChats, type SearchItem } from '../lib/listSearchResults'
type ChatMatch = Omit<SearchItem, 'id'> & { chat_id: string }
type SearchPage = { items: ChatMatch[]; next_cursor: string | null; skipped_large_transcripts: boolean }
type ActionRow = { id: string; label: string; group: string; shortcut?: string; keywords?: string; queryOnly?: boolean; chatId?: string }
type ActionStep = { label: string; text?: boolean; initial?: string; error?: string; busy?: boolean }
const props = defineProps<{
  initialQuery?: string
  step?: ActionStep
  rows?: ActionRow[]
  recentChats?: { chat_id: string; title: string }[]
  open: boolean
  workspace: string
  initialScope?: SearchScope
  /** Limits Chats to this project until the user removes the filter. */
  project?: { id: string; name: string }
  isArchiving?: (id: string) => boolean
  askBusy?: boolean
  askError?: string
}>()
const emit = defineEmits<{
  back: []
  submit: [value: string]
  run: [id: string]
  query: [value: string]
  close: []
  select: [chatId: string]
  navigate: [path: string, target?: SearchTarget]
  ask: [query: string, workspace: string]
}>()
const scope = ref<SearchScope>(props.initialScope ?? 'all')
const labels = computed(() => ({
  all: { name: t('All'), title: t('Search'), placeholder: t('Search or run an action') },
  chats: { name: t('Chats'), title: t('Search chats'), placeholder: t('Search chats') },
  artifacts: { name: t('Artifacts'), title: t('Search artifacts'), placeholder: t('Title, project or summary') },
  automations: { name: t('Automations'), title: t('Search automations'), placeholder: t('Title, project or prompt') },
  settings: { name: t('Settings'), title: t('Search settings'), placeholder: t('Search settings') },
  memory: { name: t('Memory'), title: t('Search notes and topics'), placeholder: t('Search notes and topics') },
  actions: { name: t('Actions'), title: t('Actions'), placeholder: t('Search actions') },
}))
type ListKind = 'artifacts' | 'automations'
type Kind = 'chats' | ListKind | 'settings' | 'memory'
// One read per source while the dialog is open. A failed one is read again.
const sources = new Map<string, Promise<unknown>>()
function source<T>(key: string, load: () => Promise<T>): Promise<T> {
  let pending = sources.get(key) as Promise<T> | undefined
  if (!pending) {
    pending = load()
    sources.set(key, pending)
    pending.catch(() => dropSource(key, pending))
  }
  return pending
}
function dropSource(key: string, pending = sources.get(key)) {
  if (sources.get(key) === pending) sources.delete(key)
}
const listSource = (kind: ListKind) => source(kind, () => loadListResults(kind, props.workspace))
const settingsSource = () => source('settings', () => loadSettingsIndex(props.workspace))
const memorySource = () => source('memory', async () => (await import('../lib/memorySearch')).loadMemoryIndex(props.workspace))
const input = ref<HTMLInputElement | null>(null)
const fieldLabel = computed(() => props.step?.label ?? labels.value[effectiveScope.value].placeholder)
const query = ref(props.step?.initial ?? props.initialQuery ?? '')
let rootQuery = ''
const RECENT_KEY = 'ciao:quick-actions'
const RECENT_LIMIT = 10
function recentIds(): string[] {
  try {
    const ids: unknown = JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]')
    if (Array.isArray(ids)) return ids.filter((id): id is string => typeof id === 'string').slice(0, RECENT_LIMIT)
  } catch { /* The palette works without browser storage. */ }
  return []
}
const recent = ref(recentIds())
function choose(row: ActionRow) {
  if (props.step?.busy) return
  if (row.chatId) return selectChat(row.chatId)
  if (!props.step && !row.queryOnly) {
    recent.value = [row.id, ...recent.value.filter(id => id !== row.id)].slice(0, RECENT_LIMIT)
    try { localStorage.setItem(RECENT_KEY, JSON.stringify(recent.value)) } catch { /* Session only. */ }
  }
  emit('run', row.id)
}
const noResults = (): Record<Kind, SearchItem[]> => ({ chats: [], artifacts: [], automations: [], settings: [], memory: [] })
const results = ref(noResults())
const prefixed = computed(() => !props.step && query.value.trimStart().startsWith('>'))
// `>` reaches the commands from any page's tab. On a tab the user picked it is text.
const picked = ref(false)
const effectiveScope = computed(() => prefixed.value && (scope.value === 'all' || !picked.value) ? 'actions' : scope.value)
const commandsOnly = computed(() => effectiveScope.value === 'actions')
const includesChats = computed(() => ['all', 'chats'].includes(effectiveScope.value))
const projectLimit = ref(props.project)
const projectFilter = computed(() => !props.step && effectiveScope.value === 'chats' ? projectLimit.value : undefined)
function clearProject() {
  projectLimit.value = undefined
  input.value?.focus()
}
const tabs = ref<HTMLElement>()
watch([effectiveScope, () => props.open, tabs], () => {
  tabs.value?.querySelector('.active')?.scrollIntoView?.({ block: 'nearest', inline: 'center' })
}, { flush: 'post' })
function switchScope(key: SearchScope) {
  if (key === 'all' && commandsOnly.value && prefixed.value) query.value = query.value.trimStart().slice(1).trimStart()
  scope.value = key
  picked.value = true
  input.value?.focus()
}
// Transcripts need two characters. Lists held here match from the first, and
// Settings has its sections to show without any.
const minLength = computed(() => effectiveScope.value === 'settings' ? 0
  : effectiveScope.value === 'memory' || projectFilter.value ? 1 : 2)
const canSearch = computed(() => !props.step && !commandsOnly.value && query.value.trim().length >= minLength.value)
const actions = computed(() => {
  if (!['all', 'actions'].includes(effectiveScope.value) || props.step?.text) return []
  const text = query.value.trim()
  const term = (commandsOnly.value && prefixed.value ? text.slice(1).trimStart() : text).toLocaleLowerCase()
  const matches = (props.rows ?? []).filter(row => {
    if (commandsOnly.value && row.queryOnly) return false
    return term
      ? [row.label, row.keywords].some(value => value?.toLocaleLowerCase().includes(term))
      : !row.queryOnly
  })
  if (props.step || (!term && commandsOnly.value)) return matches
  if (!term) {
    const chats = (props.recentChats ?? []).filter(chat => !props.isArchiving?.(chat.chat_id)).slice(0, 3)
    return [
      ...chats.map(chat => ({ id: `chat:${chat.chat_id}`, chatId: chat.chat_id, label: chat.title, group: t('Recent chats') })),
      ...matches.slice(0, 3).map(row => ({ ...row, group: t('Quick actions') })),
    ]
  }
  const ranked = recent.value.flatMap(id => matches.filter(row => !row.queryOnly && row.id === id))
  const ordered = [...ranked.map(row => ({ ...row, group: t('Recent actions') })), ...matches.filter(row => !ranked.includes(row))]
  const exact = (row: ActionRow) => Number(row.label.toLocaleLowerCase() === term)
  return ordered.sort((a, b) => exact(b) - exact(a))
})
const groups = computed(() => {
  const result: { label: string; start: number; rows: ActionRow[] }[] = []
  actions.value.forEach((row, index) => {
    const last = result.at(-1)
    if (last?.label === row.group) last.rows.push(row)
    else result.push({ label: row.group, start: index, rows: [row] })
  })
  return result
})
// In All a few settings close the list; a vault can match thousands of notes.
const SETTINGS_IN_ALL = 3
const MEMORY_ROWS = 50
const expanded = ref(false)
const sections = computed(() => {
  let start = actions.value.length
  return (['chats', 'artifacts', 'automations', 'settings', 'memory'] as const).flatMap(kind => {
    const found = results.value[kind]
    const limit = kind === 'settings' && scope.value === 'all' ? SETTINGS_IN_ALL
      : kind === 'memory' && !expanded.value ? MEMORY_ROWS : Infinity
    const rows = found.slice(0, limit)
    const section = { kind, rows, start, more: found.length - rows.length }
    start += rows.length + Number(section.more > 0)
    return rows.length ? [section] : []
  })
})
const resultCount = computed(() => sections.value.reduce((n, section) => n + section.rows.length + section.more, actions.value.length))
const optionCount = computed(() => sections.value.reduce((n, section) => n + section.rows.length + Number(section.more > 0), actions.value.length))
function showMore(kind: Kind) {
  if (kind === 'memory') expanded.value = true
  else scope.value = kind
  input.value?.focus()
}
const skippedLarge = ref(false)
const loading = ref(false)
const status = ref('')
const activeIndex = ref(-1)
const shownQuery = ref('')
let generation = 0
let timer: ReturnType<typeof setTimeout> | undefined
const retryAction = ref<{ cursor: string | null; kinds: Kind[] } | null>(null)
let invokingElement: HTMLElement | null = null

function reset() {
  sources.clear()
  generation += 1
  clearTimeout(timer)
  results.value = noResults()
  skippedLarge.value = false
  loading.value = false
  retryAction.value = null
  status.value = ''
  query.value = ''
  activeIndex.value = -1
  shownQuery.value = ''
}
function optionId(index: number) { return `chat-search-option-${index}` }
function highlight(text: string) { return highlightSegments(text, shownQuery.value) }
function composing(event: KeyboardEvent) { return event.isComposing || event.keyCode === 229 }
function onBackspace(event: KeyboardEvent) {
  if (!props.step || props.step.busy || query.value || composing(event)) return
  event.preventDefault()
  emit('back')
}
function onArrow(event: KeyboardEvent, step: 1 | -1) {
  if (props.step?.text || composing(event)) return
  event.preventDefault()
  moveActive(step)
}
function onEnter(event: KeyboardEvent) {
  if (composing(event)) return
  event.preventDefault()
  // Holding Enter while opening a picker must not select its first choice.
  if (!event.repeat) submit()
}
function moveActive(step: 1 | -1) {
  if (!optionCount.value) return
  activeIndex.value = Math.max(-1, Math.min(optionCount.value - 1, activeIndex.value + step))
  if (activeIndex.value >= 0) void nextTick(() => document.getElementById(optionId(activeIndex.value))?.scrollIntoView({ block: 'nearest' }))
}
function focusSearch(event: Event) {
  event.preventDefault()
  requestAnimationFrame(() => input.value?.focus())
}
function preventDialogRestore(event: Event) { event.preventDefault() }
function close() { reset(); emit('close') }
function clearSearch() {
  query.value = ''
  input.value?.focus()
}
function ask() {
  emit('ask', shownQuery.value, props.workspace)
}
const projects = useProjectStore()
/** Add matches in the order they arrive. A later transcript match completes the row already shown. */
function addChats(rows: SearchItem[]) {
  for (const row of rows) {
    if (props.isArchiving?.(row.id)) continue
    const shown = results.value.chats.find(chat => chat.id === row.id)
    if (!shown) results.value.chats.push(row)
    else shown.snippet ||= row.snippet
  }
}
async function run(retry = retryAction.value) {
  const q = query.value.trim()
  if (!canSearch.value || loading.value) return
  const workspace = props.workspace
  const token = ++generation
  let cursor = retry?.cursor ?? null
  const kinds: Kind[] = retry?.kinds ?? (scope.value === 'all' ? ['chats', 'artifacts', 'automations', 'settings']
    : scope.value === 'actions' ? [] : [scope.value])
  if (!retry) results.value = noResults()
  retryAction.value = null
  loading.value = true
  status.value = 'Searching…'
  const seenCursors = new Set<string>()
  const stale = () => token !== generation || !props.open
  const project = projectFilter.value
  function show(kind: Kind, rows: SearchItem[]) {
    if (stale()) return
    results.value[kind] = rows
    shownQuery.value = q
  }
  const outcomes = await Promise.allSettled(kinds.map(async kind => {
    if (kind === 'settings') {
      const index = await settingsSource()
      show(kind, index.search(q))
      // Reading what this engine has costs several requests and a release
      // check, so only the Settings tab asks for it.
      if (!q || scope.value !== 'settings' || stale()) return
      const detailed = await source('settings-details', index.detailed)
      show(kind, detailed.search(q))
      if (detailed.failed) {
        dropSource('settings-details')
        throw new Error('Some settings could not be read')
      }
      return
    }
    if (kind === 'memory') {
      const index = await memorySource()
      show(kind, index.search(q))
      if (index.failed) {
        dropSource('memory')
        throw new Error('Shared brains could not be read')
      }
      return
    }
    if (kind !== 'chats') {
      const rows = await listSource(kind)
      if (stale()) return
      const term = q.toLowerCase()
      results.value[kind] = rows.filter(row => [row.title, row.project_title, row.snippet].some(text => text?.toLowerCase().includes(term)))
        .sort((a, b) => Number(b.title.toLowerCase().includes(term)) - Number(a.title.toLowerCase().includes(term)))
      shownQuery.value = q
      return
    }
    let inProject: Set<string> | undefined
    if (project) {
      addChats(matchProjectChats(project.id, q))
      shownQuery.value = q
      const archive = await source(`archive:${project.id}`, () => loadProjectArchive(project.id))
      if (stale()) return
      const term = q.toLocaleLowerCase()
      addChats(archive.filter(chat => chat.title.toLocaleLowerCase().includes(term))
        .map(chat => ({ id: chat.chat_id, title: chat.title, project_title: '', archived: true, snippet: '' })))
      inProject = new Set([
        ...archive.map(chat => chat.chat_id),
        ...projects.chats.filter(chat => chat.project_id === project.id).map(chat => chat.chat_id),
      ])
      if (q.length < 2) return
    }
    do {
      if (cursor) seenCursors.add(cursor)
      const result: SearchPage = await api.post('/api/chats/search', { workspace, q, ...(cursor ? { cursor } : {}) })
      if (token !== generation || !props.open) return
      if (result.next_cursor && seenCursors.has(result.next_cursor)) throw new Error('Search cursor repeated')
      addChats(result.items.filter(row => !inProject || inProject.has(row.chat_id)).map(({ chat_id, ...row }) => ({ ...row, id: chat_id })))
      shownQuery.value = q
      skippedLarge.value ||= result.skipped_large_transcripts
      cursor = result.next_cursor
    } while (cursor)
  }))
  if (token !== generation || !props.open) return
  loading.value = false
  const failed = kinds.filter((_, i) => outcomes[i]?.status === 'rejected')
  if (failed.length) {
    retryAction.value = { cursor, kinds: failed }
    status.value = cursor || optionCount.value ? 'Search could not finish. Try again.' : 'Search failed. Try again.'
  } else if (optionCount.value) {
    status.value = optionCount.value === 1 ? '1 result' : '{n} results'
  } else {
    status.value = !includesChats.value ? 'No matches.' : skippedLarge.value
        ? 'No literal matches in the chats searched. Ask Ciaobot to look for related conversations using your workspace’s model.'
        : 'No literal matches. Ask Ciaobot to look for related conversations using your workspace’s model.'
  }
}
function submit() {
  if (props.step?.busy) return
  if (props.step?.text) {
    if (query.value.trim()) emit('submit', query.value.trim())
    return
  }
  const action = actions.value[activeIndex.value]
  if (action) { choose(action); return }
  for (const section of sections.value) {
    const index = activeIndex.value - section.start
    const chosen = section.rows[index]
    if (chosen) return select(chosen, section.kind)
    if (section.more && index === section.rows.length) return showMore(section.kind)
  }
  clearTimeout(timer)
  if (retryAction.value) retry()
  else void run()
}
function retry() {
  if (retryAction.value) void run()
}
function selectChat(id: string) {
  if (props.isArchiving?.(id)) return
  reset()
  emit('select', id)
}
function select(item: SearchItem, kind: Kind) {
  if (kind === 'chats') return selectChat(item.id)
  // The opened page places the focus; do not pull it back to the trigger.
  if (item.target) invokingElement = null
  reset()
  if (item.external) {
    window.open(item.path, '_blank', 'noopener,noreferrer')
    emit('close')
  } else if (item.path) emit('navigate', item.path, item.target)
  else emit('navigate', `/${kind === 'artifacts' ? 'artifacts' : 'schedules'}/${encodeURIComponent(item.id)}`)
}
const body = ref<HTMLElement>()
let stepMotion: Animation | undefined
watch(() => props.step?.label, (label, previous) => {
  if (!props.open) return
  if (!previous) rootQuery = query.value
  query.value = label ? props.step?.initial ?? '' : rootQuery
  void nextTick(() => {
    input.value?.focus()
    if (props.step?.text) input.value?.select()
    stepMotion?.cancel()
    if (props.open && !prefersReducedMotion()) {
      stepMotion = body.value?.animate?.(
        [{ translate: `${label ? 20 : -20}px 0`, opacity: .4 }, { translate: '0 0', opacity: 1 }],
        { duration: 185, easing: 'cubic-bezier(.16,1,.3,1)' },
      )
    }
  })
})
// Preserve the selected entity when a slower source inserts rows above it.
watch(() => [
  ...actions.value.map(row => `local:${row.id}`),
  ...sections.value.flatMap(({ kind, rows, more }) => [...rows.map(row => `${kind}:${row.id}`), ...(more ? [`${kind}:more`] : [])]),
], (rows, old) => {
  if (!props.open) return
  const index = activeIndex.value
  if (index < 0 && !old.length && actions.value.length) activeIndex.value = 0
  else if (old[index] && rows.includes(old[index])) activeIndex.value = rows.indexOf(old[index])
  else if (index >= rows.length) activeIndex.value = -1
  if (shownQuery.value && rows.length && !loading.value && !retryAction.value) status.value = rows.length === 1 ? '1 result' : '{n} results'
}, { flush: 'post' })
watch(query, value => { if (!props.step) emit('query', value) })
watch(() => [props.open, props.workspace, query.value, scope.value, props.step?.label, projectLimit.value] as const, ([open], previous) => {
  generation += 1
  clearTimeout(timer)
  if (!open) return
  if (!previous || previous[1] !== props.workspace) sources.clear()
  if (previous) {
    results.value = noResults()
    shownQuery.value = ''
    skippedLarge.value = false
    loading.value = false
    retryAction.value = null
    status.value = ''
  }
  expanded.value = false
  activeIndex.value = actions.value.length ? 0 : -1
  if (canSearch.value) timer = setTimeout(() => void run(), query.value.trim() ? 250 : 0)
  else if (!props.step && scope.value === 'all' && !query.value.trim()) {
    const token = generation
    void listSource('artifacts').then(rows => {
      if (token === generation) results.value.artifacts = rows.filter(row => !row.archived).slice(0, 3)
    }, () => { /* Recent suggestions are optional. A typed search retries. */ })
  }
}, { immediate: true })
onBeforeUnmount(() => {
  generation += 1
  clearTimeout(timer)
})
watch(() => props.open, (open) => {
  if (open) {
    scope.value = props.initialScope ?? 'all'
    picked.value = false
    projectLimit.value = props.project
    if (props.initialQuery) query.value = props.initialQuery
    const active = document.activeElement
    invokingElement = active instanceof HTMLElement && active !== document.body ? active : null
    return
  }
  const target = invokingElement
  const focusedAtClose = document.activeElement
  const focusWasInDialog = focusedAtClose instanceof Element && !!focusedAtClose.closest('.chat-search')
  invokingElement = null
  reset()
  if (target) void nextTick(() => {
    const focused = document.activeElement
    if (target.isConnected && (focused === document.body || (focusWasInDialog && focused === focusedAtClose))) target.focus()
  })
}, { flush: 'sync', immediate: true })
</script>

<style scoped>
.search-scopes { display: flex; flex: none; margin-top: var(--space-2); border-bottom: 1px solid var(--border); overflow-x: auto; overscroll-behavior-x: contain; scrollbar-width: none; }
.search-scopes::-webkit-scrollbar { display: none; }
.search-scopes .btn-chip { flex: none; min-height: var(--touch); min-width: var(--touch); padding-inline: var(--space-3); border: 0; border-radius: 0; background: transparent; color: var(--fg2); }
.search-scopes .btn-chip.active { color: var(--accent); box-shadow: inset 0 -2px var(--accent); }
.search-scopes .btn-chip:hover { background: var(--bg2); }
.chat-search-backdrop { position: fixed; inset: 0; z-index: 1000; background: rgb(0 0 0 / 55%); }
.chat-search { display: flex; flex-direction: column; position: fixed; z-index: 1001; inset: 10svh auto auto 50%; transform: translateX(-50%); width: min(560px, calc(100vw - 32px)); max-height: min(80vh, 720px); overflow: hidden; padding: var(--space-5); background: var(--bg); border: 1px solid var(--border); border-radius: var(--radius); color: var(--fg); }
.chat-search-back { transform: rotate(180deg); }
.chat-search-title { flex: 1; overflow-wrap: anywhere; margin: 0; font-size: 1.1rem; }
.chat-search-header { display: flex; align-items: center; justify-content: space-between; gap: var(--space-3); }
.chat-search-close, .chat-search-clear { flex: none; color: var(--fg3); }
.chat-search-close:hover, .chat-search-clear:hover { color: var(--fg); }
.chat-search-filter { display: flex; align-items: center; align-self: flex-start; flex: none; gap: var(--space-2); min-height: var(--touch); max-width: 100%; margin-top: var(--space-2); }
.chat-search-filter span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.chat-search-help { margin: var(--space-1) 0 0; color: var(--fg2); font-size: var(--text-base); }
.chat-search-body { flex: 1 1 auto; min-height: 0; overflow-y: auto; overscroll-behavior: contain; }
.chat-search-field { position: relative; flex: 1; min-width: 0; }
.chat-search-glyph { position: absolute; top: 50%; left: var(--space-3); transform: translateY(-50%); color: var(--fg3); pointer-events: none; }
.chat-search-input { box-sizing: border-box; width: 100%; min-height: 44px; padding: var(--space-2) var(--space-3) var(--space-2) calc(var(--space-3) + 18px + var(--space-2)); color: var(--fg); background: var(--bg2); border: 1px solid var(--border-strong); border-radius: var(--radius); font: inherit; }
.chat-search-input:not(:placeholder-shown) { padding-inline-end: calc(var(--touch) + 1px); }
.chat-search-input::-webkit-search-cancel-button { appearance: none; }
.chat-search-clear { position: absolute; inset: calc(50% - var(--touch) / 2) 1px auto auto; }
.chat-search-input::placeholder { color: var(--fg3); }
.chat-search-status { margin: var(--space-4) 0 var(--space-2); color: var(--fg2); font-size: var(--text-base); }
.chat-search-results { list-style: none; margin: 0 0 var(--space-3); padding: 0; }
.chat-search-chats { list-style: none; margin: 0; padding: 0; }
.chat-search-group { padding: var(--space-3) var(--space-3) var(--space-1); font-size: var(--text-sm); color: var(--fg2); font-weight: 600; }
.chat-search-action { display: flex; justify-content: space-between; align-items: center; min-height: var(--touch); gap: var(--space-2); padding: var(--space-1) var(--space-3); overflow-wrap: anywhere; cursor: pointer; border-radius: var(--radius); }
.chat-search-result { display: grid; gap: var(--space-1); min-height: 64px; padding: var(--space-4) var(--space-3); border-bottom: 1px solid var(--border); text-align: left; cursor: pointer; }
.chat-search-result--active { background: var(--bg3); outline: 1px solid var(--accent); outline-offset: -1px; }
@media (forced-colors: active) { .chat-search-result--active { outline: 2px solid Highlight; outline-offset: -2px; } }
.chat-search-result-title { font-weight: 600; overflow-wrap: anywhere; }
.chat-search-meta { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); color: var(--fg2); font-size: var(--text-sm); }
.chat-search-chip { padding: 0 var(--space-1); color: var(--fg2); border: 1px solid var(--border-strong); border-radius: var(--radius-xs); font-family: var(--font-mono); font-size: var(--text-xs); line-height: 16px; }
.chat-search-snippet { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; line-clamp: 2; overflow: hidden; overflow-wrap: anywhere; color: var(--fg2); font-size: var(--text-base); line-height: 1.45; }
.chat-search-mark { padding: 0 1px; color: var(--fg); background: color-mix(in srgb, var(--accent) 30%, transparent); border-radius: 2px; }
.chat-search-more { min-height: 44px; padding: 0 var(--space-3); color: inherit; background: var(--bg2); border: 1px solid var(--border); border-radius: var(--radius); }
.chat-search-ask { margin: var(--space-2) var(--space-2) 0 0; }
.chat-search :focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
@media (max-width: 600px) {
  /* The row can end exactly between two tabs, so fade its edge to show there is
     more. The end padding lets the last tab scroll clear of the fade. */
  .search-scopes { padding-inline-end: var(--space-6); mask-image: linear-gradient(to right, #000 calc(100% - var(--space-6)), transparent); }
  .search-scopes .btn-chip { padding-inline: var(--space-2); font-size: var(--text-sm); }
  .chat-search {
    height: min(72svh, 640px);
    top: calc(var(--app-h, 100dvh) / 2);
    transform: translate(-50%, -50%);
    max-height: calc(var(--app-h, 100dvh) - 2 * max(var(--space-4), var(--safe-top), var(--safe-bottom)));
    width: calc(100vw - 2 * max(var(--space-2), var(--safe-left), var(--safe-right)));
    padding: var(--space-4);
  }
}
</style>
