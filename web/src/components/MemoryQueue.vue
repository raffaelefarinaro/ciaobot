<script setup lang="ts">
import { computed, nextTick, onScopeDispose, reactive, ref, watch, watchEffect } from 'vue'
import { useRoute } from 'vue-router'
import { formatLocale, t } from '../i18n'
import { useProjectStore } from '../stores/projects'
import { useHomeQueueStore } from '../stores/homeQueue'
import MemoryUnsurePanel from './MemoryUnsurePanel.vue'
import MemorySkillsPanel from './MemorySkillsPanel.vue'
import ManagedMemoryQueue from './ManagedMemoryQueue.vue'
import MemoryGuideBudget from './MemoryGuideBudget.vue'

const route = useRoute()
const store = useProjectStore()
const home = useHomeQueueStore()
const sources = ['unsure', 'skills', 'managed'] as const
type Source = typeof sources[number]
type Summary = { count: number; ready: boolean; partial: boolean }
const summaries = reactive<Partial<Record<Source, Summary>>>({})
const total = computed(() => sources.reduce((n, key) => n + (summaries[key]?.count ?? 0), 0))
const ready = computed(() => sources.every(key => summaries[key]?.ready))
const partial = computed(() => sources.some(key => summaries[key]?.partial))
watchEffect(() => {
  home.visibleQueue = { workspace: store.activeWorkspace, count: total.value, partial: !ready.value || partial.value }
})
onScopeDispose(() => { home.visibleQueue = undefined })
const count = computed(() => {
  if (!total.value && (!ready.value || partial.value)) return '—'
  return total.value.toLocaleString(formatLocale.value) + (ready.value && !partial.value ? '' : '+')
})

// A deliberate collapse must survive late responses. Only transfer control
// automatically when the current source is known to have run out of rows.
const active = ref<Source | 'history' | null>('unsure')
const pinned = computed(() => !!(route.query.proposal || route.query.question || route.query.discussion))
watch(() => [store.activeWorkspace, route.query.section, route.query.proposal, route.query.question, route.query.discussion], () => {
  active.value = route.query.proposal || route.query.section === 'skills' ? 'skills' : 'unsure'
}, { immediate: true })
watch([ready, total, active, pinned], () => {
  if (!ready.value || pinned.value || !active.value || active.value === 'history' || summaries[active.value]?.count) return
  const first = sources.find(key => summaries[key]?.count)
  if (first) active.value = first
})
const unsure = ref<InstanceType<typeof MemoryUnsurePanel>>()
const skills = ref<InstanceType<typeof MemorySkillsPanel>>()
const managed = ref<InstanceType<typeof ManagedMemoryQueue>>()
const list = ref<HTMLElement>()
async function advance(from: Source) {
  const index = sources.indexOf(from)
  const next = [...sources.slice(index + 1), ...sources.slice(0, index + 1)].find(key => summaries[key]?.count)
  if (!next) return
  active.value = next
  await nextTick()
  const panels = { unsure, skills, managed }
  panels[next].value?.first()
  await nextTick()
  list.value?.querySelector<HTMLElement>('.rq-row[aria-expanded="true"]')?.focus()
}
const showBudget = ref(false)
</script>

<template>
  <div class="mq-wrap">
    <section ref="list" class="mq-list" aria-labelledby="mq-heading">
      <header class="rq-list-head">
        <h2 id="mq-heading" class="rq-list-title">{{ t('Waiting for you') }}</h2>
        <span class="rq-count" data-queue-count aria-live="polite">{{ count }}</span>
      </header>
      <p v-if="ready && !partial && !total && !pinned" class="rq-list-empty" role="status">{{ t('Nothing else is waiting.') }}</p>
      <MemoryUnsurePanel
        ref="unsure" :active="active === 'unsure' || active === 'history'"
        :question-id="typeof route.query.question === 'string' ? route.query.question : undefined"
        :discussion-chat-id="typeof route.query.discussion === 'string' ? route.query.discussion : undefined"
        :discussion-workspace="typeof route.query.workspace === 'string' ? route.query.workspace : undefined"
        @summary="summaries.unsure = $event" @activate="active = 'unsure'" @collapse="active = null" @advance="advance('unsure')"
        @history="active = 'history'"
      >
        <MemorySkillsPanel
          ref="skills" :active="active === 'skills'"
          @summary="summaries.skills = $event" @activate="active = 'skills'" @collapse="active = null" @advance="advance('skills')"
        />
        <ManagedMemoryQueue
          ref="managed" unified :active="active === 'managed'"
          @summary="summaries.managed = $event" @activate="active = 'managed'" @collapse="active = null"
        />
      </MemoryUnsurePanel>
    </section>
    <details class="mq-budget" @toggle="showBudget = true">
      <summary>{{ t('Always loaded') }}</summary>
      <MemoryGuideBudget v-if="showBudget" />
    </details>
  </div>
</template>

<style scoped>
.mq-wrap { container: queue / inline-size; }
.mq-list {
  background: var(--bg2);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  overflow: clip;
}
.rq-list-head { min-height: 54px; }
.mq-budget { margin-top: var(--space-3); color: var(--fg2); font-size: var(--text-sm); }
.mq-budget summary { cursor: pointer; min-height: var(--touch); padding: var(--space-3) var(--space-4); }
</style>
