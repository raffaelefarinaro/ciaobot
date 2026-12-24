<script setup lang="ts">
import { t } from '../../i18n'
import { computed, onMounted, ref, watch } from 'vue'
import { api } from '../../lib/api'
import type { HostTerminalAction, ModelsResponse, ProviderState, RuntimeProvider, WorkspaceInfo } from '../../lib/types'
import { providerStateView } from '../../lib/providerState'
import { apiErrorMessage } from '../../lib/errorMessage'
import { normalizeOverrides, setOverride } from '../../lib/workspaceOverrides'
import type { OnboardingStageProps, StageState } from '../../lib/onboarding'
import HostTerminalButton from '../HostTerminalButton.vue'
import OnboardingStack from './OnboardingStack.vue'
import OnboardingButton from './OnboardingButton.vue'
import OnboardingChoiceGroup from './OnboardingChoiceGroup.vue'
import OnboardingChoice from './OnboardingChoice.vue'

interface ProviderStatus {
  state?: ProviderState
  installing?: boolean
  ok?: boolean
  auth?: string
  detail?: string
  command?: string
  terminal_action?: HostTerminalAction
  label?: string
}

const props = defineProps<OnboardingStageProps>()
const emit = defineEmits<{ state: [state: StageState] }>()

const connections = ref<Record<string, ProviderStatus> | null>(null)
const models = ref<ModelsResponse | null>(null)
const loadingStatus = ref(false)
const loadingModels = ref(false)
// Kept apart: a failed status read must not be erased by a later model read,
// which would let the shell advance on a status nobody confirmed.
const statusError = ref('')
const modelsError = ref('')
const saveError = ref('')
const saving = ref(false)
const error = computed(() => statusError.value || modelsError.value || saveError.value)
const provider = ref<RuntimeProvider>('claude')
const selection = ref('')
const deferred = ref(false)
// What the workspace already has (set by the installer or an earlier visit).
// It is shown as set until the person asks to change it.
const current = ref<{ provider: RuntimeProvider; model: string } | null>(null)
const editing = ref(true)
// The provider and model last written, so Continue does not write twice.
const savedKey = ref('')

const connection = computed<ProviderStatus | undefined>(() => connections.value?.[provider.value])
const evidence = computed(() => models.value?.provider_catalog_evidence?.[provider.value])
const reported = computed(() => (evidence.value?.status === 'observed' ? evidence.value.models : []))
const configured = computed(() => models.value?.provider_models?.[provider.value] ?? [])
// `auth` is the provider's own sentence ("signed in as …", "not signed in",
// "not installed"). Only a clearly signed-in provider may skip repair.
const signedIn = computed(() => !!connection.value?.ok && !/not|missing|no account|signed out|error/i.test(connection.value?.auth ?? ''))
// Readiness needs an actual row for the selected runtime; `{connections: {}}` is
// not evidence that this provider is usable.
const ready = computed(() => !!connection.value && !error.value)
const terminalAction = computed<HostTerminalAction | undefined>(() => connection.value?.terminal_action)
const providerLabel = computed(() => providerName(provider.value))
// The runtimes this computer reports, one per registry provider, in the order
// the status payload lists them, each with its own install and sign-in state
// in the words Settings → Providers uses.
const providers = computed(() => Object.entries(connections.value ?? {}).map(([id, row]) => ({
  id,
  label: row.label ?? id,
  availability: row.installing ? 'Setting up' : providerStateView(id, row.state ?? 'failed').label,
})))
function providerName(id: string): string {
  return connections.value?.[id]?.label ?? id
}
const state = computed<StageState>(() => ({
  dirty: false,
  pending: loadingStatus.value || loadingModels.value || saving.value,
  canContinue: !saving.value && ready.value && (!!selection.value || deferred.value),
  error: error.value || null,
}))

watch(state, value => emit('state', value), { immediate: true })

async function loadCurrent(): Promise<void> {
  try {
    const payload = await api.get<{ workspaces: WorkspaceInfo[] }>('/api/workspaces')
    const row = payload.workspaces.find(item => item.name === props.context.workspace)
    const chosen = row?.default_provider
    const model = chosen ? normalizeOverrides(row?.provider_overrides)[chosen]?.model : ''
    if (chosen && providers.value.some(item => item.id === chosen) && model) {
      current.value = { provider: chosen, model }
      provider.value = chosen
      selection.value = model
      savedKey.value = `${chosen}/${model}`
      editing.value = false
    }
  } catch {
    // Not knowing the current choice only means it is asked, never assumed.
  }
}

