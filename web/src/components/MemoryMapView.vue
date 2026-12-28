<template>
  <div class="memory-map">
    <!-- The sections are listed in the sidebar (like Settings' tabs), so the
         header only names where you are: no mode switch, no tab row. -->
    <PaneHeader :page-tag="route.params.section === 'review' ? t('Memory · Legacy review') : `${t('Memory')} · ${t(SECTION_LABELS[mm.section])}`" @open-sidebar="emit('open-sidebar')" />

    <!-- Categories is configuration, not a queue: no always-loaded budget rail
         beside it, and one column for the whole list and its drawer. -->
    <LegacyProposalReview v-if="route.params.section === 'review'" />
    <div v-else-if="mm.section === 'categories'" class="mm-review-wrap">
      <div class="page-grid page-grid--single mm-review-grid">
        <div class="page-main">
          <MemoryCategoriesPanel />
        </div>
      </div>
    </div>

    <div v-else-if="mm.section === 'queue'" class="mm-review-wrap">
      <div class="page-grid mm-review-grid" :class="{ 'page-grid--single': queueSection !== 'unsure' }">
        <div class="page-main">
          <div class="mm-queue-switch" role="group" :aria-label="t('Queue sections')">
            <button type="button" :aria-pressed="queueSection === 'unsure'" @click="selectQueueSection('unsure')"><span aria-hidden="true">{{ queueSection === 'unsure' ? '✓ ' : '' }}</span>{{ t('Unsure') }}</button>
            <button type="button" :aria-pressed="queueSection === 'skills'" @click="selectQueueSection('skills')"><span aria-hidden="true">{{ queueSection === 'skills' ? '✓ ' : '' }}</span>{{ t('Proposals') }}</button>
            <button type="button" :aria-pressed="queueSection === 'managed'" @click="selectQueueSection('managed')"><span aria-hidden="true">{{ queueSection === 'managed' ? '✓ ' : '' }}</span>{{ t('Captured activity') }}</button>
          </div>
          <MemoryUnsurePanel
            v-show="queueSection === 'unsure'"
            :active="queueSection === 'unsure'"
            :question-id="typeof route.query.question === 'string' ? route.query.question : undefined"
            :discussion-chat-id="typeof route.query.discussion === 'string' ? route.query.discussion : undefined"
            :discussion-workspace="typeof route.query.workspace === 'string' ? route.query.workspace : undefined"
          />
          <ManagedMemoryQueue v-if="queueSection === 'managed'" />
          <MemorySkillsPanel v-show="queueSection === 'skills'" :active="queueSection === 'skills'" />
        </div>
        <aside v-if="queueSection === 'unsure'" class="page-rail mm-review-rail" :aria-label="t('About the Unsure list')">
          <MemoryUnsureRail />
          <MemoryGuideBudget />
        </aside>
      </div>
    </div>

    <!-- Changes: what Ciaobot changed on its own, with the week's counts beside it. -->
    <div v-else-if="mm.section === 'changes'" class="mm-review-wrap">
      <div class="page-grid mm-review-grid">
        <div class="page-main">
          <MemoryChangesPanel />
        </div>
        <aside class="page-rail mm-review-rail" :aria-label="t('Changes')">
          <MemoryChangesRail />
        </aside>
      </div>
    </div>

    <!-- Workspace care: the last daily run, read from its report file. -->
    <div v-else-if="mm.section === 'care'" class="mm-review-wrap">
      <div class="page-grid mm-review-grid">
        <div class="page-main">
          <MemoryCarePanel />
        </div>
        <aside class="page-rail mm-review-rail" :aria-label="t('About the daily care run')">
          <MemoryCareRail />
        </aside>
      </div>
    </div>

    <!-- The map takes the whole pane: toolbar across the top, the drawing
         under it, and a note's details in a docked tile at the right edge —
         the same tile a pinned file opens in. The vault's numbers are one line
         in the toolbar; what the old rail listed is elsewhere (Unlinked is the
         Orphans filter, Most connected is List sorted by links). -->
    <div v-else class="mm-body" :class="{ 'mm-body--detail-open': !!selectedMapNote, 'mm-body--dragging-detail': isDraggingDetail }">
      <div class="mm-surface">
        <div v-if="!mm.loading && !mm.loadError" class="mm-toolbar">
          <div class="mm-seg" role="group" :aria-label="t('View')">
            <button
              type="button"
              :class="{ active: mm.view === 'topics' }"
              :aria-pressed="mm.view === 'topics'"
              @click="setMapView('topics')"
            >{{ t('Topics') }}</button>
            <button
              type="button"
              :class="{ active: mm.view === 'graph' }"
              :aria-pressed="mm.view === 'graph'"
              :title="t('Show the vault as a graph')"
              @click="setMapView('graph')"
            >{{ t('Graph') }}</button>
            <button
              type="button"
              :class="{ active: mm.view === 'list' }"
              :aria-pressed="mm.view === 'list'"
              :title="t('Show the vault as a sortable list')"
              @click="setMapView('list')"
            >{{ t('List') }}</button>
          </div>
          <select
            id="mm-orphan-filter"
            v-model="mm.orphanFilter"
            class="mm-filter"
            :aria-label="t('Which notes to show')"
            :title="t('Filter by links and citations in the loaded map')"
          >
            <option value="all">{{ t('All notes') }}</option>
            <option value="hide">{{ t('Linked only') }}</option>
            <option value="only">{{ t('Orphans only') }}</option>
          </select>
          <p v-if="mm.view !== 'topics' || mm.staleFilter" class="mm-toolbar-stats" :aria-label="t('Map counts')">
            <span :title="t('Notes shown after filters')"><strong>{{ visibleMapNodes.length.toLocaleString(formatLocale) }}</strong> {{ visibleMapNodes.length === 1 ? t('note') : t('notes') }}</span>
            <span :title="t('Links and citations across the loaded map, before filters')"><strong>{{ mapLinkCount.toLocaleString(formatLocale) }}</strong> {{ mapLinkCount === 1 ? t('link') : t('links') }}</span>
            <span :title="t('Notes with no links or citations in the loaded map, before filters')"><strong>{{ mm.mapUnlinkedCount.toLocaleString(formatLocale) }}</strong> {{ t('unlinked') }}</span>
            <!-- The number is the one figure worth acting on: pressing it
                 narrows the map and the list to those notes, pressing it again
                 brings the rest back. -->
            <button
              v-if="mm.staleNotes.length"
              type="button"
              class="mm-toolbar-stale mm-stat-btn"
              :class="{ active: mm.staleFilter }"
              :aria-pressed="mm.staleFilter"
              :aria-label="`${mm.staleNotes.length.toLocaleString(formatLocale)} ${t('due for review')}: ${t(mm.staleFilter ? 'show all notes' : 'show only these notes')}`"
              :title="mm.staleFilter ? t('Show all notes') : t('Show only notes due for Workspace care. Recently reviewed notes are excluded.')"
              @click="mm.toggleStaleFilter()"
            ><strong>{{ mm.staleNotes.length.toLocaleString(formatLocale) }}</strong> {{ t('due for review') }}</button>
            <!-- A recently reviewed note can still have overdue or undated facts. -->
            <span
              v-if="mm.entryStaleNotes.length"
              class="mm-toolbar-entries"
              :title="t('Notes with overdue or unverified facts, even if Care recently reviewed the note. Open a note to see which facts.')"
            ><strong>{{ mm.entryStaleNotes.length.toLocaleString(formatLocale) }}</strong> {{ t('with flagged facts') }}</span>
          </p>
        </div>
        <div v-if="!mm.loading && !mm.loadError && (sharedLoading || sharedError || partialMap)" class="mm-brain-notice">
          <span role="status">{{ sharedLoading ? t('Loading shared brains…') : sharedError ? t('Could not load shared brains.') : t('Partial map: some shared notes or citations may be missing.') }}</span>
          <button v-if="sharedError" type="button" @click="loadSharedGraph(store.activeWorkspace)">{{ t('Retry') }}</button>
        </div>
        <div v-if="mm.refreshFailed" class="mm-brain-notice" role="status">
          {{ t('Showing saved notes. Refresh failed.') }}
          <button type="button" @click="mm.loadGraph(store.activeWorkspace, { background: true })">{{ t('Retry') }}</button>
        </div>
        <SkeletonLoader v-if="mm.loading && mm.view === 'topics'" :label="t('Loading vault graph')" variant="custom">
          <MemoryMapShape />
        </SkeletonLoader>
        <SkeletonLoader v-else-if="mm.loading" :label="t('Loading vault graph')" variant="graph" />
        <div v-else-if="mm.loadError" class="mm-empty" role="alert">
          {{ mm.loadError }}
          <button class="btn-secondary" type="button" @click="mm.loadGraph(store.activeWorkspace)">{{ t('Retry') }}</button>
        </div>
        <template v-else-if="mm.view === 'topics'">
          <div v-if="!visibleMapNodes.length && !sharedLoading" class="mm-empty" role="status">
            <template v-if="mm.nodes.length || sharedNodes.length">
              {{ t('No notes match these filters.') }}
              <button class="btn-secondary" type="button" @click="clearMapFilters">{{ t('Clear filters') }}</button>
            </template>
            <template v-else>{{ t('No notes found') }}</template>
          </div>
          <MemoryTopicExplorer
            v-else
            :key="store.activeWorkspace"
            :brains="topicBrains"
            :refreshing="sharedLoading"
            :linked-ids="linkedIds"
            :edges="visibleInternalEdges"
            :citations="visibleCitations"
            @open="openTopicNote"
          />
        </template>
        <template v-else-if="mm.view === 'graph'">
        <div class="mm-canvas-wrap" ref="canvasWrap" tabindex="0" role="region" :aria-label="t('Vault graph')">
          <canvas
            ref="canvasEl"
            :class="{ 'mm-canvas--node-hover': !!hoveredNode }"
            aria-hidden="true"
            @pointerdown="onPointerDown"
            @pointermove="onCanvasPointerMove"
            @pointerleave="clearHover"
            @pointerup="onPointerUp"
            @pointercancel="onPointerCancel"
            @lostpointercapture="onLostPointerCapture"
            @wheel.prevent="onWheel"
            @contextmenu.prevent
          />
          <!-- One bordered group of named controls, so zoom reads as a tool
               rather than three loose glyphs over the drawing. -->
          <div class="mm-zoom-controls" role="group" :aria-label="t('Zoom')">
            <button type="button" :title="t('Zoom in')" :aria-label="t('Zoom in')" @click="zoom(1.25)">+</button>
            <button type="button" :title="t('Zoom out')" :aria-label="t('Zoom out')" @click="zoom(0.8)">−</button>
            <button type="button" :title="t('Fit the whole graph')" :aria-label="t('Fit the whole graph')" @click="resetCamera(true)">⤢</button>
          </div>
          <div
            v-if="hoveredNode"
            class="mm-hover-tip"
            :style="{ left: hoverPos.x + 'px', top: hoverPos.y + 'px' }"
          >{{ qualifiedTitle(hoveredNode) }}</div>
          <!-- How to work the drawing, over its bottom edge. -->
          <p class="mm-canvas-note">
            <span class="mm-legend-stale" aria-hidden="true"></span>{{ t('Due for review ·') }}
            <template v-if="visibleCitations.length"><span class="mm-legend-citation" aria-hidden="true"></span>{{ t('Note citation ·') }} </template>
            <template v-if="zoomedOut">{{ t('Hover or tap a note to name it, zoom in for titles, or use List to work by keyboard.') }}</template>
            <template v-else>{{ t('Click a note to open it and light up its neighbours. Drag to pan.') }}</template>
          </p>
        </div>
        </template>
        <div v-else class="mm-list-wrap" tabindex="0" role="region" :aria-label="t('Vault notes list')">
          <details v-if="hasBrains" class="mm-map-relationships" @toggle="relationshipsOpen = ($event.target as HTMLDetailsElement).open">
            <summary>{{ t('Sources and relationships') }}</summary>
            <template v-if="relationshipsOpen">
              <ul>
                <li>{{ localSource }}</li>
                <li v-for="brain in sharedGraph?.brains" :key="brain.id">
                  {{ brain.name }} · {{ brainStatus(brain) }}
                </li>
              </ul>
              <h3>{{ t('Note citations') }}</h3>
              <p v-if="!visibleCitations.length">{{ t('No citations between the notes shown.') }}</p>
              <ul v-else>
                <li v-for="edge in visibleCitations" :key="JSON.stringify([edge.source, edge.target])">
                  {{ edgeDescription(edge, '→') }}
                </li>
              </ul>
              <h3>{{ t('Links within each source') }}</h3>
              <p v-if="!visibleInternalEdges.length">{{ t('No links between the notes shown.') }}</p>
              <ul v-else>
                <li v-for="edge in visibleInternalEdges" :key="JSON.stringify([edge.source, edge.target])">
                  {{ edgeDescription(edge, '—') }}
                </li>
              </ul>
            </template>
          </details>
          <table>
            <thead>
              <!-- Sortable headers state which way they are sorted, in both the
                   caret and aria-sort. -->
              <tr>
                <th :aria-sort="ariaSort('title')">
                  <button type="button" class="mm-sort" @click="setSort('title')">
                    {{ t('Name') }}<span class="mm-sort-caret" aria-hidden="true">{{ sortCaret('title') }}</span>
                  </button>
                </th>
                <th :aria-sort="ariaSort('type')">
                  <button type="button" class="mm-sort" @click="setSort('type')">
                    {{ t('Type') }}<span class="mm-sort-caret" aria-hidden="true">{{ sortCaret('type') }}</span>
                  </button>
                </th>
                <th class="th-plain">{{ t('Tags') }}</th>
                <th :aria-sort="ariaSort('degree')">
                  <button type="button" class="mm-sort" @click="setSort('degree')">
                    {{ t('Links') }}<span class="mm-sort-caret" aria-hidden="true">{{ sortCaret('degree') }}</span>
                  </button>
                </th>
                <th :aria-sort="ariaSort('age')">
                  <button type="button" class="mm-sort" :title="t('Age since the note’s updated date or last file change')" @click="setSort('age')">
                    {{ t('Age') }}<span class="mm-sort-caret" aria-hidden="true">{{ sortCaret('age') }}</span>
                  </button>
                </th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="n in sortedVisibleNodes"
                :key="n.id"
                :class="{ current: mm.selectedId === n.id }"
                @click="activateRow(n, $event)"
              >
                <!-- The row opens the note by click, but a plain row handler is
                     unreachable by keyboard. A native button in the title cell
                     gives the same action a focusable, named control while the
                     row click keeps the whole-row pointer target. -->
                <td class="cell-title">
                  <button
                    type="button"
                    class="mm-title-btn"
                    :data-mm-return="n.id"
                    :aria-pressed="mm.selectedId === n.id"
                    :aria-label="`${brainByNote.has(n.id) ? t('View') : t('Open')} ${qualifiedTitle(n)}`"
                    @click.stop="activateRow(n, $event)"
                  ><span class="dot" :style="{ background: colorForNode(n) }" />{{ n.title }}</button>
                  <span v-if="hasBrains" class="mm-note-source">{{ sourceName(n.id) }}</span>
                </td>
                <td class="muted">{{ categoryLabelFor(n) }}</td>
                <td class="muted mm-tags">{{ n.tags.slice(0, 4).join(', ') }}</td>
                <td class="deg-n">{{ mm.mapDegreeOf(n) }}</td>
                <td class="mm-age" :class="{ 'stale-age': n.stale }">{{ mm.ageLabelOf(n) || '—' }}<span v-if="n.stale" class="stale-flag" :title="t('Unverified past the review horizon')">{{ t('Needs review') }}</span></td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
      <!-- The gap between the drawing and the tile is its resize handle, as it
           is between a chat and a pinned file. -->
      <div
        v-if="selectedMapNote && !isNarrow"
        class="mm-tile-gutter"
        :title="t('Drag to resize')"
        aria-hidden="true"
        @mousedown="startDetailDrag"
      ></div>
      <aside
        v-if="selectedMapNote"
        ref="detailPanel"
        class="mm-tile"
        :style="isNarrow ? undefined : { width: detailWidth + 'px' }"
        role="dialog"
        :aria-modal="isNarrow ? 'true' : undefined"
        :aria-label="t('Details for {title}').split('{title}').join(qualifiedTitle(selectedMapNote))"
      >
        <PinnedFilePanel
          v-if="mm.selectedNode"
          ref="notePanel"
          :write-pending="!!confirmingFact"
          :key="mm.selectedNode.id"
          :file-path="mm.selectedNode.id"
          in-memory-map
          :close-label="t('Close note')"
          @close="closeDetail"
        >
          <template #lead>
            <div v-if="mm.selectedNode.stale" class="mm-tile-stale" role="note">
              <p>
                <strong>{{ t('Due for review. Note age:') }} {{ staleAgeWords(mm.selectedNode) }}.</strong>
                {{ staleRuleWords(mm.selectedNode) }}
              </p>
            </div>

            <!-- The facts inside the note, one level below the callout above.
                 None of them is about this FILE being old: a person note
                 re-stamped last week is not stale here, and is still holding a
                 fact from two years ago. Shown whenever the detector ran, not
                 only when something is wrong, because "every fact in here is
                 current" is the other half of the claim and the useful one. -->
            <div
              v-if="mm.selectedNode.entryCoverage"
              class="mm-tile-entries"
              :class="{ 'mm-tile-entries--due': mm.selectedNode.entryCoverage.stale_entries.length > 0 }"
              role="note"
            >
              <p class="mm-tile-entries-head">
                <strong>{{ t('Facts inside this note') }}</strong>
                — {{ entryCoverageWords(mm.selectedNode.entryCoverage) }}
              </p>
              <ul v-if="mm.selectedNode.entryCoverage.stale_entries.length" class="mm-tile-entry-list">
                <li
                  v-for="entry in mm.selectedNode.entryCoverage.stale_entries"
                  :key="entry.identity"
                >
                  <div class="mm-fact-copy">
                    <span class="mm-tile-entry-why">{{ entryReasonWords(entry) }}</span>
                    <span class="mm-tile-entry-text">{{ entry.excerpt }}</span>
                  </div>
                  <button
                    v-if="entry.fact_id"
                    type="button"
                    class="btn-small"
                    :aria-label="`${t('Confirm')}: ${entry.excerpt}`"
                    :disabled="!!confirmingFact || notePanel?.isBusyAuthoring || mm.loadedWorkspace !== store.activeWorkspace"
                    @click="confirmFact(entry.fact_id)"
                  >{{ confirmingFact === entry.fact_id ? t('Saving…') : t('Confirm') }}</button>
                  <span v-else class="mm-hint">{{ t('Use Edit to review the full entry and its verification date.') }}</span>
                </li>
              </ul>
              <p v-if="mm.selectedNode.entryCoverage.more_stale_entries" class="mm-hint">
                {{ t('And {n} more.').replace('{n}', String(mm.selectedNode.entryCoverage.more_stale_entries)) }}
              </p>
              <p class="mm-fact-status" role="status" tabindex="-1" ref="factStatusEl">{{ factStatus }}</p>
            </div>
          </template>
          <template #after>
            <section class="mm-tile-links" aria-labelledby="mm-tile-links-title">
              <h3 id="mm-tile-links-title">{{ t('Linked notes') }} <span>{{ mm.neighborsOf(mm.selectedNode.id).length }}</span></h3>
              <p v-if="!mm.neighborsOf(mm.selectedNode.id).length" class="mm-hint">{{ t('Nothing links here, and it links nowhere.') }}</p>
              <button
                v-for="nb in mm.neighborsOf(mm.selectedNode.id)"
                :key="nb.id"
                type="button"
                class="mm-tile-link"
                :data-mm-return="nb.id"
                :aria-label="t('Show {title} on the map').split('{title}').join(nb.title)"
                @click="openNeighbor(nb.id, $event)"
              >
                <span class="dot" :style="{ background: colorForNode(nb) }" />
                <span class="mm-tile-link-title">{{ nb.title }}</span>
                <small>{{ nb.degree }} {{ nb.degree === 1 ? t('link') : t('links') }}</small>
              </button>
              <button type="button" class="mm-delete-btn" :disabled="deletingNote" @click="deleteNote(mm.selectedNode.id)">
                {{ deletingNote ? t('Deleting…') : t('Delete note') }}
              </button>
            </section>
          </template>
        </PinnedFilePanel>
        <section v-else class="mm-shared-note">
          <button type="button" class="mm-tile-link" @click="closeDetail">{{ t('Close note') }}</button>
          <h2>{{ selectedMapNote.title }}</h2>
          <p>{{ sourceName(selectedMapNote.id) }} · {{ categoryLabelFor(selectedMapNote) }} {{ t('· Read-only') }}</p>
          <h3 v-if="selectedRelationships.length">{{ t('Relationships on this map') }}</h3>
          <ul v-if="selectedRelationships.length">
            <li v-for="edge in selectedRelationships" :key="JSON.stringify([edge.source, edge.target, edge.citation])">
              {{ edgeDescription(edge, edge.citation ? '→' : '—') }}
            </li>
          </ul>
        </section>
      </aside>
    </div>
  </div>
</template>

<script setup lang="ts">
import { formatLocale, t } from '../i18n'
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, toRaw, watch } from 'vue'
import PaneHeader from './PaneHeader.vue'
import SkeletonLoader from './SkeletonLoader.vue'
import MemoryMapShape from './MemoryMapShape.vue'
import MemoryTopicExplorer from './MemoryTopicExplorer.vue'
import MemoryGuideBudget from './MemoryGuideBudget.vue'
import MemoryCategoriesPanel from './MemoryCategoriesPanel.vue'
import MemoryUnsurePanel from './MemoryUnsurePanel.vue'
import MemoryUnsureRail from './MemoryUnsureRail.vue'
import MemoryCarePanel from './MemoryCarePanel.vue'
import MemorySkillsPanel from './MemorySkillsPanel.vue'
import ManagedMemoryQueue from './ManagedMemoryQueue.vue'
import LegacyProposalReview from './LegacyProposalReview.vue'
import MemoryChangesPanel from './MemoryChangesPanel.vue'
import MemoryChangesRail from './MemoryChangesRail.vue'
import MemoryCareRail from './MemoryCareRail.vue'
import { useProjectStore } from '../stores/projects'
import {
  useMemoryMapStore, categoryLabelFor, categoryColorFor, catKeyFor, isMemorySection,
  memorySectionPath, seededOffset, type MapView, type MemoryGraphEdge, type MemoryGraphEntryCoverage, type MemoryGraphEntryFinding, type MemoryGraphNode, type MemorySection,
} from '../stores/memoryMap'
import { placeBrainClusters, type SharedMapBrain, type SharedMapGraph } from '../lib/memoryBrainGraph'
import { api } from '../lib/api'
import { askConfirm } from '../lib/confirm'
import { ageInWords } from '../lib/ageWords'
import { useModalFocus } from '../composables/useModalFocus'
import { isLightTheme } from '../lib/theme'
import PinnedFilePanel from './PinnedFilePanel.vue'
import { useRoute, useRouter } from 'vue-router'
import { easeOutCubic, tweenCamera, type CameraState } from '../lib/cameraTween'
import { prefersReducedMotion } from '../lib/motion'
import { GraphGesture } from '../lib/graphGesture'
import {
  COOLING_DURATION_MS,
  DEFAULT_SCALE,
  LABEL_CELL,
  LABEL_FONT_PX,
  LABEL_MAX_W,
  LABEL_PAD,
  SETTLE_FRAMES_REQUIRED,
  SETTLE_VELOCITY_EPS,
  clampScale,
  ellipsize as ellipsizeTo,
  fitCameraFor,
  hexToRgba,
  hitTest as hitTestNodes,
  labelDegreeFloor,
  labelsVisible,
  minHitRadiusForScale,
  nodeRadius,
  screenToWorld as toWorld,
  stepSimulation as stepLayout,
  warmupStepsFor,
  worldToScreen as toScreen,
} from '../lib/graphLayout'

