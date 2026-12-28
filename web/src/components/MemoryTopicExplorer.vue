<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { PopoverRoot, PopoverTrigger, PopoverPortal, PopoverContent } from 'reka-ui'
import { formatLocale, t } from '../i18n'
import { isJournal, memoryTopics, type MemoryTopic } from '../lib/memoryTopics'
import { categoryColorFor, catKeyFor, type MemoryGraphEdge, type MemoryGraphNode } from '../stores/memoryMap'
import MemoryTopicAtlas from './MemoryTopicAtlas.vue'

type Brain = { id: string; name: string; shared: boolean; nodes: MemoryGraphNode[] }
const props = defineProps<{
  brains: Brain[]
  edges: MemoryGraphEdge[]
  citations: MemoryGraphEdge[]
  refreshing?: boolean
  linkedIds?: ReadonlySet<string>
}>()
const emit = defineEmits<{ open: [id: string] }>()

// Empty scope follows all brains, including shared scans that arrive after mount.
type View = { scope: string[]; journals: boolean; connections?: boolean; topic?: string; note?: string }
const view = ref<View>({ scope: [], journals: false })
const history = ref<View[]>([])
const picker = ref(false)
const query = ref('')
const term = computed(() => query.value.trim().toLocaleLowerCase())
const body = ref<HTMLElement>()
const pageSize = 50
const limit = ref(pageSize)
const number = (n: number) => n.toLocaleString(formatLocale.value)
const scopeIds = computed(() => view.value.scope)
const showJournals = computed(() => view.value.journals)
const selected = computed(() => props.brains.filter(b => !scopeIds.value.length || scopeIds.value.includes(b.id)))
const selection = computed(() => {
  if (selected.value.length === props.brains.length) return t('All brains')
  if (selected.value.length === 1) return selected.value[0].name
  return t('{n} brains').replace('{n}', number(selected.value.length))
})
const scopedNotes = computed(() => selected.value.flatMap(b => b.nodes))
const hasJournals = computed(() => scopedNotes.value.some(isJournal))
const sources = computed(() => {
  const map = new Map<string, Brain>()
  for (const brain of selected.value) {
    for (const node of brain.nodes) if (showJournals.value || !isJournal(node)) map.set(node.id, brain)
  }
  return map
})
const edges = computed(() => props.edges.filter(({ source, target }) =>
  sources.value.has(source) && sources.value.get(source) === sources.value.get(target)))
const citations = computed(() => props.citations.filter(({ source, target }) =>
  sources.value.has(source) && sources.value.has(target) && sources.value.get(source) !== sources.value.get(target)))
// A note without a visible neighbour can still link outside the current scope.
const citationEndpoints = computed(() => new Set(props.citations.flatMap(({ source, target }) => [source, target])))
function hasLinks(node: MemoryGraphNode) {
  return node.degree > 0 || props.linkedIds?.has(node.id) || citationEndpoints.value.has(node.id)
}
const atlas = computed(() => {
  const byBrain = new Map(selected.value.map(b => [b.id, [] as MemoryGraphEdge[]]))
  for (const edge of edges.value) byBrain.get(sources.value.get(edge.source)!.id)!.push(edge)
  return selected.value.flatMap(({ id, name, shared, nodes }) => {
    const visible = nodes.filter(n => sources.value.has(n.id))
    if (!visible.length) return []
    const topics = memoryTopics(visible, byBrain.get(id)!)
    for (const item of topics) {
      if (item.kind === 'other') item.title = t('Other topics')
      if (item.kind === 'unlinked') item.title = item.nodes.some(hasLinks) ? t('Other notes') : t('Unlinked')
    }
    return [{ id, name, shared, topics }]
  })
})
const membership = computed(() => {
  const map = new Map<string, { topic: MemoryTopic; node: MemoryGraphNode }>()
  for (const brain of atlas.value) for (const topic of brain.topics) {
    for (const node of topic.nodes) map.set(node.id, { topic, node })
  }
  return map
})
// Keep a member ID as the topic anchor: topic IDs are local to their brain.
const topic = computed(() => membership.value.get(view.value.note ?? view.value.topic ?? '')?.topic)
const focus = computed(() => membership.value.get(view.value.note ?? '')?.node)
const waitingForSelection = computed(() => props.refreshing &&
  (!selected.value.length || ((view.value.note || view.value.topic) && !topic.value)))
