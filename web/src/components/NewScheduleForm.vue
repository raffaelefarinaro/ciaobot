<template>
  <form class="page-grid schedule-grid" :aria-label="t('New automation')" @submit.prevent="submit">
  <div class="new-form page-main">
    <p v-if="draft" role="status">{{ t('Draft · no runs scheduled') }}</p>
    <section class="nsf-sec" aria-labelledby="nsf-prompt-h">
      <h2 id="nsf-prompt-h" class="nsf-h">{{ t('Prompt') }}</h2>
      <p id="nsf-prompt-hint" class="nsf-hint">{{ t('What Ciao does each time this runs.') }}</p>
      <DictationField @recording="recording.prompt = $event">
        <textarea
          id="nsf-prompt"
          v-model="prompt"
          class="nsf-prompt"
          aria-labelledby="nsf-prompt-h"
          aria-describedby="nsf-prompt-hint"
          :placeholder="t('Review the latest project activity and write a concise briefing.')"
          rows="6"
          required
        ></textarea>
      </DictationField>
      <div class="nsf-command-field">
        <template v-if="chatCommand">
          <p class="nsf-command-label" id="nsf-command-label">{{ t('Proposed command') }}</p>
          <pre class="nsf-command-preview" aria-labelledby="nsf-command-label"><code>{{ command }}</code></pre>
        </template>
        <ScheduleCommandField v-else id="nsf-command" v-model="command" />
        <label v-if="needsCommandApproval" class="nsf-command-approve">
          <input v-model="approveCommand" type="checkbox" />
          {{ t('Approve this command to run on the host at the scheduled times.') }}
        </label>
      </div>
      <details class="nsf-details" :open="!!(seed?.title || seed?.description)">
        <summary>{{ t('Title and description (optional)') }}</summary>
        <label for="nsf-title">{{ t('Title (optional)') }}</label>
        <DictationField @recording="recording.title = $event">
          <input id="nsf-title" v-model="title" maxlength="256" :placeholder="t('e.g. Weekly customer intel sweep')" />
        </DictationField>
        <label for="nsf-description">{{ t('Description (optional)') }}</label>
        <DictationField @recording="recording.description = $event">
          <textarea id="nsf-description" v-model="description" maxlength="2000" rows="2"></textarea>
        </DictationField>
      </details>
    </section>

    <section class="nsf-sec" aria-labelledby="nsf-when-h">
      <h2 id="nsf-when-h" class="nsf-h">{{ t('When') }}</h2>
      <div class="nsf-rows">
        <div class="nsf-row">
          <label class="nsf-k" for="nsf-frequency">{{ t('Repeats') }}</label>
          <div class="nsf-v">
            <select id="nsf-frequency" v-model="frequency">
              <option v-if="draft" value="" disabled>{{ t('Select a frequency…') }}</option>
              <option value="once">{{ t('Once, then delete it') }}</option>
              <option value="daily">{{ t('Daily') }}</option>
              <option value="weekly">{{ t('Weekly') }}</option>
              <option value="monthly">{{ t('Monthly') }}</option>
              <option value="interval">{{ t('Every N minutes') }}</option>
              <option value="manual">{{ t('Only when I click Run') }}</option>
            </select>
          </div>
        </div>
        <div v-if="isInterval" class="nsf-row nsf-row--top">
          <label class="nsf-k" for="nsf-interval">{{ t('Every') }}</label>
          <div class="nsf-v">
            <span class="nsf-inline">
              <input id="nsf-interval" v-model.number="intervalMinutes" class="nsf-num" type="number" min="1" required />
              <span class="nsf-unit">{{ t('minutes') }}</span>
            </span>
            <p class="nsf-note">
              {{ t('Counted from the last run, not a time of day. Deliver to a chat to keep one conversation going, or to a project for a fresh chat each time. A run that comes due while the chat is busy is skipped and retried shortly after, never queued.') }}
            </p>
          </div>
        </div>
        <div v-if="frequency === 'once'" class="nsf-row">
          <label class="nsf-k" for="nsf-date">{{ t('Date') }}</label>
          <div class="nsf-v">
            <input id="nsf-date" v-model="runAtDate" type="date" :min="todayDate" required />
          </div>
        </div>
        <div v-if="frequency === 'weekly'" class="nsf-row nsf-row--top">
          <span id="nsf-days-k" class="nsf-k">{{ t('Days') }}</span>
          <div class="nsf-v">
            <div class="nsf-days" role="group" aria-labelledby="nsf-days-k">
              <button
                v-for="d in days"
                :key="d"
                type="button"
                class="nsf-day"
                :aria-pressed="selectedDays.includes(d)"
                :aria-label="t(dayNames[d])"
                @click="toggleDay(d)"
              >{{ t(dayShort[d]) }}</button>
            </div>
            <p v-if="!selectedDays.length" class="nsf-note">{{ draft ? t('Choose at least one day.') : t('No days picked, so it runs every day.') }}</p>
          </div>
        </div>
        <div v-if="frequency === 'monthly'" class="nsf-row">
          <label class="nsf-k" for="nsf-dom">{{ t('Day of month') }}</label>
          <div class="nsf-v">
            <input id="nsf-dom" v-model.number="dayOfMonth" class="nsf-num" type="number" min="1" max="31" placeholder="1–31" />
          </div>
        </div>
        <div v-if="needsTimeOfDay" class="nsf-row">
          <label class="nsf-k" for="nsf-time">{{ t('At') }}</label>
          <div class="nsf-v nsf-inline">
            <input id="nsf-time" v-model="time" class="nsf-time" type="time" required />
            <select v-model="timezone" :aria-label="t('Timezone')">
              <option v-if="draft" value="" disabled>{{ t('Select a timezone…') }}</option>
              <option v-if="timezone && !knownTimezones.includes(timezone)" :value="timezone">{{ timezone }}</option>
              <option value="Europe/Zurich">Europe/Zurich</option>
              <option value="Europe/Rome">Europe/Rome</option>
              <option value="UTC">UTC</option>
              <option value="America/New_York">{{ t('US East') }}</option>
              <option value="America/Los_Angeles">{{ t('US West') }}</option>
              <option value="Asia/Tokyo">{{ t('Tokyo') }}</option>
            </select>
          </div>
        </div>
      </div>
    </section>

    <section class="nsf-sec" aria-labelledby="nsf-where-h">
      <h2 id="nsf-where-h" class="nsf-h">{{ t('Where it runs') }}</h2>
      <div class="nsf-rows">
        <div class="nsf-row">
          <label class="nsf-k" for="nsf-workspace">{{ t('Workspace') }}</label>
          <div class="nsf-v"><select v-if="draft" id="nsf-workspace" v-model="destinationWorkspace" :disabled="chatCommand">
            <option v-for="workspace in projectStore.workspaceOptions" :key="workspace.name" :value="workspace.name">{{ workspace.name }}</option>
          </select><span v-else>{{ workspaceLabel }}</span></div>
        </div>
        <div class="nsf-row">
          <label class="nsf-k" for="nsf-target">{{ t('Deliver to') }}</label>
          <div class="nsf-v">
            <select id="nsf-target" v-model="contextKey" :disabled="chatCommand || !!artifactId">
              <option value="" disabled>{{ t('Select a target…') }}</option>
              <optgroup v-for="group in contextGroups" :key="group.label" :label="group.label">
                <option v-for="ctx in group.items" :key="ctx.key" :value="ctx.key">
                  {{ ctx.label || ctx.key }}
                </option>
              </optgroup>
            </select>
            <p v-if="loadingArtifacts" class="nsf-note" role="status">{{ t('Loading artifacts…') }}</p>
            <p v-else-if="artifactError" class="nsf-note" role="alert">
              {{ t('Could not load artifacts.') }} <button type="button" class="btn-small" @click="retryArtifacts">{{ t('Retry') }}</button>
            </p>
            <p v-else-if="selectedArtifact && !targetLabel" class="nsf-note" role="alert">{{ t('Artifacts') }}: {{ t('Unavailable') }}</p>
          </div>
        </div>
        <div class="nsf-row nsf-row--top">
          <span class="nsf-k">{{ t('Model') }}</span>
          <div v-if="!inheritsChatModel" class="nsf-v">
            <select v-if="draft" v-model="modelChoice" :aria-label="t('Model choice')">
              <option value="" disabled>{{ t('Select a model choice…') }}</option>
              <option value="default">{{ t('Use workspace default') }}</option>
              <option value="custom">{{ t('Choose a model') }}</option>
            </select>
            <div ref="modelRegion" class="nsf-model">
            <ModelSelector
              v-if="!draft || modelChoice === 'custom'"
              :key="draft ? destinationWorkspace : store.modelTransition"
              :model-value="model"
              :sections="scheduleModelSections"
              :placeholder="draft ? t('Choose a model') : inheritedModelLabel"
              :empty-placeholder="inheritedModelLabel"
              v-on="{ select: modelSelectionHandler(store.modelTransition, destinationWorkspace) }"
            />
            </div>
            <p v-if="draft && localModelError" role="alert">{{ t('Automation models unavailable:') }} {{ localModelError }} <button type="button" @click="loadLocalModels">{{ t('Retry') }}</button></p>
            <p v-else-if="draft && localModelLoading" role="status">{{ t('Loading automation models…') }}</p>
            <p v-else-if="draft" class="nsf-note">{{ t('Choose the workspace default or a model.') }}</p>
            <p v-else-if="projectStore.workspaceRegistryStatus === 'error'" role="alert">{{ t('Workspace list unavailable.') }}
              <button type="button" class="btn-small" :aria-label="t('Retry workspace list for automation models')" @click="projectStore.fetchWorkspaces()">{{ t('Retry') }}</button>
            </p>
            <p v-else-if="!store.modelWorkspaceEligible" role="status" :aria-label="t('Automation models')" aria-live="polite">{{ t('Automation models unavailable until this workspace is registered.') }}</p>
            <p v-else-if="store.modelError" role="alert" :aria-label="t('Automation models')">{{ t('Automation models unavailable:') }} {{ store.modelError }}
              <template v-if="store.modelStale"> {{ t('Previously loaded models may be out of date.') }}</template>
              <button type="button" class="btn-small" :aria-label="t('Retry automation models')" @click="store.fetchModels()">{{ t('Retry') }}</button>
            </p>
            <p v-else role="status" :aria-label="t('Automation models')" aria-live="polite">{{ store.modelLoading ? (store.modelStale ? t('Loading automation models; previous models may be out of date.') : t('Loading automation models…')) : store.modelEmpty ? t('No models listed; availability is unknown.') : store.models ? t('Automation models loaded. Availability may be incomplete.') : t('Automation models not loaded.') }}</p>
            <p class="nsf-note">{{ t('Uses {workspace}\'s default unless you pick another.').replace('{workspace}', () => workspaceLabel) }}</p>
          </div>
          <div v-else class="nsf-v">
            {{ t('From the chat') }}
            <p class="nsf-note">
              {{ t('Every run uses the target chat\'s own model and mode. Change the chat\'s model to change this automation\'s.') }}
            </p>
          </div>
        </div>
      </div>
    </section>

    <section class="nsf-sec" aria-labelledby="nsf-results-h">
      <h2 id="nsf-results-h" class="nsf-h">{{ t('Results') }}</h2>
      <div class="nsf-rows">
        <div class="nsf-row nsf-row--top">
          <span id="nsf-archive-k" class="nsf-k">{{ t('Afterwards') }}</span>
          <div v-if="supportsAutoArchive" class="nsf-v">
            <div class="nsf-seg" role="radiogroup" aria-labelledby="nsf-archive-k">
              <label :class="{ on: archivePolicy === 'manual' }">
                <input v-model="archivePolicy" type="radio" name="nsf-archive" value="manual" />
                {{ t('Keep the chat') }}
              </label>
              <label :class="{ on: archivePolicy === 'auto' }">
                <input v-model="archivePolicy" type="radio" name="nsf-archive" value="auto" />
                {{ t('Archive if nothing to judge') }}
              </label>
            </div>
            <p class="nsf-note">
              {{ t('Archive runs a short check first. Chats with proposals, decisions or warnings stay visible.') }}
            </p>
          </div>
          <div v-else class="nsf-v">
            {{ t('Kept in the chat') }}
            <p class="nsf-note">{{ t('Runs land in one existing chat, so the conversation is kept and never auto-archived.') }}</p>
          </div>
        </div>
      </div>
    </section>

  </div>

  <aside class="page-rail" :aria-label="t('Preview')">
    <section class="rail-section">
      <h2 class="rail-title">{{ t('Preview') }}</h2>
      <dl class="rail-kvs" aria-live="polite" aria-atomic="true">
        <div v-for="row in previewRows" :key="row.label" class="rail-kv">
          <dt>{{ row.label }}</dt><dd>{{ row.value }}</dd>
        </div>
      </dl>
      <p class="rail-note">{{ previewNote }}</p>
    </section>
    <slot name="rail" />
  </aside>
  <div class="nsf-foot">
    <p v-if="submitError" role="alert">{{ submitError }}</p>
    <p v-if="dictating" class="nsf-hint" role="status">{{ t('Stop dictation to create the automation.') }}</p>
    <button type="button" class="nsf-cancel" :disabled="submitting" @click="cancel">{{ t('Cancel') }}</button>
    <button type="submit" class="btn-primary" :disabled="!canSubmit">{{ t('Create automation') }}</button>
  </div>
  </form>
