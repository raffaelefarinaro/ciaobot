<script setup lang="ts">
import { t } from '../../i18n'
import { computed, onMounted, ref, watch } from 'vue'
import { useTaskStore } from '../../stores/tasks'
import type { OnboardingStageProps, StageState } from '../../lib/onboarding'
import OnboardingStack from './OnboardingStack.vue'
import OnboardingField from './OnboardingField.vue'
import OnboardingChoiceGroup from './OnboardingChoiceGroup.vue'
import OnboardingChoice from './OnboardingChoice.vue'
import OnboardingButton from './OnboardingButton.vue'
import type { Schedule } from '../../lib/types'

const props = defineProps<OnboardingStageProps>()
const emit = defineEmits<{ state: [state: StageState] }>()
const store = useTaskStore()
const routine = ref<Schedule | null>(null)
// The editable draft starts at the schedule on record. A suggestion or an edit
// is a proposal until the person continues; an untouched form writes nothing.
const time = ref('')
const timezone = ref('')
const availability = ref('')
const saving = ref(false)
const loaded = ref(false)
const error = ref('')
// A conflict whose fresh read failed leaves the schedule unverified. Writes are
// blocked until an explicit reload succeeds; a changed cached row is not proof.
const unverified = ref(false)
// The routine disappeared while a draft existed: say plainly that the draft was
// not saved instead of hiding it with the removed controls.
const draftUnavailable = ref(false)
// An availability answer proposes a wall clock in the browser's own IANA zone,
// not the stored row's zone: 07:00 local is the point, and the zone carries DST.
const browserTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
// A field the person typed is not replaced by a later availability answer.
const touchedTime = ref(false)
const touchedZone = ref(false)
// What the engine currently has, as read from its row. Never a built-in guess:
// a row without a stored time or zone stays unknown until someone sets it.
const saved = ref<{ time: string; zone: string } | null>(null)
const pendingWrite = computed(() =>
  !!routine.value && !!saved.value && (time.value !== saved.value.time || timezone.value !== saved.value.zone),
)
const currentTiming = computed(() => [saved.value?.time, saved.value?.zone].filter(Boolean).join(' ') || t('an unknown time'))
const proposalTiming = computed(() => [time.value, timezone.value].filter(Boolean).join(' '))
const proposalUsesBrowserTimezone = computed(() => !!timezone.value && timezone.value === browserTimezone)
const loading = computed(() => !loaded.value && !routine.value && !error.value)
// Continue is never a dead end: the proposal on screen is committed by `save`
// only when the person changed it, so only a pending save blocks it. A failed
// save shows its error inline and Continue retries it.
const state = computed<StageState>(() => ({
  dirty: pendingWrite.value,
  pending: saving.value,
  canContinue: !saving.value && !(unverified.value && pendingWrite.value),
  error: error.value || null,
}))
watch([state, () => props.busy], () => emit('state', state.value), { immediate: true, deep: true })