function context(id: string, topicFirst = false) {
  const brain = sources.value.get(id)
  const title = membership.value.get(id)?.topic.title
  const parts = topicFirst ? [title, brain?.name] : [brain?.name, title]
  if (brain?.shared) parts.push(t('Read-only'))
  return parts.filter(Boolean).join(' · ')
}
function resetList() {
  limit.value = pageSize
  if (body.value) body.value.scrollTop = 0
}
watch(term, resetList)
function navigate(next: View, remember = true, keepPicker = false) {
  if (remember) history.value = [...history.value.slice(-49), view.value]
  view.value = next
  query.value = ''
  resetList()
  if (!keepPicker) {
    picker.value = false
    nextTick(() => body.value?.focus({ preventScroll: true }))
  }
}
function back() {
  const previous = history.value.pop()
  if (previous) navigate(previous, false)
}
function scope(ids: string[], keepPicker = false) {
  navigate({ scope: ids.length === props.brains.length ? [] : ids, journals: view.value.journals }, true, keepPicker)
}
function toggleBrain(id: string) {
  const ids = selected.value.map(b => b.id)
  scope(ids.includes(id) ? ids.filter(key => key !== id) : [...ids, id], true)
}
function connections(a?: string, b?: string) {
  navigate({ scope: a && b ? [a, b] : view.value.scope, journals: view.value.journals, connections: true })
}
function drill(brain: string, id: string) {
  const anchor = atlas.value.find(b => b.id === brain)?.topics.find(item => item.id === id)?.nodes[0]
  if (anchor) navigate({ scope: view.value.scope, journals: view.value.journals, topic: anchor.id })
}
function follow(node: MemoryGraphNode) {
  navigate({ scope: view.value.scope, journals: view.value.journals || isJournal(node), note: node.id })
}
watch([membership, () => props.refreshing], () => {
  // During a scan only the local graph may be present. Keep navigation IDs,
  // but always resolve note content from this render's props.
  if (props.refreshing) return
  const ids = new Set(props.brains.map(b => b.id))
  const available = new Map<string, { brain: string; journal: boolean }>()
  for (const b of props.brains) for (const n of b.nodes) available.set(n.id, { brain: b.id, journal: isJournal(n) })
  const valid = (v: View) => {
    if (v.scope.some(id => !ids.has(id)) || (v.connections && ids.size < 2)) return false
    const anchor = v.note ?? v.topic
    if (!anchor) return true
    const item = available.get(anchor)
    return !!item && (v.journals || !item.journal) && (!v.scope.length || v.scope.includes(item.brain))
  }
  history.value = history.value.filter(valid)
  if (!valid(view.value)) {
    view.value = { scope: view.value.scope.filter(id => ids.has(id)), journals: view.value.journals }
    resetList()
  }
})

const matches = computed(() => {
  const includes = (s: string) => s.toLocaleLowerCase().includes(term.value)
  return selected.value.flatMap(brain => brain.nodes
    .filter(n => [n.title, ...n.aliases, ...n.tags, n.description].some(includes))
    .map(node => ({ brain, node })))
})
const matchingTopics = computed(() => atlas.value.flatMap(brain => brain.topics
  .filter(item => item.title.toLocaleLowerCase().includes(term.value))
  .map(item => ({ brain, item }))))
const linked = computed(() => {
  const id = focus.value?.id
  const found = new Set<string>()
  if (id) for (const group of [citations.value, edges.value]) {
    for (const { source, target } of group) {
      if (source === id) found.add(target)
      if (target === id) found.add(source)
    }
    found.delete(id)
  }
  return Array.from(found, key => membership.value.get(key)!.node)
})
const members = computed(() => focus.value ? linked.value : topic.value?.nodes ?? [])
const rowCount = computed(() => term.value ? matches.value.length + matchingTopics.value.length
  : view.value.connections ? citations.value.length : members.value.length)