</template>

<script setup lang="ts">
import { formatLocale, t } from '../i18n'
import DictationField from './DictationField.vue'
import ScheduleCommandField from './ScheduleCommandField.vue'
import { ref, computed, onMounted, watch, nextTick, onScopeDispose } from 'vue'
import { useTaskStore } from '../stores/tasks'
import { useProjectStore } from '../stores/projects'
import type { RuntimeProvider, ScheduleArchivePolicy, Schedule, ModelsResponse } from '../lib/types'
import { api } from '../lib/api'
import { askConfirm } from '../lib/confirm'
import ModelSelector from '../components/ModelSelector.vue'
import { providerForModelSection, sectionsFromModelsResponse } from '../lib/modelSections'
import { contextBindsFixedChat } from '../lib/scheduleBinding'
import { useScheduleArtifacts } from '../composables/useScheduleArtifacts'
import { effectiveWorkspaceDefaultModel } from '../lib/workspaceOverrides'
type CreateInput = Parameters<ReturnType<typeof useTaskStore>['createSchedule']>[0]
type DraftFields = {
  title?: string; description?: string; prompt?: string; frequency?: string; daily_time?: string
  timezone?: string; days_of_week?: string[]; day_of_month?: number; run_at_date?: string
  interval_minutes?: number; project_id?: string; provider?: RuntimeProvider; model?: string
  archive_policy?: ScheduleArchivePolicy
  command?: string; chat_id?: string
}
type DraftSeed = { draftId: string; workspace: string; fields: DraftFields }
type DraftReceipt = { schedule: Schedule; href: string }
const props = defineProps<{
  artifactId?: string
  initialProjectId?: string
  draft?: DraftSeed
  commitDraft?: (draftId: string, input: CreateInput & { workspace: string; approveCommand?: boolean }) => Promise<DraftReceipt>
}>()
const emit = defineEmits<{ created: [receipt?: DraftReceipt]; cancel: [] }>()
const store = useTaskStore()
const projectStore = useProjectStore()

