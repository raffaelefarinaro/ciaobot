<script setup lang="ts">
import { t } from '../../i18n'
import { computed, onMounted, ref, watch } from 'vue'
import type { OnboardingStageContext, StageState } from '../../lib/onboarding'
import type { SetupStatus } from '../../lib/types'
import { api } from '../../lib/api'
import { apiErrorMessage } from '../../lib/errorMessage'
import { isHostOrigin } from '../../lib/hostOrigin'
import { useProjectStore } from '../../stores/projects'
import OnboardingStack from './OnboardingStack.vue'
import OnboardingField from './OnboardingField.vue'
import OnboardingButton from './OnboardingButton.vue'
import { useSetupFolderPicker } from './useSetupFolderPicker'

const props = defineProps<{ context: OnboardingStageContext; busy: boolean }>()
const emit = defineEmits<{ state: [state: StageState]; renamed: [name: string] }>()
const projectStore = useProjectStore()
const folder = ref(props.context.workspace)
// The installer already registered the workspace; it is shown as set and only
// asked again when the person chooses to change it.
const initialName = props.context.provisioned ? props.context.workspace : ''
const name = ref(initialName)
// The name the engine knows. A rename moves the identity the rest of setup
// reads, so it is kept apart from the draft.
const savedName = ref(props.context.workspace)
const editingName = ref(false)
const nameSet = computed(() => !!initialName && !editingName.value)
const folderError = ref('')
const renameError = ref('')
// Set when a rename could not be confirmed. It blocks further writes until the
// identity is re-read, so a lost response is never resolved by guessing.
const renameUnconfirmed = ref(false)
const savingName = ref(false)
const provisionedPath = ref('')
const existingNotes = ref(false)
const onHost = isHostOrigin()
// The engine's own contract (ciao/workspaces.py): ASCII alphanumerics, then up
// to 63 more of the same plus underscore and hyphen. A name that passes here and
// fails there would strand the workspace after the user has moved on.
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
const nameTouched = ref(false)
const validName = computed(() => NAME_PATTERN.test(name.value.trim()))
const nameError = computed(() => {
  if (renameError.value) return renameUnconfirmed.value
    ? `${t(renameError.value)} ${t('Reload setup to check the current workspace name before trying again.')}`
    : renameError.value
  if (!nameTouched.value) return ''
  if (!name.value.trim()) return 'Enter a workspace name.'
  return validName.value ? '' : 'Use letters, numbers, dashes or underscores; start with a letter or number.'
})
// A path is only usable once the engine has inspected it, so a typo or an
// unreadable folder cannot be carried into setup.
const inspected = ref(false)
const inspecting = ref(false)
const chosenFolder = computed(() => (props.context.provisioned ? provisionedPath.value : folder.value.trim()))
const canContinue = computed(() =>
  Boolean(chosenFolder.value && validName.value && inspected.value && !folderError.value && !inspecting.value && !savingName.value && !renameUnconfirmed.value),
)

watch(
  [folder, name, canContinue, folderError, nameError, inspecting, savingName, renameUnconfirmed, () => props.busy],
  () => emit('state', {
    dirty: props.context.provisioned
      ? name.value !== savedName.value
      : folder.value !== props.context.workspace || name.value !== initialName,
    pending: inspecting.value || savingName.value,
    canContinue: canContinue.value,
    error: folderError.value || nameError.value || null,
  }),
  { immediate: true },
)
// Editing an editable path invalidates the previous inspection. A provisioned
// install sets `folder` from the authoritative path, which is not an edit.
watch(folder, () => {
  if (props.context.provisioned) return
  inspected.value = false
  existingNotes.value = false
  folderError.value = ''
})
// A different provisioned workspace is a different identity: a draft, a
// refusal or an unconfirmed rename from the previous name never carries
// across. A fresh stage's folder and name are a candidate, not an identity, so
// its draft survives a reload.
watch(() => props.context.workspace, value => {
  if (!props.context.provisioned) return
  folder.value = value
  savedName.value = value
  name.value = value
  editingName.value = false
  nameTouched.value = false
  renameError.value = ''
  renameUnconfirmed.value = false
})
// A rename refusal belongs to the name that failed; editing it makes the
// refusal stale. An unconfirmed rename keeps its reload instruction until the
// identity is re-read.
watch(name, () => {
  if (!renameUnconfirmed.value) renameError.value = ''
})

const folderInput = ref<HTMLInputElement>()
const nativePicker = useSetupFolderPicker([folder, () => props.context.provisioned, () => props.busy])
async function browse() {
  const path = await nativePicker.pick()
  if (path === null) return
  if (path === undefined) return folderInput.value?.focus()
  folder.value = path
  await inspect()
}

