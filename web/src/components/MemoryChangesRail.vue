<template>
  <DockedWindow class="changes-rail" :title="t('This week')" id="changes-rail-title">
    <SkeletonLoader v-if="!feed && !changes.error" :label="t('Loading this week')" variant="custom">
      <dl class="changes-rail-counts" data-sk-week-counts>
        <div v-for="row in 5" :key="row" class="changes-rail-kv" data-sk-week-row>
          <dt><span class="sk-line sk-line--sub" style="width: 96px"></span></dt>
          <dd class="changes-rail-value"><span class="sk-line" style="width: 22px"></span></dd>
        </div>
      </dl>
      <p class="changes-rail-text">
        <span class="sk-line sk-line--sub" style="width: 88%"></span>
        <span class="sk-line sk-line--sub" style="width: 64%"></span>
      </p>
    </SkeletonLoader>
    <p v-else-if="!feed" class="changes-rail-text">{{ t('Could not read the changes.') }}</p>
    <template v-else>
      <dl class="changes-rail-counts">
        <div v-for="row in rows" :key="row.label" class="changes-rail-kv">
          <dt>{{ t(row.label) }}</dt>
          <dd class="changes-rail-value">{{ row.value.toLocaleString(formatLocale) }}</dd>
        </div>
      </dl>
      <p class="changes-rail-text">
        {{ t('Counted from the undo log, skill suggestions and the chats read for memory since') }} {{ since }}{{ t('. Lines Ciaobot adds are not logged, so they are not counted.') }}
      </p>
    </template>
  </DockedWindow>
  <DockedWindow v-if="(!feed && !changes.error) || learningRows.length" class="learning" :title="t('Learning & improvement')">
    <template v-if="feed?.learning">
      <p class="rail-note">{{ feed.learning.window_days === 1 ? t('Last day') : t('Last {n} days').replace('{n}', feed.learning.window_days.toLocaleString(formatLocale)) }}</p>
      <dl class="docked-facts docked-facts--end">
        <div v-for="row in learningRows" :key="row.label" class="docked-fact">
          <dt>{{ row.label }}</dt>
          <dd class="changes-rail-value">{{ row.value.toLocaleString(formatLocale) }}</dd>
        </div>
      </dl>
    </template>
    <SkeletonLoader v-else :label="t('Loading learning summary')" variant="custom">
      <span class="sk-line sk-line--sub" style="width: 88px" />
      <div v-for="n in 14" :key="n" class="docked-fact">
        <span class="sk-line sk-line--sub" style="width: 120px" />
        <span class="sk-line" style="width: 22px" />
      </div>
    </SkeletonLoader>
  </DockedWindow>
</template>

<script setup lang="ts">
import { formatLocale, t } from '../i18n'
import { computed } from 'vue'
import { dayLabel, weekRows } from '../lib/changesFeed'
import { useChangesStore } from '../stores/changes'
import { useProjectStore } from '../stores/projects'
import DockedWindow from './DockedWindow.vue'
import SkeletonLoader from './SkeletonLoader.vue'

/** The learning window is independent of the weekly change counts. */
const store = useProjectStore()
const changes = useChangesStore()
const feed = computed(() => (changes.feed && changes.feed.workspace === store.activeWorkspace ? changes.feed : null))
const rows = computed(() => (feed.value ? weekRows(feed.value.week) : []))
const since = computed(() => (feed.value ? dayLabel(feed.value.week.since) : ''))
const learningRows = computed(() => {
  const summary = feed.value?.learning
  if (!summary) return []
  return [
    { label: t('Tasks examined'), value: summary.tasks_examined },
    { label: t('Repeated patterns'), value: summary.repeated_patterns },
    { label: t('Skill edits proposed'), value: summary.skill_proposed },
    { label: t('Skill edits applied'), value: summary.skill_applied },
    { label: t('Skill edits rejected'), value: summary.skill_rejected },
    { label: t('Command edits proposed'), value: summary.command_proposed },
    { label: t('Command edits applied'), value: summary.command_applied },
    { label: t('Command edits rejected'), value: summary.command_rejected },
    { label: t('Preferences proposed'), value: summary.preference_proposed },
    { label: t('Preferences applied'), value: summary.preference_applied },
    { label: t('Preferences rejected'), value: summary.preference_rejected },
    { label: t('Automations proposed'), value: summary.automation_proposed },
    { label: t('Automation changes applied'), value: summary.automation_applied },
    { label: t('Automations dismissed'), value: summary.automation_dismissed },
    { label: t('Confirmed reuses'), value: summary.reuse_confirmed },
  ].filter((row): row is { label: string, value: number } => row.value != null)
})
</script>

<style scoped>
.learning { overflow-wrap: anywhere; }
.changes-rail-counts { display: flex; flex-direction: column; margin: 0; }
.changes-rail-kv {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  min-height: 40px;
  border-bottom: 1px solid var(--border);
}
.changes-rail-kv dt { color: var(--fg); }
.changes-rail-kv dd { margin: 0; }
.changes-rail-value {
  color: var(--fg);
  font-family: var(--font-mono);
  font-size: var(--text-sm);
  font-weight: 650;
  font-variant-numeric: tabular-nums;
}
.changes-rail-text { margin: 10px 0 0; color: var(--fg2); font-size: var(--text-sm); line-height: 1.5; }
</style>