const seed = props.draft?.fields
const title = ref(seed?.title ?? '')
const description = ref(seed?.description ?? '')
const time = ref(seed?.daily_time ?? '')
const prompt = ref(seed?.prompt ?? '')
const command = ref(seed?.command ?? '')
// A proposal bound to its source chat is approved exactly as written. Any other
// command is the person's to edit, but one an agent proposed still needs a yes.
const chatCommand = !!seed?.command && !!seed.chat_id
const needsCommandApproval = computed(() => !!seed?.command && !!command.value.trim())
const approveCommand = ref(false)
watch(command, () => { approveCommand.value = false })
const timezone = ref(seed?.timezone ?? (props.draft ? '' : 'Europe/Zurich'))
const knownTimezones = ['Europe/Zurich', 'Europe/Rome', 'UTC', 'America/New_York', 'America/Los_Angeles', 'Asia/Tokyo']
const initialProject = props.draft ? seed?.project_id : props.initialProjectId
const contextKey = ref(props.artifactId ? `artifact:${props.artifactId}` : seed?.chat_id ? `web:${seed.chat_id}` : initialProject ? `proj:${initialProject}` : '')
const selectedArtifact = computed(() => contextKey.value.startsWith('artifact:') ? contextKey.value.slice(9) : '')
const { group: artifactGroup, loading: loadingArtifacts, failed: artifactError, retry: retryArtifacts } =
  useScheduleArtifacts(() => props.draft ? '' : projectStore.activeWorkspace)