const emit = defineEmits<{ 'open-sidebar': [] }>()

const store = useProjectStore()
const mm = useMemoryMapStore()
const sharedGraph = ref<SharedMapGraph | null>(null)
const sharedLoading = ref(false)
const sharedError = ref(false)
const relationshipsOpen = ref(false)
let sharedRequest = 0
let sharedAbort: AbortController | undefined

function invalidateSharedGraph(workspace: string) {
  const ticket = ++sharedRequest
  sharedAbort?.abort()
  sharedAbort = undefined
  // Only this scan's own notes lose their selection here. The local graph
  // can still be loading a preselected note and validates it independently.
  if (mm.selectedId && brainByNote.value.has(mm.selectedId)) closeDetail()
  sharedGraph.value = null
  sharedError.value = false
  sharedLoading.value = Boolean(workspace)
  return ticket
}

async function loadSharedGraph(workspace: string) {
  const ticket = invalidateSharedGraph(workspace)
  if (!workspace) return
  sharedAbort = new AbortController()
  try {
    const graph = await api.get<SharedMapGraph>(
      `/api/vault/shared-brain-graph?workspace=${encodeURIComponent(workspace)}`, sharedAbort.signal,
    )
    if (ticket !== sharedRequest) return
    if (graph.workspace !== workspace) throw new Error('Shared map workspace changed')
    sharedGraph.value = graph
  } catch {
    if (ticket === sharedRequest) sharedError.value = true
  } finally {
    if (ticket === sharedRequest) {
      sharedAbort = undefined
      sharedLoading.value = false
    }
  }
}

const hasBrains = computed(() => Boolean(sharedGraph.value?.brains.length))
const partialMap = computed(() => sharedGraph.value?.citations_truncated
  || sharedGraph.value?.brains.some(brain => brain.status === 'available' && brain.truncated))
const localSource = computed(() => `${t('Local vault')} · ${store.activeWorkspace}`)
const brainByNote = computed(() => new Map(
  (sharedGraph.value?.brains ?? []).flatMap(brain => brain.nodes.map(note => [note.id, brain] as const)),
))
const linkedBrainIds = computed(() => new Set(sharedGraph.value?.connections
  .filter(edge => edge.source === store.activeWorkspace).map(edge => edge.target)))
function brainStatus(brain: SharedMapBrain) {
  if (brain.status === 'disabled') return t('Disabled in Settings')
  const linked = linkedBrainIds.value.has(brain.id) ? t('Linked in Settings') : t('Shared')
  if (brain.status === 'unavailable') return `${linked} · ${t('Unavailable')}`
  if (brain.truncated) return `${linked} · ${t('Partial scan')}`
  return brain.nodes.length ? `${linked} · ${t('Read-only')}` : `${linked} · ${t('No notes found')}`
}
function sourceName(id: string) {
  return brainByNote.value.get(id)?.name ?? localSource.value
}
function qualifiedTitle(note: MemoryGraphNode) {
  return hasBrains.value ? `${note.title} (${sourceName(note.id)})` : note.title
}

