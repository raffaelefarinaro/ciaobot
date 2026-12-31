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
            :aria-activedescendant="activeIndex >= 0 ? optionId(activeIndex) : undefined"
            @keydown.backspace="onBackspace" @keydown.down="onArrow($event, 1)" @keydown.up="onArrow($event, -1)" @keydown.enter="onEnter"
          />
          <button v-if="query" type="button" class="btn-icon chat-search-clear" :aria-label="t('Clear search')" :disabled="askBusy || step?.busy" @click="clearSearch"><AppIcon name="close" /></button>
        </div>
        <button type="button" class="btn-icon chat-search-close" :aria-label="t('Close')" @click="close"><AppIcon name="close" :size="18" /></button>
        </div>
        <div v-if="!step" class="search-scopes">
          <button v-for="(label, key) in labels" :key="key" class="btn-chip" :class="{ active: key === effectiveScope }"
            type="button" :aria-pressed="key === effectiveScope" :disabled="askBusy" @click="switchScope(key)">{{ label.name }}</button>
        </div>
        <div class="chat-search-body">
        <p v-if="!step && !commandsOnly && !canSearch && !optionCount" class="chat-search-status" role="status">{{ t('Type at least 2 characters to search.') }}</p>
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
          <ul v-for="{ kind, rows, start } in sections" :key="kind" class="chat-search-chats" role="group" :aria-label="labels[kind].name">
            <li v-if="scope === 'all'" class="chat-search-group" aria-hidden="true">{{ !query.trim() ? t('Recent artifacts') : labels[kind].name }}</li>
            <li
              v-for="(item, index) in rows" :id="optionId(start + index)" :key="item.id" role="option" class="chat-search-result"
              :class="{ 'chat-search-result--active': start + index === activeIndex }" :aria-selected="start + index === activeIndex"
              @click="select(item.id, kind)" @mousemove="activeIndex = start + index"
            >
              <span class="chat-search-result-title"><template v-for="(part, i) in highlight(item.title)" :key="i"><mark v-if="part.match" class="chat-search-mark">{{ part.text }}</mark><template v-else>{{ part.text }}</template></template></span>
              <span v-if="item.project_title || item.archived" class="chat-search-meta">
                <span v-if="item.project_title" class="chat-search-project">{{ item.project_title }}</span>
                <span v-if="item.archived" class="chat-search-chip">{{ t('Archived') }}</span>
              </span>
              <span v-if="item.snippet" class="chat-search-snippet"><template v-for="(part, i) in highlight(plainText(item.snippet))" :key="i"><mark v-if="part.match" class="chat-search-mark">{{ part.text }}</mark><template v-else>{{ part.text }}</template></template></span>
            </li>
          </ul>
        </div>
        <p v-if="status" class="chat-search-status" role="status" aria-live="polite">{{ t(status).replace('{n}', String(optionCount)) }}</p>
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
import AppIcon from './AppIcon.vue'

