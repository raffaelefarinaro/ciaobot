<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue'
import { useElementSize } from '@vueuse/core'
import { formatLocale, t } from '../i18n'
import type { MemoryTopic } from '../lib/memoryTopics'
import { categoryColorFor, catKeyFor, type MemoryGraphEdge } from '../stores/memoryMap'

interface Brain {
  id: string
  name: string
  shared: boolean
  topics: MemoryTopic[]
}
const props = defineProps<{
  brains: Brain[]
  edges: MemoryGraphEdge[]
  citations: MemoryGraphEdge[]
}>()
const emit = defineEmits<{
  topic: [brainId: string, topicId: string]
  isolate: [brainId: string]
  connections: [a: string, b: string]
}>()

interface Point { x: number; y: number }
interface Endpoint { brain: number; topic: MemoryTopic }
interface Pair {
  a: { brain: number; topics: Set<MemoryTopic> }
  b: { brain: number; topics: Set<MemoryTopic> }
  count: number
}

// One badge per brain pair, with a branch to each participating topic.
const graph = computed(() => {
  const notes = new Map<string, Endpoint>()
  props.brains.forEach(({ topics }, brain) => {
    for (const topic of topics) {
      const endpoint = { brain, topic }
      for (const node of topic.nodes) notes.set(node.id, endpoint)
    }
  })
  const pairs = new Map<string, Pair>()
  for (const edge of props.citations) {
    let a = notes.get(edge.source)
    let b = notes.get(edge.target)
    if (!a || !b || a.brain === b.brain) continue
    if (a.brain > b.brain) [a, b] = [b, a]
    const key = `${a.brain}:${b.brain}`
    let pair = pairs.get(key)
    if (!pair) {
      pair = { a: { brain: a.brain, topics: new Set() }, b: { brain: b.brain, topics: new Set() }, count: 0 }
      pairs.set(key, pair)
    }
    pair.a.topics.add(a.topic)
    pair.b.topics.add(b.topic)
    pair.count++
  }
  const neighbors = new Map<MemoryTopic, Set<MemoryTopic>>()
  const internal: MemoryGraphEdge[] = []
  for (const edge of props.edges) {
    const a = notes.get(edge.source)
    const b = notes.get(edge.target)
    if (!a || !b || a.brain !== b.brain) continue
    if (a.topic === b.topic) {
      internal.push(edge)
    } else if (!neighbors.get(b.topic)?.has(a.topic)) {
      if (!neighbors.has(a.topic)) neighbors.set(a.topic, new Set())
      neighbors.get(a.topic)!.add(b.topic)
    }
  }
  return { pairs: [...pairs.values()], neighbors, internal }
})

const highlighted = shallowRef<Pair>()
watch(graph, () => { highlighted.value = undefined })
const viewport = ref<HTMLElement>()
const unit = ref<HTMLElement>()
const { width, height } = useElementSize(viewport)
const { width: em } = useElementSize(unit)

// Each row has one or two regions. Reserve wrapping lanes above each destination
// for earlier rows' citations and a central gutter for a same-row citation.
const layout = computed(() => {
  const scale = Math.max(1, em.value / 14)
  const w = Math.max(220, width.value / scale)
  const wide = w >= 650
  const named = props.brains.length > 3
  const rows = []
  for (let i = 0; i < props.brains.length;) {
    const size = wide && (i || props.brains.length === 2) ? 2 : 1
    const brains = props.brains.slice(i, i + size)
    const side = graph.value.pairs.find(p => p.a.brain === i && p.b.brain === i + 1 && brains.length === 2)
    const gap = side ? 100 : 20
    const span = brains.length === 2 ? (w - gap) / 2 : w
    const slots = Math.max(1, Math.floor(span / (named ? 204 : 100)))
    const regions = brains.map((brain, index) => {
      const incoming = graph.value.pairs.filter(p => p.b.brain === i + index && p.a.brain < i)
      const n = brain.topics.length
      const capacity = Math.max(1, Math.floor((span - 12) / 112))
      const ideal = Math.max(3, Math.round(Math.sqrt(n * span / 360)))
      const cols = Math.min(capacity, ideal, n || 1)
      return { brain, incoming, x: index * (span + gap), span, cols, bands: Math.max(1, Math.ceil(n / cols)) }
    })
    const lanes = Math.max(...regions.map(r => Math.ceil(r.incoming.length / slots)))
    const bands = Math.max(...regions.map(r => r.bands))
    rows.push({ regions, slots, side, bands, above: lanes ? lanes * (named ? 60 : 48) + 6 : i ? 16 : 0 })
    i += brains.length
  }
  const fixed = rows.reduce((sum, r) => sum + r.above + 56, 0)
  const bands = rows.reduce((sum, r) => sum + r.bands, 0)
  const pitch = Math.max(wide ? 122 : 102, (height.value / scale - fixed) / Math.max(1, bands))
  const centers = new Map<MemoryTopic, Point>()
  const regions = []
  const badges: (Point & { pair: Pair; width: number; named: boolean })[] = []
  let y = 0
  for (const row of rows) {
    y += row.above
    const h = 56 + pitch * row.bands
    if (row.side) badges.push({ pair: row.side, x: w / 2, y: y + h / 2, width: 94, named: false })
    for (const region of row.regions) {
      const { brain, x, span, cols, bands } = region
      region.incoming.forEach((pair, k, all) => {
        const lane = Math.floor(k / row.slots)
        const slot = span / Math.min(row.slots, all.length - lane * row.slots)
        badges.push({ pair, x: x + slot * (k % row.slots + .5), y: y - 3 - (lane + .5) * (named ? 60 : 48), width: slot - 8, named })
      })
      const cellH = (h - 56) / bands
      const topics = brain.topics.map((topic, k, all) => {
        const band = Math.floor(k / cols)
        const cellW = (span - 12) / Math.min(cols, all.length - band * cols)
        const center = {
          x: x + 6 + cellW * (k % cols + .5),
          y: y + 48 + cellH * (band + .5) + Math.min(12, cellH * .055) * (k % 2 ? 1 : -1),
        }
        centers.set(topic, center)
        return { topic, ...center, width: Math.min(174, cellW - 8), cellW, cellH }
      })
      regions.push({ brain, x, y, span, h, topics })
    }
    y += h
  }
  return { scale, w, h: y, centers, regions, badges }
})

