<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useTaskStore } from '../../stores/tasks'
import type { OnboardingStageProps, StageState } from '../../lib/onboarding'
import OnboardingStack from './OnboardingStack.vue'
import OnboardingField from './OnboardingField.vue'
import OnboardingChoiceGroup from './OnboardingChoiceGroup.vue'
import OnboardingChoice from './OnboardingChoice.vue'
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
// A slot the person typed is not replaced by a later availability answer.
const touchedTime = ref(false)
// What the engine currently has, as read from its row. Never a built-in guess:
// a row without a stored time or zone stays unknown until someone sets it.
const saved = ref<{ time: string; zone: string } | null>(null)
const pendingWrite = computed(() =>
  !!routine.value && !!saved.value && (time.value !== saved.value.time || timezone.value !== saved.value.zone),
)
const currentTiming = computed(() => [saved.value?.time, saved.value?.zone].filter(Boolean).join(' ') || 'an unknown time')
const proposalTiming = computed(() => [time.value, timezone.value].filter(Boolean).join(' '))
const loading = computed(() => !loaded.value && !routine.value && !error.value)
// Continue is never a dead end: the proposal on screen is committed by `save`
// only when the person changed it, so only a pending save blocks it. A failed
// save shows its error inline and Continue retries it.
const state = computed<StageState>(() => ({
  dirty: pendingWrite.value,
  pending: saving.value,
  canContinue: !saving.value,
  error: error.value || null,
}))
watch([state, () => props.busy], () => emit('state', state.value), { immediate: true, deep: true })

async function load() {
  error.value = ''
  loaded.value = false
  try {
    await store.fetchSchedules()
    routine.value = store.schedules.find(row => row.scope === 'system' && row.schedule_id === `system-memory-curation@${props.context.workspace}`) || null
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
  } catch (cause) { error.value = cause instanceof Error ? cause.message : 'Could not load care timing.' }
  finally { loaded.value = true }
}
// Availability guides the proposal only; picking it writes nothing by itself.
function suggestedTime(): string {
  if (availability.value === 'daytime') return '13:00'
  if (availability.value === 'varies') return '09:00'
  return '07:00'
}
function chooseAvailability(value: string): void {
  // Re-clicking the current answer is not an edit.
  if (value === availability.value) return
  availability.value = value
  error.value = ''
  if (!touchedTime.value) time.value = suggestedTime()
  // A time needs a zone; propose the browser's only when the row has none.
  if (!timezone.value) timezone.value = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
}
// Called by the shell on Continue. Only an explicitly changed schedule writes.
async function save(): Promise<boolean> {
  if (saving.value) return false
  if (!routine.value || !pendingWrite.value) return true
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
    await store.updateSchedule(routine.value.schedule_id, { time: submitted.time, timezone: submitted.zone })
    saved.value = submitted
    touchedTime.value = false
    return true
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : 'Could not save care timing.'
    return false
  } finally { saving.value = false }
}
onMounted(() => { void load() })
defineExpose({ refresh: load, save })
</script>

<template>
  <OnboardingStack as="section" gap="xl" class="care-stage" aria-labelledby="care-title">
    <OnboardingStack>
      <h2 id="care-title">When should Workspace care run?</h2>
      <p class="hint">Workspace care is a daily tidy-up for this workspace: it re-reads recent notes and finished tasks and updates memory. It runs only while Ciaobot is running on this computer, and a missed time is caught up when Ciaobot starts again.</p>
      <p v-if="loading" role="status" class="hint">Reading the care schedule…</p>
      <p v-else-if="!routine && !error" role="status" class="hint">No Workspace care routine is installed for this workspace, so there is no schedule to change. Nothing was created.</p>
      <p v-if="error" class="error" role="alert">{{ error }}</p>
    </OnboardingStack>
    <template v-if="routine">
      <section class="current" aria-labelledby="care-current">
        <h3 id="care-current">Current schedule</h3>
        <p>{{ routine.enabled ? 'Daily at' : 'Paused. It is set for' }} {{ currentTiming }}<template v-if="routine.enabled"> (on)</template><template v-else>; nothing runs until you turn it on in Automations.</template></p>
      </section>
      <OnboardingChoiceGroup label="When is this computer usually on?" name="availability" layout="segmented" :model-value="availability" @update:model-value="chooseAvailability">
        <OnboardingChoice v-for="answer in ['always on', 'daytime', 'varies']" :key="answer" :value="answer" class="availability">{{ answer }}</OnboardingChoice>
        <template #after><p class="hint">Optional. This only fills in a suggested time; nothing is saved until you continue.</p></template>
      </OnboardingChoiceGroup>
      <div class="fields">
        <OnboardingField id="care-time" label="Time" help="In the timezone below.">
          <template #default="{ describedby }">
            <input id="care-time" v-model="time" type="time" required :aria-invalid="!!error" :aria-describedby="describedby" @input="touchedTime = true; error = ''">
          </template>
        </OnboardingField>
        <OnboardingField id="care-timezone" label="Timezone" help="An IANA name such as Europe/Zurich.">
          <template #default="{ describedby }">
            <input id="care-timezone" v-model="timezone" name="timezone" autocomplete="off" required :aria-describedby="describedby" @input="error = ''">
          </template>
        </OnboardingField>
      </div>
      <p class="hint" role="status">
        <template v-if="pendingWrite">Proposed schedule: daily at {{ proposalTiming }}. Not saved yet; Continue saves this change.</template>
        <template v-else>No change to the schedule on record. Continue keeps it as it is.</template>
      </p>
    </template>
  </OnboardingStack>
</template>

<style scoped>
.hint { color: var(--fg2); line-height: 1.5; }
.current { display: grid; gap: var(--space-2, 8px); }
.current h3 { margin: 0; font: 600 15px/1.3 var(--font); }
.current p { margin: 0; }
.fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 200px), 1fr)); gap: var(--space-4, 16px); }
.availability { text-transform: capitalize; }
.error { margin: 0; color: var(--error-text); }
</style>