// Bound the diagram, never the list. The same percentage coordinates work at
// every pane width without discarding navigation or re-running a simulation.
const diagram = computed(() => {
  let notes = members.value.slice(0, 7)
  if (focus.value) notes = [focus.value, ...linked.value.slice(0, 6)]
  else if (topic.value?.kind === 'topic') {
    const center = members.value.find(n => `topic:${n.id}` === topic.value?.id) ?? notes[0]
    const neighbors = new Set<string>()
    for (const { source, target } of edges.value) {
      if (source === center.id) neighbors.add(target)
      if (target === center.id) neighbors.add(source)
    }
    const others = members.value.filter(n => n !== center)
    notes = [center, ...others.filter(n => neighbors.has(n.id)), ...others.filter(n => !neighbors.has(n.id))].slice(0, 7)
  }
  const slots = [[50, 50], [84, 50], [16, 50], [33, 16], [67, 84], [67, 16], [33, 84]]
  const points = notes.map((node, i) => {
    const [x, y] = slots[i]
    return { node, x, y }
  })
  const positions = new Map(points.map(p => [p.node.id, p]))
  const lines = []
  for (const group of [edges.value, citations.value]) {
    for (const { source, target } of group) {
      if (focus.value && source !== focus.value.id && target !== focus.value.id) continue
      const from = positions.get(source)
      const to = positions.get(target)
      if (from && to && from !== to) lines.push({ from, to, citation: group === citations.value })
    }
  }
  return { points, lines }
})
</script>

