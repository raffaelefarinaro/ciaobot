<template>
  <section class="shared-map" aria-label="Connected memory map">
    <div class="shared-map-header">
      <p>Personal notes and linked brains</p>
      <button type="button" @click="load">Refresh</button>
    </div>
    <p v-if="loading" role="status">Loading connected brains…</p>
    <p v-else-if="error" role="alert">Could not load connected brains. Try Refresh.</p>
    <template v-else-if="graph">
      <p v-if="!graph.brains.length">No shared brains are linked to this workspace.</p>
      <template v-else>
        <p class="shared-map-legend"><span class="legend-connection"></span> Linked in Settings
          <span class="legend-citation"></span> Note citation
          <span class="legend-internal"></span> Note link
        </p>
        <p v-if="graph.citations_truncated || personalTruncated" class="shared-map-notice">
          This is a partial map. Some notes or citations may not be shown.
        </p>
        <div v-if="selectedCitation" class="shared-map-citation">
          <label :for="citationSelectId">Citation shown on the graph</label>
          <span :id="citationHelpId">One citation at a time</span>
          <select :id="citationSelectId" :aria-describedby="citationHelpId" :value="selectedCitation.key"
            @change="selectedCitationKey = ($event.target as HTMLSelectElement).value">
            <option v-for="(line, index) in citationLines" :key="line.key" :value="line.key">{{ index + 1 }}. {{ line.description }}</option>
          </select>
        </div>
        <p v-if="selectedCitation" class="shared-map-notice">{{ selectedCitation.description }}</p>
        <p class="shared-map-notice">Scroll the graph horizontally to see every cluster. Use the text view for note names and connections.</p>
        <div class="shared-map-drawing" tabindex="0" role="region" aria-label="Connected memory graph">
          <svg :viewBox="`0 0 ${width} ${height}`" :style="{ minWidth: width + 'px' }" aria-hidden="true">
            <g v-for="cluster in clusters" :key="cluster.id">
              <rect :x="cluster.x" y="16" :width="clusterWidth" :height="height - 32" rx="10" class="cluster-box" />
              <text :x="cluster.x + 16" y="40" class="cluster-title">{{ cluster.name.length > 24 ? cluster.name.slice(0, 23) + '…' : cluster.name }}<title>{{ cluster.name }}</title></text>
              <text :x="cluster.x + 16" y="61" class="cluster-status">{{ cluster.status }}</text>
            </g>
            <path v-for="(line, i) in connectionLines" :key="`s${i}`" data-connection
              :d="`M ${line.x1} 16 V 8 H ${line.x2} V 16`" class="connection" />
            <line v-for="(line, i) in internalLines" :key="`e${i}`"
              :x1="line.x1" :y1="line.y1" :x2="line.x2" :y2="line.y2" class="internal" />
            <polyline v-if="selectedCitation" data-citation :points="selectedCitation.points" class="citation" />
            <g v-for="point in points" :key="point.id">
              <circle :cx="point.x" :cy="point.y" r="5" :fill="categoryColorFor(point.type)" />
              <circle v-if="selectedCitation && (point.id === selectedCitation.a.id || point.id === selectedCitation.b.id)"
                :cx="point.x" :cy="point.y" r="8" class="citation-end" />
              <title>{{ point.title }}</title>
            </g>
          </svg>
        </div>
        <details class="shared-map-list">
          <summary>Notes and connections (text view)</summary>
          <section v-for="cluster in clusters" :key="cluster.id">
            <h3>{{ cluster.name }} <small>{{ cluster.status }}</small></h3>
            <ul><li v-for="node in cluster.nodes" :key="node.id">{{ node.title }}</li></ul>
          </section>
          <h3>Linked in Settings</h3>
          <ul><li v-for="edge in connectionDescriptions" :key="edge">{{ edge }}</li></ul>
          <h3>Note citations</h3>
          <p v-if="!citationDescriptions.length">No citations between the notes shown.</p>
          <ul v-else><li v-for="edge in citationDescriptions" :key="edge">{{ edge }}</li></ul>
          <h3>Note links within each cluster</h3>
          <p v-if="!internalDescriptions.length">No links between the notes shown.</p>
          <ul v-else><li v-for="edge in internalDescriptions" :key="edge">{{ edge }}</li></ul>
        </details>
      </template>
    </template>
  </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, useId, watch } from 'vue'
