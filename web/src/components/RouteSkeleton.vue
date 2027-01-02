<script setup lang="ts">
// This ships on every cold chat and Home visit. Use the global shapes here;
// leave SkeletonLoader, page styles and data loaders in their lazy chunks.
import { computed } from 'vue'
import { useRoute } from 'vue-router'
import { t } from '@/i18n'
import ArtifactDetailShape from './ArtifactDetailShape.vue'
import MemoryMapShape from './MemoryMapShape.vue'

const props = defineProps<{ page: 'project' | 'memory' | 'schedules' | 'settings' | 'tasks' | 'stats' | 'artifacts' }>()
const route = useRoute()
const detail = computed(() => route.params.artifactId || route.params.scheduleId || route.params.draftId || route.params.taskId)
const graph = computed(() => props.page === 'memory' && (!route.params.section || route.params.section === 'map'))
function label() {
  switch (props.page) {
    case 'artifacts': return detail.value ? t('Loading artifact…') : t('Loading artifacts…')
    case 'memory': return graph.value ? t('Loading vault graph') : `${t('Memory')} · ${t('Loading…')}`
    case 'project': return t('Loading chats')
    case 'schedules': return t('Loading automations')
    case 'settings': return `${t('Settings')} · ${t('Loading…')}`
    case 'stats': return t('Loading usage')
    case 'tasks': return detail.value ? t('Loading task…') : t('Loading tasks')
  }
}
</script>

<template>
  <div class="route-skeleton" role="status" aria-live="polite" :aria-label="label()" :data-page="page">
    <ArtifactDetailShape v-if="page === 'artifacts' && detail" />
    <MemoryMapShape v-else-if="graph" />
    <div v-else-if="page === 'memory' && route.params.section === 'queue'" class="page-grid railed queue" aria-hidden="true">
      <div class="page-main card">
        <span class="sk-line sk-line--title" />
        <div v-for="n in 4" :key="n" class="bar row">
          <span class="sk-pill" />
          <div class="queue-copy"><span class="sk-line" /><span class="sk-line sk-line--sub" /></div>
          <span class="sk-dot" />
        </div>
      </div>
      <div class="page-rail card">
        <div class="bar"><span class="sk-line sk-line--title" /><span class="sk-line sk-line--label" /></div>
        <div v-for="n in 3" :key="n" class="bar row"><span class="sk-line sk-line--sub" /><span class="sk-line sk-line--label" /></div>
      </div>
    </div>
    <div v-else-if="page === 'memory' && route.params.section === 'activity'" class="page-grid page-grid--single" aria-hidden="true">
      <div class="card">
        <div class="bar"><span class="sk-line sk-line--title" /><span class="sk-btn" /></div>
        <span class="sk-line sk-line--sub" />
        <template v-for="n in 4" :key="n"><span class="sk-line sk-line--title" /><span class="sk-line sk-line--sub" /></template>
      </div>
    </div>
    <div v-else-if="page === 'memory' && route.params.section === 'changes'" class="page-grid railed changes" aria-hidden="true">
      <div class="page-main">
        <span class="sk-line sk-line--title" />
        <span class="sk-line" />
        <div class="bar"><span v-for="n in 5" :key="n" class="sk-pill" /></div>
        <div v-for="n in 5" :key="n" class="bar row">
          <span class="sk-dot" /><span class="sk-line" /><span class="sk-btn" />
        </div>
      </div>
      <div class="page-rail">
        <div v-for="rows in [5, 8]" :key="rows" class="card">
          <span class="sk-line sk-line--title" />
          <div v-for="n in rows" :key="n" class="bar row">
            <span class="sk-line sk-line--sub" /><span class="sk-line sk-line--label" />
          </div>
        </div>
      </div>
    </div>
    <div v-else class="page-grid page-grid--single" aria-hidden="true">
      <div class="bar"><span class="sk-line sk-line--title" /><span class="sk-btn" /></div>
      <div v-if="page === 'artifacts' && !detail" class="filters"><span class="sk-btn" /><span class="sk-input" /></div>
      <template v-if="detail">
        <span class="sk-line sk-line--sub" />
        <div class="bar"><span v-for="n in 3" :key="n" class="sk-btn" /></div>
        <span class="sk-input" />
        <div class="sk-block" />
      </template>
      <template v-else-if="page === 'artifacts'">
        <div v-for="n in 6" :key="n" class="bar row">
          <div class="artifact-lines"><span class="sk-line sk-line--title" /><span class="sk-line sk-line--sub" /></div>
          <span class="sk-line sk-line--label" />
        </div>
      </template>
      <template v-else-if="page === 'settings' && route.params.tab === 'advanced' && !route.hash">
        <div class="row">
          <div class="bar"><span class="sk-line sk-line--title" /><span class="sk-btn" /></div>
          <div class="server-readings">
            <div v-for="n in 4" :key="n">
              <span class="sk-line sk-line--label" />
              <span class="sk-line sk-line--title" />
            </div>
          </div>
          <div v-for="n in 3" :key="n" class="bar">
            <span class="sk-line sk-line--sub" /><span class="sk-pill" />
          </div>
        </div>
        <div v-for="n in 3" :key="n" class="bar row"><span class="sk-line sk-line--sub" /><span class="sk-btn" /></div>
      </template>
      <template v-else-if="page === 'stats' || page === 'tasks'">
        <span class="sk-pill" />
        <div :class="page === 'stats' ? 'totals' : 'board'">
          <div v-for="n in page === 'stats' ? 7 : 4" :key="n">
            <span class="sk-line sk-line--title" />
            <div v-for="i in page === 'stats' ? 1 : n % 3 + 1" :key="i" class="sk-block" />
          </div>
        </div>
        <div v-if="page === 'stats'" class="sk-block" />
      </template>
      <template v-else>
        <div v-if="page === 'schedules' || page === 'project'" class="bar">
          <span v-for="n in 3" :key="n" class="sk-pill" />
        </div>
        <div v-for="n in 5" :key="n" class="bar row">
          <span v-if="page === 'schedules'" class="sk-tile" />
          <span class="sk-line sk-line--sub" />
          <span :class="page === 'settings' ? 'sk-btn' : 'sk-line sk-line--label'" />
        </div>
      </template>
    </div>
  </div>