function segment(a: Point, b: Point) {
  return `M${a.x},${a.y}L${b.x},${b.y}`
}

const drawing = computed(() => {
  const { regions, centers } = layout.value
  const dots = new Map<string, Point & { color: string; r: number }>()
  for (const region of regions) {
    for (const { topic, x, y, cellW, cellH } of region.topics) {
      // Place even a single note outside the label. Bound the SVG cost for large vaults.
      const sample = topic.nodes.slice(0, 95)
      sample.forEach((node, k) => {
        const angle = k * 2.4 - Math.PI / 2
        const radius = Math.sqrt(1 - k / sample.length)
        dots.set(node.id, {
          x: x + Math.min(98, cellW * .46) * radius * Math.cos(angle),
          y: y + Math.min(82, cellH * .42) * radius * Math.sin(angle),
          color: categoryColorFor(catKeyFor(node)),
          r: k % 9 ? 2 : 3.6,
        })
      })
    }
  }
  let local = ''
  for (const { source, target } of graph.value.internal) {
    const a = dots.get(source)
    const b = dots.get(target)
    if (a && b) local += segment(a, b)
  }
  let links = ''
  for (const [a, targets] of graph.value.neighbors) {
    for (const b of targets) links += segment(centers.get(a)!, centers.get(b)!)
  }
  return { dots: [...dots.values()], local, links }
})

function route(badge: Point & { pair: Pair }) {
  const { a, b } = badge.pair
  const { centers, regions } = layout.value
  const branches = (topics: Set<MemoryTopic>, point: Point) =>
    Array.from(topics, topic => segment(centers.get(topic)!, point)).join('')
  const destinations = branches(b.topics, badge)
  // Follow the outside edge when crossing intervening regions.
  const from = regions[a.brain]
  const next = regions.find(r => r.y > from.y)
  if (next && next.y < regions[b.brain].y) {
    const rail = from.x ? layout.value.w - 3 : 3
    const corner = { x: rail, y: from.y + from.h }
    return branches(a.topics, corner) + `M${rail},${corner.y}V${badge.y}H${badge.x}` + destinations
  }
  return branches(a.topics, badge) + destinations
}

function px(value: number) {
  return `${value * layout.value.scale}px`
}
function position(point: Point & { width: number }) {
  return { left: px(point.x), top: px(point.y), width: px(point.width) }
}
function names(pair: Pair) {
  return `${props.brains[pair.a.brain].name} ↔ ${props.brains[pair.b.brain].name}`
}
function count(pair: Pair) {
  return `${pair.count.toLocaleString(formatLocale.value)} ${pair.count === 1 ? t('link') : t('links')}`
}
</script>