async function load() {
  error.value = ''
  loaded.value = false
  try {
    await store.fetchSchedules()
    routine.value = careRow()
    if (routine.value) {
      saved.value = { time: routine.value.daily_time_utc || '', zone: routine.value.timezone_name || '' }
      time.value = saved.value.time
      timezone.value = saved.value.zone
    } else {
      saved.value = null
      time.value = ''
      timezone.value = ''
    }
    availability.value = ''
    touchedTime.value = false
    touchedZone.value = false
    unverified.value = false
    draftUnavailable.value = false
  } catch (cause) { error.value = cause instanceof Error ? cause.message : 'Could not load care timing.' }
  finally { loaded.value = true }
}
function careRow(): Schedule | null {
  return store.schedules.find(row => row.scope === 'system' && row.schedule_id === `system-memory-curation@${props.context.workspace}`) || null
}
// A 409 means another surface changed the row. Adopt what the engine now has
// for the visible "Current schedule" (and the revision the next save presents),
// without touching the person's unsaved draft. Returns whether the row moved.
function adoptStoredRow(): boolean {
  const row = careRow()
  if (!row) return false
  const previous = routine.value
  const changed = !previous
    || row.revision !== previous.revision
    || row.daily_time_utc !== previous.daily_time_utc
    || row.timezone_name !== previous.timezone_name
  routine.value = row
  saved.value = { time: row.daily_time_utc || '', zone: row.timezone_name || '' }
  return changed
}
// An explicit reload after a failed conflict read. Only the store's fresh-read
// outcome proves the row current; the draft stays untouched throughout.
async function reloadStored(): Promise<boolean> {
  if (saving.value) return false
  error.value = ''
  const fresh = await store.fetchSchedules().then(() => true, () => false)
  if (!fresh) {
    unverified.value = true
    error.value = 'Could not read the current schedule. Reload it before saving.'
    return false
  }
  if (!careRow()) {
    draftUnavailable.value = pendingWrite.value
    routine.value = null
    saved.value = null
    availability.value = ''
    unverified.value = false
    return true
  }
  adoptStoredRow()
  unverified.value = false
  draftUnavailable.value = false
  return true
}
// Availability guides the proposal only; picking it writes nothing by itself.
// The proposal is a local wall clock in the browser's zone, so a stored UTC row
// is not mistaken for a local morning.
function suggestionFor(value: string): { time: string; zone: string } {
  const time = value === 'daytime' ? '13:00' : value === 'varies' ? '09:00' : '07:00'
  return { time, zone: browserTimezone }
}
function chooseAvailability(value: string): void {
  // Re-clicking the current answer is not an edit.
  if (value === availability.value) return
  availability.value = value
  error.value = ''
  const suggestion = suggestionFor(value)
  if (!touchedTime.value) time.value = suggestion.time
  if (!touchedZone.value) timezone.value = suggestion.zone
}
// Called by the shell on Continue. Only an explicitly changed schedule writes.
async function save(): Promise<boolean> {
  if (saving.value) return false
  if (!routine.value || !pendingWrite.value) return true
  if (unverified.value) {
    error.value = 'The current schedule is unverified. Reload it before saving.'
    return false
  }
  const revision = routine.value.revision
  if (!revision) {
    unverified.value = true
    error.value = 'The schedule has no revision to verify. Reload it before saving.'
    return false
  }
  if (!time.value || !timezone.value) {
    error.value = 'Enter both a time and a timezone, or leave the current schedule unchanged.'
    return false
  }
  // Snapshot what is being sent: edits made while the request is in flight must
  // stay dirty rather than being reported as saved.
  const submitted = { time: time.value, zone: timezone.value }
  saving.value = true
  error.value = ''
  try {
    // The revision is the displayed snapshot's, never the shared cache's newer
    // one: a row changed since this screen loaded must conflict, not be
    // overwritten unseen.
    const updated = await store.updateSchedule(routine.value.schedule_id, { time: submitted.time, timezone: submitted.zone, revision })
    routine.value = updated
    saved.value = submitted
    touchedTime.value = false
    touchedZone.value = false
    unverified.value = false
    return true
  } catch (cause) {
    const failure = cause as { status?: number } | null
    if (failure?.status === 409) {
      // Success comes from a fresh read, never from a changed cached row. The
      // store also refreshes its cache on a conflict; this explicit read is the
      // one whose outcome decides whether the schedule is verified. A failed
      // read keeps the last verified row visible, marks it unverified and blocks
      // writes until the explicit reload succeeds.
      const fresh = await store.fetchSchedules().then(() => true, () => false)
      if (fresh) {
        if (!careRow()) {
          draftUnavailable.value = pendingWrite.value
          routine.value = null
          saved.value = null
          availability.value = ''
          unverified.value = false
          error.value = ''
        } else {
          adoptStoredRow()
          unverified.value = false
          draftUnavailable.value = false
          error.value = pendingWrite.value
            ? 'The schedule changed elsewhere. The current schedule below is the latest; your change is still here. Continue again to save it.'
            : 'The schedule changed elsewhere. The current schedule below is the latest; your change matches it, so nothing will be written.'
        }
      } else {
        unverified.value = true
        error.value = 'The schedule changed elsewhere. Could not verify the latest schedule; your change is still here. Reload it before saving.'
      }
    } else {
      error.value = cause instanceof Error ? cause.message : 'Could not save care timing.'
    }
    return false
  } finally { saving.value = false }
}
onMounted(() => { void load() })
defineExpose({ refresh: load, save })
</script>

