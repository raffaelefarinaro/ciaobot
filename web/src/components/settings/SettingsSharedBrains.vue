<template>
  <div id="settings-shared-brains" class="card">
    <div class="settings-card-header">
      <p class="section-title">{{ t('Shared brains') }}</p>
      <p class="hint">{{ t(SHARED_BRAIN_PRIVACY) }}</p>
      <p class="hint">{{ t('Setup opens an unsent draft in a new chat. The agent writes shared notes only when you ask.') }}</p>
    </div>

    <!-- First load. A pending read is its own state, never an empty claim. -->
    <SettingsListSkeleton v-if="!brains && !loadError" :label="t('Checking the shared brains')" variant="brains" :count="2" />

    <!-- First-load failure: the error and a retry, never a guessed list. -->
    <template v-else-if="!brains">
      <p class="action-result action-result--error" role="alert">
        {{ t('Could not read the shared brains:') }} {{ t(loadError) }}
      </p>
      <div class="action-row settings-actions">
        <button type="button" class="btn-secondary btn-small" :disabled="loading" @click="load()">
          {{ loading ? t('Checking...') : t('Try again') }}
        </button>
      </div>
    </template>

    <template v-else>
      <div v-if="listStale" class="hint hint--warn" role="alert">
        <p class="shared-brain-stale">
          {{ t('Could not refresh the list: {error}. Showing the last known list. Adding and removing wait until it is read again.').replace('{error}', () => t(loadError)) }}
        </p>
        <button type="button" class="btn-secondary btn-small" :disabled="loading" @click="load()">
          {{ loading ? t('Checking...') : t('Try again') }}
        </button>
      </div>

      <ul v-if="brains.length" class="shared-brain-list" :aria-label="t('Linked shared brains')">
        <li v-for="brain in brains" :key="brain.name" class="shared-brain-row">
          <div class="shared-brain-head">
            <p class="shared-brain-name">{{ brain.name }}</p>
            <div v-show="!editing && !picking" class="shared-brain-actions">
              <button type="button" class="set-link" :disabled="busy"
                :aria-label="`${t('Edit')} ${brain.name}`" @click="editBrain(brain, $event)">
                {{ t('Edit') }}
              </button>
              <button
                type="button"
                class="set-link"
                :disabled="busy"
                :aria-pressed="brain.enabled ? 'true' : 'false'"
                :aria-label="`${brain.enabled ? t('Turn off') : t('Turn on')} ${brain.name}`"
                @click="toggleBrain(brain)"
              >{{ brain.enabled ? t('Turn off') : t('Turn on') }}</button>
              <button
                type="button"
                class="set-link"
                :disabled="busy"
                :aria-label="t('Remove {name}').replace('{name}', () => brain.name)"
                @click="removeBrain(brain)"
              >{{ t('Remove') }}</button>
            </div>
          </div>
          <p v-if="!brain.enabled" class="hint hint--compact shared-brain-off">
            {{ t('Off: chats and the memory pass leave this brain out. It stays registered.') }}
          </p>
          <p v-if="brain.kind === 'git'" class="shared-brain-identity">{{ brain.identity }}</p>
          <p class="shared-brain-path">{{ brain.path }}</p>
          <p class="shared-brain-scope"><strong>{{ t('Chat scope') }}</strong> · {{ scopeLabel(brain) }}</p>
          <p class="shared-brain-kind">{{ t(kindLabel(brain)) }}</p>
          <p
            class="shared-brain-status"
            :class="`shared-brain-status--${statusOf(brain).tone}`"
          >
            {{ statusOf(brain).text }}
          </p>
          <p v-if="statusOf(brain).detail" class="hint hint--compact">{{ t(statusOf(brain).detail) }}</p>
          <template v-if="sharedBrainSetup(brain)">
            <p class="shared-brain-status" :class="`shared-brain-status--${sharedBrainSetup(brain)!.tone}`" data-brain-setup>
              {{ t(sharedBrainSetup(brain)!.text) }}
            </p>
            <p v-if="sharedBrainSetup(brain)!.detail && setupProjects(brain).length" class="hint hint--compact">
              {{ t(sharedBrainSetup(brain)!.detail) }}
            </p>
          </template>
          <p v-if="brain.kind !== 'folder'" class="hint hint--compact">
            <span v-if="brain.branch">{{ t('Branch') }} {{ brain.branch }}</span>
            <span v-if="brain.branch"> · </span>
            <span v-if="brain.head">{{ t('Checked-out commit') }} {{ brain.head }}</span>
            <span v-else>{{ t('Checked-out commit unknown') }}</span>
            <span v-if="brain.dirty"> · {{ t('Local changes') }}</span>
          </p>
          <div v-if="!editing && !picking && setupProjects(brain).length" class="shared-brain-setup">
            <label v-if="setupProjects(brain).length > 1">
              {{ t('Project') }}
              <select class="routine-select" :value="setupProject(brain)?.project_id" :disabled="busy"
                :aria-label="`${t('Project')} · ${brain.name}`"
                @change="selections[brain.path] = ($event.target as HTMLSelectElement).value">
                <option v-for="project in setupProjects(brain)" :key="project.project_id" :value="project.project_id">
                  {{ projectLabel(project.project_id) }}
                </option>
              </select>
            </label>
            <span v-else>{{ t('Project') }} · {{ projectLabel(setupProject(brain)!.project_id) }}</span>
            <button type="button" class="btn-secondary btn-small" :disabled="busy"
              :aria-label="`${draftLabel(brain)} · ${brain.name}`" @click="openSetup(brain)">
              {{ opening === brain.path ? t('Opening…') : draftLabel(brain) }}
            </button>
          </div>
          <form v-if="editing === brain.path" class="shared-brain-review" @submit.prevent="saveEdit">
            <SharedBrainRoutingFields ref="editor" v-model="draft" v-model:limited="limited" :project-label="projectLabel"
              :disabled="saving || listStale"
              :push-origin="brain.kind === 'git' && !brain.problem && !brain.origin_changed && !brain.missing ? brain.push_origin : undefined" />
            <p v-if="saveError" class="action-result action-result--error" role="alert">{{ t(saveError) }}</p>
            <div class="action-row settings-actions">
              <button type="submit" class="btn-small" :disabled="cannotSubmit">{{ t('Save changes') }}</button>
              <button type="button" class="btn-secondary btn-small" :disabled="saving" @click="closeEdit">{{ t('Cancel') }}</button>
            </div>
          </form>
        </li>
      </ul>
      <p v-else class="hint">{{ t('No shared brains are linked to this workspace yet.') }}</p>

      <p v-if="saveError && !editing && !candidate" ref="saveAlert" class="action-result action-result--error" role="alert" tabindex="-1">{{ t(saveError) }}</p>

      <div v-if="brains.length < MAX_SHARED_BRAINS" class="shared-brain-form">
        <form v-if="candidate" class="shared-brain-review" @submit.prevent="linkFolder">
          <div ref="review" tabindex="-1">
            <p class="shared-brain-name">{{ t('Name from folder:') }} {{ candidate.name }}</p>
            <p class="shared-brain-path">{{ candidate.path }}</p>
          </div>
          <template v-if="candidate.sync">
            <p class="hint hint--compact">{{ t('Git checkout') }} · {{ automaticUpdates ? t('Automatic updates on link') : t('Local only by default') }}</p>
            <label class="shared-brain-sync">
              <input v-model="automaticUpdates" type="checkbox" :disabled="saving || listStale" />
              <span>
                {{ t('Automatically pull Git updates') }}
                <span class="hint">{{ t('Ciaobot will contact') }} <strong>{{ candidate.sync.origin }}</strong> {{ t('now and about every 30 minutes, and fast-forward this checkout when safe.') }}</span>
              </span>
            </label>
          </template>
          <p v-else class="hint hint--compact">
            {{ candidate.kind === 'git' ? t('Git checkout') : candidate.kind === 'git_metadata' ? t('Git metadata found') : t('Folder') }} · {{ t('Local only.') }}
            {{ candidate.sync_unavailable }}
          </p>
          <SharedBrainRoutingFields v-model="draft" v-model:limited="limited" :project-label="projectLabel" :disabled="saving || listStale"
            :push-origin="automaticUpdates ? candidate.sync?.origin : undefined" />
          <p v-if="saveError" class="action-result action-result--error" role="alert">{{ t(saveError) }}</p>
          <div class="action-row settings-actions">
            <button type="submit" class="btn-small" :disabled="cannotSubmit">
              {{ saving ? t('Linking…') : t('Link folder') }}
            </button>
            <button type="button" class="btn-secondary btn-small" :disabled="saving" @click="openPicker">
              {{ t('Change folder') }}
            </button>
            <button type="button" class="btn-secondary btn-small" :disabled="saving" @click="closePicker">{{ t('Cancel') }}</button>
          </div>
        </form>
        <template v-else-if="picking">
          <p ref="pickerHeading" class="hint hint--compact" tabindex="-1">{{ remoteMac
            ? t('You’re connected to another computer, and Finder only shows folders on this Mac. Choose a folder on that computer here.')
            : t('Choose a folder on the computer running Ciaobot.') }}</p>
          <DirectoryNavigation :listing="folderListing" :loading="browsing" :disabled="inspecting" @navigate="browse" />
          <form class="shared-brain-direct" @submit.prevent="browse(directPath, true)">
            <label>
              <span class="hint">{{ t('Or enter an absolute folder path') }}</span>
              <input v-model="directPath" class="routine-input" type="text" autocomplete="off" spellcheck="false" />
            </label>
            <button type="submit" class="btn-secondary btn-small" :disabled="!directPath || browsing || inspecting">{{ t('Open path') }}</button>
          </form>
          <p v-if="pickerError" class="action-result action-result--error" role="alert">{{ t(pickerError) }}</p>
          <div class="action-row settings-actions">
            <button
              type="button"
              class="btn-small"
              :disabled="!folderListing || browsing || inspecting || Boolean(browseError) || listStale"
              @click="inspectFolder()"
            >{{ inspecting ? t('Checking folder…') : t('Use this folder') }}</button>
            <button v-if="browseError" type="button" class="btn-secondary btn-small" @click="browse(browseError)">{{ t('Try again') }}</button>
            <button type="button" class="btn-secondary btn-small" @click="closePicker">{{ t('Cancel') }}</button>
          </div>
        </template>
        <div v-else class="action-row settings-actions">
          <button ref="choose" type="button" class="btn-small" :disabled="busy" @click="openPicker">{{ t('Choose folder') }}</button>
        </div>
      </div>
      <p v-else ref="atLimit" class="hint hint--compact" role="status" tabindex="-1">
        {{ t('You can connect up to {count} shared brains. Remove one to add another.').replace('{count}', String(MAX_SHARED_BRAINS)) }}
      </p>
    </template>
  </div>