const sharedNodes = computed<MemoryGraphNode[]>(() => (sharedGraph.value?.brains ?? []).flatMap(brain =>
  brain.nodes.map(note => ({
    ...note, tags: [], aliases: [], description: '', workspace: store.activeWorkspace,
    updated: '', mtime: 0, stale: false, ageDays: null,
    x: seededOffset(note.id, 'x'), y: seededOffset(note.id, 'y'), vx: 0, vy: 0,
  })),
))
const knownCitations = computed(() => (sharedGraph.value?.citations ?? []).filter(({ source, target }) =>
  mm.loadedWorkspace === sharedGraph.value?.workspace
    && (mm.nodesById.has(source) || brainByNote.value.has(source))
    && brainByNote.value.has(target)
    && brainByNote.value.get(source) !== brainByNote.value.get(target),
))
watch([sharedNodes, knownCitations], ([nodes, citations]) => {
  mm.setSharedMapNodes(nodes, citations)
})
const selectedMapNote = computed(() => mm.selectedNode ?? sharedNodes.value.find(note => note.id === mm.selectedId))
const visibleMapNodes = computed(() => [...mm.visibleNodes, ...mm.visibleSharedNodes])
const linkedIds = computed(() => new Set(visibleMapNodes.value.filter(n => mm.mapDegreeOf(n) > 0).map(n => n.id)))
const visibleMapById = computed(() => new Map(visibleMapNodes.value.map(note => [note.id, note])))
const sharedInternalEdges = computed(() => (sharedGraph.value?.brains ?? []).flatMap(brain => brain.edges))
const mapLinkCount = computed(() => mm.edges.length + sharedInternalEdges.value.length + knownCitations.value.length)
function visibleEdges(edges: MemoryGraphEdge[]) {
  return edges.filter(({ source, target }) => visibleMapById.value.has(source) && visibleMapById.value.has(target))
}
const visibleInternalEdges = computed(() => visibleEdges([...mm.edges, ...sharedInternalEdges.value]))
const visibleCitations = computed(() => visibleEdges(knownCitations.value))
const topicBrains = computed(() => {
  const brains = [{ id: 'local', name: store.activeWorkspace, shared: false, nodes: mm.visibleNodes }]
  for (const brain of sharedGraph.value?.brains ?? []) {
    if (brain.status !== 'available') continue
    const nodes = brain.nodes.flatMap(note => visibleMapById.value.get(note.id) ?? [])
    if (nodes.length) brains.push({ id: 'shared:' + brain.id, name: brain.name, shared: true, nodes })
  }
  return brains.filter(brain => brain.nodes.length)
})
function clearMapFilters() {
  mm.search = ''
  mm.orphanFilter = 'all'
  mm.resetCategories()
}
function openTopicNote(id: string) {
  if (!visibleMapById.value.has(id)) return
  detailReturnFocus.value = { id, el: document.activeElement instanceof HTMLElement ? document.activeElement : null }
  mm.selectNode(id)
  if (!isNarrow.value) void nextTick(() => detailPanel.value?.querySelector('button')?.focus())
}
const drawnEdges = computed(() => [
  ...visibleInternalEdges.value.map(edge => ({ ...edge, citation: false })),
  ...visibleCitations.value.map(edge => ({ ...edge, citation: true })),
])
const selectedRelationships = computed(() =>
  drawnEdges.value.filter(edge => edge.source === mm.selectedId || edge.target === mm.selectedId))
function edgeDescription(edge: MemoryGraphEdge, separator: string) {
  const title = (id: string) => `${sourceName(id)}: ${visibleMapById.value.get(id)?.title}`
  return `${title(edge.source)} ${separator} ${title(edge.target)}`
}

// ---------- note tile resizer ----------
// Mirrors the chat's pinned-file split: draggable, persisted, snaps to default.
// A document tile, not a sidebar, so it opens wide enough for the note's prose.
const DETAIL_DEFAULT_WIDTH = 440
const DETAIL_MIN_WIDTH = 300
const DETAIL_MAX_WIDTH = 760
const DETAIL_SNAP_THRESHOLD = 12
function safeGetDetailWidth(): number {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem('ciao:mm-tile-width') : null
    const n = raw ? Number(raw) : NaN
    return Number.isFinite(n) ? n : DETAIL_DEFAULT_WIDTH
  } catch {
    return DETAIL_DEFAULT_WIDTH
  }
}
function safeSetDetailWidth(v: number) {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem('ciao:mm-tile-width', String(v))
  } catch {}
}
const detailWidth = ref(safeGetDetailWidth())
const isDraggingDetail = ref(false)
// Below 900px the tile is a bottom sheet (CSS); the persisted width applies
// only above it, and the sheet traps focus like any other modal.
const isNarrow = ref(window.innerWidth <= 900)
const detailPanel = ref<HTMLElement | null>(null)
const narrowDetailOpen = computed(() => isNarrow.value && Boolean(selectedMapNote.value))
useModalFocus(detailPanel, narrowDetailOpen, {
  onEscape: closeDetail,
  restoreFocus: false,
})
function onResizeNarrow() { isNarrow.value = window.innerWidth <= 900 }
if (typeof window !== 'undefined') window.addEventListener('resize', onResizeNarrow)
let detailDragStartX = 0
let detailDragStartWidth = 0
function startDetailDrag(e: MouseEvent) {
  e.preventDefault()
  isDraggingDetail.value = true
  detailDragStartX = e.clientX
  detailDragStartWidth = detailWidth.value
  window.addEventListener('mousemove', handleDetailDrag)
  window.addEventListener('mouseup', stopDetailDrag)
  document.body.classList.add('is-dragging-layout')
}
function handleDetailDrag(e: MouseEvent) {
  if (!isDraggingDetail.value) return
  // Dragging the left edge: moving left (negative delta) grows the panel.
  const delta = detailDragStartX - e.clientX
  let next = detailDragStartWidth + delta
  if (Math.abs(next - DETAIL_DEFAULT_WIDTH) < DETAIL_SNAP_THRESHOLD) next = DETAIL_DEFAULT_WIDTH
  next = Math.max(DETAIL_MIN_WIDTH, Math.min(DETAIL_MAX_WIDTH, next))
  detailWidth.value = next
  // Keep the canvas backing store in sync while dragging, not only on release —
  // otherwise the canvas stays stretched at the old W/H until mouseup.
  resizeCanvas()
}
function stopDetailDrag() {
  if (!isDraggingDetail.value) return
  isDraggingDetail.value = false
  safeSetDetailWidth(detailWidth.value)
  window.removeEventListener('mousemove', handleDetailDrag)
  window.removeEventListener('mouseup', stopDetailDrag)
  document.body.classList.remove('is-dragging-layout')
  // Resizing the panel changes the canvasWrap width; re-measure the canvas and
  // re-draw at the new size so it doesn't stay stretched or clipped.
  resizeCanvas()
}

// The canvas paints with literal colours while the rest of the app switches
// theme through CSS custom properties, so it has to read the resolved values
// itself. (Before this, label text was hardcoded near-white and was therefore
// invisible on the light theme, whose --bg is #f4f4fa.) Cached rather than read
// per frame: getComputedStyle forces a style recalc, which is not something to
// do inside a RAF loop.
const themeColors = reactive({
  label: 'rgba(231,232,240,0.85)',
  edge: 'rgba(150,160,190,0.35)',
  edgeDim: 'rgba(120,126,150,0.14)',
  edgeHot: 'rgba(215,222,245,0.85)',
  citation: 'rgba(115,216,202,0.78)',
  citationHot: '#92eddf',
  citationDim: 'rgba(115,216,202,0.22)',
  selectRing: '#fff',
  staleRing: 'rgba(255,152,0,0.85)',
})
function refreshThemeColors() {
  const light = isLightTheme.value
  themeColors.label = light ? 'rgba(32,33,48,0.88)' : 'rgba(231,232,240,0.85)'
  themeColors.edge = light ? 'rgba(80,86,120,0.35)' : 'rgba(150,160,190,0.35)'
  themeColors.edgeDim = light ? 'rgba(120,126,150,0.18)' : 'rgba(120,126,150,0.14)'
  // The hover-preview edge has to read as brighter than a normal edge in dark
  // and *darker* in light; on light theme a whiter line would disappear.
  themeColors.edgeHot = light ? 'rgba(40,44,70,0.75)' : 'rgba(215,222,245,0.85)'
  themeColors.citation = light ? '#25796e' : 'rgba(115,216,202,0.78)'
  themeColors.citationHot = light ? '#15584f' : '#92eddf'
  themeColors.citationDim = light ? 'rgba(37,121,110,0.28)' : 'rgba(115,216,202,0.22)'
  themeColors.selectRing = light ? '#1a1a2e' : '#fff'
  // Amber on white needs to go darker to stay visible, same as the CSS
  // --warning token does between themes.
  themeColors.staleRing = light ? 'rgba(196,110,0,0.9)' : 'rgba(255,152,0,0.85)'
}
function colorForNode(n: MemoryGraphNode): string {
  return categoryColorFor(catKeyFor(n))
}

// The canvas's own label gate, so the hint can tell the user why note titles
// are not on screen yet (they appear past this zoom; before it, names are
// available on hover). Asking `labelsVisible` rather than re-deriving the
// threshold: the zoom gate exempts a sparse view, so a filtered view of six
// notes paints its titles at fit scale while this still claimed "zoom in for
// titles".
const zoomedOut = computed(() => !labelsVisible(visibleMapNodes.value.length, zoomRatio()))

// The graph always follows the workspace switcher shared with every other
// view (sidebar toggle, number-key shortcut, chat header) — the store
// itself watches `store.activeWorkspace` and reloads, so a switch made
// while this view isn't even mounted still lands correctly next time it is.
watch(() => store.activeWorkspace, () => resetCamera())

// ---------- selection / note tile ----------
// The tile's linked notes and every outside entry point go through
// `mm.requestFocus`, which bumps `focusSignal` below; the canvas is the only
// thing that knows how to pan/zoom, so it is the only thing that reacts to it.
/** A linked note in the tile: the map moves to it and the tile follows, as
 * clicking its dot would. The file itself is one click away in the tile. */
function openNoteOnMap(id: string) {
  mm.requestFocus(id)
}
/** Open a linked note, remembering the neighbor control so closing the detail
 * panel returns focus to it — unless that link unmounts when the panel content
 * is replaced (see `detailReturnFocus`), in which case the watcher falls back. */
function openNeighbor(id: string, event: Event) {
  detailReturnFocus.value = { id, el: (event.currentTarget as HTMLElement | null) }
  openNoteOnMap(id)
}

const notePanel = ref<InstanceType<typeof PinnedFilePanel> | null>(null)
const confirmingFact = ref('')
const factStatus = ref('')
const factStatusEl = ref<HTMLElement | null>(null)
watch([() => mm.selectedId, () => store.activeWorkspace], () => { factStatus.value = '' })

async function confirmFact(factId: string) {
  const workspace = store.activeWorkspace
  const path = mm.selectedId
  const panel = notePanel.value
  if (!path || confirmingFact.value || panel?.isBusyAuthoring || workspace !== mm.loadedWorkspace) return
  confirmingFact.value = factId
  factStatus.value = ''
  const stillOpen = () => workspace === store.activeWorkspace && path === mm.selectedId && panel === notePanel.value
  try {
    let conflict = false
    try {
      await api.post(`/api/memory/confirm-fact?workspace=${encodeURIComponent(workspace)}`, { path, fact_id: factId })
    } catch (err) {
      if ((err as { status?: number })?.status !== 409) {
        if (stillOpen()) factStatus.value = t('Could not confirm this fact. Try again.')
        return
      }
      conflict = true
    }
    if (workspace !== store.activeWorkspace) return
    if (stillOpen()) panel?.refreshAfterWrite?.()
    const refreshed = await mm.loadGraph(workspace, { background: true })
    if (!stillOpen()) return
    factStatus.value = conflict ? t('The note changed. Review it before confirming.') : t('Fact confirmed.')
    if (refreshed === false) factStatus.value += ` ${t('Reopen the map to refresh the list.')}`
    await nextTick()
    if (document.activeElement === document.body) factStatusEl.value?.focus({ preventScroll: true })
  } finally {
    confirmingFact.value = ''
  }
}

const deletingNote = ref(false)
async function deleteNote(id: string) {
  if (deletingNote.value) return
  const title = mm.nodesById.get(id)?.title || id
  if (!await askConfirm(t('Delete "{title}"? This permanently removes the note file and cannot be undone.').replace('{title}', () => title), {
    title: t('Delete note'), confirmLabel: t('Delete note'), destructive: true,
  })) return
  deletingNote.value = true
  try {
    await mm.deleteNote(id)
  } catch (err) {
    store.pushErrorToast(t('Could not delete note'), err instanceof Error ? err.message : t('Could not delete note'))
  } finally {
    deletingNote.value = false
  }
}

// How far in a magnified focus zooms, as a multiple of the framed view. Past
// LABEL_MIN_RATIO by a margin so the note that was just focused arrives with
// its title painted rather than as an anonymous dot in the middle.
const FOCUS_ZOOM_RATIO = 2.6
watch(() => mm.focusSignal.seq, () => {
  const id = mm.focusSignal.id
  if (!id) return
  // Falls back to the full node map: the sidebar's unlinked list can focus a
  // note that the current filter keeps out of the visible mirror.
  const n = simById.get(id) || mm.nodesById.get(id)
  if (!n) return
  const magnify = mm.focusSignal.magnify && zoomRatio() < FOCUS_ZOOM_RATIO
  const scale = magnify
    ? clampCameraScale((fitScale.value || DEFAULT_SCALE) * FOCUS_ZOOM_RATIO)
    : camera.scale
  const [x, y] = placedPosition(n)
  flyTo({ x: -x * scale, y: -y * scale, scale })
  // The pulse is what answers "which one is it?" on arrival. A centred dot in
  // a field of dots does not read as the destination on its own.
  pulseNode(id)
})

// ---------- canvas force layout ----------
const canvasEl = ref<HTMLCanvasElement | null>(null)
const canvasWrap = ref<HTMLDivElement | null>(null)
let ctx: CanvasRenderingContext2D | null = null
let rafId = 0
let ro: ResizeObserver | null = null
// The physics step never reaches exactly zero velocity on its own, so
// without a convergence check the layout would redraw forever — a constant,
// faint jitter that reads as "the app keeps refreshing" once the graph has
// visibly settled. Stop scheduling frames once every node's speed has been
// below the threshold for SETTLE_FRAMES_REQUIRED in a row, and only wake it
// again on something that can actually move nodes.
// Progress through the cooling schedule. The schedule itself (and why it
// exists) is in graphLayout; how far this canvas has got through it is state.
let calmFrames = 0
let coolingStartedAt = 0
let W = 0
let H = 0
const camera = reactive({ x: 0, y: 0, scale: 1 })
const initialDpr = window.devicePixelRatio || 1
let dpr = initialDpr
let resolutionQuery: MediaQueryList | undefined