<template>
  <section class="explorer" :aria-label="t('Topics')">
    <div class="controls">
      <PopoverRoot v-if="brains.length > 1" v-model:open="picker">
        <PopoverTrigger class="trigger">
          <span :title="selection">{{ selection }}</span>
          <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d="m3 6 5 5 5-5" /></svg>
        </PopoverTrigger>
        <PopoverPortal>
          <PopoverContent class="mm-brain-picker" align="start" :side-offset="4" :collision-padding="8" :aria-label="t('Brains')">
            <button type="button" @click="scope([])">{{ t('Show all brains') }}</button>
            <div v-for="brain in brains" :key="brain.id" class="choice">
              <label>
                <input type="checkbox" :checked="selected.includes(brain)"
                  :disabled="selected.length === 1 && selected.includes(brain)" @change="toggleBrain(brain.id)">
                {{ brain.name }}
              </label>
              <button type="button" :aria-label="`${t('Only')} ${brain.name}`" @click="scope([brain.id])">{{ t('Only') }}</button>
            </div>
          </PopoverContent>
        </PopoverPortal>
      </PopoverRoot>
      <button v-if="brains.length > 1" type="button" class="cross" :disabled="selected.length < 2"
        :aria-pressed="!!view.connections" @click="view.connections ? scope(view.scope) : connections()">
        {{ t('Connections only') }}
      </button>
      <label v-if="hasJournals" class="journal">
        <input type="checkbox" :checked="view.journals" @change="navigate({ ...view, journals: !view.journals })">
        {{ t('Journals') }}
      </label>
      <input v-model="query" type="search" autocomplete="off" :placeholder="t('Search notes and topics')"
        :aria-label="t('Search notes and topics')" @keydown.esc.stop="query = ''"
        @keydown.enter.prevent="term && body?.querySelector('button')?.click()"
        @keydown.down.prevent="term && body?.querySelector('button')?.focus()">
    </div>
    <div v-if="!term && (topic || view.connections || view.scope.length || history.length)" class="trail">
      <button type="button" :disabled="!history.length" :aria-label="t('Back')" @click="back">
        <svg width="18" height="18" viewBox="0 0 20 20" aria-hidden="true"><path d="M17 10H3m6-6-6 6 6 6" /></svg>
      </button>
      <button type="button" @click="scope([])">{{ t('Overview') }}</button>
      <strong v-if="topic">{{ context(topic.nodes[0].id, true) }}</strong>
      <strong v-else-if="view.connections">{{ t('Note citations') }} · {{ number(citations.length) }}</strong>
      <strong v-else-if="view.scope.length">{{ selected.map(b => b.name).join(' + ') }}</strong>
    </div>
    <div ref="body" class="body" tabindex="-1" :aria-busy="refreshing" @keydown.esc.stop="term ? query = '' : back()">
      <div v-if="term" class="rows">
        <p v-if="!rowCount && !refreshing" role="status">{{ t('No matches in selected brains') }}</p>
        <button v-for="{ brain, node } in matches.slice(0, limit)" :key="node.id" type="button" @click="follow(node)">
          {{ node.title }} <small>{{ brain.name }} · {{ isJournal(node) ? t('Journal') : t('Note') }}</small>
        </button>
        <button v-for="{ brain, item } in matchingTopics.slice(0, Math.max(0, limit - matches.length))"
          :key="JSON.stringify([brain.id, item.id])" type="button" @click="drill(brain.id, item.id)">
          {{ item.title }} <small>{{ brain.name }} · {{ t('Topic') }}</small>
        </button>
      </div>
      <div v-else-if="view.connections" class="rows">
        <p v-if="!citations.length && !refreshing" role="status">{{ t('No citations between the notes shown.') }}</p>
        <div v-for="({ source, target }, i) in citations.slice(0, limit)" :key="i" class="citation">
          <button type="button" @click="follow(membership.get(source)!.node)">
            {{ membership.get(source)!.node.title }} <small>{{ context(source) }}</small>
          </button>
          <span>{{ t('cites') }}<svg width="36" height="12" viewBox="0 0 36 12" aria-hidden="true">
            <path stroke-dasharray="4 3" d="M1 6h33" /><path d="m29 1 5 5-5 5" />
          </svg></span>
          <button type="button" @click="follow(membership.get(target)!.node)">
            {{ membership.get(target)!.node.title }} <small>{{ context(target) }}</small>
          </button>
        </div>
      </div>
      <template v-else-if="topic">
        <div v-if="focus" class="current">
          <strong>{{ focus.title }}</strong>
          <button type="button" class="btn-small" @click="emit('open', focus.id)">{{ t('Open note') }}</button>
        </div>
        <div v-if="!focus || linked.length" class="diagram">
          <svg width="100%" height="100%" aria-hidden="true">
            <line v-for="({ from, to, citation }, i) in diagram.lines" :key="i" :class="{ dashed: citation }"
              :x1="`${from.x}%`" :y1="`${from.y}%`" :x2="`${to.x}%`" :y2="`${to.y}%`" />
          </svg>
          <button v-for="{ node, x, y } in diagram.points" :key="node.id" type="button"
            :style="{ left: `${x}%`, top: `${y}%` }" :title="node.title" :aria-current="focus?.id === node.id"
            @click="focus?.id === node.id ? emit('open', node.id) : follow(node)">
            <i :style="{ background: categoryColorFor(catKeyFor(node)) }" :class="{ stale: node.stale }"></i>
            <span>{{ node.title }}</span>
            <small v-if="focus && sources.get(node.id) !== sources.get(focus.id)">{{ sources.get(node.id)?.name }}</small>
            <small v-if="node.stale" class="sr-only">{{ t('Due for review') }}</small>
          </button>
        </div>
        <div class="rows">
          <h3>{{ focus ? t('Linked notes') : t('All notes') }} · {{ number(members.length) }}</h3>
          <button v-for="node in members.slice(0, limit)" :key="node.id" type="button" @click="follow(node)">
            {{ node.title }} <small v-if="focus">{{ context(node.id) }}</small>
          </button>
        </div>
      </template>
      <MemoryTopicAtlas v-else-if="atlas.length && !waitingForSelection" :brains="atlas" :edges="edges" :citations="citations"
        @topic="drill" @isolate="id => scope(selected.length === 1 ? [] : [id])" @connections="connections" />
      <p v-else-if="!refreshing" role="status">{{ t('No notes match these filters.') }}</p>
      <button v-if="rowCount > limit" type="button" class="more" @click="limit += pageSize">{{ t('Show more') }}</button>
    </div>
  </section>
</template>