</template>

<script setup lang="ts">
import { t } from '../../i18n'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import DirectoryNavigation, { type DirectoryListing } from '../DirectoryNavigation.vue'
import { hasNativeFolderPicker, pickNativeFolder } from '../../lib/nativeFolder'
import { isDesktopClient } from '../../lib/pwaPlatform'
import { api } from '../../lib/api'
import { askConfirm } from '../../lib/confirm'
import { apiErrorMessage } from '../../lib/errorMessage'
import { MAX_SHARED_BRAINS, SHARED_BRAIN_PRIVACY, sharedBrainSetup, sharedBrainStatus } from '../../lib/sharedBrain'
import { useProjectStore } from '../../stores/projects'
import SettingsListSkeleton from './SettingsListSkeleton.vue'
import SharedBrainRoutingFields from './SharedBrainRoutingFields.vue'
import type { SharedBrainPreview, SharedBrainRouting, SharedBrainRow, SharedBrainState, SharedBrainsResponse } from '../../lib/types'

// The card owns its data: it reads the linked brains on mount and whenever the
// active workspace changes, and saves the whole list through the workspace
// PATCH. Nothing here polls or runs an update; the engine does that.

const projectStore = useProjectStore()
const workspace = computed(() => projectStore.activeWorkspace)

const brains = ref<SharedBrainState[] | null>(null)
const loading = ref(false)
const loadError = ref('')
const saving = ref(false)
// True from a successful save until a re-read succeeds: the list on screen is then
// older than the workspace, so adding or removing from it would resend a stale list.
const listStale = ref(false)
const saveError = ref('')
const revision = ref('')
const choose = ref<HTMLButtonElement | null>(null)
const saveAlert = ref<HTMLElement | null>(null)
const atLimit = ref<HTMLElement | null>(null)
const pickerHeading = ref<HTMLElement | null>(null)
const review = ref<HTMLElement | null>(null)
const folderListing = ref<DirectoryListing | null>(null)
const directPath = ref('')
const candidate = ref<SharedBrainPreview | null>(null)
let reviewedRevision = ''
const picking = ref(false)
// The Mac app has its folder panel only on its own engine's window.
const remoteMac = isDesktopClient() && !hasNativeFolderPicker()
const browsing = ref(false)
const inspecting = ref(false)
const pickerError = ref('')
const browseError = ref('')
const automaticUpdates = ref(false)
const editing = ref('')
const editor = ref<InstanceType<typeof SharedBrainRoutingFields>[]>([])
let editButton: HTMLButtonElement | null = null
const limited = ref(true)
const draft = ref<SharedBrainRouting>({ project_ids: [] })
const opening = ref('')
const selections = ref<Record<string, string>>({})
const busy = computed(() => saving.value || listStale.value || picking.value || !!editing.value || !!opening.value)
const cannotSubmit = computed(() => saving.value || listStale.value || (limited.value && !draft.value.project_ids?.length))
watch(automaticUpdates, enabled => {
  if (!enabled && candidate.value) draft.value.git_push = false
})
let ticket = 0
let pickerTicket = 0
let workspaceEpoch = 0