function observeResolution() {
  resolutionQuery?.removeEventListener('change', resizeCanvas)
  // A display or browser pixel-ratio change can leave the CSS box unchanged,
  // in which case the ResizeObserver alone won't report it.
  resolutionQuery = window.matchMedia?.(`(resolution: ${dpr}dppx)`)
  resolutionQuery?.addEventListener('change', resizeCanvas)
}

function scaleCamera(state: CameraState, ratio: number): CameraState {
  return { x: state.x * ratio, y: state.y * ratio, scale: state.scale * ratio }
}

function resizeCanvas() {
  const canvas = canvasEl.value
  if (!canvas || !canvasWrap.value) return
  const nextDpr = window.devicePixelRatio || 1
  if (nextDpr !== dpr) {
    // The camera uses device pixels. Keep the same CSS-space geometry and
    // carry any in-flight zoom or focus animation to the new backing scale.
    const ratio = nextDpr / dpr
    dpr = nextDpr
    applyCamera(scaleCamera(camera, ratio))
    fitScale.value *= ratio
    if (camTween) {
      camTween.from = scaleCamera(camTween.from, ratio)
      camTween.to = scaleCamera(camTween.to, ratio)
    }
    observeResolution()
  }
  const w = canvasWrap.value.clientWidth
  const h = canvasWrap.value.clientHeight
  W = Math.round(w * dpr)
  H = Math.round(h * dpr)
  canvas.style.width = w + 'px'
  canvas.style.height = h + 'px'
  if (canvas.width === W && canvas.height === H) return
  // Setting either backing dimension erases the bitmap. Once the layout
  // settles, only an explicit repaint can put it back.
  if (canvas.width !== W) canvas.width = W
  if (canvas.height !== H) canvas.height = H
  if (!animRafId) requestRedraw()
}
// A fixed default zoom can't stay correct: the layout's extent depends on how
// many notes are visible and how hub-heavy they are, so one hardcoded number
// was simultaneously too far out for a small filtered view and badly framed
// for a full vault. Measure the settled bounding box and fit it instead.
// Falls back to the old constant only before the canvas has been sized or
// while there is nothing to frame, where there is no extent to measure.
const fitScale = ref(DEFAULT_SCALE)
/** 1 = graph exactly framed; 2 = zoomed to twice that. */
function zoomRatio(): number {
  return camera.scale / (fitScale.value || DEFAULT_SCALE)
}
function clampCameraScale(scale: number): number {
  const density = dpr / initialDpr
  return clampScale(scale / density) * density
}
/** @param animate Ease there instead of cutting — for the reset control, where
 * the user is asking to go back to a view they have seen and the tween is what
 * shows them how the current view relates to it. Layout-driven fits (first
 * paint, a filter change) still cut, since there is no continuity to preserve. */
function fitCamera(animate = false) {
  // Reserve room for source titles, including a cluster with only one note.
  const points = clusterPlacements.length ? [
    ...simNodes.map(node => {
      const [x, y] = placedPosition(node)
      return { id: node.id, degree: node.degree, vx: 0, vy: 0, x, y }
    }),
    ...clusterPlacements.flatMap(({ labelX, labelY, labelWidth }) => [
      { id: '', x: labelX - labelWidth / 2, y: labelY - 30, degree: 0, vx: 0, vy: 0 },
      { id: '', x: labelX + labelWidth / 2, y: labelY, degree: 0, vx: 0, vy: 0 },
    ]),
  ] : simNodes
  const density = dpr / initialDpr
  const width = clusterPlacements.length ? Math.max(0, W - 24 * dpr) : W
  const height = clusterPlacements.length ? Math.max(0, H - 72 * dpr) : H
  const target = scaleCamera(fitCameraFor(points, width / density, height / density), density)
  // Remember what "fully zoomed out" means for this particular graph, so the
  // label thresholds can be expressed as "how far in has the user zoomed from
  // the framed view" instead of absolute scale values. Absolute thresholds
  // stopped being meaningful the moment the default zoom became data-dependent.
  fitScale.value = target.scale
  if (animate && simNodes.length && W && H) {
    flyTo(target)
    return
  }
  cancelCameraTween()
  applyCamera(target)
  requestRedraw()
}
function resetCamera(animate = false) {
  // draw() only runs inside the RAF loop; without this, resetting the
  // camera while the graph is at rest changed the reactive state but the
  // canvas kept showing the old view until something else woke it up.
  placeClusters()
  fitCamera(animate)
}
function zoom(factor: number) {
  flyTo({ x: camera.x, y: camera.y, scale: clampCameraScale(camera.scale * factor) }, ZOOM_TWEEN_MS)
}

// ---------- camera tween + arrival pulse ----------
// Both are driven by one RAF loop, separate from the physics loop: a camera
// move needs frames but must not nudge the layout, and the physics loop stops
// itself the moment the graph is calm. `animRafId` runs only while something
// is actually animating and then stops, so an idle graph still costs nothing.
const FLY_TWEEN_MS = 420
const ZOOM_TWEEN_MS = 160
const PULSE_MS = 700
let camTween: { from: CameraState; to: CameraState; startedAt: number; durMs: number } | null = null
let pulse: { id: string; startedAt: number } | null = null
let animRafId = 0

function applyCamera(state: CameraState) {
  camera.x = state.x
  camera.y = state.y
  camera.scale = state.scale
}

/** Ease the camera to `to`. Snaps instead when the OS asks for reduced motion. */
function flyTo(to: CameraState, durMs = FLY_TWEEN_MS) {
  if (prefersReducedMotion() || durMs <= 0) {
    camTween = null
    applyCamera(to)
    requestRedraw()
    return
  }
  camTween = { from: { x: camera.x, y: camera.y, scale: camera.scale }, to, startedAt: performance.now(), durMs }
  startAnimLoop()
}

/** A ring that expands and fades once around a node, marking where we landed. */
function pulseNode(id: string) {
  if (prefersReducedMotion()) return
  pulse = { id, startedAt: performance.now() }
  startAnimLoop()
}

// Any hands-on camera control wins over an in-flight tween — otherwise a fly-to
// kept dragging the view out from under a pan or a wheel gesture.
function cancelCameraTween() {
  camTween = null
}

function startAnimLoop() {
  if (animRafId) return
  animRafId = requestAnimationFrame(stepAnim)
}

function stepAnim() {
  animRafId = 0
  if (camTween) {
    const t = (performance.now() - camTween.startedAt) / camTween.durMs
    applyCamera(tweenCamera(camTween.from, camTween.to, easeOutCubic(t)))
    if (t >= 1) camTween = null
  }
  // The physics loop already draws every frame while it runs; a second draw in
  // the same frame would be pure waste.
  if (!rafId) draw()
  // draw() clears a finished pulse, so this check has to come after it.
  if (camTween || pulse) startAnimLoop()
}
// Thin wrappers so the call sites stay readable: the maths is in graphLayout,
// the camera and viewport it reads are this component's reactive state.
function worldToScreen(x: number, y: number): [number, number] {
  return toScreen(x, y, camera, W, H)
}
function screenToWorld(sx: number, sy: number): [number, number] {
  return toWorld(sx, sy, camera, W, H)
}

// `v-if="loading"` (and the load-error branch) unmount the `<canvas>` and
// its wrapper entirely while a fetch is in flight — including on a
// workspace switch, which reloads the graph. Re-acquiring the 2D context
// and re-observing the new wrapper here, instead of only once in
// onMounted, is what keeps the canvas from going permanently blank after a
// workspace switch: without it, `ctx`/`ro` kept pointing at the DOM nodes
// from the *previous* graph load, which had already been discarded.
function attachCanvas() {
  if (!canvasEl.value || !canvasWrap.value) return
  ctx = canvasEl.value.getContext('2d')
  refreshThemeColors()
  ro?.disconnect()
  ro = new ResizeObserver(() => resizeCanvas())
  ro.observe(canvasWrap.value)
  resizeCanvas()
  observeResolution()
  // Every (re)attachment is a fresh graph (initial load, or a workspace
  // switch since the canvas is torn down and rebuilt for each).
  refreshSimNodes()
  // Frame the graph only now: at onMounted the canvas had no size and the
  // nodes were still at their random start positions, so there was no extent
  // worth measuring. The warmup re-frames as the layout expands.
  fitCamera()
  // A graph restored from the store already carries settled positions from the
  // last visit, so it only needs the short settle, not the full warmup.
  if (mm.graphIsWarm && !sharedNodes.value.length) {
    wakeSimulation()
    // Settled positions, so a focus handed over from another view can land
    // now; a cold graph waits for the warmup to place its nodes first.
    deliverPendingFocus()
  } else {
    beginWarmup(warmupStepsFor(simNodes.length))
  }
}

/**
 * Act on a focus another view asked for before navigating here.
 *
 * Selecting the note the user arrived from is the whole point of the file
 * viewer's "Open in memory map": landing on an unchanged, unselected graph
 * makes them hunt for the note they were already reading. Deferred to here
 * because `requestFocus` needs both a mounted canvas and placed nodes.
 */
function deliverPendingFocus() {
  const id = mm.consumePendingFocus()
  if (id) mm.requestFocus(id)
}
// The same hand-off while this view is already open: the file viewer floats
// above the route, so "Open in memory map" from a note opened here pushes a
// route that is already active and remounts nothing. `ctx` stands in for "the
// canvas is attached", which is what `deliverPendingFocus` needs.
watch(() => mm.pendingFocus, (path) => {
  if (!path) return
  setMapView('graph')
  // A mounted canvas can handle a same-route handoff immediately. Otherwise
  // attachCanvas delivers it after the new graph has been placed.
  if (ctx && canvasEl.value?.isConnected) deliverPendingFocus()
})
// Filters only change what is painted and hit-tested. An independently
// settled layout gives the user the same spatial reference between searches.
watch(visibleMapNodes, () => {
  refreshVisibleNodes()
  clearHover()
  requestRedraw()
})
watch([() => mm.nodes, () => mm.edges, () => sharedGraph.value?.brains.length ? sharedGraph.value.brains : null], () => {
  if (!canvasEl.value?.isConnected) return
  refreshSimNodes()
  clearHover()
  fitCamera()
  beginWarmup(warmupStepsFor(simNodes.length))
})
watch(() => mm.selectedId, requestRedraw)
watch(canvasEl, (el) => {
  if (el) nextTick(() => attachCanvas())
  else {
    ctx = null
    ro?.disconnect()
    ro = null
    resolutionQuery?.removeEventListener('change', resizeCanvas)
    resolutionQuery = undefined
    if (rafId) cancelAnimationFrame(rafId)
    if (redrawRafId) cancelAnimationFrame(redrawRafId)
    if (animRafId) cancelAnimationFrame(animRafId)
    rafId = redrawRafId = animRafId = 0
    camTween = null
    pulse = null
    gesture.cancel()
  }
}, { flush: 'sync' })

// ---------- raw mirror for the physics loop ----------
// The layout reads x/y/vx/vy of every node against every other node, so one
// step is O(n^2) property reads — on a 552-note vault, ~600k of them. The
// store hands out Vue's deep-reactive proxies, and every one of those reads
// goes through a Proxy get trap: measured, one step costs 102ms against the
// proxies and 6.8ms against the objects they wrap. That 15x is the whole
// reason opening the memory page froze the tab — the 400-step warmup ran for
// ~40 seconds instead of ~2.7, and even the settle animation was stuck at
// ~10fps.
//
// toRaw() returns the very objects the proxies wrap, so a write here is still
// visible to anything that reads a node through the store; it just no longer
// notifies. That is what we want: nothing renders x/y except this canvas,
// which repaints itself every frame anyway.
let simNodes: MemoryGraphNode[] = []
let simById = new Map<string, MemoryGraphNode>()
// A null name is the local vault, named in the interface language when drawn.
let simGroups: Array<{ name: string | null; nodes: MemoryGraphNode[]; edges: MemoryGraphEdge[] }> = []
let visibleSimNodes: MemoryGraphNode[] = []
let visibleSimGroups: MemoryGraphNode[][] = []
let clusterPlacements: ReturnType<typeof placeBrainClusters> = []
const placementsByNode = new Map<string, { x: number; y: number }>()

function refreshSimNodes() {
  simNodes = [...mm.nodes, ...sharedNodes.value].map(n => toRaw(n))
  simById = new Map(simNodes.map(n => [n.id, n]))
  const byBrain = new Map<string, MemoryGraphNode[]>()
  const localNodes: MemoryGraphNode[] = []
  for (const note of simNodes) {
    const brain = brainByNote.value.get(note.id)
    if (!brain) {
      localNodes.push(note)
      continue
    }
    let nodes = byBrain.get(brain.id)
    if (!nodes) byBrain.set(brain.id, nodes = [])
    nodes.push(note)
  }
  const groups: typeof simGroups = [{ name: null, nodes: localNodes, edges: toRaw(mm.edges) }]
  for (const brain of sharedGraph.value?.brains ?? []) {
    const nodes = byBrain.get(brain.id)
    if (nodes) groups.push({ name: brain.name, nodes, edges: toRaw(brain.edges) })
  }
  simGroups = groups.filter(group => group.nodes.length)
  refreshVisibleNodes()
  placeClusters()
}

function refreshVisibleNodes() {
  const visible = visibleMapById.value
  visibleSimGroups = simGroups.map(group => group.nodes.filter(note => visible.has(note.id)))
  visibleSimNodes = visibleSimGroups.flat()
}

function placeClusters() {
  placementsByNode.clear()
  clusterPlacements = sharedNodes.value.length
    ? placeBrainClusters(simGroups.map(group => group.nodes), H ? W / H : 1)
    : []
  clusterPlacements.forEach((placement, index) => {
    for (const node of simGroups[index].nodes) placementsByNode.set(node.id, placement)
  })
}

function placedPosition(node: MemoryGraphNode): [number, number] {
  const offset = placementsByNode.get(node.id)
  return [node.x + (offset?.x ?? 0), node.y + (offset?.y ?? 0)]
}

function stepGroups(cooling: number): number {
  let maxSpeed = 0
  for (const group of simGroups) maxSpeed = Math.max(maxSpeed, stepLayout(group.nodes, group.edges, cooling))
  return maxSpeed
}