const refreshPrompt = 'Refresh this artifact from its original sources. Verify the latest data, preserve the layout and interactions, and summarize what changed. If a source is unavailable, keep the last verified data and flag it.'
watch(selectedArtifact, id => {
  if (id && !prompt.value.trim()) prompt.value = refreshPrompt
  else if (!id && prompt.value === refreshPrompt) prompt.value = ''
}, { immediate: true })
const frequency = ref(seed?.frequency ?? (props.draft ? '' : 'weekly'))
const intervalMinutes = ref<number | undefined>(seed?.interval_minutes ?? (props.draft ? undefined : 10))
const days = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']
const dayShort: Record<string, string> = { mon: 'Mon', tue: 'Tue', wed: 'Wed', thu: 'Thu', fri: 'Fri', sat: 'Sat', sun: 'Sun' }
const dayNames: Record<string, string> = {
  mon: 'Monday', tue: 'Tuesday', wed: 'Wednesday', thu: 'Thursday', fri: 'Friday', sat: 'Saturday', sun: 'Sunday',
}
const selectedDays = ref<string[]>([...(seed?.days_of_week ?? [])])
function toggleDay(d: string) {
  selectedDays.value = selectedDays.value.includes(d)
    ? selectedDays.value.filter(x => x !== d)
    : days.filter(x => x === d || selectedDays.value.includes(x))
}
const dayOfMonth = ref<number | null>(seed?.day_of_month ?? null)
const runAtDate = ref(seed?.run_at_date ?? '')
const model = ref(seed?.model ?? '')
const modelChoice = ref(seed?.model ? 'custom' : '')
const archivePolicy = ref<ScheduleArchivePolicy>(seed?.archive_policy ?? 'manual')
const destinationWorkspace = ref(props.draft?.workspace ?? projectStore.activeWorkspace)
const submitting = ref(false)
const submitError = ref('')
const localModels = ref<ModelsResponse | null>(null)
const localModelLoading = ref(false)
const localModelError = ref('')
let localGeneration = 0
async function loadLocalModels() {
  const generation = ++localGeneration
  localModelLoading.value = true
  localModelError.value = ''
  try {
    const response = await api.get<ModelsResponse>(`/api/models?${new URLSearchParams({ workspace: destinationWorkspace.value })}`)
    if (generation === localGeneration) localModels.value = response
  } catch {
    if (generation === localGeneration) localModelError.value = t('Could not load models.')
  } finally {
    if (generation === localGeneration) localModelLoading.value = false
  }
}
onScopeDispose(() => { localGeneration++ })
watch(destinationWorkspace, () => {
  if (!props.draft) return
  contextKey.value = ''
  model.value = ''
  modelChoice.value = ''
  selectedProvider.value = undefined
  localModels.value = null
  void loadLocalModels()
})

const todayDate = computed(() => new Date().toISOString().split('T')[0])

const isInterval = computed(() => frequency.value === 'interval')
// Interval cadence is relative and manual never auto-fires, so neither takes a
// time of day.
const needsTimeOfDay = computed(
  () => !!frequency.value && frequency.value !== 'manual' && !isInterval.value,
)
// One binding, two consequences — see lib/scheduleBinding. The backend ignores
// a model set here (the chat's own wins), and the dispatcher refuses to
// auto-archive the chat the runs land in, so neither control is offered.
const inheritsChatModel = computed(
  () => contextBindsFixedChat(frequency.value, contextKey.value),
)
const supportsAutoArchive = computed(() => !inheritsChatModel.value)
watch(supportsAutoArchive, (supported) => {
  if (!supported) archivePolicy.value = 'manual'
})
watch(inheritsChatModel, (inherited) => {
  if (!props.draft && !inherited && store.modelWorkspaceEligible && !store.models
    && !store.modelLoading && !store.modelResult) void store.fetchModels()
}, { flush: 'sync' })