</template>

<style scoped>
.queue-copy { display: grid; gap: var(--space-2); flex: 1; }
.route-skeleton { flex: 1; min-width: 0; overflow: hidden; padding-block: var(--space-5); }
.page-grid:not(.railed), .railed > .page-main, .railed > .page-rail, .board, .totals { display: grid; gap: var(--space-4); }
.changes .page-main .row { min-height: 72px; }
.bar, .filters { display: flex; align-items: center; gap: var(--space-2); }
.bar { min-height: var(--touch); }
.bar:first-child, .row { justify-content: space-between; }
.row { border-bottom: 1px solid var(--border); }
[data-page="settings"] .page-grid { max-width: 810px; gap: var(--space-6); }
[data-page="settings"] .row { padding: var(--space-4); background: var(--bg2); }
.server-readings { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 120px), 1fr)); gap: var(--space-4); margin-block: var(--space-4); }
.server-readings > div { display: grid; gap: var(--space-2); }
.filters .sk-input { flex: 1; height: var(--touch); }
.filters .sk-btn { width: var(--touch); }
[data-page="artifacts"] .page-grid { gap: 0; }
[data-page="artifacts"] .row { min-height: calc(57px + 2 * var(--space-1)); }
.filters { margin: var(--space-2) 0 var(--space-4); }
.artifact-lines { flex: 1; display: grid; gap: var(--space-2); }
.board .sk-block, .totals .sk-block { margin-top: var(--space-2); }
.page-grid > .sk-block { height: 160px; }
.totals, .board { grid-template-columns: repeat(4, minmax(0, 1fr)); }
.board .sk-block, .totals .sk-block { height: 88px; }
@container chat-pane (max-width: 940px) {
  .queue > .page-rail .row { display: none; }
  .board { grid-template-columns: 1fr; }
  .board > :not(:first-child) { display: none; }
}
@container chat-pane (max-width: 719px) {
  .totals { grid-template-columns: repeat(2, 1fr); }
}
</style>