function paintedRadius(node: MemoryGraphNode): number {
  const clustered = clusterPlacements.length > 0
  const scale = camera.scale / dpr * (clustered ? 1 : initialDpr)
  return nodeRadius(node) * dpr * Math.max(clustered ? 0.45 : 0.7, Math.min(1.6, scale))
}

/**
 * Run the layout forward toward its settled shape before handing it to the
 * cooling animation, so the graph does not visibly explode outward from random
 * starting positions.
 *
 * Spread across frames rather than run in one blocking loop. It used to be
 * synchronous "so it costs load time rather than animation time", but load
 * time is the user's time: at 6.8ms a step, a 400-step warmup is 2.7 seconds
 * with the tab wedged — no navigation, no clicks, nothing (and it was ~40s
 * before the raw-mirror fix above). Each frame now spends a slice of its
 * budget stepping and then paints, so the page stays interactive and the
 * settling is something you watch instead of something you wait out.
 */
const WARMUP_FRAME_BUDGET_MS = 8
let warmupStepsLeft = 0
let warmupStepsTotal = 0

function beginWarmup(steps: number) {
  warmupStepsTotal = Math.max(1, steps)
  warmupStepsLeft = warmupStepsTotal
  calmFrames = 0
  // Cooling starts when the warmup finishes; until then every step runs at
  // full force, as the old synchronous ramp did.
  coolingStartedAt = 0
  if (!rafId) rafId = requestAnimationFrame(tick)
}

/** One frame's worth of warmup. Returns true while more remains. */
function stepWarmupFrame(): boolean {
  const deadline = performance.now() + WARMUP_FRAME_BUDGET_MS
  do {
    stepGroups(Math.max(0, warmupStepsLeft / warmupStepsTotal))
    warmupStepsLeft -= 1
  } while (warmupStepsLeft > 0 && performance.now() < deadline)
  if (warmupStepsLeft > 0) return true
  coolingStartedAt = performance.now()
  // These positions are worth keeping: the store remembers that this
  // workspace's layout is settled, so coming back skips the warmup entirely.
  mm.markGraphWarm()
  return false
}

function wakeSimulation() {
  calmFrames = 0
  coolingStartedAt = performance.now()
  if (!rafId) rafId = requestAnimationFrame(tick)
}

// A pure camera change (pan, wheel-zoom, the zoom buttons, resetCamera) needs
// exactly one more paint, not a restarted physics run: `wakeSimulation()`
// re-arms the ~2.5s cooling schedule and repulsion stepping, which is wasted
// work for a camera move and was itself making zoom feel heavy. Once the
// layout is calm the RAF loop is stopped entirely (see tick()), so without
// this, moving the camera while idle updated `camera` but nothing redrew
// until some other interaction happened to wake the physics loop — this was
// the "stuck" pan/zoom bug. Schedules at most one extra frame; a no-op while
// the physics loop is already running, since tick() draws every frame anyway.
let redrawRafId = 0
function requestRedraw() {
  if (rafId || redrawRafId) return
  redrawRafId = requestAnimationFrame(() => {
    redrawRafId = 0
    draw()
  })
}

function draw() {
  if (!ctx) return
  ctx.clearRect(0, 0, W, H)
  // Same raw mirror the physics uses: 552 nodes plus their edges every frame
  // is another few hundred thousand property reads to keep off the proxies.
  const vis = visibleSimNodes
  const highlightSet = mm.selectedId
    ? new Set([mm.selectedId, ...(mm.adjacency.get(mm.selectedId) ?? []),
        ...selectedRelationships.value.flatMap(({ source, target }) => [source, target])])
    : null

  // Hovering a note previews its links. In a hairball the one question a dot
  // cannot answer is "what is this connected to?", and answering it only on
  // click meant losing the current selection to ask.
  const hoverId = hoveredNode.value && visibleMapById.value.has(hoveredNode.value.id) ? hoveredNode.value.id : null

  ctx.lineWidth = dpr
  drawnEdges.value.forEach(e => {
    const a = simById.get(e.source)
    const b = simById.get(e.target)
    if (!a || !b) return
    // The open note's own links read as the brightest lines on the canvas:
    // they are what the tile's "Linked notes" list is naming.
    const onSelected = !!mm.selectedId && (e.source === mm.selectedId || e.target === mm.selectedId)
    const onHover = !!hoverId && (e.source === hoverId || e.target === hoverId)
    const dim = highlightSet && !(highlightSet.has(e.source) && highlightSet.has(e.target))
    const [ax, ay] = worldToScreen(...placedPosition(a))
    const [bx, by] = worldToScreen(...placedPosition(b))
    ctx!.strokeStyle = onSelected || onHover
      ? (e.citation ? themeColors.citationHot : themeColors.edgeHot)
      : dim
        ? (e.citation ? themeColors.citationDim : themeColors.edgeDim)
        : (e.citation ? themeColors.citation : themeColors.edge)
    ctx!.lineWidth = (onSelected || onHover ? 1.8 : e.citation ? 1.5 : 1) * dpr
    ctx!.beginPath()
    ctx!.moveTo(ax, ay)
    ctx!.lineTo(bx, by)
    ctx!.stroke()
  })

  vis.forEach(n => {
    const [sx, sy] = worldToScreen(...placedPosition(n))
    const r = paintedRadius(n)
    const dim = highlightSet && !highlightSet.has(n.id)
    const isSel = n.id === mm.selectedId
    ctx!.beginPath()
    ctx!.arc(sx, sy, r, 0, Math.PI * 2)
    ctx!.fillStyle = dim ? hexToRgba(colorForNode(n), 0.18) : colorForNode(n)
    ctx!.fill()
    // Staleness was reported in the list, the detail panel and the sidebar —
    // everywhere except the surface people actually look at. An amber ring
    // (the same token the "Needs review" list uses for its dot) puts "these
    // facts are unverified" on the map itself, without spending a hue that
    // the category palette needs for identity.
    if (n.stale && !dim) {
      ctx!.beginPath()
      ctx!.arc(sx, sy, r + 2.5 * dpr, 0, Math.PI * 2)
      ctx!.lineWidth = 1.4 * dpr
      ctx!.strokeStyle = themeColors.staleRing
      ctx!.stroke()
    }
    if (isSel) {
      ctx!.beginPath()
      ctx!.arc(sx, sy, r, 0, Math.PI * 2)
      ctx!.lineWidth = 2 * dpr
      ctx!.strokeStyle = themeColors.selectRing
      ctx!.stroke()
    }
  })

  // A ring under the cursor: with labels hidden at this zoom the tooltip is
  // the only name source, and the ring is what ties it to a specific dot.
  if (hoverId) {
    const n = simById.get(hoverId)!
    const [sx, sy] = worldToScreen(...placedPosition(n))
    const r = paintedRadius(n)
    ctx!.beginPath()
    ctx!.arc(sx, sy, r + 3 * dpr, 0, Math.PI * 2)
    ctx!.lineWidth = 1.5 * dpr
    ctx!.strokeStyle = themeColors.selectRing
    ctx!.stroke()
  }

  drawPulse()
  drawLabels(vis, highlightSet)
  drawClusterNames()
}

function drawClusterNames() {
  if (!ctx || !clusterPlacements.length) return
  const context = ctx
  ctx.fillStyle = themeColors.label
  ctx.textAlign = 'center'
  ctx.textBaseline = 'bottom'
  clusterPlacements.forEach(({ labelX, labelY, labelWidth }, index) => {
    if (!visibleSimGroups[index].length) return
    const [x, y] = worldToScreen(labelX, labelY)
    const name = simGroups[index].name ?? t('Local vault')
    const maxWidth = labelWidth * camera.scale
    context.font = `600 ${14 * dpr}px -apple-system, sans-serif`
    if (context.measureText(name).width > maxWidth) context.font = `600 ${11 * dpr}px -apple-system, sans-serif`
    context.fillText(ellipsize(name, maxWidth), x, y)
  })
  ctx.textAlign = 'start'
}

/**
 * One expanding, fading ring on the node a focus request landed on.
 *
 * Drawn last so it sits over the neighbours it sweeps across, and it clears
 * `pulse` itself once elapsed — the anim loop reads that to decide whether it
 * still has work.
 */
function drawPulse() {
  if (!pulse) return
  const n = simById.get(pulse.id)
  if (!n || !visibleMapById.value.has(pulse.id)) {
    pulse = null
    return
  }
  const t = (performance.now() - pulse.startedAt) / PULSE_MS
  if (t >= 1) {
    pulse = null
    return
  }
  const eased = easeOutCubic(t)
  const [sx, sy] = worldToScreen(...placedPosition(n))
  const r = paintedRadius(n)
  ctx!.beginPath()
  ctx!.arc(sx, sy, r + (3 + 26 * eased) * dpr, 0, Math.PI * 2)
  ctx!.lineWidth = Math.max(1, 2.5 * (1 - eased)) * dpr
  ctx!.strokeStyle = hexToRgba(colorForNode(n), 0.7 * (1 - eased))
  ctx!.stroke()
}

// Labels get their own pass, run after every node is on screen, because
// deciding what to label is a competition for screen space and the old
// single-pass version never held one. Two things made it unreadable at real
// vault scale: `camera.scale > 0.55` is true for *every* node as soon as you
// zoom past the default, so all ~300 titles painted at once; and nothing
// checked whether a label landed on top of one already drawn. Here the
// candidates are ranked (selection first, then hubs), then each one is placed
// only if its box is still free — so density is capped by the pixels actually
// available rather than by a node count, and the labels that survive are the
// ones worth reading.
/** The canvas measures text; the truncation maths lives in graphLayout. */
function ellipsize(text: string, maxW: number): string {
  return ellipsizeTo(text, maxW, (t) => ctx!.measureText(t).width)
}

function drawLabels(vis: MemoryGraphNode[], highlightSet: Set<string> | null) {
  // Far out, nothing at all: titles only earn their pixels once the user has
  // zoomed in past LABEL_MIN_RATIO — or the view is sparse enough not to need
  // the room. Identification before that is hover's job.
  if (!labelsVisible(vis.length, zoomRatio())) return
  ctx!.font = `${LABEL_FONT_PX * dpr}px -apple-system, sans-serif`
  ctx!.textBaseline = 'middle'
  ctx!.fillStyle = themeColors.label

  const floor = labelDegreeFloor(vis.length, zoomRatio())
  const halfH = (LABEL_FONT_PX / 2 + LABEL_PAD) * dpr
  const maxW = LABEL_MAX_W * dpr
  const cell = LABEL_CELL * dpr
  // Bucketing the placed boxes into a coarse grid keeps the overlap test near
  // constant time per label instead of comparing against every earlier one.
  const taken = new Map<string, number[][]>()
  const bounds = (x0: number, y0: number, x1: number, y1: number) => [
    Math.floor(x0 / cell), Math.floor(y0 / cell),
    Math.floor(x1 / cell), Math.floor(y1 / cell),
  ]
  function free(x0: number, y0: number, x1: number, y1: number): boolean {
    const [c0, r0, c1, r1] = bounds(x0, y0, x1, y1)
    for (let c = c0; c <= c1; c++) {
      for (let r = r0; r <= r1; r++) {
        const bucket = taken.get(`${c}:${r}`)
        if (!bucket) continue
        for (const b of bucket) {
          if (x0 < b[2] && x1 > b[0] && y0 < b[3] && y1 > b[1]) return false
        }
      }
    }
    return true
  }
  function claim(x0: number, y0: number, x1: number, y1: number) {
    const [c0, r0, c1, r1] = bounds(x0, y0, x1, y1)
    for (let c = c0; c <= c1; c++) {
      for (let r = r0; r <= r1; r++) {
        const key = `${c}:${r}`
        const bucket = taken.get(key)
        if (bucket) bucket.push([x0, y0, x1, y1])
        else taken.set(key, [[x0, y0, x1, y1]])
      }
    }
  }

  const priority = (n: MemoryGraphNode) =>
    n.id === mm.selectedId ? Number.MAX_SAFE_INTEGER : n.degree
  const candidates = vis
    .filter(n => !(highlightSet && !highlightSet.has(n.id)))
    .sort((a, b) => priority(b) - priority(a))

  for (const n of candidates) {
    const isSel = n.id === mm.selectedId
    if (!isSel && n.degree < floor) continue
    const [sx, sy] = worldToScreen(...placedPosition(n))
    if (sx < 0 || sx > W || sy < 0 || sy > H) continue
    const r = paintedRadius(n)
    const text = ellipsize(n.title, maxW)
    const x0 = sx + r + 4 * dpr
    const x1 = x0 + ctx!.measureText(text).width
    const y0 = sy - halfH
    const y1 = sy + halfH
    if (!free(x0, y0, x1, y1)) continue
    claim(x0, y0, x1, y1)
    ctx!.fillText(text, x0, sy)
  }
}

function tick() {
  // Warmup phase: step until this frame's slice is spent, keep the growing
  // layout framed, paint, and come back next frame.
  if (warmupStepsLeft > 0) {
    const more = stepWarmupFrame()
    placeClusters()
    fitCamera()
    draw()
    rafId = requestAnimationFrame(tick)
    if (!more) {
      calmFrames = 0
      deliverPendingFocus()
    }
    return
  }
  // cooling ramps 1 -> 0 over COOLING_DURATION_MS of real elapsed time; once
  // past that budget it stays at 0, which forces velocity to exactly zero
  // every subsequent step (see stepSimulation) — a hard, wall-clock bound on
  // how long this can possibly keep animating, regardless of node count,
  // frame rate, or whether the layout ever reaches a true low-energy
  // equilibrium on its own.
  const elapsed = performance.now() - coolingStartedAt
  const cooling = Math.max(0, 1 - elapsed / COOLING_DURATION_MS)
  const maxSpeed = stepGroups(cooling)
  draw()
  if (maxSpeed < SETTLE_VELOCITY_EPS) {
    calmFrames += 1
    if (calmFrames >= SETTLE_FRAMES_REQUIRED) {
      // Layout is at rest: stop animating rather than redrawing an
      // unchanging frame forever. wakeSimulation() resumes it.
      rafId = 0
      return
    }
  } else {
    calmFrames = 0
  }
  rafId = requestAnimationFrame(tick)
}