<style scoped>
.explorer, .body { display: flex; flex: 1; min-height: 0; min-width: 0; flex-direction: column; }
.explorer { container-type: inline-size; color: var(--fg); font-size: var(--text-sm); overflow: auto; }
.body { overflow: auto; min-height: 10rem; }
.body:focus { outline: none; }
.body > * { flex-shrink: 0; }
.controls, .trail, .current, .choice, label, .trigger, .cross {
  display: flex; align-items: center; gap: var(--space-2);
}
.controls, .trail, .current { padding: var(--space-2) var(--space-3); flex-wrap: wrap; }
.controls { border-bottom: 1px solid var(--border); }
button, label, input[type="search"] {
  min-height: 44px; min-width: 44px; font: inherit; color: inherit; cursor: pointer;
  border: none; background: transparent; border-radius: var(--radius); padding: var(--space-2);
  overflow-wrap: anywhere;
}
button:disabled { cursor: default; opacity: .55; }
button:enabled:hover, label:hover, button[aria-pressed="true"] { background: var(--bg3); }
button[aria-pressed="true"] { box-shadow: inset 0 0 0 1px var(--accent); }
button:focus-visible, input:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
.trigger, input[type="search"] { border: 1px solid var(--border); background: var(--bg2); }
.trigger { max-width: 45%; }
.trigger span { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
svg { flex: none; stroke: currentColor; stroke-width: 1.6; fill: none; }
.cross::before { content: ''; width: 20px; border-top: 2px dashed var(--accent); }
input[type="search"] { flex: 1 1 13rem; max-width: min(100%, 24rem); margin-left: auto; cursor: text; }
input[type="search"]::placeholder { color: var(--fg3); opacity: 1; }
input[type="checkbox"] { width: 16px; height: 16px; accent-color: var(--accent); flex-shrink: 0; }
/* Reka portals this layer to body without the SFC's scope attribute. */
:global(.mm-brain-picker) {
  z-index: 50; background: var(--bg2); color: var(--fg); font-size: var(--text-sm);
  border: 1px solid var(--border); border-radius: var(--radius); padding: var(--space-2);
  width: min(20rem, 94vw); overflow: auto; max-height: var(--reka-popper-available-height, 65dvh);
}
.choice label, .current strong, .trail strong { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.trail { padding-block: 0; }
.trail button:first-child { display: grid; place-items: center; }
.current { justify-content: space-between; }
.current strong { font-size: var(--text-lg); }
.current button { background: var(--bg2); border: 1px solid var(--border-strong); font-weight: 600; }
.rows { width: min(100%, 52rem); margin-inline: auto; padding: var(--space-3); }
.rows button { display: block; width: 100%; text-align: left; font-weight: 600; }
.rows > button, .citation { border-bottom: 1px solid var(--border); border-radius: 0; }
.rows h3 { font-size: var(--text-sm); margin: 0 var(--space-2) var(--space-2); }
small, p { color: var(--fg3); font-size: var(--text-sm); font-weight: 400; }
small { display: block; margin-top: var(--space-1); }
p { text-align: center; padding: var(--space-4); }
.citation { display: grid; grid-template-columns: minmax(0,1fr) auto minmax(0,1fr); align-items: center; gap: var(--space-2); }
.citation span { text-align: center; color: var(--fg3); }
.citation svg { display: block; margin-inline: auto; stroke: var(--accent); }
.diagram { position: relative; width: min(100%, 60rem); height: clamp(26em, 58%, 38em); margin-inline: auto; }
.diagram svg { position: absolute; inset: 0; stroke: var(--border-strong); }
.diagram .dashed { stroke: var(--accent); stroke-dasharray: 6 5; }
.diagram button {
  position: absolute; transform: translate(-50%, -50%); width: max-content; max-width: min(30%, 13rem);
  background: var(--bg); font-weight: 600; line-height: 1.25;
}
.diagram span { display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
.diagram small:not(.sr-only) { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.diagram i { display: block; margin: 0 auto var(--space-2); width: 12px; height: 12px; border-radius: 50%; }
.diagram i.stale { outline: 2px solid var(--warning); outline-offset: 2px; }
.diagram [aria-current="true"] { box-shadow: inset 0 0 0 2px var(--accent); }
.more { align-self: center; }
@container (max-width: 620px) {
  .controls { gap: var(--space-1); padding: var(--space-1); }
  input[type="search"] { max-width: 100%; font-size: max(16px, var(--text-sm)); }
  .diagram { height: 32em; }
  .diagram button { padding-inline: var(--space-1); }
  .citation { gap: 0; }
}
</style>
