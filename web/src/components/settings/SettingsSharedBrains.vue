<template>
  <div id="settings-shared-brains" class="card">
    <div class="settings-card-header">
      <p class="section-title">{{ t('Shared brains') }}</p>
      <p class="hint">{{ t(SHARED_BRAIN_PRIVACY) }}</p>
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
            <div class="shared-brain-actions">
              <button
                type="button"
                class="set-link"
                :disabled="saving || listStale"
                :aria-pressed="brain.enabled ? 'true' : 'false'"
                :aria-label="`${brain.enabled ? t('Turn off') : t('Turn on')} ${brain.name}`"
                @click="toggleBrain(brain)"
              >{{ brain.enabled ? t('Turn off') : t('Turn on') }}</button>
              <button
                type="button"
                class="set-link"
                :disabled="saving || listStale"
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
          <p class="shared-brain-kind">{{ t(kindLabel(brain)) }}</p>
          <p
            class="shared-brain-status"
            :class="`shared-brain-status--${statusOf(brain).tone}`"
          >
            {{ statusOf(brain).text }}
          </p>
          <p v-if="statusOf(brain).detail" class="hint hint--compact">{{ t(statusOf(brain).detail) }}</p>
          <p v-if="brain.kind !== 'folder'" class="hint hint--compact">
            <span v-if="brain.branch">{{ t('Branch') }} {{ brain.branch }}</span>
            <span v-if="brain.branch"> · </span>
            <span v-if="brain.head">{{ t('Checked-out commit') }} {{ brain.head }}</span>
            <span v-else>{{ t('Checked-out commit unknown') }}</span>
            <span v-if="brain.dirty"> · {{ t('Local changes') }}</span>
          </p>
        </li>
      </ul>
      <p v-else class="hint">{{ t('No shared brains are linked to this workspace yet.') }}</p>

      <p v-if="saveError" ref="saveAlert" class="action-result action-result--error" role="alert" tabindex="-1">{{ t(saveError) }}</p>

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
          <div class="action-row settings-actions">
            <button type="submit" class="btn-small" :disabled="saving || listStale">
              {{ saving ? t('Linking…') : t('Link folder') }}
            </button>
            <button type="button" class="btn-secondary btn-small" :disabled="saving" @click="openPicker">
              {{ t('Change folder') }}
            </button>
            <button type="button" class="btn-secondary btn-small" :disabled="saving" @click="closePicker">{{ t('Cancel') }}</button>
          </div>
        </form>
        <template v-else-if="picking">
          <p ref="pickerHeading" class="hint hint--compact" tabindex="-1">{{ t('Choose a folder on the computer running Ciaobot.') }}</p>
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
          <button ref="choose" type="button" class="btn-small" :disabled="saving || listStale" @click="openPicker">{{ t('Choose folder') }}</button>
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
import { api } from '../../lib/api'
import { askConfirm } from '../../lib/confirm'
import { apiErrorMessage } from '../../lib/errorMessage'
import { MAX_SHARED_BRAINS, SHARED_BRAIN_PRIVACY, sharedBrainStatus } from '../../lib/sharedBrain'
import { useProjectStore } from '../../stores/projects'
import SettingsListSkeleton from './SettingsListSkeleton.vue'
import type { SharedBrainPreview, SharedBrainRow, SharedBrainState, SharedBrainsResponse } from '../../lib/types'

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
const browsing = ref(false)
const inspecting = ref(false)
const pickerError = ref('')
const browseError = ref('')
const automaticUpdates = ref(false)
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

/** The rows a save sends, preserving the kind returned by the engine. */
function currentRows(): SharedBrainRow[] {
  return (brains.value ?? []).map((brain) => ({
    path: brain.path, name: brain.name, kind: brain.kind ?? 'git', enabled: brain.enabled,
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

async function openPicker(): Promise<void> {
  if (hasNativeFolderPicker()) {
    const mine = ++pickerTicket
    let path: string | null | undefined
    try { path = await pickNativeFolder() } catch { /* Keep the host browser available. */ }
    if (mine !== pickerTicket || path === null) return
    if (path) {
      candidate.value = null
      automaticUpdates.value = false
      saveError.value = ''
      picking.value = true
      await inspectFolder(path)
      if (pickerError.value) directPath.value = path
      return
    }
  }
  candidate.value = null
  automaticUpdates.value = false
  saveError.value = ''
  picking.value = true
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
    // Terminal escapes spaces and punctuation in dragged paths. Picker entries are literal.
    const folder = typed && path.startsWith('/') ? path.replace(/\\([ ()&'"[\]#$!;\\])/g, '$1') : path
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
  if (!selected || saving.value || listStale.value) return
  const row: SharedBrainRow = { path: selected.path, name: selected.name, kind: 'folder' }
  if (automaticUpdates.value && selected.sync) {
    row.kind = 'git'
    row.sync_approval = selected.sync.approval
  }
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
onBeforeUnmount(resetPicker)
watch(workspace, () => {
  // Another workspace's list must never stand in for this one's.
  ++workspaceEpoch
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
.shared-brain-name { margin: 0; color: var(--fg); font-size: var(--text-sm); font-weight: 600; overflow-wrap: anywhere; }
.shared-brain-identity,
.shared-brain-path {
  margin: var(--space-1) 0 0;
  color: var(--fg2);
  font-size: var(--text-sm);
  overflow-wrap: anywhere;
}
.shared-brain-path { font-family: var(--font-mono); }
.shared-brain-kind { margin: var(--space-1) 0 0; color: var(--fg2); font-size: var(--text-xs); }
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
  .shared-brain-form .btn-small { min-height: var(--touch); min-width: var(--touch); }
}
</style>