function hitTest(wx: number, wy: number, minRadius = 0): MemoryGraphNode | null {
  if (!clusterPlacements.length) return hitTestNodes(visibleSimNodes, wx, wy, minRadius)
  let nearest: MemoryGraphNode | null = null
  let distance = Infinity
  clusterPlacements.forEach(({ x, y }, index) => {
    const node = hitTestNodes(visibleSimGroups[index], wx - x, wy - y, minRadius)
    if (!node) return
    const candidateDistance = Math.hypot(node.x + x - wx, node.y + y - wy)
    if (candidateDistance < distance) {
      nearest = node
      distance = candidateDistance
    }
  })
  return nearest
}

// ---------- pointer gestures ----------
// One gesture model for mouse, pen and touch: Pointer Events with capture, so
// the same code drives a click, a drag and a tap on a touchscreen. The rules
// (tap slop, one pointer at a time, cancellation) live in graphGesture and are
// unit-tested; this section only maps them onto the camera and the layout.
const gesture = new GraphGesture()
let gestureNode: MemoryGraphNode | null = null
/** A touch tap's target diameter on screen, matching DESIGN.md's --touch token.
 * Enforced in world units at the current camera scale so it holds at any zoom. */
const TOUCH_HIT_DIAMETER_PX = 44

function hitTestAt(clientX: number, clientY: number, pointerType?: string): MemoryGraphNode | null {
  if (!canvasEl.value) return null
  const rect = canvasEl.value.getBoundingClientRect()
  const [wx, wy] = screenToWorld((clientX - rect.left) * dpr, (clientY - rect.top) * dpr)
  // A touch tap gets a 44 CSS-pixel target regardless of zoom, since the
  // painted node is only ~13px across at fit scale. `camera.scale` is in device
  // pixels, so the diameter is scaled by dpr to match; a 44px target must stay
  // 44 CSS px at DPR 2/3, not shrink to 22/15. Mouse/pen keep the precise
  // painted hit area.
  const minRadius = pointerType === 'touch'
    ? minHitRadiusForScale(TOUCH_HIT_DIAMETER_PX * dpr, camera.scale)
    : 0
  return hitTest(wx, wy, minRadius)
}

function onPointerDown(e: PointerEvent) {
  if (!canvasEl.value) return
  clearHover()
  const hit = hitTestAt(e.clientX, e.clientY, e.pointerType)
  const accepted = gesture.begin(
    { pointerId: e.pointerId, clientX: e.clientX, clientY: e.clientY, additive: e.shiftKey, isPrimary: e.isPrimary },
    hit ? hit.id : null,
  )
  // A second finger (or a non-primary pointer) is ignored outright: it must
  // never select a note or take over the pan the first finger started. The drag
  // target is adopted only for the accepted pointer, so an ignored press can
  // neither move the node the first finger grips nor replace it with a node
  // under the extra finger.
  if (!accepted) return
  gestureNode = hit
  // Capture routes every subsequent move/up for this pointer to the canvas even
  // if the finger leaves it, and is what lets pointercancel arrive here.
  canvasEl.value.setPointerCapture?.(e.pointerId)
  e.preventDefault()
}

function onPointerMove(e: PointerEvent) {
  if (!gesture.active) return
  const move = gesture.move({
    pointerId: e.pointerId,
    clientX: e.clientX,
    clientY: e.clientY,
    additive: false,
    isPrimary: e.isPrimary,
  })
  if (!move) return
  if ('dragging' in move) {
    const node = gestureNode
    if (!node) return
    wakeSimulation()
    if (!canvasEl.value) return
    const rect = canvasEl.value.getBoundingClientRect()
    const [wx, wy] = screenToWorld((e.clientX - rect.left) * dpr, (e.clientY - rect.top) * dpr)
    const offset = placementsByNode.get(node.id)
    node.x = wx - (offset?.x ?? 0)
    node.y = wy - (offset?.y ?? 0)
    node.vx = 0
    node.vy = 0
    return
  }
  // Dragging is the user taking the camera: whatever tween was in flight would
  // otherwise keep pulling the view out from under the gesture.
  cancelCameraTween()
  camera.x += move.pan.dx * dpr
  camera.y += move.pan.dy * dpr
  requestRedraw()
}

/** One move handler on the canvas: a live gesture drags/pans, an idle pointer
 * hovers. Keeping them separate listeners would double-fire on a drag. */
function onCanvasPointerMove(e: PointerEvent) {
  if (gesture.active) onPointerMove(e)
  else onCanvasHover(e)
}

function onPointerUp(e: PointerEvent) {
  // Only the pointer that owns the gesture may end it and release the target;
  // an ignored pointer's `pointerup` must not clear the drag the first finger
  // is still performing.
  if (gesture.activePointerId !== e.pointerId) return
  const result = gesture.end({ pointerId: e.pointerId })
  gestureNode = null
  if (result.tap === 'node') mm.handleNodeClick(result.nodeId)
  else if (result.tap === 'empty') mm.selectNode(null)
}

// `pointercancel` is the browser taking the touch for a scroll/zoom/system
// gesture; `lostpointercapture` is the capture ending for any reason. Either
// way the drag must stop cleanly rather than leave a node stuck under a finger.
function onPointerCancel(e: PointerEvent) {
  if (gesture.cancel({ pointerId: e.pointerId })) {
    gestureNode = null
  }
}
function onLostPointerCapture(e: PointerEvent) {
  if (gesture.cancel({ pointerId: e.pointerId })) {
    gestureNode = null
  }
}

// ---------- hover name overlay ----------
// With labels hidden at far-out zoom (the default framing of a real vault),
// a node's name has to be one hover away or the graph is unidentifiable.
// DOM overlay rather than canvas text so it can follow the cursor without
// waking the render loop for every pixel of movement; only the enter/leave
// of a node redraws (the highlight ring).
const hoveredNode = ref<MemoryGraphNode | null>(null)
const hoverPos = ref({ x: 0, y: 0 })
function onCanvasHover(e: PointerEvent) {
  // While a press is held (node drag, pan) the surface is "grabbed", not
  // "pointing" — a tooltip chasing the cursor mid-drag reads as noise. Coarse
  // pointers have no hover at all, so this only ever matters for a mouse/pen.
  if (!canvasEl.value || gesture.active) {
    clearHover()
    return
  }
  const rect = canvasEl.value.getBoundingClientRect()
  const [wx, wy] = screenToWorld((e.clientX - rect.left) * dpr, (e.clientY - rect.top) * dpr)
  const n = hitTest(wx, wy)
  if (n !== hoveredNode.value) {
    hoveredNode.value = n
    requestRedraw()
  }
  if (!n || !canvasWrap.value) return
  // Below-right of the cursor, native-tooltip style, clamped inside the wrap.
  const wrapRect = canvasWrap.value.getBoundingClientRect()
  const x = e.clientX - wrapRect.left
  const y = e.clientY - wrapRect.top
  hoverPos.value = {
    x: Math.max(0, Math.min(x + 14, canvasWrap.value.clientWidth - 270)),
    y: Math.max(0, Math.min(y + 14, canvasWrap.value.clientHeight - 32)),
  }
}
function clearHover() {
  if (hoveredNode.value) requestRedraw()
  hoveredNode.value = null
}

function onWheel(e: WheelEvent) {
  cancelCameraTween()
  if (!canvasEl.value || !W || !H) return
  const rect = canvasEl.value.getBoundingClientRect()
  // Cursor in device pixels, same coordinate space as W/H and worldToScreen.
  const sx = (e.clientX - rect.left) * dpr
  const sy = (e.clientY - rect.top) * dpr
  const [wx, wy] = screenToWorld(sx, sy)
  const delta = -e.deltaY * 0.0012
  const newScale = clampCameraScale(camera.scale * (1 + delta))
  if (newScale === camera.scale) return
  // Keep the world point under the cursor fixed while the scale changes.
  camera.scale = newScale
  camera.x = sx - W / 2 - wx * newScale
  camera.y = sy - H / 2 - wy * newScale
  requestRedraw()
}

// ---------- list view ----------
// The sections are listed in the sidebar next to the workspace toggle; this
// component only mirrors the shared `mm.view` state, seeding it from the URL
// on mount.
/** Switch the map's rendering. Topics, Graph and List are one section (/memory/map),
 * so there is no route to push — only `mapView` to remember. */
function setMapView(next: MapView) {
  if (next !== 'list') relationshipsOpen.value = false
  mm.view = next
  mm.mapView = next
}

const route = useRoute()
const viewRouter = useRouter()
type QueueSection = 'unsure' | 'skills' | 'managed'
const queueSection = ref<QueueSection>('unsure')
function selectQueueSection(section: QueueSection): void {
  void viewRouter.push({ query: { ...route.query, section }, hash: route.hash })
}
watch(() => [route.query.proposal, route.query.section] as const, ([proposal, section]) => {
  if (section === 'unsure' || section === 'managed') queueSection.value = section
  else queueSection.value = typeof proposal === 'string' || section === 'skills' ? 'skills' : 'unsure'
}, { immediate: true })
const SECTION_LABELS: Record<MemorySection, string> = {
  map: 'Map',
  categories: 'Categories',
  queue: 'Queue',
  unsure: 'Unsure',
  skills: 'Queue',
  changes: 'Changes',
  care: 'Workspace care',
}
// The route owns the section. Bare /memory lands on the section last visited
// (the map on a first visit), replaced rather than pushed so Back does not
// bounce through the bare address.
watch(() => route.params.section, (param) => {
  if (!route.path.startsWith('/memory')) return
  if (param === 'review') return
  if (isMemorySection(param)) {
    mm.setSection(param)
    if (param === 'map' && mm.pendingFocus) setMapView('graph')
    return
  }
  void viewRouter.replace(memorySectionPath(mm.section))
}, { immediate: true })
/** "3 months", from the note's age in days. */
function staleAgeWords(n: MemoryGraphNode): string {
  return ageInWords(n.ageDays ?? 0)
}

/** The rule the note broke. The horizon comes from the server, which resolves
 * the type through the vault's alias table; the map keeps no copy of it. */
function staleRuleWords(n: MemoryGraphNode): string {
  if (typeof n.thresholdDays !== 'number') return ''
  return t('Care reviews notes aged {n} days or more and waits {n} days between reviews.').replaceAll('{n}', String(n.thresholdDays))
}

/** One note's facts, counted in words.
 *
 * The share covered is deliberately absent: a note is mostly frontmatter,
 * headings and blank lines, so a low ratio is normal and printing it would
 * train the reader to ignore the number. What matters is whether the
 * *assertions* were read, which is what the prose count says — and one is
 * enough to stop the note being called fully checked.
 *
 * An exempt type leads with that, because its numbers mean something different
 * throughout: a journal's prose is a record of what happened and is not meant to
 * be verified, so "1 block of prose not read as facts" beside a fact nobody has
 * read makes two different problems look like one. The server sends
 * `note_exempt`; a client without it says nothing, which is the conservative
 * direction.
 */
function entryCoverageWords(cov: MemoryGraphEntryCoverage): string {
  const facts = cov.checked + cov.exempt
  const count = (n: number, one: string, many: string) => t(n === 1 ? one : many).replace('{n}', String(n))
  const lead = cov.note_exempt
    ? `${t('This note\'s type never ages out — it records what happened rather than what is true, so nothing in it needs checking.')} `
    : ''
  if (!facts) {
    return lead + (cov.uncovered
      ? count(cov.uncovered, 'no facts written as list items — 1 block of prose this check could not read.', 'no facts written as list items — {n} blocks of prose this check could not read.')
      : t('nothing in this note is written as a list item, so there is nothing to check fact by fact.'))
  }
  const parts = [count(facts, '1 fact', '{n} facts')]
  if (cov.fully_verified) parts.push(t('all checked'))
  if (cov.stale) parts.push(t('{n} past due').replace('{n}', String(cov.stale)))
  if (cov.unverified) parts.push(t('{n} not verified').replace('{n}', String(cov.unverified)))
  if (cov.exempt) parts.push(t('{n} recorded as events').replace('{n}', String(cov.exempt)))
  parts.push(cov.uncovered
    ? count(cov.uncovered, '1 block of prose not read as facts', '{n} blocks of prose not read as facts')
    : t('all of the note read as facts'))
  return lead + parts.join(' · ') + '.'
}

/** Why one fact was picked out, in words.
 *
 * The two codes that matter most are the ones a whole-note age cannot express: a
 * fact nobody ever stamped, and a stamp that is not a usable day. An aged one
 * carries its date inline rather than a trailing dash — a line that ends in an
 * em dash reads as a sentence the layout cut off, which is a different claim
 * from the one this is making.
 */
function entryReasonWords(entry: MemoryGraphEntryFinding): string {
  if (entry.reason === 'no-stamp') return t('No verification date')
  if (entry.reason === 'unusable-stamp') return t('Check on record is not a usable date')
  if (entry.reason === 'aged' && entry.own_date) {
    return entry.last_verified
      ? `${t('Checked {date}').replace('{date}', () => entry.last_verified!)} — ${entry.detail}`
      : entry.detail
  }
  return entry.detail
}

const sortKey = ref<'title' | 'type' | 'degree' | 'age'>('title')
const sortDir = ref(1)
type SortKey = 'title' | 'type' | 'degree' | 'age'
function setSort(key: SortKey) {
  if (sortKey.value === key) sortDir.value *= -1
  // Age opens oldest-first: the point of sorting by age is triage, and a
  // larger ageDays is an older note, so that is the descending direction.
  else { sortKey.value = key; sortDir.value = key === 'age' ? -1 : 1 }
}
function sortCaret(key: SortKey): string {
  if (sortKey.value !== key) return ''
  return sortDir.value > 0 ? '\u25b4' : '\u25be'
}
function ariaSort(key: SortKey): 'ascending' | 'descending' | 'none' {
  if (sortKey.value !== key) return 'none'
  return sortDir.value > 0 ? 'ascending' : 'descending'
}