async function loadStatus(): Promise<boolean> {
  loadingStatus.value = true
  statusError.value = ''
  try {
    const payload = await api.get<{ connections: Record<string, ProviderStatus> }>('/api/settings/providers')
    const rows = Object.entries(payload.connections ?? {})
    connections.value = Object.fromEntries(rows.filter(([, row]) => row.state !== 'disabled'))
    if (payload.connections?.[provider.value]?.state === 'disabled') {
      provider.value = providers.value[0]?.id ?? ''
      selection.value = ''
      current.value = null
      deferred.value = false
      savedKey.value = ''
      editing.value = true
    }
    return true
  } catch {
    statusError.value = 'Couldn\'t check the AI tools on this computer. Try again, or choose later.'
    return false
  } finally {
    loadingStatus.value = false
  }
}

async function loadModels(): Promise<void> {
  loadingModels.value = true
  modelsError.value = ''
  try {
    models.value = await api.get<ModelsResponse>(`/api/models?workspace=${encodeURIComponent(props.context.workspace)}`)
  } catch {
    modelsError.value = 'Couldn\'t load the models. Try again, or choose later.'
  } finally {
    loadingModels.value = false
  }
}

// The list appears without being asked: once a signed-in runtime is selected
// and the person is choosing, its models are read once and reused.
async function showModels(): Promise<void> {
  if (!editing.value || !signedIn.value || models.value !== null || loadingModels.value) return
  await loadModels()
}

// Retry the operation that actually failed: a model read is not retried by a
// status check, and vice versa.
async function retry(): Promise<void> {
  if (statusError.value) await checkAgain()
  else if (modelsError.value) await loadModels()
  else if (saveError.value) await save()
}

async function checkAgain(): Promise<void> {
  const ok = await loadStatus()
  if (!ok) return
  if (models.value !== null) await loadModels()
  else await showModels()
}

function selectProvider(id: string): void {
  // Re-clicking the current runtime keeps the model choice.
  if (saving.value || id === provider.value || !providers.value.some(item => item.id === id)) return
  provider.value = id
  saveError.value = ''
  selection.value = ''
  deferred.value = false
  void showModels()
}

// Choosing a model saves it; there is no separate save step.
async function choose(id: string): Promise<void> {
  if (saving.value) return
  saveError.value = ''
  selection.value = id
  deferred.value = false
  // A failed write keeps the selection so Retry can write the same choice.
  await save()
}

function defer(): void {
  saveError.value = ''
  selection.value = ''
  deferred.value = true
}

async function change(): Promise<void> {
  editing.value = true
  await showModels()
}

async function save(): Promise<boolean> {
  if (saving.value || loadingStatus.value || loadingModels.value || !connection.value || statusError.value || modelsError.value) return false
  if (deferred.value) return true
  if (!selection.value) return false
  const chosenProvider = provider.value
  const chosenModel = selection.value
  if (savedKey.value === `${chosenProvider}/${chosenModel}`) return true
  saving.value = true
  saveError.value = ''
  try {
    // Read at save time so choosing a model keeps the workspace's other
    // provider settings, including approval and thinking overrides.
    const payload = await api.get<{ workspaces: WorkspaceInfo[] }>('/api/workspaces')
    const workspace = payload.workspaces.find(item => item.name === props.context.workspace)
    if (!workspace) throw new Error('The workspace is no longer available.')
    await api.patch(`/api/workspaces/${encodeURIComponent(props.context.workspace)}`, {
      default_provider: chosenProvider,
      provider_overrides: setOverride(normalizeOverrides(workspace.provider_overrides), chosenProvider, 'model', chosenModel),
    })
    savedKey.value = `${chosenProvider}/${chosenModel}`
    current.value = { provider: chosenProvider, model: chosenModel }
    return true
  } catch (reason) {
    saveError.value = apiErrorMessage(reason, 'Couldn\'t save your choice.')
    return false
  } finally {
    saving.value = false
  }
}

// With no saved choice, start on a runtime that is ready here rather than on
// one that is not installed. Nothing is written until a model is chosen.
function preferReadyRuntime(): void {
  if (current.value || connections.value?.[provider.value]?.state === 'ready') return
  const ready = providers.value.find(item => connections.value?.[item.id]?.state === 'ready')
  if (ready) provider.value = ready.id
}

onMounted(async () => {
  // The status first: a saved choice is only restored when its runtime is in the registry.
  const statusLoaded = await loadStatus()
  await loadCurrent()
  if (statusLoaded) {
    preferReadyRuntime()
    await showModels()
  }
})

defineExpose({ refresh: checkAgain, save })
</script>

