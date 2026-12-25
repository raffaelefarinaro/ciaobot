<template>
  <div class="schedule-card" :class="`schedule-card--${state}`">
    <component
      :is="state === 'removed' ? 'div' : RouterLink"
      class="schedule-card-main"
      v-bind="state === 'removed' ? {} : { to: href }"
    >
      <AppIcon class="schedule-card-icon" name="clock" :size="16" />
      <span class="schedule-card-text">
        <span class="schedule-card-title" :title="title">{{ title }}</span>
        <span class="schedule-card-meta">
          <span class="schedule-card-action">{{ card.action === 'create' ? t('Created') : t('Updated') }}</span>
          <template v-if="state === 'loading'"> · {{ t('Checking schedule…') }}</template>
          <template v-else-if="state === 'unavailable'"> · {{ t('Could not load automations') }}</template>
          <template v-else-if="state === 'removed'"> · {{ t('Removed') }}</template>
          <template v-else-if="schedule"> · {{ cadenceSummary(schedule) }}</template>
        </span>
        <span v-if="state === 'paused'" class="schedule-card-meta">{{ t('Paused') }}</span>
        <span v-else-if="state === 'active' && nextRun" class="schedule-card-meta">{{ t('Next run') }} {{ nextRun }}</span>
      </span>
    </component>
    <SettingsSwitch
      v-if="schedule && !ownedLoop && (state === 'active' || state === 'paused')"
      class="schedule-card-switch"
      :checked="state === 'active'"
      :busy="updating"
      :disabled="updating"
      :aria-label="`${title}: ${t('runs on schedule')}`"
      @toggle="toggle"
    />
    <p v-if="error" class="schedule-card-error" role="alert">{{ error }}</p>
  </div>
</template>

<script setup lang="ts">
import { t } from '../i18n'
/**
 * A schedule the agent saved in this chat, as a card in the turn.
 *
 * The card's data (`lib/scheduleCard.ts`) only names the schedule. Its title,
 * cadence, next run and paused state come live from the schedules list, so it
 * shows the schedule as it is now. Until a read of that list has settled it
 * says so instead of guessing; once a settled read no longer holds it, it is
 * Removed and has no switch. The switch pauses or resumes with the same store
 * call as the automation page. It never runs anything. A chat-owned loop has
 * no switch: it cannot be paused, only stopped from its page.
 */
import { computed, onMounted, ref } from 'vue'
import { RouterLink } from 'vue-router'
import AppIcon from './AppIcon.vue'
import SettingsSwitch from './settings/SettingsSwitch.vue'
import { useTaskStore } from '../stores/tasks'
import { cadenceSummary } from '../lib/scheduleClock'
import { relativeWhen } from '../lib/scheduleList'
import { isOwnedLoop } from '../lib/loops'
import { scheduleCardState, scheduleCardTitle, type ScheduleCardRef } from '../lib/scheduleCard'

const props = defineProps<{ card: ScheduleCardRef }>()

const tasks = useTaskStore()
const schedule = computed(() => tasks.schedules.find(s => s.schedule_id === props.card.id))
const confirmed = ref(false)
const error = ref('')

onMounted(() => {
  // A saved schedule the list does not hold yet may only be newer than the last read
  // (the card can arrive before the refetch): read once more before calling it removed.
  if (schedule.value) {
    confirmed.value = true
    return
  }
  tasks.fetchSchedules().catch(() => {}).finally(() => { confirmed.value = true })
})

const state = computed(() => scheduleCardState({
  schedule: schedule.value,
  confirmed: confirmed.value,
  failed: Boolean(tasks.scheduleLoadError),
}))
const title = computed(() => scheduleCardTitle(props.card, schedule.value))
const href = computed(() => `/schedules/${encodeURIComponent(props.card.id)}`)
const nextRun = computed(() => {
  const when = schedule.value?.next_run
  return when ? relativeWhen(when) : ''
})
const updating = computed(() => tasks.updatingSchedules.has(props.card.id))
// A chat-owned loop is never paused (the engine refuses it): it only ends, as on its page.
const ownedLoop = computed(() => !!schedule.value && isOwnedLoop(schedule.value))

async function toggle() {
  const current = schedule.value
  if (!current || updating.value) return
  error.value = ''
  try {
    await tasks.updateSchedule(current.schedule_id, { enabled: !current.enabled })
  } catch (err: unknown) {
    error.value = err instanceof Error && err.message
      ? (current.enabled ? t('Could not pause: {error}') : t('Could not resume: {error}')).replace('{error}', () => err.message)
      : current.enabled ? t('Could not pause this schedule.') : t('Could not resume this schedule.')
  }
}
</script>

<style scoped>
.schedule-card {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0 var(--space-2);
  margin: var(--space-1) 0;
  padding-right: var(--space-2);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg2);
  min-width: 0;
}

.schedule-card-main {
  flex: 1 1 0;
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-width: 0;
  min-height: var(--touch);
  padding: var(--space-1) var(--space-3);
  border-radius: var(--radius-sm);
  color: var(--fg);
  text-decoration: none;
}

a.schedule-card-main:hover {
  background: var(--bg3);
}

a.schedule-card-main:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

.schedule-card-icon {
  flex: 0 0 auto;
  color: var(--fg3);
}

.schedule-card-text {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.schedule-card-title {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  overflow: hidden;
  font-size: var(--text-sm);
  font-weight: 600;
}

.schedule-card-meta {
  color: var(--fg2);
  font-size: var(--text-xs);
}

.schedule-card-action {
  color: var(--fg3);
}

.schedule-card--removed .schedule-card-title {
  color: var(--fg2);
}

.schedule-card-switch {
  flex: 0 0 auto;
}

.schedule-card-error {
  flex: 1 0 100%;
  margin: 0;
  padding: 0 var(--space-3) var(--space-2);
  color: var(--error-text);
  font-size: var(--text-xs);
}
</style>