// Which control opened the note currently in the detail panel, and the element
// to return focus to. Closing the panel returns focus there — otherwise a
// keyboard user who opened a note and pressed the close button landed back at
// the top of the document, having to tab through the whole list to get where
// they were.
//
// The element is captured by reference rather than looked up by id, because
// opening a note from a neighbor link unmounts that link: the panel's content
// is replaced with the neighbor's, so the `[data-mm-return]` node for it no
// longer exists by the time the panel closes. When the initiating control is
// gone (the graph-view neighbor case), focus falls back to the graph region,
// which is a stable, always-mounted destination in the same surface.
const detailReturnFocus = ref<{ id: string; el: HTMLElement | null } | null>(null)
/** Resolve the control to restore focus to: the clicked button itself, or the
 * title button inside a clicked row. */
function returnControlFor(event: Event): HTMLElement | null {
  const target = event.currentTarget as HTMLElement | null
  if (!target) return null
  if (target.matches('button')) return target
  return target.querySelector<HTMLElement>('[data-mm-return]')
}
function activateRow(n: MemoryGraphNode, event: Event) {
  detailReturnFocus.value = { id: n.id, el: returnControlFor(event) }
  mm.selectNode(n.id)
  // The shared pane has one focusable control. Move there directly so a
  // keyboard user does not have to Tab through the remaining note rows.
  if (brainByNote.value.has(n.id) && !isNarrow.value) {
    void nextTick(() => detailPanel.value?.querySelector('button')?.focus())
  }
}
function closeDetail() {
  mm.selectNode(null)
}
watch(() => mm.selectedId, (id) => {
  if (id !== null) {
    // The selection moves through paths that never record a return control: a
    // canvas tap (`mm.handleNodeClick`), `focusNode`, `openNoteFile`,
    // `deliverPendingFocus` and the sidebar's `mm.requestFocus`. An entry left
    // over from an earlier note is stale the moment one of those lands — on
    // close, focus would jump to the other note's button while it is still
    // mounted (list view), or the fallback would re-find that other note's
    // title. Only the control that opened the note actually on screen may
    // claim the restore, so the stale element is dropped — but the entry is
    // re-pointed at the new note rather than cleared, so the fallback below
    // still lands on that note's own title (or the surface region) instead of
    // letting focus fall to the document body mid-journey.
    if (detailReturnFocus.value && detailReturnFocus.value.id !== id) {
      detailReturnFocus.value = { id, el: null }
    }
    return
  }
  if (!detailReturnFocus.value) return
  const { id: returnId, el } = detailReturnFocus.value
  detailReturnFocus.value = null
  void nextTick(() => {
    if (el && el.isConnected) {
      el.focus()
      return
    }
    // The initiating link is gone (graph-view neighbor navigation). Prefer the
    // list's title button when this note has one on screen, else the active
    // surface's own region, so focus never drops to the document body.
    const listTitle = Array.from(document.querySelectorAll<HTMLElement>('[data-mm-return]'))
      .find(candidate => candidate.dataset.mmReturn === returnId)
    const surface = document.querySelector<HTMLElement>('.mm-canvas-wrap, .mm-list-wrap')
    const target = listTitle ?? surface ?? document.querySelector<HTMLElement>('.mm-seg button.active')
    target?.focus()
  })
})
// Hoisted: constructing a collator per comparison is roughly an order of
// magnitude slower than `<`, and this list re-sorts on every search keystroke.
const listCollator = new Intl.Collator(undefined, { sensitivity: 'base' })

// The number of days the "Checked" cell is actually showing. `ageLabelOf`
// falls back to mtime when a note has no `updated:` frontmatter, so sorting on
// `ageDays` alone pinned a note displaying "3y" below one displaying "2mo" —
// the same display/sort mismatch fixed for the Type column, on exactly the
// stale notes triage exists to surface. Only a node with nothing to show at
// all (`ageLabelOf` returns '') sorts last.
function sortableAgeDays(n: MemoryGraphNode): number | null {
  if (!mm.ageLabelOf(n)) return null
  return n.ageDays ?? Math.floor((Date.now() / 1000 - n.mtime) / 86400)
}

const sortedVisibleNodes = computed(() => {
  const key = sortKey.value
  const dir = sortDir.value
  // Precomputed once per node rather than per comparison: categoryLabelFor
  // walks into personSubtype, which allocates a Set from the node's tags.
  const decorated = visibleMapNodes.value.map((n) => ({
    n,
    label: key === 'type' ? categoryLabelFor(n) : '',
    age: key === 'age' ? sortableAgeDays(n) : null,
  }))
  decorated.sort((x, y) => {
    let av: string | number
    let bv: string | number
    if (key === 'degree') { av = mm.mapDegreeOf(x.n); bv = mm.mapDegreeOf(y.n) }
    else if (key === 'age') {
      // Undated notes sort last in BOTH directions. A MAX_SAFE_INTEGER
      // sentinel only held while ascending, so the second click — the one
      // that actually gives oldest-first triage — floated them above the
      // genuinely stale ones it was meant to surface.
      if (x.age === null && y.age === null) return 0
      if (x.age === null) return 1
      if (y.age === null) return -1
      av = x.age; bv = y.age
    } else if (key === 'type') {
      av = x.label; bv = y.label
    } else {
      // Every other key has been eliminated above, so `key` narrows to
      // 'title' and this indexes MemoryGraphNode as a plain string — no cast.
      av = x.n[key] || ''; bv = y.n[key] || ''
    }
    if (typeof av === 'string' && typeof bv === 'string') {
      // Collator, not `<`: raw comparison orders by code point, so every
      // capitalised title sorts ahead of every lowercase one ('Zebra' < 'apple')
      // and a vault mixing both spellings reads as unsorted.
      return listCollator.compare(av, bv) * dir
    }
    if (av < bv) return -1 * dir
    if (av > bv) return 1 * dir
    return 0
  })
  return decorated.map((d) => d.n)
})

// ---------- lifecycle ----------
const mapWorkspace = computed(() => route.path.startsWith('/memory') && route.params.section !== 'review' && mm.section === 'map'
  ? store.activeWorkspace : '')
const registrations = computed(() => JSON.stringify(
  store.workspaces.find(workspace => workspace.name === mapWorkspace.value)?.shared_brains?.map(link =>
    [link.name, link.path, link.identity, link.kind, link.enabled ?? true]) ?? [],
))
let waitingForRegistry = false
watch([mapWorkspace, registrations], ([workspace], previous) => {
  if (workspace !== previous[0]) {
    relationshipsOpen.value = false
    waitingForRegistry = false
  }
  if (!waitingForRegistry) void loadSharedGraph(workspace)
}, { immediate: true, flush: 'sync' })
watch(() => store.workspaceRegistryEvent, event => {
  if (!mapWorkspace.value || (event?.workspace && event.workspace !== mapWorkspace.value)) return
  waitingForRegistry = true
  invalidateSharedGraph(mapWorkspace.value)
}, { flush: 'sync' })
watch(() => store.workspaceRegistryStatus, status => {
  if (!waitingForRegistry || status === 'loading') return
  waitingForRegistry = false
  void loadSharedGraph(mapWorkspace.value)
}, { flush: 'sync' })
// Keeps the store following workspace switches while Memory is open.
const releaseGraph = mm.retainGraph()
onMounted(async () => {
  // ensureGraph, not loadGraph: a workspace already in the store's snapshot
  // cache paints immediately and revalidates in the background, so returning
  // to this page costs no skeleton and no re-layout.
  await mm.ensureGraph(store.activeWorkspace)
  resetCamera()
  await nextTick()
  attachCanvas()
})
// The canvas paints resolved colours rather than CSS vars, so a theme flip has
// to be pushed into it explicitly; the shared flag does the DOM observing.
watch(isLightTheme, () => {
  refreshThemeColors()
  requestRedraw()
})
onBeforeUnmount(() => {
  releaseGraph()
  invalidateSharedGraph('')
  mm.setSharedMapNodes([])
  if (rafId) cancelAnimationFrame(rafId)
  if (redrawRafId) cancelAnimationFrame(redrawRafId)
  if (animRafId) cancelAnimationFrame(animRafId)
  camTween = null
  pulse = null
  gesture.cancel()
  ro?.disconnect()
  resolutionQuery?.removeEventListener('change', resizeCanvas)
  window.removeEventListener('mousemove', handleDetailDrag)
  window.removeEventListener('mouseup', stopDetailDrag)
  window.removeEventListener('resize', onResizeNarrow)
  document.body.classList.remove('is-dragging-layout')
})
</script>

<style scoped>
.memory-map {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}

/* The page sections (Unsure, Categories) scroll as one page; the map
   takes the whole pane instead. */
.mm-review-wrap {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
}
.mm-review-grid {
  padding-block: var(--space-5) var(--space-6);
}
@media (min-height: 600px) {
  .mm-review-wrap:has(.rq-page:not([style*="display: none"]) .rq-queue) > .mm-review-grid { height: 100%; align-items: stretch; grid-template-rows: minmax(0, 1fr); }
  .mm-review-grid:has(.rq-page:not([style*="display: none"]) .rq-queue) > .page-main { display: flex; flex-direction: column; min-height: 0; }
  /* The grid is locked to the pane, so a taller rail runs past its bottom
     padding. The rail keeps its own height and carries that gap with it. */
  .mm-review-grid:has(.rq-page:not([style*="display: none"]) .rq-queue) > .mm-review-rail { align-self: start; padding-bottom: var(--space-6); }
}
@container chat-pane (max-width: 940px) {
  .mm-review-wrap:has(.mm-review-rail):has(.rq-page:not([style*="display: none"]) .rq-queue) > .mm-review-grid { height: auto; grid-template-rows: auto; }
  .mm-review-grid:has(.mm-review-rail):has(.rq-page:not([style*="display: none"]) .rq-queue) > .page-main { display: block; }
  .mm-review-grid:has(.rq-page:not([style*="display: none"]) .rq-queue) > .mm-review-rail { align-self: auto; padding-bottom: 0; }
  @media (min-height: 600px) {
    .mm-review-wrap:has(.mm-review-rail):has(.rq-page:not([style*="display: none"]) .rq-queue) { container-type: size; }
    .mm-review-grid:has(.mm-review-rail):has(.rq-page:not([style*="display: none"]) .rq-queue) > .page-main {
      display: flex;
      flex-direction: column;
      min-height: 0;
      height: calc(100cqh - var(--space-5) - var(--space-6));
    }
  }
}
.mm-queue-switch { display: flex; flex-wrap: wrap; gap: var(--space-2); margin-bottom: var(--space-4); }
.mm-queue-switch button {
  min-height: 44px;
  padding: 0 var(--space-4);
  color: var(--fg);
  background: var(--bg2);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  cursor: pointer;
}
.mm-queue-switch button[aria-pressed="true"] { border-color: var(--accent); }
/* Unsure's rail: two docked windows, one gap between them. */
.mm-review-rail {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
  min-width: 0;
}
.mm-body {
  flex: 1;
  min-height: 0;
  display: flex;
}
.mm-body--dragging-detail {
  user-select: none;
}
/* A note opens in the same docked tile as a pinned file (ChatLayout
   .chat-split-side): inset from the pane's edges on the sidebar's surface, so
   the drawing reads as the canvas between two layers. */
.mm-tile {
  flex: none;
  min-width: 280px;
  max-width: 60%;
  margin: var(--space-4) var(--space-4) var(--space-4) 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background: var(--bg2);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  box-shadow: 0 12px 32px -14px rgb(0 0 0 / 45%);
  animation: mm-tile-in 180ms var(--ease);
}
:global(:root.theme-light) .mm-tile {
  box-shadow: 0 10px 28px -14px rgb(26 26 46 / 28%);
}
.mm-tile > * { flex: 1; min-height: 0; }
@keyframes mm-tile-in {
  from { opacity: 0; transform: translateX(12px) scale(0.985); }
}
@media (prefers-reduced-motion: reduce) {
  .mm-tile { animation: none; }
}
/* The gap between drawing and tile is the resize handle, with a grip that
   shows on hover, as between a chat and its pinned file. */
.mm-tile-gutter {
  position: relative;
  flex: none;
  width: var(--space-2);
  cursor: col-resize;
  user-select: none;
  touch-action: none;
}
.mm-tile-gutter::after {
  content: '';
  position: absolute;
  top: 50%;
  left: 2px;
  width: 4px;
  height: 32px;
  margin-top: -16px;
  border-radius: var(--radius-pill);
  background: var(--border-strong);
  opacity: 0;
  transition: opacity 120ms var(--ease);
}
.mm-tile-gutter:hover::after,
.mm-body--dragging-detail .mm-tile-gutter::after { opacity: 1; }
/* Phones and narrow panes: the tile becomes a bottom sheet over the drawing. */
@media (max-width: 900px) {
  .mm-tile {
    position: fixed;
    z-index: 900;
    left: var(--space-2);
    right: var(--space-2);
    bottom: calc(var(--space-2) + var(--safe-bottom));
    max-width: none;
    height: min(72dvh, 640px);
    margin: 0;
    box-shadow: 0 -1rem 3rem rgb(0 0 0 / 34%);
    animation: mm-tile-sheet-in 200ms var(--ease);
  }
}
@keyframes mm-tile-sheet-in {
  from { opacity: 0; transform: translateY(18px); }
}

/* What the tile adds around the note: a stale callout above it, the note's
   links and the delete action under it. */
.mm-tile-stale {
  margin: 0 0 var(--space-4);
  padding: var(--space-3) var(--space-4);
  border: 1px solid color-mix(in srgb, var(--warning) 40%, var(--border));
  border-radius: var(--radius);
  font-size: var(--text-sm);
  color: var(--fg);
}
.mm-tile-stale p { margin: 0; }
.mm-tile-stale strong { color: var(--warning); }

/* The facts inside a note. Neutral by default, because "every fact in here is
   current" is not a warning and a box that shouted about a well-kept note would
   be ignored on the notes that need it. The `--due` variant is the only one
   that takes the warning edge, and only when a fact is actually past due. */