<template>
  <OnboardingStack as="section" gap="xl" class="runtime-stage" aria-labelledby="runtime-title">
    <OnboardingStack>
      <h2 id="runtime-title">{{ t('Choose your AI and model') }}</h2>
      <p class="quiet">{{ t('Ciaobot runs chats through one of these tools. You can switch later in Settings → Providers.') }}</p>
    </OnboardingStack>

    <div v-if="!editing && current" class="set-row">
      <div class="set-text">
        <span class="set-label">{{ t('AI and model') }}</span>
        <span class="set-value">{{ providerName(current.provider) }} · <code>{{ current.model }}</code></span>
      </div>
      <OnboardingButton variant="link" class="change" @click="change">{{ t('Change') }}</OnboardingButton>
    </div>

    <template v-else>
      <OnboardingChoiceGroup :label="t('AI tool')" name="runtime" layout="cards" class="runtimes" :model-value="provider" @update:model-value="selectProvider">
        <OnboardingChoice v-for="item in providers" :key="item.id" :value="item.id">
          {{ item.label }}
          <template #description>{{ t(item.availability) }}</template>
        </OnboardingChoice>
      </OnboardingChoiceGroup>
    </template>

    <OnboardingStack v-if="loadingStatus || error || connection" gap="sm" class="status">
      <p v-if="loadingStatus" role="status" class="quiet">{{ t('Checking which AI tools are on this computer…') }}</p>
      <p v-else-if="connection && signedIn" class="quiet">{{ t('{provider} is ready on this computer.').replace('{provider}', () => providerLabel) }}</p>
      <p v-if="error" class="error" role="alert">{{ t(error) }}</p>
      <div v-if="error && !loadingStatus"><OnboardingButton class="retry" @click="retry">{{ t('Retry') }}</OnboardingButton></div>
    </OnboardingStack>
    <p v-else-if="connections" class="error" role="alert">{{ t('Ciaobot couldn\'t check this tool. Check again.') }}</p>

    <template v-if="connections && !connection && !loadingStatus">
      <div><OnboardingButton :disabled="loadingStatus" @click="checkAgain">{{ t('Check again') }}</OnboardingButton></div>
    </template>

    <template v-else-if="connection">
      <OnboardingStack v-if="!signedIn" class="repair">
        <p v-if="provider === 'agy' && connection.detail">{{ connection.detail }}</p>
        <p v-else>{{ t('{provider} is not ready on this computer. Install or sign in, then check again.').replace('{provider}', () => providerLabel) }}</p>
        <p v-if="connection.command"><code>{{ connection.command }}</code></p>
        <div class="row">
          <HostTerminalButton v-if="terminalAction" :action="terminalAction" :label="t('Open Terminal')" />
          <OnboardingButton :disabled="loadingStatus" @click="checkAgain">{{ t('Check again') }}</OnboardingButton>
        </div>
      </OnboardingStack>

      <template v-if="editing">
        <OnboardingChoiceGroup v-if="signedIn && models !== null && reported.length" :label="t('Model')" name="model" :model-value="selection" @update:model-value="choose">
          <OnboardingChoice v-for="model in reported" :key="model.id" :value="model.id">
            {{ model.label }}
            <template #description><code :title="model.id">{{ model.id }}</code></template>
          </OnboardingChoice>
        </OnboardingChoiceGroup>
        <OnboardingChoiceGroup v-else-if="signedIn && models !== null && configured.length" :label="t('Model')" name="model" :model-value="selection" @update:model-value="choose">
          <OnboardingChoice v-for="model in configured" :key="model" :value="model"><code>{{ model }}</code></OnboardingChoice>
          <template #after><p class="quiet">{{ t('Couldn\'t list models from this tool; these are common choices.') }}</p></template>
        </OnboardingChoiceGroup>
        <p v-else-if="signedIn && models !== null">{{ t('This tool didn\'t list any models. You can choose one later in Settings → Providers.') }}</p>
        <p v-else-if="signedIn && loadingModels" role="status" class="quiet">{{ t('Loading models…') }}</p>

        <p v-if="signedIn && models !== null" class="quiet">
          {{ t('Not sure which model? Compare them on') }}
          <a href="https://artificialanalysis.ai/" target="_blank" rel="noopener noreferrer">Artificial Analysis</a> {{ t('or') }}
          <a href="https://arena.ai/leaderboard" target="_blank" rel="noopener noreferrer">Arena</a>.
        </p>

        <div class="row">
          <OnboardingButton class="defer" :disabled="saving" :aria-pressed="deferred" @click="defer">{{ t('Decide later') }}</OnboardingButton>
        </div>
        <p v-if="deferred" role="status" class="quiet">{{ t('No AI chosen yet. You can pick one later in Settings → Providers.') }}</p>
      </template>
    </template>
  </OnboardingStack>
</template>

<style scoped>
.set-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-3, 12px); padding: var(--space-3, 12px) var(--space-4, 16px); border: 1px solid var(--border); border-radius: var(--radius-sm, 6px); background: var(--bg); }
.set-text { display: grid; gap: var(--space-1, 4px); min-width: 0; }
.set-label, .quiet { color: var(--fg2); }
.runtimes :deep(.ob-choices[data-layout="cards"]) { grid-template-columns: repeat(auto-fit, minmax(min(100%, 160px), 1fr)); }
.row { display: flex; flex-wrap: wrap; gap: var(--space-3, 12px); }
code { font: 12px var(--font-mono); color: var(--fg2); overflow-wrap: anywhere; }
.error { color: var(--warning); }
</style>