function statusOf(brain: SharedBrainState) {
  const status = sharedBrainStatus(brain)
  const text = status.text.startsWith('Updated ')
    ? t('Updated {time}').replace('{time}', () => status.text.slice('Updated '.length))
    : t(status.text)
  return { ...status, text }
}

function draftLabel(brain: SharedBrainState) {
  return brain.setup === 'existing' ? t('Open review draft') : t('Open setup draft')
}

function setupProjects(brain: SharedBrainState) {
  if (!projectStore.workspaceScopeReady || !brain.enabled || brain.problem || brain.missing || brain.origin_changed) return []
  return projectStore.workspaceProjects.filter(project =>
    !brain.project_ids?.length || brain.project_ids.includes(project.project_id))
}

function setupProject(brain: SharedBrainState) {
  const projects = setupProjects(brain)
  const preferred = selections.value[brain.path] ?? projectStore.generalProject()?.project_id
  return projects.find(project => project.project_id === preferred) ?? projects[0]
}

async function openSetup(brain: SharedBrainState) {
  const project = setupProject(brain)
  if (busy.value || !project) return
  const epoch = workspaceEpoch
  const ws = workspace.value
  const expected = revision.value
  const current = () => epoch === workspaceEpoch && ws === workspace.value && revision.value === expected
    && setupProject(brain)?.project_id === project.project_id
  opening.value = brain.path
  saveError.value = ''
  try {
    const latest = await api.get<SharedBrainsResponse>(`/api/workspaces/${encodeURIComponent(ws)}/shared-brains`)
    if (!current()) return
    const linked = latest.shared_brains.find(row => row.path === brain.path && row.name === brain.name)
    if (latest.revision !== expected || !linked || !setupProjects(linked).some(p => p.project_id === project.project_id)) {
      await refreshConflict(new Error(t('Shared brains changed. Review the refreshed list and try again.')), epoch)
      return
    }
    const seed = t('Inspect the shared brain “{name}” and check its setup status. If it is empty or unfinished, propose a setup and ask me to confirm the public purpose, audience, project scope, conventions and examples. Otherwise, explain how to use its existing structure and suggest fixes for conflicts, duplicates, stale notes and missing links. Keep private settings private. Wait for my approval before writing or publishing anything.')
      .replace('{name}', () => brain.name)
    await projectStore.createChat(project.project_id, `${t('Shared brains')} · ${brain.name}`, seed, undefined, {
      requireNew: true, manualApproval: true, shouldOpen: current,
      shouldSeed: chat => current() && chat.project_id === project.project_id && !chat.archived && !chat.session_id
        && !chat.user_turn_count && !chat.discussion_reused,
    })
  } catch (error) {
    if (epoch === workspaceEpoch) saveError.value = apiErrorMessage(error, 'Could not open the chat draft.')
  } finally {
    if (epoch === workspaceEpoch) opening.value = ''
  }
}