const recording = ref({ title: false, description: false, prompt: false })
const dictating = computed(() => Object.values(recording.value).some(Boolean))
const canSubmit = computed(() => {
  if (dictating.value) return false
  if (submitting.value || !prompt.value.trim() || !contextKey.value || !frequency.value) return false
  if (props.draft && !props.commitDraft) return false
  if (selectedArtifact.value && !targetLabel.value) return false
  if (needsCommandApproval.value && !approveCommand.value) return false
  if (props.draft && !contextGroups.value.some(g => g.items.some(item => item.key === contextKey.value))) return false
  if (props.draft && !inheritsChatModel.value && (!modelChoice.value || (modelChoice.value === 'custom' && !model.value))) return false
  if (needsTimeOfDay.value && (!time.value || !timezone.value)) return false
  if (props.draft && frequency.value === 'weekly' && !selectedDays.value.length) return false
  if (props.draft && frequency.value === 'monthly' && (!dayOfMonth.value || dayOfMonth.value > 31 || dayOfMonth.value < 1)) return false
  if (isInterval.value && (!intervalMinutes.value || intervalMinutes.value < 1)) return false
  if (frequency.value === 'once' && !runAtDate.value) return false
  return true
})

onMounted(() => {
  if (props.draft) void loadLocalModels()
  else if (!store.models) store.fetchModels()
})

const scheduleModelSections = computed(() => sectionsFromModelsResponse(props.draft ? localModels.value : store.models))

const activeWorkspaceConfig = computed(() =>
  projectStore.workspaceOptions.find(w => w.name === (props.draft ? destinationWorkspace.value : projectStore.activeWorkspace)),
)
const workspaceLabel = computed(() => {
  const name = props.draft ? destinationWorkspace.value : projectStore.activeWorkspace
  return name ? name.charAt(0).toUpperCase() + name.slice(1) : t('Workspace')
})
const inheritedModelLabel = computed(() => {
  const workspace = activeWorkspaceConfig.value
  const provider = projectStore.workspaceProviderOptions.find(
    option => option.value === workspace?.default_provider,
  )?.label || workspace?.default_provider || t('provider')
  const model = effectiveWorkspaceDefaultModel(workspace, props.draft ? localModels.value : store.models)
  return model
    ? t('Inherit {provider} / {model}').replace(/\{(provider|model)\}/g, (_, key) => key === 'model' ? model : provider)
    : t('Inherit {provider} default').replace('{provider}', () => provider)
})

const selectedProvider = ref<RuntimeProvider | undefined>(seed?.provider)
const modelRegion = ref<HTMLElement | null>(null)

watch(() => projectStore.activeWorkspace, () => {
  if (props.draft) return
  model.value = ''
  selectedProvider.value = undefined
}, { flush: 'sync' })

watch(() => store.modelTransition, transition => {
  if (props.draft) return
  const region = modelRegion.value
  const focused = document.activeElement as HTMLElement | null
  const restore = !!focused && !!region?.querySelector('.model-selector__popover')?.contains(focused)
  void nextTick(() => {
    if (restore && transition === store.modelTransition && region?.isConnected
      && (document.activeElement === document.body || document.activeElement === focused)) {
      region.querySelector<HTMLButtonElement>('.model-selector__trigger')?.focus()
    }
  })
  if (!inheritsChatModel.value && store.modelWorkspaceEligible && !store.modelLoading && !store.models) void store.fetchModels()
}, { flush: 'sync' })

function modelSelectionHandler(transition: number, workspace: string) {
  return (value: string | string[], sectionKey: string) => {
    if ((props.draft && workspace === destinationWorkspace.value)
      || (!props.draft && transition === store.modelTransition && store.modelWorkspaceEligible)) selectScheduleModel(value, sectionKey)
  }
}

function selectScheduleModel(value: string | string[], sectionKey: string) {
  model.value = Array.isArray(value) ? value[0] || '' : value
  selectedProvider.value = providerForModelSection(sectionKey)
}

const contextGroups = computed(() => {
  const groups: { label: string; items: { key: string; label: string }[] }[] = []
  // Projects (new chat per run)
  const projects = projectStore.projects.filter(
    p => p.workspace === (props.draft ? destinationWorkspace.value : projectStore.activeWorkspace),
  )
  const projItems = projects.map(p => ({
    key: `proj:${p.project_id}`,
    label: p.name,
  }))
  if (projItems.length) groups.push({ label: t('Projects (new chat per run)'), items: projItems })
  if (artifactGroup.value.items.length) groups.push(artifactGroup.value)
  // Fixed web chats
  const webItems: { key: string; label: string }[] = []
  for (const p of projects) {
    for (const c of projectStore.projectChats(p.project_id)) {
      webItems.push({ key: `web:${c.chat_id}`, label: `${p.name} / ${c.title}` })
    }
  }
  if (webItems.length) groups.push({ label: t('Fixed Web Chat'), items: webItems })
  return groups
})