let inspectorId = 0
async function inspect() {
  folderError.value = ''
  inspected.value = false
  if (props.context.provisioned) return
  const requested = folder.value.trim()
  if (!requested) { existingNotes.value = false; return }
  const id = ++inspectorId
  inspecting.value = true
  try {
    const result = await api.get<{ mode?: string; ok?: boolean; error?: string }>(
      `/api/setup/inspect-folder?path=${encodeURIComponent(requested)}`,
    )
    // The path may have changed while the request was out; a stale answer must
    // not validate the newer value.
    if (id !== inspectorId || folder.value.trim() !== requested) return
    if (result?.ok === false) {
      folderError.value = result.error || 'That folder cannot be used. Check the path and try again.'
      existingNotes.value = false
      return
    }
    existingNotes.value = result.mode === 'existing' || result.mode === 'notes'
    inspected.value = true
  } catch {
    if (id !== inspectorId || folder.value.trim() !== requested) return
    folderError.value = 'Could not inspect this folder. Check the path and try again.'
  } finally {
    if (id === inspectorId) inspecting.value = false
  }
}
async function save(): Promise<boolean> {
  renameError.value = ''
  if (savingName.value || inspecting.value || renameUnconfirmed.value) return false
  name.value = name.value.trim()
  nameTouched.value = true
  if (!validName.value) return false
  // Before provisioning there is no registered workspace to rename; the typed
  // name is the candidate this stage validates.
  if (!props.context.provisioned) return true
  const current = savedName.value
  const target = name.value
  if (!current || target === current) {
    editingName.value = false
    return true
  }
  savingName.value = true
  try {
    // The canonical workspace action moves the registry key, follows the
    // selection and refreshes the sidebar's registry in one place.
    await projectStore.updateWorkspace(current, { name: target })
    savedName.value = target
    editingName.value = false
    emit('renamed', target)
    return true
  } catch (reason) {
    if (serverRefused(reason)) {
      renameError.value = apiErrorMessage(reason, 'The workspace name could not be saved.')
      return false
    }
    // A network failure or a 5xx cannot tell us whether the engine committed
    // the rename. Fail closed: never infer an identity from the registry, and
    // make a fresh read the only way forward. The canonical store reconciliation
    // still runs on its own; nothing here adopts what it reports.
    renameUnconfirmed.value = true
    renameError.value = apiErrorMessage(reason, 'The workspace name could not be confirmed.')
    return false
  } finally {
    savingName.value = false
  }
}

// A 4xx answer is the engine's own refusal and is safe to retry after an edit.
// Anything else leaves the outcome unknown.
function serverRefused(reason: unknown): boolean {
  const status = (reason as { status?: unknown })?.status
  return typeof status === 'number' && status >= 400 && status < 500
}

onMounted(async () => {
  if (props.context.provisioned) {
    try {
      const status = await api.get<SetupStatus>('/api/setup-status')
      provisionedPath.value = status.workspace_root
      folder.value = status.workspace_root
      // The engine reported this path: it needs no inspection, and the watcher
      // deliberately leaves provisioned installs alone.
      inspected.value = true
    } catch { folderError.value = 'Could not load the current Ciaobot folder.' }
  }
})
defineExpose({ save })
</script>

<template>
  <OnboardingStack as="form" gap="xl" class="location-stage" @submit.prevent>
    <div v-if="context.provisioned" class="set-row">
      <div class="set-text">
        <span class="set-label">{{ t('Ciaobot folder') }}</span>
        <span class="set-value">{{ chosenFolder || t('Loading…') }}</span>
        <span v-if="folderError" class="error" role="alert">{{ t(folderError) }}</span>
      </div>
      <a class="change" href="/settings/advanced#settings-ciaobot-folder">{{ t('Change') }}</a>
    </div>
    <OnboardingField v-else id="onboarding-folder" :label="t('Main Ciaobot folder')" :error="t(folderError)">
      <template #default="{ describedby }">
        <input id="onboarding-folder" ref="folderInput" v-model="folder" name="folder" autocomplete="off" :aria-describedby="describedby" @change="inspect">
      </template>
      <template v-if="nativePicker.available" #below>
        <OnboardingButton :disabled="busy" @click="browse">{{ t('Browse…') }}</OnboardingButton>
      </template>
      <template #help>
        <p>{{ t('Holds application data, workspaces, notes, chats and settings. Choose an empty folder or one with existing notes.') }}</p>
        <p v-if="!onHost">{{ t('The Ciaobot folder lives on the computer running Ciaobot. This browser cannot access folders on that computer.') }}</p>
        <p v-if="existingNotes">{{ t('Existing notes found: Ciaobot keeps files where they are and adapts around them. It will not reorganise or upload anything.') }}</p>
      </template>
    </OnboardingField>

    <div v-if="nameSet" class="set-row">
      <div class="set-text">
        <span class="set-label">{{ t('Workspace') }}</span>
        <span class="set-value">{{ name }}</span>
      </div>
      <OnboardingButton variant="link" class="change-name" :disabled="savingName || renameUnconfirmed" @click="editingName = true">{{ t('Change') }}</OnboardingButton>
    </div>
    <OnboardingField v-else id="onboarding-name" :label="t('Workspace name')" :help="t('You can add more workspaces later.')" :error="t(nameError)">
      <template #default="{ describedby, invalid }">
        <input
          id="onboarding-name"
          v-model="name"
          name="name"
          autocomplete="off"
          :aria-invalid="invalid"
          :aria-describedby="describedby"
          :disabled="savingName || renameUnconfirmed"
          @blur="nameTouched = true; name = name.trim()"
        >
      </template>
    </OnboardingField>
  </OnboardingStack>
</template>

<style scoped>
.set-row { display: flex; flex-wrap: nowrap; align-items: center; justify-content: space-between; gap: var(--space-3, 12px); padding: var(--space-3, 12px) var(--space-4, 16px); border: 1px solid var(--border); border-radius: var(--radius-sm, 6px); background: var(--bg); }
.set-text { flex: 1; display: grid; gap: var(--space-1, 4px); min-width: 0; }
.set-label { color: var(--fg2); }
.set-value { overflow-wrap: anywhere; }
.change { display: inline-flex; align-items: center; min-height: var(--touch, 44px); padding: 0 var(--space-4, 16px); border: 1px solid transparent; color: var(--accent); text-decoration: none; }
.change:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.error { color: var(--error-text); }
</style>