const projectLabels = computed(() => {
  const counts = new Map<string, number>()
  for (const { name } of projectStore.workspaceProjects) counts.set(name, (counts.get(name) ?? 0) + 1)
  return new Map(projectStore.workspaceProjects.map(({ project_id, name }) =>
    [project_id, counts.get(name)! > 1 ? `${name} · ${project_id}` : name]))
})

function projectLabel(id: string) {
  return projectLabels.value.get(id) ?? `${t('Unavailable project')} · ${id}`
}

function scopeLabel(brain: SharedBrainState): string {
  return brain.project_ids?.length
    ? brain.project_ids.map(projectLabel).join(', ')
    : t('Entire workspace')
}

function routing({ project_ids, purpose, audience, include_topics, exclude_topics, git_push }: SharedBrainRouting): SharedBrainRouting {
  return { project_ids, purpose, audience, include_topics, exclude_topics, git_push }
}

function draftRouting(): SharedBrainRouting {
  return { ...draft.value, project_ids: limited.value ? draft.value.project_ids : [] }
}

async function editBrain(brain: SharedBrainState, event: MouseEvent) {
  // The Mac folder panel stays open beside this page. Drop its late answer: both forms share one draft.
  ++pickerTicket
  editButton = event.currentTarget as HTMLButtonElement
  editing.value = brain.path
  saveError.value = ''
  draft.value = { ...routing(brain), project_ids: [...(brain.project_ids ?? [])] }
  limited.value = !!brain.project_ids?.length
  await nextTick()
  editor.value[0]?.$el.querySelector('input:checked')?.focus()
}