watch(
  [
    () => projectStore.activeWorkspace,
    () => projectStore.projects.length,
    () => projectStore.chats.length,
  ],
  () => {
    if (props.draft || selectedArtifact.value) return
    const projects = projectStore.projects.filter(
      p => p.workspace === projectStore.activeWorkspace,
    )
    const currentProjectId = contextKey.value.startsWith('proj:')
      ? contextKey.value.slice(5)
      : contextKey.value.startsWith('web:')
        ? projectStore.chats.find(c => c.chat_id === contextKey.value.slice(4))?.project_id
        : ''
    if (currentProjectId && projects.some(p => p.project_id === currentProjectId)) return
    const general = projects.find(p => p.is_auto && p.name === 'General') || projects[0]
    contextKey.value = general ? `proj:${general.project_id}` : ''
    model.value = ''
    selectedProvider.value = undefined
  },
  { immediate: true },
)

// ── Preview ─────────────────────────────────────────────────────────────
// The next two runs, computed from the choices, in the chosen timezone's wall
// clock. It mirrors the dispatcher's rules (weekly with no days runs daily; a
// monthly day past the month's end is skipped) closely enough to confirm the
// schedule reads the way the user meant; the server stays the authority.
const nowTick = ref(Date.now())
onMounted(() => { nowTick.value = Date.now() })
function wallNow(tz: string): { date: string; hm: string } {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(new Date(nowTick.value))
    const get = (t: string) => parts.find(p => p.type === t)?.value || ''
    return { date: `${get('year')}-${get('month')}-${get('day')}`, hm: `${get('hour')}:${get('minute')}` }
  } catch {
    const d = new Date(nowTick.value)
    return { date: d.toISOString().slice(0, 10), hm: d.toISOString().slice(11, 16) }
  }
}
const WEEKDAY_KEYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']
function nextRuns(count: number): Date[] {
  if (!needsTimeOfDay.value || !time.value) return []
  const now = wallNow(timezone.value)
  const [y, m, d] = now.date.split('-').map(Number)
  const out: Date[] = []
  if (frequency.value === 'once') {
    if (!runAtDate.value) return []
    const [ry, rm, rd] = runAtDate.value.split('-').map(Number)
    return [new Date(Date.UTC(ry, rm - 1, rd))]
  }
  for (let i = 0; i < 400 && out.length < count; i += 1) {
    const day = new Date(Date.UTC(y, m - 1, d + i))
    if (i === 0 && time.value <= now.hm) continue
    const weekday = WEEKDAY_KEYS[day.getUTCDay()]
    if (frequency.value === 'weekly' && selectedDays.value.length && !selectedDays.value.includes(weekday)) continue
    if (frequency.value === 'monthly' && day.getUTCDate() !== (dayOfMonth.value || 1)) continue
    out.push(day)
  }
  return out
}
function runLabel(day: Date): string {
  const wd = t(dayShort[WEEKDAY_KEYS[day.getUTCDay()]])
  const [y, m, d] = wallNow(timezone.value).date.split('-').map(Number)
  const within = (day.getTime() - Date.UTC(y, m - 1, d)) / 86400000
  const date = within >= 0 && within < 7
    ? wd
    : `${wd} ${day.getUTCDate()} ${day.toLocaleString(formatLocale.value, { month: 'short', timeZone: 'UTC' })}`
  return `${date} ${time.value}`
}
const targetLabel = computed(() => {
  for (const group of contextGroups.value) {
    const hit = group.items.find(item => item.key === contextKey.value)
    if (hit) return { label: hit.label, fixedChat: hit.key.startsWith('web:') }
  }
  return null
})
const previewRows = computed(() => {
  if (!frequency.value) return [{ label: t('Runs'), value: t('Pick a frequency') }]
  if (props.draft && frequency.value === 'weekly' && !selectedDays.value.length) return [{ label: t('Runs'), value: t('Pick days') }]
  if (props.draft && frequency.value === 'monthly' && !dayOfMonth.value) return [{ label: t('Runs'), value: t('Pick a day of month') }]
  if (props.draft && needsTimeOfDay.value && !timezone.value) return [{ label: t('Runs'), value: t('Pick a timezone') }]
  if (frequency.value === 'manual') return [{ label: t('Runs'), value: t('When you click Run') }]
  if (isInterval.value) {
    const n = intervalMinutes.value
    return [{ label: t('Runs'), value: n && n > 0 ? t('Every {n} min').replace('{n}', String(n)) : t('Set the interval') }]
  }
  if (!time.value) return [{ label: t('Next run'), value: t('Pick a time') }]
  if (frequency.value === 'once' && !runAtDate.value) return [{ label: t('Runs'), value: t('Pick a date') }]
  const runs = nextRuns(2)
  if (!runs.length) return [{ label: t('Next run'), value: '—' }]
  const rows = [{ label: frequency.value === 'once' ? t('Runs') : t('Next run'), value: runLabel(runs[0]) }]
  if (runs[1]) rows.push({ label: t('Then'), value: runLabel(runs[1]) })
  return rows
})
const previewNote = computed(() => {
  const target = targetLabel.value
  const where = !target
    ? t('Pick where it delivers.')
    : selectedArtifact.value
      ? `${t('Refresh')}: ${target.label}`
    : target.fixedChat
      ? t('Each run continues {target}.').replace('{target}', () => target.label)
      : t('Each run opens a new chat in {target}.').replace('{target}', () => target.label)
  return needsTimeOfDay.value ? `${t('Times are {zone}.').replace('{zone}', () => timezone.value)} ${where}` : where
})

