<template>
  <div class="page-grid automations-page">
    <div class="page-main">
      <h2 class="sr-only" tabindex="-1" data-page-heading>{{ t('Schedules') }}</h2>

      <!-- Only slots that never ran are safe to start in bulk. -->
      <section v-if="recoverable.length || restartable.length" class="ov-section automations-missed" aria-labelledby="ov-missed-title">
        <div class="ov-head">
          <h2 id="ov-missed-title"><ActivityGlyph kind="alert" />{{ recoverable.length ? t('Needs attention') : t('Needs a rerun') }}</h2>
          <button
            v-if="restartable.length"
            type="button"
            class="btn-small ov-run-all"
            :disabled="runningAllMissed || restartable.every(runBlocked)"
            :aria-busy="runningAllMissed"
            @click.stop="emit('run-all-missed')"
          >{{ runningAllMissed ? t('Starting…') : recoverable.length ? t('Run missed') : t('Run all') }}</button>
        </div>
        <p v-if="restartable.length" class="ov-intro automations-missed-text">{{ missedSentence }}</p>
        <div v-for="{ s, chat } in recoverable" :key="s.schedule_id" class="recovery-row">
          <ListRow :to="chat ? `/chat/${chat.chat_id}` : { path: `/schedules/${s.schedule_id}`, query: artifactId ? { artifact_id: artifactId } : {} }" :text="scheduleTitle(s)">
            <template #sub>{{ s.last_status === 'retrying' ? t('Retrying automatically') : t('Last run failed') }}</template>
            <template #end>{{ chat ? t('Open run chat') : t('View routine') }}</template>
          </ListRow>
          <button
            v-if="s.last_status !== 'retrying'"
            type="button" class="btn-small" :disabled="runBlocked(s)"
            :aria-label="t('Run again: {title}').replace('{title}', () => scheduleTitle(s))"
            @click="emit('run-again', s)"
          >{{ t('Run again') }}</button>
        </div>
      </section>

      <section v-if="groups.system.length" class="ov-section" aria-labelledby="ov-system-title">
        <div class="ov-head ov-head--stacked">
          <h2 id="ov-system-title">{{ t('System routines') }}</h2>
          <p class="ov-intro">{{ t('Ciaobot\'s own upkeep. These routines run automatically.') }}</p>
        </div>
        <SwipeRow
          v-for="s in groups.system" :key="s.schedule_id" :label="scheduleTitle(s)"
          :right-label="s.enabled ? t('Pause') : t('Resume')" left-label=""
          :disabled="actionBlocked(s)" @right="emit('toggle', s)"
        >
          <AutomationListRow :schedule="s" />
        </SwipeRow>
      </section>

      <section class="ov-section" aria-labelledby="ov-routines-title">
        <div class="ov-head ov-head--stacked ov-head--action">
          <div class="ov-head-text">
            <h2 id="ov-routines-title">
              <RouterLink v-if="artifact" class="text-link" :to="`/artifacts/${encodeURIComponent(artifact.id)}`">{{ artifact.title || artifact.id }}</RouterLink>
              <template v-else>{{ artifactId ? t('Scheduled runs') : t('Your routines') }}</template>
            </h2>
            <RouterLink v-if="artifactId" class="text-link" to="/schedules">{{ t('Back to {page}').replace('{page}', t('Schedules')) }}</RouterLink>
            <p v-if="groups.routines.length" class="ov-intro">{{ t('Sorted by next run. Paused ones last.') }}</p>
          </div>
          <div class="routine-actions">
            <ListSearch scope="automations" />
            <button type="button" class="btn-primary automations-new" :disabled="!!artifactId && !artifact" @click="emit('new')">{{ t('New routine') }}</button>
          </div>
        </div>
        <p v-if="loading" role="status">{{ t('Loading artifacts…') }}</p>
        <p v-else-if="failed" role="alert">{{ t('Could not load artifacts.') }} <button type="button" class="btn-small" @click="retry">{{ t('Retry') }}</button></p>
        <p v-else-if="artifactId && !artifact" role="alert">{{ t('Artifacts') }}: {{ t('Unavailable') }}</p>
        <template v-for="s in groups.routines" :key="s.schedule_id">
          <SwipeRow
            v-if="s.editable !== false"
            :label="scheduleTitle(s)" :right-label="s.enabled ? t('Pause') : t('Resume')"
            :left-label="s.removable === false ? '' : t('Delete')" left-icon="trash"
            destructive :disabled="actionBlocked(s)"
            @right="emit('toggle', s)" @left="emit('delete', s)"
          >
            <AutomationListRow :schedule="s" :artifact-id="artifactId" />
          </SwipeRow>
          <AutomationListRow v-else :schedule="s" :artifact-id="artifactId" />
        </template>
        <div v-if="!groups.routines.length && (!artifactId || artifact)" class="ov-empty automations-empty">
          <p class="automations-empty-title">{{ t('No routines yet') }}</p>
          <p v-if="!artifactId">
            {{ t('A routine runs a prompt for you on a schedule: at a time of day, every few minutes, or once. Each run opens a new chat in a project, or continues one chat you pick. Start one with New routine.') }}
          </p>
        </div>
      </section>
    </div>

    <aside
      :key="`${projects.activeWorkspace}:${artifactId}`"
      v-latest-run="projects.bootstrapped ? recentRuns[0]?.lastRunAt ?? '' : undefined"
      class="page-rail"
    >
      <DockedWindow id="ov-recent-title" :title="t('Recent runs')">
        <div v-if="recentRuns.length" class="docked-list docked-list--end">
          <RouterLink
            v-for="r in recentRuns"
            :key="r.id"
            data-latest-run
            :to="`/chat/${r.chatId}`"
            class="docked-row"
          >
            <span class="docked-row-title">{{ r.title }}</span>
            <span class="docked-row-detail automations-run-when">{{ relativeWhen(r.lastRunAt) }}<template v-if="projects.isChatStreaming(r.chatId)"> {{ t('· running') }}</template></span>
          </RouterLink>
        </div>
        <p v-else class="automations-rail-empty">{{ t('No recent run chats available.') }}</p>
      </DockedWindow>
    </aside>
  </div>