async function closeEdit() {
  resetPicker()
  saveError.value = ''
  await nextTick()
  editButton?.focus()
}

async function confirmExpansion(name: string, added?: string[]) {
  const audience = added ? added.map(projectLabel).join(', ') : t('All projects in this workspace, including future projects.')
  return askConfirm(t('Chats in these projects will receive “{name}” as a reference:').replace('{name}', () => name)
    + '\n' + audience, { title: t('Expand chat scope?'), confirmLabel: t('Confirm') })
}

async function saveEdit() {
  if (!editing.value || cannotSubmit.value) return
  const brain = brains.value?.find(row => row.path === editing.value)
  if (!brain) return
  const epoch = workspaceEpoch
  const expected = revision.value
  const changes = draftRouting()
  if (brain.project_ids?.length) {
    const added = changes.project_ids?.filter(id => !brain.project_ids!.includes(id))
    if (!limited.value || added?.length) {
      if (!await confirmExpansion(brain.name, limited.value ? added : undefined)) return
      if (epoch !== workspaceEpoch || editing.value !== brain.path || cannotSubmit.value) return
    }
  }
  const rows = currentRows().map(row => row.path === brain.path ? { ...row, ...changes } : row)
  if (!await save(rows, expected)) return
  resetPicker()
  await load()
  await nextTick()
  if (epoch === workspaceEpoch) editButton?.focus()
}