.mm-tile-entries {
  margin: 0 0 var(--space-4);
  padding: var(--space-3) var(--space-4);
  border: 1px solid var(--border);
  border-left: 3px solid var(--border);
  border-radius: var(--radius);
  font-size: var(--text-sm);
  color: var(--fg);
}
.mm-tile-entries--due {
  border-color: color-mix(in srgb, var(--warning) 40%, var(--border));
  border-left-color: var(--warning);
}
.mm-tile-entries-head { margin: 0; }
.mm-tile-entries-head strong { color: var(--fg); }
.mm-tile-entry-list {
  margin: var(--space-2) 0 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}
.mm-tile-entry-list li {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-2);
  padding-left: var(--space-2);
  border-left: 2px solid var(--border);
}
.mm-fact-copy { flex: 1 1 12em; min-width: 0; overflow-wrap: anywhere; }
.mm-tile-entry-list button { min-height: 44px; }
.mm-fact-status { margin: var(--space-2) 0 0; }
.mm-fact-status:empty { margin: 0; }
.mm-tile-entry-why { color: var(--warning); font-weight: 600; }
.mm-tile-entry-text {
  display: block;
  color: var(--fg);
}
.mm-tile-links {
  margin-top: var(--space-6);
  padding-top: var(--space-4);
  border-top: 1px solid var(--border);
}
.mm-tile-links h3 {
  margin: 0 0 var(--space-2);
  font-size: var(--text-sm);
  font-weight: 650;
  color: var(--fg);
}
.mm-tile-links h3 span { color: var(--fg3); font-weight: 500; }
.mm-tile-link {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  width: 100%;
  min-height: 36px;
  padding: 0 var(--space-1);
  border: 0;
  border-top: 1px solid var(--border);
  background: none;
  color: var(--fg);
  font: inherit;
  font-size: var(--text-sm);
  text-align: left;
  cursor: pointer;
}
.mm-tile-link:first-of-type { border-top: 0; }
.mm-tile-link:hover .mm-tile-link-title { color: var(--accent); }
.mm-tile-link:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
.mm-tile-link .dot { width: 7px; height: 7px; border-radius: 50%; flex: none; }
.mm-tile-link-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.mm-tile-link small { color: var(--fg3); font-variant-numeric: tabular-nums; }
@media (pointer: coarse) { .mm-tile-link { min-height: var(--touch); } }
.mm-tile-links .mm-delete-btn { margin-top: var(--space-5); }

.mm-hint { color: var(--fg3); font-size: var(--text-xs); margin: 0; }

.mm-canvas-wrap {
  position: relative; overflow: hidden; flex: 1; min-height: 0;
  background: var(--bg);
}
.mm-canvas-wrap:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
/* How to work the drawing, laid over its bottom-left corner. */
.mm-canvas-note {
  position: absolute; left: var(--space-4); bottom: var(--space-3); right: 72px;
  margin: 0; color: var(--fg3); font-size: var(--text-xs);
  pointer-events: none;
}
.mm-legend-stale {
  display: inline-block; box-sizing: border-box;
  width: 9px; height: 9px; margin-right: 5px; vertical-align: -1px;
  border-radius: 50%; border: 2px solid var(--warning);
}
.mm-legend-citation {
  display: inline-block;
  width: var(--space-4);
  margin-right: var(--space-1);
  vertical-align: middle;
  border-top: 2px solid v-bind('themeColors.citation');
}
.mm-brain-notice {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-1) var(--space-4);
  color: var(--fg2);
  font-size: var(--text-sm);
}
.mm-brain-notice button {
  min-height: var(--touch);
  color: var(--accent);
  background: none;
  border: 0;
  font: inherit;
  cursor: pointer;
}
.mm-note-source {
  display: block;
  padding-inline: var(--space-1);
  color: var(--fg2);
  font-size: var(--text-xs);
  overflow-wrap: anywhere;
}
.mm-map-relationships, .mm-shared-note {
  padding: var(--space-2) var(--space-4);
  overflow-wrap: anywhere;
  color: var(--fg2);
  font-size: var(--text-sm);
}
.mm-map-relationships { border-bottom: 1px solid var(--border); }
.mm-map-relationships summary { align-content: center; min-height: var(--touch); cursor: pointer; }
.mm-map-relationships h3, .mm-shared-note h3 { font-size: var(--text-sm); color: var(--fg); }
.mm-shared-note .mm-tile-link { width: auto; min-height: var(--touch); }
.mm-shared-note h2 { color: var(--fg); font-size: var(--text-lg); }
/* touch-action:none makes the canvas own its touches so a drag pans instead of
   scrolling the page underneath. It is scoped to the canvas on purpose: panning
   and pinch-zoom of the page remain available everywhere else, per DESIGN.md. */
.mm-canvas-wrap canvas {
  display: block; width: 100%; height: 100%; cursor: grab;
  touch-action: none; -webkit-user-select: none; user-select: none;
}
.mm-canvas-wrap canvas.mm-canvas--node-hover { cursor: pointer; }
/* Name overlay for the label-free far-out view. pointer-events:none so it can
   never sit between the cursor and the node it names. */
.mm-hover-tip {
  position: absolute;
  max-width: 260px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  background: var(--bg3);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  color: var(--fg);
  font-size: var(--text-xs);
  padding: 3px 8px;
  pointer-events: none;
  z-index: 2;
}
.mm-zoom-controls {
  position: absolute; top: var(--space-2); right: var(--space-2);
  display: flex; flex-direction: column;
  border: 1px solid var(--border); border-radius: var(--radius-sm);
  background: var(--bg-elev); overflow: hidden;
}
.mm-zoom-controls button {
  width: 34px; height: 34px; border: 0; background: none; color: var(--fg2);
  font: inherit; font-size: 15px; line-height: 1; cursor: pointer;
}
.mm-zoom-controls button + button { border-top: 1px solid var(--border); }
.mm-zoom-controls button:hover { background: var(--bg3); color: var(--fg); }
.mm-zoom-controls button:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
@media (pointer: coarse) { .mm-zoom-controls button { width: var(--touch); height: var(--touch); } }

.mm-empty { color: var(--fg3); font-size: var(--text-sm); padding: var(--space-5); text-align: center; }

.mm-list-wrap { overflow: auto; flex: 1; min-height: 0; }
.mm-list-wrap:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.mm-list-wrap table { width: 100%; border-collapse: collapse; font-size: var(--text-sm); }
.mm-list-wrap thead th {
  text-align: left; padding: 0; color: var(--fg3); font-weight: 600; font-size: var(--text-sm);
  border-bottom: 1px solid var(--border-strong);
  position: sticky; top: 0; background: var(--bg); z-index: 1;
}
/* Sortable headers put their padding on the button so the whole cell is the
   hit target; the one non-sortable header keeps it on the cell. */
.mm-list-wrap thead th.th-plain { padding: 6px 10px; }
.mm-sort {
  display: flex; align-items: center; gap: 4px; width: 100%;
  background: none; border: none; padding: 6px 10px; cursor: pointer;
  font: inherit; color: inherit; text-transform: inherit; letter-spacing: inherit; text-align: left;
}
.mm-sort:hover { color: var(--fg2); }
.mm-sort:focus-visible { outline: 1px solid var(--accent); outline-offset: -1px; }
.mm-sort-caret { font-size: 9px; line-height: 1; color: var(--accent); }
.mm-list-wrap tbody td { padding: 4px 10px; border-bottom: 1px solid var(--border); }
.mm-list-wrap thead th:first-child .mm-sort, .mm-list-wrap tbody td:first-child { padding-left: 2px; }
.mm-tags { max-width: 16rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.mm-age { white-space: nowrap; font-variant-numeric: tabular-nums; }
.mm-list-wrap tbody tr { cursor: pointer; }
.mm-list-wrap tbody tr:hover { background: var(--bg3); }
/* The row whose note the detail panel is showing. Without it, clicking a row
   opened the panel with no indication of which row it came from. */
.mm-list-wrap tbody tr.current { background: var(--bg2); box-shadow: inset 2px 0 0 var(--accent); }
.mm-list-wrap .dot { display: inline-block; width: 7px; height: 7px; border-radius: 50%; margin-right: 7px; }
.mm-list-wrap .muted { color: var(--fg3); }
/* The note title is a button so the row's action is keyboard reachable. It
   reads as the plain text it replaced, and carries a full 44px hit target. */
.cell-title { padding-top: 0; padding-bottom: 0; }
.mm-title-btn {
  display: flex; align-items: center; width: 100%; min-height: var(--touch);
  background: none; border: none; padding: 0; margin: 0; text-align: left;
  font: inherit; color: inherit; cursor: pointer;
}
.mm-title-btn:hover { text-decoration: underline; }
.mm-title-btn:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }

.deg-n { color: var(--fg2); font-variant-numeric: tabular-nums; }
.stale-age { color: var(--warning); white-space: nowrap; }
.stale-flag {
  display: inline-flex; align-items: center; min-height: 20px; margin-left: 8px; padding: 0 6px;
  border: 1px solid color-mix(in srgb, var(--warning) 45%, var(--border));
  border-radius: var(--radius-xs, 4px);
  font-size: var(--text-xs); font-weight: 600;
}

.mm-delete-btn {
  background: none; border: 1px solid var(--border); border-radius: var(--radius-sm);
  color: var(--fg3); font-family: var(--font); font-size: var(--text-sm); padding: 6px 12px; cursor: pointer;
}
.mm-delete-btn:hover:not(:disabled) { color: #f7768e; border-color: #f7768e; }
.mm-delete-btn:disabled { opacity: 0.6; cursor: default; }

/* The map's own column: a toolbar across the top, whichever rendering is
   showing under it, taking the rest of the pane's height. */
.mm-surface {
  container: memory-map / inline-size;
  flex: 1;
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
}
/* Wraps rather than scrolls, so a narrow pane stacks the controls and the
   vault's numbers drop to their own line, left-aligned under the controls. */
.mm-toolbar {
  flex: none;
  --mm-seg-padding: 2px;
  --mm-seg-border: 1px;
  --mm-seg-button-height: 28px;
  /* The filter matches the switch including the track's padding and border. */
  --mm-control-height: calc(var(--mm-seg-button-height) + 2 * (var(--mm-seg-padding) + var(--mm-seg-border)));
  display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-3);
  padding: var(--space-3) var(--page-inset);
  border-bottom: 1px solid var(--border);
}
.mm-seg {
  display: flex; gap: 2px; padding: var(--mm-seg-padding);
  flex-wrap: wrap; max-width: 100%;
  background: var(--bg2); border: var(--mm-seg-border) solid var(--border);
  border-radius: var(--radius-sm);
}
.mm-seg button {
  min-width: 48px; min-height: var(--mm-seg-button-height);
  background: transparent; border: none; border-radius: var(--radius-xs);
  color: var(--fg2); padding: 0 var(--space-3);
  font-family: var(--font); font-size: var(--text-sm); font-weight: 600; cursor: pointer;
}
.mm-seg button:hover { color: var(--fg); }
.mm-seg button.active { background: var(--bg3); color: var(--fg); }
.mm-toolbar-stats {
  margin: 0 0 0 auto;
  min-width: 0;
  display: flex; flex-wrap: wrap; align-items: center;
  gap: var(--space-1) var(--space-4);
  color: var(--fg3); font-size: var(--text-sm);
  font-variant-numeric: tabular-nums;
}
/* Each figure is one unit: wrapping between "with" and "flagged facts"
   would split a label across two lines while the toolbar stacks. */
.mm-toolbar-stats > span {
  display: inline-flex; align-items: baseline; gap: var(--space-1);
  white-space: nowrap;
}
/* The labels stay quiet; the figures are normal weight and tabular so the
   row reads as one column of numbers rather than five bold claims. */
.mm-toolbar-stats strong {
  color: var(--fg2);
  font-weight: 400;
  font-variant-numeric: tabular-nums;
}
.mm-stat-btn {
  display: inline-flex; align-items: center; gap: var(--space-1);
  padding: 3px var(--space-2);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg2);
  color: var(--fg3);
  font: inherit;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  cursor: pointer;
  transition: color 120ms var(--ease), border-color 120ms var(--ease), background 120ms var(--ease);
}
.mm-stat-btn:hover { color: var(--fg2); border-color: var(--border-strong); background: var(--bg3); }
.mm-stat-btn.active { color: var(--fg); background: var(--bg3); border-color: var(--accent); }
.mm-stat-btn.active strong { color: inherit; }

/* Flagged facts inside notes, in the toolbar. Quieter than the note-level
   figure on purpose: it is the more speculative of the two (a bullet with no
   stamp of its own is a weaker signal than a file nobody has touched), and a
   toolbar where both shout is a toolbar where neither is read. */
.mm-toolbar-entries { color: var(--fg3); cursor: default; }
.mm-toolbar-entries strong { color: var(--fg2); }
.mm-list-wrap { padding: 0 var(--page-inset) var(--space-5); }
/* A mid-width pane cannot hold the controls and five figures on one line: the
   numbers take a line of their own and keep the controls' left edge. */
@container memory-map (max-width: 860px) {
  .mm-toolbar-stats { margin-left: 0; flex-basis: 100%; }
}

.mm-filter {
  max-width: 100%;
  /* Native WebKit selects need an explicit height; min-height alone is ignored. */
  height: var(--mm-control-height);
  padding: 0 var(--space-5) 0 var(--space-2);
  border: 1px solid var(--border); border-radius: var(--radius-sm);
  background: var(--bg-elev); color: var(--fg);
  font: inherit; font-size: var(--text-sm); cursor: pointer;
}
.mm-filter:hover { border-color: var(--border-strong); }
.mm-filter:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
@container memory-map (max-width: 440px) {
  .mm-seg button { padding-inline: var(--space-2); }
  .mm-toolbar { column-gap: var(--space-2); }
}
@media (pointer: coarse), (max-width: 700px) {
  .mm-toolbar { --mm-seg-button-height: var(--touch); }
  .mm-stat-btn { min-height: var(--touch); padding-inline: var(--space-3); }
}
</style>