async function submit() {
  if (!canSubmit.value) return
  let chatId: number | undefined
  let threadId: number | null | undefined
  let webChatId: string | null = null
  let webProjectId: string | null = null

  if (contextKey.value.startsWith('proj:')) {
    webProjectId = contextKey.value.replace('proj:', '')
  } else if (contextKey.value.startsWith('web:')) {
    webChatId = contextKey.value.replace('web:', '')
  } else if (!selectedArtifact.value && contextKey.value) {
    const parts = contextKey.value.split(':')
    chatId = parseInt(parts[0], 10)
    threadId = parts.length > 1 ? parseInt(parts[1], 10) : null
  }

  const input: CreateInput = {
    title: title.value,
    description: description.value,
    prompt: prompt.value,
    ...(command.value.trim() ? { command: command.value.trim() } : {}),
    frequency: frequency.value,
    time: needsTimeOfDay.value ? time.value : '',
    timezone: timezone.value || undefined,
    daysOfWeek:
      frequency.value === 'weekly' && selectedDays.value.length > 0
        ? selectedDays.value
        : undefined,
    dayOfMonth: frequency.value === 'monthly' ? dayOfMonth.value : undefined,
    runAtDate: frequency.value === 'once' ? runAtDate.value : null,
    intervalMinutes: intervalMinutes.value,
    ...(selectedArtifact.value ? { artifactId: selectedArtifact.value } : { webChatId, webProjectId, chatId, threadId }),
    // A chat-bound interval run inherits the chat, so never send an override.
    model: inheritsChatModel.value || (props.draft && modelChoice.value === 'default') ? undefined : model.value || undefined,
    provider: inheritsChatModel.value || (props.draft && modelChoice.value === 'default') ? undefined : selectedProvider.value,
    archivePolicy: archivePolicy.value,
  }
  submitting.value = true
  submitError.value = ''
  try {
    const receipt = props.draft
      ? await props.commitDraft!(props.draft.draftId, {
        ...input, workspace: destinationWorkspace.value,
        ...(needsCommandApproval.value ? { approveCommand: approveCommand.value } : {}),
      })
      : (await store.createSchedule(input), undefined)
    if (props.draft) {
      emit('created', receipt)
      return
    }
  time.value = ''
  title.value = ''
  description.value = ''
  prompt.value = ''
  command.value = ''
  frequency.value = 'weekly'
  intervalMinutes.value = 10
  selectedDays.value = []
  dayOfMonth.value = null
  runAtDate.value = ''
  contextKey.value = ''
  model.value = ''
  selectedProvider.value = undefined
  archivePolicy.value = 'manual'
  emit('created')
  } catch (error) {
    submitError.value = error instanceof Error ? error.message : t('Could not create automation.')
  } finally {
    submitting.value = false
  }
}

function snapshot() {
  return JSON.stringify([title.value, description.value, prompt.value, command.value, frequency.value, time.value,
    timezone.value, selectedDays.value, dayOfMonth.value, runAtDate.value, intervalMinutes.value,
    destinationWorkspace.value, contextKey.value, model.value, modelChoice.value, selectedProvider.value, archivePolicy.value])
}
const initialSnapshot = snapshot()
const dirty = computed(() => snapshot() !== initialSnapshot)
async function requestClose(): Promise<boolean> {
  if (submitting.value) return false
  if (props.draft && dirty.value
    && !await askConfirm(t('Discard your local edits? The original draft will remain available to reopen.'), {
      title: t('Discard local edits'), confirmLabel: t('Discard edits'), destructive: true,
    })) return false
  if (!props.draft && props.initialProjectId && dirty.value) {
    return askConfirm(t('Discard your unsaved changes?'), {
      title: t('Unsaved changes'), confirmLabel: t('Discard changes'), destructive: true,
    })
  }
  return true
}
async function cancel() {
  if (await requestClose()) emit('cancel')
}
defineExpose({ requestClose, dirty, submitting })
</script>

<style scoped>
/* Sections mirror SchedulePanel's detail view: sentence-case heading, muted
   line, hairline key/value rows. No card, no uppercase field labels. */