import { api } from '../lib/api'
import { categoryColorFor } from '../stores/memoryMap'

interface Node { id: string; title: string; type: string; degree: number }
interface Edge { source: string; target: string }
interface Brain { id: string; name: string; kind: string; status: 'available' | 'disabled' | 'unavailable'; truncated: boolean; nodes: Node[]; edges: Edge[] }
interface Graph { workspace: string; brains: Brain[]; connections: Edge[]; citations: Edge[]; citations_truncated: boolean }
const props = defineProps<{ workspace: string; nodes: Node[]; edges: Edge[] }>()
const graph = ref<Graph | null>(null)
const citationSelectId = useId()
const citationHelpId = useId()
const selectedCitationKey = ref('')
const loading = ref(false)
const error = ref(false)
let revision = 0
async function load() {
  const ticket = ++revision
  const workspace = props.workspace
  graph.value = null
  error.value = false
  if (!workspace) { loading.value = false; return }
  loading.value = true
  try {
    const response = await api.get<Graph>(`/api/vault/shared-brain-graph?workspace=${encodeURIComponent(workspace)}`)
    if (ticket === revision && workspace === props.workspace) {
      if (response.workspace === workspace) graph.value = response
      else error.value = true
    }
  } catch {
    if (ticket === revision && workspace === props.workspace) error.value = true
  } finally {
    if (ticket === revision) loading.value = false
  }
}
watch(() => props.workspace, load, { immediate: true, flush: 'sync' })
onBeforeUnmount(() => { revision++ })

// A fixed grid avoids a second O(n²) force simulation alongside the personal map.
// Its bounded sample is explicitly disclosed; every edge requires both endpoints.
const PERSONAL_LIMIT = 192
const clusterWidth = 220
const gap = 80
const width = computed(() => Math.max(300, clusters.value.length * (clusterWidth + gap) - gap + 32))
const personalTruncated = computed(() => props.nodes.length > PERSONAL_LIMIT)
const clusters = computed(() => [
  { id: props.workspace, name: props.workspace, status: personalTruncated.value ? 'Personal · first 192 notes' : 'Personal',
    nodes: props.nodes.slice(0, PERSONAL_LIMIT), edges: props.edges, x: 16 },
  ...(graph.value?.brains ?? []).map((brain, i) => ({
    ...brain, x: 16 + (i + 1) * (clusterWidth + gap),
    status: brain.status === 'disabled' ? 'Disabled' : brain.status === 'unavailable' ? 'Unavailable' : brain.truncated ? 'Shared · partial' : 'Shared',
  })),
])
const height = computed(() => Math.max(190, 104 + Math.max(0, ...clusters.value.map(c => Math.ceil(c.nodes.length / 8))) * 18))
const points = computed(() => clusters.value.flatMap(c => c.nodes.map((node, i) => ({
  ...node, clusterName: c.name, clusterX: c.x, x: c.x + 22 + (i % 8) * 24, y: 96 + Math.floor(i / 8) * 18,
}))))
const pointMap = computed(() => new Map(points.value.map(p => [p.id, p])))
function visibleEdges(edges: Edge[]) {
  return edges.flatMap(edge => {
    const a = pointMap.value.get(edge.source), b = pointMap.value.get(edge.target)
    return a && b ? [{ a, b, x1: a.x, y1: a.y, x2: b.x, y2: b.y,
      description: `${a.clusterName}: ${a.title} → ${b.clusterName}: ${b.title}` }] : []
  })
}
const internalLines = computed(() => visibleEdges(clusters.value.flatMap(c => c.edges)))
// Leave each marker through the gap between rows, then use the cluster's
// marker-free side gutter and a lane beneath every cluster. Even a citation
// spanning several clusters cannot pass through an unrelated marker.
const citationLines = computed(() => visibleEdges(graph.value?.citations ?? []).map(line => {
  const { a, b } = line
  const ax = a.clusterX + (a.x < b.x ? clusterWidth - 18 : 10)
  const bx = b.clusterX + (a.x < b.x ? 10 : clusterWidth - 18)
  const bottom = height.value - 8
  const vertices = [[a.x, a.y], [a.x, a.y + 9], [ax, a.y + 9], [ax, bottom],
    [bx, bottom], [bx, b.y + 9], [b.x, b.y + 9], [b.x, b.y]]
  return { ...line, key: JSON.stringify([a.id, b.id]), points: vertices.map(p => p.join(',')).join(' ') }
}))
const selectedCitation = computed(() =>
  citationLines.value.find(line => line.key === selectedCitationKey.value) ?? citationLines.value[0])
