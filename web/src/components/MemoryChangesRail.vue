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
</template>

<script setup lang="ts">
import { formatLocale, t } from '../i18n'
import { computed } from 'vue'
import { dayLabel, weekRows } from '../lib/changesFeed'
import { useChangesStore } from '../stores/changes'
import { useProjectStore } from '../stores/projects'
import DockedWindow from './DockedWindow.vue'
import SkeletonLoader from './SkeletonLoader.vue'

/** Memory · Changes' docked window: the last seven days' counts, from the same feed the page shows. */
const store = useProjectStore()
const changes = useChangesStore()
const feed = computed(() => (changes.feed && changes.feed.workspace === store.activeWorkspace ? changes.feed : null))
const rows = computed(() => (feed.value ? weekRows(feed.value.week) : []))
const since = computed(() => (feed.value ? dayLabel(feed.value.week.since) : ''))
</script>

<style scoped>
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