/** The rows a save sends, preserving the kind returned by the engine. */
function currentRows(): SharedBrainRow[] {
  return (brains.value ?? []).map((brain) => ({
    path: brain.path, name: brain.name, kind: brain.kind ?? 'git', enabled: brain.enabled,
    ...routing(brain),
  }))
}

function kindLabel(brain: SharedBrainState): string {
  return brain.kind === 'folder' ? 'Folder' : 'Git repository'
}

async function load(): Promise<void> {
  const ws = workspace.value
  const mine = ++ticket
  loading.value = true
  try {
    const res = await api.get<SharedBrainsResponse>(`/api/workspaces/${encodeURIComponent(ws)}/shared-brains`)
    if (mine !== ticket) return
    if (!res?.revision) throw new Error('The engine did not provide a shared brain revision.')
    brains.value = res.shared_brains
    revision.value = res.revision
    loadError.value = ''
    listStale.value = false
  } catch (e) {
    if (mine !== ticket) return
    loadError.value = apiErrorMessage(e, 'The request failed.')
  } finally {
    if (mine === ticket) loading.value = false
  }
}

async function refreshConflict(error: unknown, epoch: number): Promise<void> {
  saveError.value = apiErrorMessage(error, 'Shared brains changed. Review the refreshed list and try again.')
  listStale.value = true
  resetPicker()
  await load()
  await nextTick()
  if (epoch === workspaceEpoch) saveAlert.value?.focus()
}

async function save(rows: SharedBrainRow[], expected = revision.value): Promise<boolean> {
  if (!expected) return false
  const ws = workspace.value
  const epoch = workspaceEpoch
  saving.value = true
  saveError.value = ''
  try {
    await projectStore.updateWorkspace(ws, {
      shared_brains: rows,
      shared_brains_if: expected,
    })
    if (epoch !== workspaceEpoch) return false
    listStale.value = true
    return true
  } catch (e) {
    if (epoch === workspaceEpoch) {
      saveError.value = apiErrorMessage(e, 'The shared brains could not be saved.')
      if ((e as { status?: number } | null)?.status === 409) {
        await refreshConflict(e, epoch)
      }
    }
    return false
  } finally {
    if (epoch === workspaceEpoch) saving.value = false
  }
}

function resetPicker(): void {
  ++pickerTicket
  editing.value = ''
  draft.value = { project_ids: [] }
  limited.value = true
  picking.value = false
  folderListing.value = null
  directPath.value = ''
  candidate.value = null
  reviewedRevision = ''
  browsing.value = false
  inspecting.value = false
  pickerError.value = ''
  browseError.value = ''
  automaticUpdates.value = false
}

async function closePicker(): Promise<void> {
  resetPicker()
  saveError.value = ''
  await nextTick()
  choose.value?.focus()
}

/** A new folder starts a new link. Until one is chosen, the open form keeps its answers. */
function startPicking(): void {
  draft.value = { project_ids: [] }
  limited.value = true
  candidate.value = null
  automaticUpdates.value = false
  saveError.value = ''
  picking.value = true
}