</template>

<script setup lang="ts">
import { vLatestRun } from './workflowMotion'
import { t } from '../i18n'
import { computed } from 'vue'
import { RouterLink } from 'vue-router'
import ActivityGlyph from './ActivityGlyph.vue'
import AutomationListRow from './AutomationListRow.vue'
import ListSearch from './ListSearch.vue'
import SwipeRow from './SwipeRow.vue'
import DockedWindow from './DockedWindow.vue'
import ListRow from './ListRow.vue'
import { useWorkspaceSchedules } from '../composables/useWorkspaceSchedules'
import { useScheduleArtifacts } from '../composables/useScheduleArtifacts'
import { availableRunChat, bulkStartEligible, groupAutomations, relativeWhen, scheduleTitle } from '../lib/scheduleList'
import { isOwnedLoop } from '../lib/loops'
import { useProjectStore } from '../stores/projects'
import type { Schedule } from '../lib/types'

const props = defineProps<{ artifactId: string; runningAllMissed: boolean; runBlocked: (s: Schedule) => boolean; actionBlocked: (s: Schedule) => boolean }>()
const emit = defineEmits<{ (e: 'run-all-missed'): void; (e: 'run-again' | 'toggle' | 'delete', s: Schedule): void; (e: 'new'): void }>()

const projects = useProjectStore()
const schedules = useWorkspaceSchedules(() => props.artifactId)
const { artifacts, loading, failed, retry } = useScheduleArtifacts(() => props.artifactId ? projects.activeWorkspace : '')
const artifact = computed(() => artifacts.value.find(a => a.id === props.artifactId))
const groups = computed(() => groupAutomations(schedules.value))

const recoverable = computed(() => schedules.value
  .filter(s => s.enabled && !isOwnedLoop(s) && s.last_status !== 'running' && !bulkStartEligible(s)
    && (s.last_status === 'error' || (s.missed && (s.missed_reason === 'failed' || s.last_status === 'retrying'))))
  .map(s => ({ s, chat: availableRunChat(s, projects.chats) })))
const restartable = computed(() => schedules.value.filter(bulkStartEligible))
const missedSentence = computed(() => {
  const names = restartable.value.map(scheduleTitle)
  if (names.length === 1) return t('{title} did not run when it was due.').replace('{title}', () => names[0])
  if (names.length === 2) {
    return t('{first} and {second} did not run when they were due.')
      .replace(/\{(first|second)\}/g, (_, key) => names[key === 'first' ? 0 : 1])
  }
  return t('{n} routines did not run when they were due.').replace('{n}', String(names.length))
})

const recentRuns = computed(() =>
  schedules.value
    .filter(s => s.last_dispatched_at && availableRunChat(s, projects.chats))
    .map(s => ({
      id: s.schedule_id,
      title: scheduleTitle(s),
      lastRunAt: s.last_dispatched_at!,
      chatId: s.last_run_chat_id!,
    }))
    // Compared as instants, not as strings. `last_dispatched_at` is written in
    // two offsets (UTC from the interval and run-now paths, the entry's own
    // timezone from the wall-clock tick and catch-up), and ISO strings only sort
    // correctly at a fixed offset.
    .sort((a, b) => Date.parse(b.lastRunAt) - Date.parse(a.lastRunAt))
    .slice(0, 5),
)
</script>

<style scoped src="./overviewSections.css"></style>
<style scoped>
.page-main {
  display: flex;
  flex-direction: column;
  gap: var(--space-6);
}

.automations-missed .ov-head h2 {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
}

.automations-missed-text {
  margin: 0;
  color: var(--fg2);
}

.recovery-row {
  display: flex;
  align-items: center;
  column-gap: var(--space-3);
  flex-wrap: wrap;
  border-bottom: 1px solid var(--border);
}
.recovery-row .list-row {
  flex: 1 1 16rem;
  border-bottom: 0;
}
.recovery-row button { margin-block: var(--space-2); }
@media (pointer: coarse) {
  .recovery-row button { min-height: var(--touch); }
}

.ov-head--action { flex-wrap: wrap; }
.ov-head + .swipe-row { border-top: 1px solid var(--border); }
.routine-actions { display: flex; align-items: center; gap: var(--space-2); }
.automations-new {
  flex: none;
  min-height: 36px;
}

.ov-head-text { overflow-wrap: anywhere; }

@media (pointer: coarse) {
  .automations-new { min-height: var(--touch); }
  .ov-head-text .text-link { display: flex; align-items: center; min-height: var(--touch); }
}

.automations-empty-title {
  margin: 0 0 4px;
  color: var(--fg);
  font-size: var(--text-base);
  font-weight: 600;
}

.automations-empty p:last-child {
  max-width: 62ch;
  margin: 0;
  line-height: 1.5;
}

.automations-run-when {
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
}

.automations-rail-empty {
  margin: 0;
  padding: 13px 0 0;
  color: var(--fg3);
  font-size: var(--text-sm);
  line-height: 1.45;
}
</style>