const internalDescriptions = computed(() => internalLines.value.map(({ a, b }) =>
  `${a.clusterName}: ${a.title} — ${b.clusterName}: ${b.title}`))
const citationDescriptions = computed(() => citationLines.value.map(e => e.description))
const connectionLines = computed(() => (graph.value?.connections ?? []).flatMap(edge => {
  const target = clusters.value.find(c => c.id === edge.target)
  return edge.source === props.workspace && target ? [{ x1: 16 + clusterWidth / 2, x2: target.x + clusterWidth / 2 }] : []
}))
const connectionDescriptions = computed(() => (graph.value?.connections ?? []).flatMap(edge => {
  const target = clusters.value.find(c => c.id === edge.target)
  return edge.source === props.workspace && target ? [`${props.workspace} → ${target.name}`] : []
}))
</script>

<style scoped>
.shared-map { overflow: auto; padding: var(--space-4); color: var(--fg); }
.shared-map-header { display: flex; align-items: center; justify-content: space-between; gap: var(--space-3); }
.shared-map-header p { font-weight: 600; }
button, summary { cursor: pointer; min-height: 44px; }
button { color: var(--fg); background: var(--surface); border: 1px solid var(--border); border-radius: 6px; padding: 0 var(--space-3); }
.shared-map-legend, .shared-map-notice { color: var(--fg2); font-size: var(--text-sm); line-height: 1.5; }
.shared-map-citation { display: grid; gap: var(--space-1); max-width: 42rem; color: var(--fg2); font-size: var(--text-sm); }
.shared-map-citation select { min-height: 44px; width: 100%; color: var(--fg); background: var(--bg2); border: 1px solid var(--border); border-radius: 6px; padding: 0 var(--space-2); }
.shared-map-legend span { display: inline-block; width: 24px; margin: 0 var(--space-1) 3px var(--space-3); border-top: 2px solid var(--fg2); }
.shared-map-legend span:first-child { margin-left: 0; }
.shared-map-legend .legend-connection { border-top-style: dashed; }
.shared-map-legend .legend-citation { border-color: var(--accent); }
.shared-map-legend .legend-internal { border-top-style: dotted; }
.shared-map-drawing { overflow: auto; border: 1px solid var(--border); border-radius: 10px; }
svg { display: block; width: 100%; }
.cluster-box { fill: none; stroke: var(--border); }
.cluster-title { fill: var(--fg); font: 600 13px var(--font); }
.cluster-status { fill: var(--fg2); font: 12px var(--font); }
.connection { fill: none; stroke: var(--fg2); stroke-width: 1.5; stroke-dasharray: 5 4; }
.internal { stroke: var(--fg2); stroke-opacity: .7; stroke-width: 1; stroke-dasharray: 1 3; }
.citation { fill: none; stroke: var(--accent); stroke-width: 2; }
.citation-end { fill: none; stroke: var(--accent); stroke-width: 1.5; }
.shared-map-list { margin-top: var(--space-3); }
.shared-map-list h3 { font-size: var(--text-sm); margin: var(--space-4) 0 var(--space-2); }
.shared-map-list small { color: var(--fg2); font-weight: 400; }
.shared-map-list li { overflow-wrap: anywhere; line-height: 1.5; }
</style>