async function openPicker(): Promise<void> {
  if (hasNativeFolderPicker()) {
    const mine = ++pickerTicket
    let path: string | null | undefined
    try { path = await pickNativeFolder() } catch { /* Keep the host browser available. */ }
    if (mine !== pickerTicket || path === null) return
    if (path) {
      startPicking()
      await inspectFolder(path)
      if (pickerError.value) directPath.value = path
      return
    }
  }
  startPicking()
  if (!folderListing.value) void browse('~')
  await nextTick()
  pickerHeading.value?.focus()
}

async function browse(path: string, typed = false): Promise<void> {
  if (browsing.value || inspecting.value) return
  const mine = ++pickerTicket
  browsing.value = true
  pickerError.value = ''
  browseError.value = ''
  try {
    // Terminal puts a backslash before any space or punctuation in a dragged
    // path (iCloud's folder has two ~). Picker entries are literal.
    const folder = typed && path.startsWith('/') ? path.replace(/\\([^A-Za-z0-9])/g, '$1') : path
    const listing = await api.get<DirectoryListing>(`/api/shared-brain-folders?path=${encodeURIComponent(folder)}`)
    if (mine === pickerTicket) {
      folderListing.value = listing
      if (typed && directPath.value === path) {
        directPath.value = ''
        pickerHeading.value?.focus()
      }
    }
  } catch (e) {
    if (mine === pickerTicket) {
      browseError.value = path
      pickerError.value = apiErrorMessage(e, 'Could not read this folder.')
    }
  } finally {
    if (mine === pickerTicket) browsing.value = false
  }
}

async function inspectFolder(path = folderListing.value?.path): Promise<void> {
  if (!path || browsing.value || inspecting.value || listStale.value) return
  const mine = ++pickerTicket
  const epoch = workspaceEpoch
  const expected = revision.value
  inspecting.value = true
  pickerError.value = ''
  try {
    const result = await api.get<SharedBrainPreview>(
      `/api/workspaces/${encodeURIComponent(workspace.value)}/shared-brains/preview`
        + `?${new URLSearchParams({ path, revision: expected })}`,
    )
    if (mine !== pickerTicket) return
    candidate.value = result
    reviewedRevision = expected
    await nextTick()
    review.value?.focus()
  } catch (e) {
    if (mine === pickerTicket) {
      if ((e as { status?: number } | null)?.status === 409) await refreshConflict(e, epoch)
      else pickerError.value = apiErrorMessage(e, 'Could not check this folder.')
    }
  } finally {
    if (mine === pickerTicket) inspecting.value = false
  }
}

async function linkFolder(): Promise<void> {
  const selected = candidate.value
  const epoch = workspaceEpoch
  if (!selected || cannotSubmit.value) return
  const row: SharedBrainRow = { path: selected.path, name: selected.name, kind: 'folder', ...draftRouting() }
  if (automaticUpdates.value && selected.sync) {
    row.kind = 'git'
    row.sync_approval = selected.sync.approval
  }
  if (!limited.value && !await confirmExpansion(selected.name)) return
  if (epoch !== workspaceEpoch || candidate.value !== selected || cannotSubmit.value) return
  const ok = await save([...currentRows(), row], reviewedRevision)
  if (!ok) return
  resetPicker()
  await load()
  await nextTick()
  if (epoch === workspaceEpoch) (choose.value ?? atLimit.value)?.focus()
}

async function toggleBrain(brain: SharedBrainState): Promise<void> {
  if (saving.value || listStale.value) return
  const rows = currentRows().map((row) => (row.path === brain.path ? { ...row, enabled: !brain.enabled } : row))
  if (await save(rows)) await load()
}

async function removeBrain(brain: SharedBrainState): Promise<void> {
  if (saving.value || listStale.value) return
  const epoch = workspaceEpoch
  const ok = await askConfirm(
    t('Disconnect {name}? Only this brain is disconnected. The folder, the other shared brains and your private notes are left untouched.').replace('{name}', () => brain.name),
    { title: t('Disconnect this shared brain?'), confirmLabel: t('Remove'), destructive: true },
  )
  if (!ok || epoch !== workspaceEpoch || saving.value || listStale.value) return
  const rows = currentRows().filter((row) => row.path !== brain.path)
  const ok2 = await save(rows)
  if (ok2) await load()
}