<template>
  <OnboardingStack as="section" gap="xl" class="care-stage" aria-labelledby="care-title">
    <OnboardingStack>
      <h2 id="care-title">{{ t('When should Workspace care run?') }}</h2>
      <p class="hint">{{ t('Workspace care is a daily tidy-up for this workspace: it re-reads recent notes and finished tasks and updates memory. It runs only while Ciaobot is running on this computer, and a missed time is caught up when Ciaobot starts again.') }}</p>
      <p v-if="loading" role="status" class="hint">{{ t('Reading the care schedule…') }}</p>
      <p v-else-if="!routine && draftUnavailable" class="error" role="alert">
        {{ t('This workspace no longer has a care schedule.') }}
        <template v-if="proposalTiming">{{ t('Your unsaved time ({time}) was not saved.').replace('{time}', () => proposalTiming) }}</template>
        <template v-else>{{ t('Your unsaved change was not saved.') }}</template>
      </p>
      <p v-else-if="!routine && !error" role="status" class="hint">{{ t('No Workspace care routine is installed for this workspace, so there is no schedule to change. Nothing was created.') }}</p>
      <p v-if="error" class="error" role="alert">{{ t(error) }}</p>
    </OnboardingStack>
    <template v-if="routine">
      <section class="current" aria-labelledby="care-current">
        <h3 id="care-current">{{ t('Current schedule') }}</h3>
        <p>{{ (routine.enabled ? t('Daily at {time} (on)') : t('Paused. It is set for {time}; nothing runs until you turn it on in Automations.')).replace('{time}', () => currentTiming) }}</p>
        <div v-if="unverified" class="unverified-block">
          <p class="unverified" role="status">{{ t('Unverified: the latest schedule could not be read. Reload it before saving.') }}</p>
          <OnboardingButton class="reload-schedule" :disabled="saving" @click="reloadStored">{{ t('Reload schedule') }}</OnboardingButton>
        </div>
      </section>
      <OnboardingChoiceGroup :label="t('When is this computer usually on?')" name="availability" layout="segmented" :model-value="availability" @update:model-value="chooseAvailability">
        <OnboardingChoice v-for="answer in ['always on', 'daytime', 'varies']" :key="answer" :value="answer" class="availability">{{ t(answer) }}</OnboardingChoice>
        <template #after><p class="hint">{{ t('Optional. Suggested times use your browser timezone, {zone}; nothing is saved until you continue.').replace('{zone}', () => browserTimezone) }}</p></template>
      </OnboardingChoiceGroup>
      <div class="fields">
        <OnboardingField id="care-time" :label="t('Time')" :help="t('In the timezone below.')">
          <template #default="{ describedby }">
            <input id="care-time" v-model="time" type="time" required :aria-invalid="!!error" :aria-describedby="describedby" @input="touchedTime = true; error = ''">
          </template>
        </OnboardingField>
        <OnboardingField id="care-timezone" :label="t('Timezone')" :help="t('For example Europe/Zurich.')">
          <template #default="{ describedby }">
            <input id="care-timezone" v-model="timezone" name="timezone" autocomplete="off" required :aria-describedby="describedby" @input="touchedZone = true; error = ''">
          </template>
        </OnboardingField>
      </div>
      <p class="hint" role="status">
        <template v-if="pendingWrite">{{ t('Proposed schedule: daily at {time}').replace('{time}', () => proposalTiming) }}{{ proposalUsesBrowserTimezone ? ` ${t('(your browser timezone)')}` : '' }}. {{ t('Not saved yet; Continue saves this change.') }}</template>
        <template v-else>{{ t('No change to the schedule on record. Continue keeps it as it is.') }}</template>
      </p>
    </template>
  </OnboardingStack>
</template>

<style scoped>
.hint { color: var(--fg2); line-height: 1.5; }
.current { display: grid; gap: var(--space-2, 8px); }
.current h3 { margin: 0; font: 600 15px/1.3 var(--font); }
.current p { margin: 0; }
.unverified-block { display: grid; justify-items: start; gap: var(--space-2, 8px); }
.unverified { color: var(--warning); line-height: 1.5; }
.fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 200px), 1fr)); gap: var(--space-4, 16px); }
.availability { text-transform: capitalize; }
.error { margin: 0; color: var(--error-text); }
</style>