.schedule-grid { row-gap: var(--space-5); }
.new-form { display: flex; flex-direction: column; gap: var(--space-6); }
.nsf-sec { min-width: 0; }
.nsf-h {
  margin: 0 0 var(--space-3);
  color: var(--fg);
  font-size: var(--text-lg);
  font-weight: 650;
  letter-spacing: -0.02em;
}
.nsf-hint { margin: 0 0 var(--space-4); color: var(--fg2); font-size: var(--text-sm); line-height: 1.5; }
#nsf-prompt-h { margin-bottom: var(--space-1); }
.nsf-prompt, .nsf-details :is(input, textarea) {
  display: block;
  width: 100%;
  box-sizing: border-box;
  padding: var(--space-3);
  font-family: var(--font);
  font-size: var(--text-base);
  line-height: 1.55;
  resize: vertical;
}
.nsf-prompt { padding: var(--space-4); min-height: 10rem; }
.nsf-details { margin-top: var(--space-2); color: var(--fg2); font-size: var(--text-sm); }
.nsf-details summary { cursor: pointer; padding-block: var(--space-3); line-height: 1.5; }
.nsf-details summary:hover { color: var(--fg); }
.nsf-details label { display: block; margin: var(--space-4) 0 var(--space-2); }
.nsf-details label:first-of-type { margin-top: var(--space-1); }
.nsf-command-field { margin-top: var(--space-5); }
.nsf-command-approve { display: flex; gap: var(--space-2); align-items: center; min-height: var(--touch); }
.nsf-command-preview { margin: var(--space-2) 0; padding: var(--space-3); background: var(--bg2); white-space: pre-wrap; overflow-wrap: anywhere; }
.nsf-command-label { margin: 0; font-weight: 600; }
.nsf-rows { border-top: 1px solid var(--border); }
.nsf-row {
  display: flex;
  align-items: center;
  gap: var(--space-4);
  min-height: 60px;
  padding: var(--space-4) 0;
  box-sizing: border-box;
  border-bottom: 1px solid var(--border);
  font-size: var(--text-sm);
}
.nsf-row--top { align-items: flex-start; }
.nsf-row--top .nsf-k { padding-top: 9px; }
.nsf-k { flex: 0 0 140px; color: var(--fg2); font-size: var(--text-sm); font-weight: 500; }
.nsf-v { flex: 1; min-width: 0; color: var(--fg); overflow-wrap: anywhere; }
.nsf-v > select, .nsf-v > input { max-width: 100%; min-height: 40px; }
.nsf-v > select, .nsf-model { width: min(100%, 360px); }
.nsf-inline { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
.nsf-v.nsf-inline > select { width: auto; max-width: 100%; }
.nsf-num { width: 96px; }
.nsf-time { width: 120px; }
.nsf-unit { color: var(--fg2); }
.nsf-note { margin: var(--space-2) 0 0; color: var(--fg2); font-size: var(--text-sm); line-height: 1.5; max-width: 60ch; }

.nsf-days { display: flex; flex-wrap: wrap; gap: var(--space-2); }
.nsf-day {
  min-width: 44px;
  min-height: 40px;
  padding: 0 8px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: none;
  color: var(--fg2);
  font: inherit;
  font-size: var(--text-sm);
  cursor: pointer;
  transition: background 120ms var(--ease), border-color 120ms var(--ease), color 120ms var(--ease);
}
.nsf-day:hover { border-color: var(--border-strong); color: var(--fg); }
.nsf-day[aria-pressed="true"] {
  background: color-mix(in srgb, var(--accent) 14%, transparent);
  border-color: color-mix(in srgb, var(--accent) 45%, var(--border));
  color: var(--fg);
}

.nsf-seg {
  display: inline-flex;
  flex-wrap: wrap;
  padding: 2px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg);
}
.nsf-seg label {
  display: inline-flex;
  align-items: center;
  min-height: 32px;
  padding: 0 12px;
  border-radius: calc(var(--radius-sm) - 2px);
  color: var(--fg2);
  cursor: pointer;
}
.nsf-seg label.on { background: var(--bg3); color: var(--fg); font-weight: 600; }
.nsf-seg label:focus-within { outline: 2px solid var(--accent); outline-offset: 1px; }
.nsf-seg input { position: absolute; opacity: 0; width: 1px; height: 1px; pointer-events: none; }

.page-rail { overflow-wrap: anywhere; }
.rail-title { margin-bottom: var(--space-3); font-size: var(--text-lg); }
.rail-kvs { margin: 0; }
.rail-kv { padding-block: var(--space-3); flex-wrap: wrap; gap: var(--space-1) var(--space-3); }
.rail-kv dd { margin: 0; color: var(--fg); font-weight: 600; font-variant-numeric: tabular-nums; }
.rail-kv:first-child { align-items: flex-start; flex-direction: column; }
.rail-kv:first-child dd { font-size: var(--text-lg); }
.rail-note { margin-top: var(--space-4); color: var(--fg2); line-height: 1.55; }
.nsf-foot { grid-column: 1; display: flex; flex-wrap: wrap; justify-content: flex-end; align-items: center; gap: var(--space-4); }
.nsf-foot p { flex-basis: 100%; margin: 0; overflow-wrap: anywhere; }
.nsf-cancel {
  min-height: 36px;
  padding: 0 4px;
  border: 0;
  background: none;
  color: var(--fg2);
  font: inherit;
  font-size: var(--text-sm);
  cursor: pointer;
}
.nsf-cancel:hover { color: var(--fg); }

@media (pointer: coarse) {
  .nsf-day, .nsf-seg label, .nsf-foot button, .nsf-v :is(select, input:not([type="radio"])) { min-height: var(--touch); }
  .schedule-grid :is(select, input, textarea) { font-size: max(16px, var(--text-base)); }
}
@container chat-pane (max-width: 560px) {
  .nsf-row, .nsf-row--top { flex-direction: column; align-items: stretch; gap: var(--space-2); }
  .nsf-k { flex: none; }
  .nsf-row--top .nsf-k { padding-top: 0; }
  .nsf-v > select, .nsf-model { width: 100%; }
  .nsf-days { gap: var(--space-1); }
  .nsf-day { flex: 1 0 44px; padding-inline: var(--space-1); }
  .nsf-seg { display: flex; }
  .nsf-seg label { flex: 1 1 auto; justify-content: center; padding: var(--space-2); }
}
</style>