onMounted(load)
onBeforeUnmount(() => { ++workspaceEpoch; ++ticket; resetPicker() })
watch(workspace, () => {
  // Another workspace's list must never stand in for this one's.
  ++workspaceEpoch
  opening.value = ''
  selections.value = {}
  resetPicker()
  brains.value = null
  loadError.value = ''
  listStale.value = false
  saving.value = false
  saveError.value = ''
  revision.value = ''
  void load()
})
</script>


<style scoped>
.shared-brain-list { list-style: none; margin: var(--space-2) 0 0; padding: 0; display: grid; gap: var(--space-3); }
.shared-brain-row {
  padding: var(--space-3);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  min-width: 0;
}
.shared-brain-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2); }
.shared-brain-actions { display: flex; flex-wrap: wrap; gap: var(--space-3); }
.shared-brain-actions .set-link { color: var(--fg); text-decoration: underline; text-underline-offset: 3px; }
.shared-brain-setup { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); margin-top: var(--space-3); font-size: var(--text-sm); overflow-wrap: anywhere; }
.shared-brain-setup label { display: flex; flex: 1 1 14rem; min-width: 0; gap: var(--space-2); align-items: center; }
.shared-brain-setup .routine-select { flex: 1; min-width: 0; }
.shared-brain-name { margin: 0; color: var(--fg); font-size: var(--text-sm); font-weight: 600; overflow-wrap: anywhere; }
.shared-brain-identity,
.shared-brain-path {
  margin: var(--space-1) 0 0;
  color: var(--fg2);
  font-size: var(--text-sm);
  overflow-wrap: anywhere;
}
.shared-brain-path { font-family: var(--font-mono); }
.shared-brain-scope { margin: var(--space-2) 0; font-size: var(--text-sm); overflow-wrap: anywhere; }
.shared-brain-kind { margin: var(--space-1) 0 0; color: var(--fg2); font-size: var(--text-xs); overflow-wrap: anywhere; }
.shared-brain-row .shared-brain-review { margin-top: var(--space-3); border-top: 1px solid var(--border); padding-top: var(--space-3); }
.shared-brain-status { margin: var(--space-2) 0 0; font-size: var(--text-sm); line-height: 1.5; overflow-wrap: anywhere; }
.shared-brain-status--ok { color: var(--fg); }
.shared-brain-status--warn { color: var(--warning); }
.shared-brain-status--error { color: var(--error-text); }
.shared-brain-stale { margin: 0 0 var(--space-2); }
.shared-brain-form, .shared-brain-review { display: grid; gap: var(--space-3); min-width: 0; }
.shared-brain-form { margin-top: var(--space-3); }
.shared-brain-direct { display: flex; flex-wrap: wrap; align-items: end; gap: var(--space-2); }
.shared-brain-direct label { flex: 1 1 12rem; min-width: 0; }
.shared-brain-direct input { display: block; width: 100%; }
.shared-brain-sync { display: flex; align-items: flex-start; gap: var(--space-2); font-size: var(--text-sm); }
.shared-brain-sync input { flex: none; accent-color: var(--accent); }
.shared-brain-sync .hint { display: block; margin: var(--space-1) 0 0; overflow-wrap: anywhere; }
@media (pointer: coarse) {
  .shared-brain-direct input { min-height: var(--touch); font-size: 16px; }
  .shared-brain-sync { min-height: var(--touch); min-width: var(--touch); }
  .shared-brain-head .set-link,
  #settings-shared-brains .shared-brain-setup .btn-small,
  #settings-shared-brains .shared-brain-review .btn-small,
  .shared-brain-form .btn-small { min-height: var(--touch); min-width: var(--touch); }
}
</style>