<template>
  <div ref="viewport" class="atlas">
    <i ref="unit" aria-hidden="true" />
    <div class="sheet" :style="{ width: px(layout.w), height: px(layout.h) }">
      <svg aria-hidden="true" width="100%" height="100%" :viewBox="`0 0 ${layout.w} ${layout.h || 1}`">
        <rect v-for="r in layout.regions" :key="r.brain.id" :x="r.x + 1" :y="r.y + 1" :width="r.span - 2" :height="r.h - 2" rx="14" />
        <path :d="drawing.local" opacity=".25" />
        <path :d="drawing.links" opacity=".55" stroke-width="1.3" />
        <path v-for="badge in layout.badges" :key="`${badge.pair.a.brain}:${badge.pair.b.brain}`" class="citation"
          :opacity="highlighted ? (highlighted === badge.pair ? 1 : .12) : .45" :d="route(badge)" />
        <circle v-for="(dot, i) in drawing.dots" :key="i" :cx="dot.x" :cy="dot.y" :r="dot.r" :fill="dot.color" opacity=".86" />
      </svg>
      <div v-for="r in layout.regions" :key="r.brain.id" role="group" :aria-label="r.brain.name">
        <button
          type="button" class="brain"
          :style="{ left: px(r.x + 6), top: px(r.y + 3), maxWidth: px(r.span - 12) }"
          :title="brains.length === 1 ? t('Show all brains') : `${t('Isolate')}: ${r.brain.name}`"
          @click="emit('isolate', r.brain.id)"
        >
          <svg v-if="r.brain.shared" aria-hidden="true" width="14" height="16" viewBox="0 0 16 18" fill="none" stroke="currentColor" stroke-width="1.6">
            <rect x="2" y="8" width="12" height="9" rx="2" /><path d="M5 8V5a3 3 0 0 1 6 0v3" />
          </svg>
          <span>{{ r.brain.name }}</span>
          <small>{{ r.brain.shared ? t('Shared · Read-only') : t('Local') }}</small>
        </button>
        <button
          v-for="item in r.topics" :key="item.topic.id" type="button" class="topic"
          :style="position(item)" :title="item.topic.title"
          @click="emit('topic', r.brain.id, item.topic.id)"
        >
          <span>
            <b>{{ item.topic.title }}</b>
            <small>{{ item.topic.nodes.length.toLocaleString(formatLocale) }} {{ item.topic.nodes.length === 1 ? t('note') : t('notes') }}</small>
          </span>
        </button>
      </div>
      <button
        v-for="badge in layout.badges" :key="`${badge.pair.a.brain}:${badge.pair.b.brain}`"
        type="button" class="pair" :style="position(badge)"
        :title="names(badge.pair)" :aria-label="`${names(badge.pair)}: ${count(badge.pair)}`"
        @mouseenter="highlighted = badge.pair" @mouseleave="highlighted = undefined"
        @focus="highlighted = badge.pair" @blur="highlighted = undefined"
        @click="emit('connections', brains[badge.pair.a.brain].id, brains[badge.pair.b.brain].id)"
      >
        <span><small v-if="badge.named">{{ names(badge.pair) }}</small>{{ count(badge.pair) }}</span>
      </button>
    </div>
  </div>
</template>

<style scoped>
.atlas {
  flex: 1;
  min-height: 0;
  min-width: 0;
  overflow: auto;
  font-size: var(--text-sm);
  color: var(--fg);
}
.atlas > i { display: block; width: 1em; height: 0; }
.sheet { position: relative; }
.sheet > svg { position: absolute; inset: 0; pointer-events: none; }
.sheet > svg rect { fill: var(--bg2); fill-opacity: .74; stroke: var(--border-strong); }
.sheet > svg path { fill: none; stroke: var(--fg3); }
.sheet > svg .citation { stroke: var(--ink-link, var(--accent)); stroke-width: 1.8; stroke-dasharray: 6 5; }
button {
  position: absolute;
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: var(--touch);
  background: transparent;
  border: 0;
  border-radius: var(--radius-sm);
  padding: 0;
  color: inherit;
  font: inherit;
  font-weight: 600;
  line-height: 1.2;
  cursor: pointer;
}
button:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
small { display: block; font-weight: 400; color: var(--fg2); font-size: var(--text-sm); }
.brain { gap: var(--space-2); padding-inline: var(--space-2); background: var(--bg2); }
.brain svg { flex: none; color: var(--fg2); }
.brain span, small, .pair span { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.brain small { flex-shrink: 0; max-width: 65%; }
.topic, .pair { transform: translate(-50%, -50%); }
.topic { min-height: 5em; }
.topic span, .pair span {
  min-width: 0;
  padding: var(--space-1) 6px;
  border-radius: var(--radius-sm);
  background: var(--bg2);
}
.topic b {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  overflow: hidden;
  overflow-wrap: anywhere;
  font-weight: inherit;
}
.topic small { margin-top: 3px; }
.pair span {
  background: var(--bg);
  color: var(--ink-link, var(--accent));
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-pill);
  padding: 5px 10px;
}
.brain:hover, .brain:is(:focus-visible, :active),
button:hover > span, button:is(:focus-visible, :active) > span {
  background: var(--bg3);
  color: var(--ink-link, var(--accent));
}
</style>