import type { SearchScope } from '../lib/listSearch'
import { loadListResults, type SearchItem } from '../lib/listSearchResults'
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
  navigate: [path: string]
  ask: [query: string, workspace: string]
}>()
const scope = ref<SearchScope>(props.initialScope ?? 'all')
const labels = computed(() => ({
  all: { name: t('All'), title: t('Search'), placeholder: t('Search or run an action') },
  chats: { name: t('Chats'), title: t('Search chats'), placeholder: t('Search chats') },
  artifacts: { name: t('Artifacts'), title: t('Search artifacts'), placeholder: t('Title, project or summary') },
  automations: { name: t('Automations'), title: t('Search automations'), placeholder: t('Title, project or prompt') },
  actions: { name: t('Actions'), title: t('Actions'), placeholder: t('Search actions') },
}))
type ListKind = 'artifacts' | 'automations'
type Kind = 'chats' | ListKind
const sources = new Map<ListKind, Promise<SearchItem[]>>()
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
  if (row.chatId) return select(row.chatId, 'chats')
  if (!props.step && !row.queryOnly) {
    recent.value = [row.id, ...recent.value.filter(id => id !== row.id)].slice(0, RECENT_LIMIT)
    try { localStorage.setItem(RECENT_KEY, JSON.stringify(recent.value)) } catch { /* Session only. */ }
  }
  emit('run', row.id)
}
const results = ref<Record<Kind, SearchItem[]>>({ chats: [], artifacts: [], automations: [] })
const prefixed = computed(() => !props.step && query.value.trimStart().startsWith('>'))
const effectiveScope = computed(() => scope.value === 'all' && prefixed.value ? 'actions' : scope.value)
const commandsOnly = computed(() => effectiveScope.value === 'actions')
const includesChats = computed(() => ['all', 'chats'].includes(effectiveScope.value))
function switchScope(key: SearchScope) {
  if (key === 'all' && commandsOnly.value && prefixed.value) query.value = query.value.trimStart().slice(1).trimStart()
  scope.value = key
  input.value?.focus()
}
const canSearch = computed(() => !props.step && !commandsOnly.value && query.value.trim().length >= 2)
const actions = computed(() => {
  if ((scope.value !== 'all' && !commandsOnly.value) || props.step?.text) return []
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
const sections = computed(() => {
  let start = actions.value.length
  return (['chats', 'artifacts', 'automations'] as const).flatMap(kind => {
    const rows = results.value[kind]
    const section = { kind, rows, start }
    start += rows.length
    return rows.length ? [section] : []
  })
})
const optionCount = computed(() => sections.value.reduce((n, section) => n + section.rows.length, actions.value.length))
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
  results.value = { chats: [], artifacts: [], automations: [] }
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
function listSource(kind: ListKind) {
  let source = sources.get(kind)
  if (!source) {
    source = loadListResults(kind, props.workspace)
    sources.set(kind, source)
    source.catch(() => { if (sources.get(kind) === source) sources.delete(kind) })
  }
  return source
}
async function run(retry = retryAction.value) {
  const q = query.value.trim()
  if (!canSearch.value || loading.value) return
  const workspace = props.workspace
  const token = ++generation
  let cursor = retry?.cursor ?? null
  const kinds: Kind[] = retry?.kinds ?? (scope.value === 'all' ? ['chats', 'artifacts', 'automations']
    : scope.value === 'actions' ? [] : [scope.value])
  if (!retry) results.value = { chats: [], artifacts: [], automations: [] }
  retryAction.value = null
  loading.value = true
  status.value = 'Searching…'
  const seenCursors = new Set<string>()
  const outcomes = await Promise.allSettled(kinds.map(async kind => {
    if (kind !== 'chats') {
      const rows = await listSource(kind)
      if (token !== generation || !props.open) return
      const term = q.toLowerCase()
      results.value[kind] = rows.filter(row => [row.title, row.project_title, row.snippet].some(text => text?.toLowerCase().includes(term)))
        .sort((a, b) => Number(b.title.toLowerCase().includes(term)) - Number(a.title.toLowerCase().includes(term)))
      shownQuery.value = q
      return
    }
    do {
      if (cursor) seenCursors.add(cursor)
      const result: SearchPage = await api.post('/api/chats/search', { workspace, q, ...(cursor ? { cursor } : {}) })
      if (token !== generation || !props.open) return
      if (result.next_cursor && seenCursors.has(result.next_cursor)) throw new Error('Search cursor repeated')
      for (const { chat_id, ...row } of result.items) {
        if (!props.isArchiving?.(chat_id)) results.value.chats.push({ ...row, id: chat_id })
      }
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
    const chosen = section.rows[activeIndex.value - section.start]
    if (chosen) return select(chosen.id, section.kind)
  }
  clearTimeout(timer)
  if (retryAction.value) retry()
  else void run()
}
function retry() {
  if (retryAction.value) void run()
}
function select(id: string, kind: Kind) {
  if (kind === 'chats' && props.isArchiving?.(id)) return
  reset()
  if (kind === 'chats') emit('select', id)
  else emit('navigate', `/${kind === 'artifacts' ? 'artifacts' : 'schedules'}/${encodeURIComponent(id)}`)
}
watch(() => props.step?.label, (label, previous) => {
  if (!props.open) return
  if (!previous) rootQuery = query.value
  query.value = label ? props.step?.initial ?? '' : rootQuery
  void nextTick(() => {
    input.value?.focus()
    if (props.step?.text) input.value?.select()
  })
})
// Preserve the selected entity when a slower source inserts rows above it.
watch(() => [
  ...actions.value.map(row => `local:${row.id}`),
  ...sections.value.flatMap(({ kind, rows }) => rows.map(row => `${kind}:${row.id}`)),
], (rows, old) => {
  if (!props.open) return
  const index = activeIndex.value
  if (index < 0 && !old.length && actions.value.length) activeIndex.value = 0
  else if (old[index] && rows.includes(old[index])) activeIndex.value = rows.indexOf(old[index])
  else if (index >= rows.length) activeIndex.value = -1
  if (shownQuery.value && rows.length && !loading.value && !retryAction.value) status.value = rows.length === 1 ? '1 result' : '{n} results'
}, { flush: 'post' })
watch(query, value => { if (!props.step) emit('query', value) })
watch(() => [props.open, props.workspace, query.value, scope.value, props.step?.label] as const, ([open], previous) => {
  generation += 1
  clearTimeout(timer)
  if (!open) return
  if (!previous || previous[1] !== props.workspace) sources.clear()
  if (previous) {
    results.value = { chats: [], artifacts: [], automations: [] }
    shownQuery.value = ''
    skippedLarge.value = false
    loading.value = false
    retryAction.value = null
    status.value = ''
  }
  activeIndex.value = actions.value.length ? 0 : -1
  if (canSearch.value) timer = setTimeout(() => void run(), 250)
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
.search-scopes { display: flex; flex: none; flex-wrap: wrap; margin-top: var(--space-2); border-bottom: 1px solid var(--border); }
.search-scopes .btn-chip { min-height: var(--touch); min-width: var(--touch); padding-inline: var(--space-3); border: 0; border-radius: 0; background: transparent; color: var(--fg2); }
.search-scopes .btn-chip.active { color: var(--accent); box-shadow: inset 0 -2px var(--accent); }
.search-scopes .btn-chip:hover { background: var(--bg2); }
.chat-search-backdrop { position: fixed; inset: 0; z-index: 1000; background: rgb(0 0 0 / 55%); }
.chat-search { display: flex; flex-direction: column; position: fixed; z-index: 1001; inset: 10svh auto auto 50%; transform: translateX(-50%); width: min(560px, calc(100vw - 32px)); max-height: min(80vh, 720px); overflow: hidden; padding: var(--space-5); background: var(--bg); border: 1px solid var(--border); border-radius: var(--radius); color: var(--fg); }
.chat-search-back { transform: rotate(180deg); }
.chat-search-title { flex: 1; overflow-wrap: anywhere; margin: 0; font-size: 1.1rem; }
.chat-search-header { display: flex; align-items: center; justify-content: space-between; gap: var(--space-3); }
.chat-search-close, .chat-search-clear { flex: none; color: var(--fg3); }
.chat-search-close:hover, .chat-search-clear:hover { color: var(--fg); }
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
  .search-scopes .btn-chip { padding-inline: var(--space-1); font-size: var(--text-sm); flex: auto; }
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
