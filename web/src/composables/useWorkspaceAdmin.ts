import { formatLocale, t } from '../i18n'
import { computed, nextTick, onScopeDispose, ref, watch, type InjectionKey, type Ref } from 'vue'
import { useRouter } from 'vue-router'
import { apiErrorMessage, errorMessage } from '../lib/errorMessage'
import { askConfirm } from '../lib/confirm'
import { archiveConfirmMessage, restoreConfirmMessage, restoredMessage } from '../lib/workspaceArchive'
import { useProjectStore } from '../stores/projects'
import {
  DEFAULT_WORKSPACE_COLOR,
  normalizeWorkspaceColor,
  type WorkspaceColorId,
} from '../lib/workspaceColors'
import { normalizeOverrides } from '../lib/workspaceOverrides'
import { normalizeClaudeTrim, type ClaudeTrimOverrides } from '../lib/claudeTrim'
import type { ArchivedWorkspace, ProviderOverrides, WorkspaceInfo, WorkspaceProvider } from '../lib/types'

// The per-workspace admin state behind Settings: the workspace registry as
// editable forms, the save/archive/restore actions, and the dirty tracking.
// SettingsView calls this once and provides it; the workspace pages inject it,
// so one load and one set of drafts serves every page that edits a workspace.

export type WorkspaceForm = {
  name: string
  vault_root: string
  default_provider: WorkspaceProvider
  disallowed_tools: string
  color: WorkspaceColorId
  // Sparse per-provider overrides of the engine defaults; always built with
  // normalizeOverrides/setOverride so JSON.stringify(form) stays a stable dirty check.
  provider_overrides: ProviderOverrides
  // Sparse Claude context-trim overrides (option key -> trimmed); always built with
  // normalizeClaudeTrim/setTrimmed so JSON.stringify(form) stays a stable dirty check.
  claude_trim: ClaudeTrimOverrides
}

export function useWorkspaceAdmin(deps: {
  notifySaved: (body: string, title?: string) => void
  notifyFailed: (title: string, detail: string) => void
}) {
  const { notifySaved, notifyFailed } = deps
  const projectStore = useProjectStore()
  const router = useRouter()
  const workspaceProviderFieldLabel = 'Agent CLI/Runtime'

  const workspacesLoaded = ref(false)
  const workspacesError = ref('')
  const workspaceRegistryStale = ref(false)
  let workspaceRegistryGeneration = 0
  function invalidateWorkspaceDraft(): void {
    workspaceRegistryGeneration++
    workspaceRegistryStale.value = true
  }
  const workspacesSaving = ref<string | null>(null)
  const workspacesResult = ref('')
  const archivingWorkspace = ref<string | null>(null)
  const primaryWorkspace = ref<string | null>(null)
  const archivedWorkspaces = ref<ArchivedWorkspace[]>([])
  const archivedLoading = ref(false)
  const archivedLoadError = ref('')
  const restoringArchiveId = ref<string | null>(null)
  const showNewWorkspace = ref(false)

  function defaultWorkspaceProvider(): WorkspaceProvider {
    return projectStore.workspaceProviderOptions[0]?.value || 'claude'
  }

  function blankWorkspaceForm(): WorkspaceForm {
    return {
      name: '',
      vault_root: '',
      default_provider: defaultWorkspaceProvider(),
      disallowed_tools: '',
      color: DEFAULT_WORKSPACE_COLOR,
      provider_overrides: {},
      claude_trim: {},
    }
  }

  function normalizeWorkspaceProvider(value: unknown): WorkspaceProvider {
    // A stored provider outside the current registry (for example the removed
    // pre-refactor "ollama") would render a native select with no selected
    // option. Keep the form on a registry value so it can be saved cleanly.
    const storedProvider = typeof value === 'string' ? value.trim() : ''
    return projectStore.workspaceProviderOptions.some((option) => option.value === storedProvider)
      ? storedProvider
      : defaultWorkspaceProvider()
  }

  function workspaceToForm(ws: WorkspaceInfo): WorkspaceForm {
    return {
      name: ws.name,
      vault_root: ws.vault_root || '',
      default_provider: normalizeWorkspaceProvider(ws.default_provider),
      disallowed_tools: Array.isArray(ws.disallowed_tools) ? ws.disallowed_tools.join(', ') : '',
      color: normalizeWorkspaceColor(ws.color),
      provider_overrides: normalizeOverrides(ws.provider_overrides),
      claude_trim: normalizeClaudeTrim(ws.claude_trim),
    }
  }

  const workspaceForms = ref<WorkspaceForm[]>([])
  // An acknowledged PATCH remains tied to its submitted form until a
  // successful, current registry read reconciles that exact draft.
  const acknowledgedDrafts = new WeakMap<WorkspaceForm, { content: string; nameDraft: string }>()
  const newWorkspaceForm = ref<WorkspaceForm>(blankWorkspaceForm())

  // The baseline is the saved form, so Save appears only once something
  // actually changed.
  const workspaceBaseline = ref<Record<string, string>>({})
  // The Name field of the active workspace. It is a draft kept beside
  // `form.name`, not bound to it: `form.name` is the form's identity (baseline,
  // key, PATCH path), and changing it mid-edit would re-key the card and lose focus.
  const workspaceNameDraft = ref('')
  const removedWorkspaceDrafts = ref<Array<{ name: string; content: string }>>([])

  // Shown on the Overview when a created workspace could not be opened
  // because unsaved changes to the active one were kept.
  const workspaceLinkStatus = ref('')

  function workspaceDirty(form: WorkspaceForm): boolean {
    const saved = workspaceBaseline.value[form.name]
    if (saved === undefined) return false
    if (form.name === projectStore.activeWorkspace && workspaceNameDraft.value.trim() !== form.name) return true
    return saved !== JSON.stringify(form)
  }

  function discardWorkspace(name: string): void {
    const saved = workspaceBaseline.value[name]
    const index = workspaceForms.value.findIndex((f) => f.name === name)
    if (saved !== undefined && index >= 0) {
      workspaceForms.value[index] = JSON.parse(saved) as WorkspaceForm
    }
    workspaceNameDraft.value = name
  }

  // The provider label, the one-line summary on the All workspaces rows.
  function workspaceSummary(form: WorkspaceForm): string {
    return workspaceProviderOptions.value.find((option) => option.value === form.default_provider)?.label
      || form.default_provider
  }

  const workspaceProviderOptions = computed(() =>
    projectStore.workspaceProviderOptions.length
      ? projectStore.workspaceProviderOptions
      : [{ value: 'claude' as WorkspaceProvider, label: 'Claude' }]
  )

  function disallowedToolsPayload(raw: string): string[] | null {
    const cleaned = raw.trim()
    if (!cleaned) return null
    return cleaned.split(',').map((s) => s.trim()).filter(Boolean)
  }

  async function fetchWorkspacesList() {
    const generation = ++workspaceRegistryGeneration
    if (workspacesLoaded.value) workspaceRegistryStale.value = true
    workspacesError.value = ''
    try {
      const res = await projectStore.fetchWorkspaces()
      if (generation !== workspaceRegistryGeneration) return
      primaryWorkspace.value = res?.primary ?? null
      const active = workspaceForms.value.find(form => form.name === projectStore.activeWorkspace)
      const savedDraft = active ? acknowledgedDrafts.get(active) : undefined
      const sameSubmittedDraft = !!active && !!savedDraft
      const laterEdit = sameSubmittedDraft
        && (JSON.stringify(active) !== savedDraft.content || workspaceNameDraft.value !== savedDraft.nameDraft)
      const keepDraft = active && (laterEdit || (!sameSubmittedDraft && workspaceDirty(active)))
      const baseline = workspaceBaseline.value
      const fresh = projectStore.workspaces.map(workspaceToForm)
      const retainedBaseline = laterEdit ? savedDraft!.content : active ? baseline[active.name] : undefined
      workspaceForms.value = fresh.map(form => keepDraft && form.name === active.name ? active : form)
      workspaceBaseline.value = Object.fromEntries(fresh.map(form => [
        form.name, keepDraft && form.name === active.name ? (retainedBaseline ?? JSON.stringify(form)) : JSON.stringify(form),
      ]))
      newWorkspaceForm.value.default_provider = normalizeWorkspaceProvider(newWorkspaceForm.value.default_provider)
      const freshActive = fresh.find(form => form.name === active?.name)
      workspaceRegistryStale.value = !!keepDraft && (!freshActive || JSON.stringify(freshActive) !== retainedBaseline)
      if (active && savedDraft && freshActive) acknowledgedDrafts.delete(active)
    } catch (e) {
      if (generation === workspaceRegistryGeneration) workspacesError.value = t('Failed to load workspaces: {error}').replace('{error}', () => errorMessage(e))
    } finally {
      if (generation === workspaceRegistryGeneration) workspacesLoaded.value = true
    }
  }

  function renameConfirmMessage(from: string, to: string): string {
    const message = t('Rename "{from}" to "{to}". Projects and automations keep their ids and follow the new name.')
      .replace(/\{(from|to)\}/g, (_, key) => key === 'from' ? from : to)
    // Without a workspace named `personal`, the first one in the list is the
    // main workspace, and a rename keeps its place in the list (#1188).
    const first = projectStore.workspaceOptions[0]?.name
    if (from === 'personal' && first !== from) return `${message} ${t('"{name}" becomes the main workspace.').replace('{name}', () => first ?? '')}`
    // A workspace named `personal` is the main one whatever its place in the list.
    if (to === 'personal' && (primaryWorkspace.value ?? first) !== from) return `${message} ${t('It becomes the main workspace.')}`
    return message
  }

  async function saveWorkspace(name: string) {
    if (workspaceRegistryStale.value) return
    const form = workspaceForms.value.find((f) => f.name === name)
    if (!form) return
    const saved = JSON.parse(workspaceBaseline.value[name]) as WorkspaceForm
    const target = workspaceNameDraft.value.trim()
    const generation = workspaceRegistryGeneration
    const content = JSON.stringify(form)
    const nameDraft = workspaceNameDraft.value
    const renaming = target !== name
    // An empty name would otherwise be read by the server as "no rename" and
    // dropped silently, so refuse it here.
    if (renaming && !target) {
      workspacesResult.value = t('Enter a workspace name.')
      return
    }
    if (renaming && !await askConfirm(renameConfirmMessage(name, target), {
      title: 'Rename workspace',
      confirmLabel: 'Rename',
      destructive: false,
    })) return
    if (workspaceRegistryStale.value || generation !== workspaceRegistryGeneration
      || projectStore.activeWorkspace !== name || workspaceForms.value.find(f => f.name === name) !== form
      || JSON.stringify(form) !== content || workspaceNameDraft.value !== nameDraft) return
    workspacesSaving.value = name
    workspacesResult.value = ''
    try {
      await projectStore.updateWorkspace(name, {
        // Only a changed name is sent; an unchanged save is the plain patch.
        ...(renaming ? { name: target } : {}),
        // Send what the form holds. Overwriting it with the workspace name
        // silently discarded any vault path the user had set, and reset an
        // adopted workspace's `memory-vault/<name>` root to a bare name.
        ...(form.vault_root !== saved.vault_root ? { vault_root: form.vault_root.trim() || target } : {}),
        ...(form.default_provider !== saved.default_provider ? { default_provider: form.default_provider } : {}),
        ...(form.disallowed_tools !== saved.disallowed_tools ? { disallowed_tools: disallowedToolsPayload(form.disallowed_tools) } : {}),
        ...(form.color !== saved.color ? { color: form.color } : {}),
        // Sent whole only when changed; an emptied map goes as {} and clears.
        ...(JSON.stringify(form.provider_overrides) !== JSON.stringify(saved.provider_overrides)
          ? { provider_overrides: form.provider_overrides }
          : {}),
        // Sent whole only when changed; Reset to defaults goes as {} and clears.
        ...(JSON.stringify(form.claude_trim) !== JSON.stringify(saved.claude_trim)
          ? { claude_trim: form.claude_trim }
          : {}),
      })
      acknowledgedDrafts.set(form, { content, nameDraft })
      notifySaved(renaming ? t('Workspace "{from}" renamed to "{to}".').replace(/\{(from|to)\}/g, (_, key) => key === 'from' ? name : target) : t('Workspace "{name}" saved.').replace('{name}', () => name), t('Workspaces'))
      await fetchWorkspacesList()
    } catch (e) {
      const detail = apiErrorMessage(e, t('The workspace could not be saved.'))
      workspacesResult.value = t('Error: {error}').replace('{error}', () => detail)
      notifyFailed(t('Workspace "{name}" not saved').replace('{name}', () => name), detail)
    } finally {
      workspacesSaving.value = null
    }
  }

  async function createNewWorkspace() {
    const form = newWorkspaceForm.value
    if (!form.name.trim()) {
      workspacesResult.value = t('Enter a workspace name.')
      return
    }
    workspacesSaving.value = 'new'
    workspacesResult.value = ''
    let created = ''
    try {
      await projectStore.createWorkspace({
        name: form.name.trim(),
        vault_root: form.name.trim(),
        default_provider: form.default_provider,
        disallowed_tools: disallowedToolsPayload(form.disallowed_tools),
        color: form.color,
      })
      const createdName = form.name.trim()
      notifySaved(t('Workspace "{name}" created.').replace('{name}', () => createdName), t('Workspaces'))
      showNewWorkspace.value = false
      newWorkspaceForm.value = blankWorkspaceForm()
      await fetchWorkspacesList()
      created = createdName
    } catch (e) {
      const detail = apiErrorMessage(e, t('The workspace could not be created.'))
      workspacesResult.value = t('Error: {error}').replace('{error}', () => detail)
      notifyFailed(t('Workspace "{name}" not created').replace('{name}', () => form.name.trim()), detail)
    } finally {
      workspacesSaving.value = null
    }
    // Outside the try: a failed switch is not a failed create.
    if (created && !await openWorkspaceSettings(created)) {
      workspaceLinkStatus.value =
        t('Created "{name}"; your unsaved changes to "{active}" were kept.')
          .replace(/\{(name|active)\}/g, (_, key) => key === 'name' ? created : projectStore.activeWorkspace)
    }
  }

  // Makes `name` the active workspace and opens its Overview. transition:false
  // keeps the user in Settings. A declined discard of an unsaved draft leaves
  // the active workspace unchanged, and then nothing navigates.
  async function openWorkspaceSettings(name: string, hash = ''): Promise<boolean> {
    await projectStore.switchWorkspace(name, { transition: false })
    if (projectStore.activeWorkspace !== name) return false
    await router.push({ path: '/settings/workspace', hash })
    // A repeat Rename (hash already #workspace-name) makes the push a no-op.
    if (hash === '#workspace-name') {
      await nextTick()
      document.getElementById('workspace-name-input')?.focus()
    }
    return true
  }

  // The primary workspace and the last one cannot be archived; the server
  // refuses both, so the button is not offered for them.
  function workspaceArchivable(name: string): boolean {
    return workspaceForms.value.length > 1 && name !== primaryWorkspace.value
  }

  async function archiveWorkspace(name: string) {
    if (name === projectStore.activeWorkspace && !await confirmWorkspaceSwitch(name)) return
    if (!await askConfirm(archiveConfirmMessage(name), {
      title: 'Archive workspace',
      confirmLabel: 'Archive workspace',
      // Recoverable, so not styled as a destructive delete (DESIGN.md).
      destructive: false,
    })) return
    archivingWorkspace.value = name
    workspacesResult.value = ''
    try {
      const res = await projectStore.archiveWorkspace(name)
      const archivedPath = res.archived?.path
      const where = archivedPath ? ` ${t('Files are in {path}.').replace('{path}', () => archivedPath)}` : ''
      notifySaved(t('Workspace "{name}" archived.').replace('{name}', () => name) + where, t('Workspaces'))
      await Promise.all([fetchWorkspacesList(), fetchArchivedWorkspaces()])
    } catch (e) {
      const detail = apiErrorMessage(e, t('The workspace could not be archived.'))
      workspacesResult.value = t('Error: {error}').replace('{error}', () => detail)
      notifyFailed(t('Workspace "{name}" not archived').replace('{name}', () => name), detail)
    } finally {
      archivingWorkspace.value = null
    }
  }

  async function fetchArchivedWorkspaces() {
    archivedLoading.value = true
    archivedLoadError.value = ''
    try {
      archivedWorkspaces.value = await projectStore.fetchArchivedWorkspaces()
    } catch (e) {
      archivedLoadError.value = t('Could not load archived workspaces: {error}').replace('{error}', () => errorMessage(e))
    } finally {
      archivedLoading.value = false
    }
  }

  function formatArchivedAt(iso: string): string {
    const date = new Date(iso)
    if (Number.isNaN(date.getTime())) return iso
    return date.toLocaleString(formatLocale.value, { dateStyle: 'medium', timeStyle: 'short' })
  }

  async function restoreWorkspace(item: ArchivedWorkspace) {
    // The archive's metadata syncs through git like any note, so show what the
    // restore will apply (validated server-side) before applying it.
    if (!await askConfirm(restoreConfirmMessage(item), {
      title: 'Restore workspace',
      confirmLabel: 'Restore workspace',
      destructive: false,
    })) return
    restoringArchiveId.value = item.id
    workspacesResult.value = ''
    try {
      const res = await projectStore.restoreArchivedWorkspace(item.id)
      notifySaved(restoredMessage(item.name, res.restored?.schedules_paused ?? 0), t('Workspaces'))
      await Promise.all([fetchWorkspacesList(), fetchArchivedWorkspaces(), projectStore.fetchAll()])
    } catch (e) {
      const detail = apiErrorMessage(e, t('The workspace could not be restored.'))
      workspacesResult.value = t('Error: {error}').replace('{error}', () => detail)
      notifyFailed(t('Workspace "{name}" not restored').replace('{name}', () => item.name), detail)
    } finally {
      restoringArchiveId.value = null
    }
  }

  // The editor is always open for the active workspace: one form, one name
  // draft. A switch drops the previous workspace's draft so nothing hidden
  // reappears later. Rename follows through the store, so the draft resets to
  // the new name after a saved rename.
  const activeWorkspaceForm = computed(
    () => workspaceForms.value.find((f) => f.name === projectStore.activeWorkspace) ?? null,
  )
  watch(
    () => projectStore.activeWorkspace,
    (next, prev) => {
      if (prev && prev !== next) {
        const form = workspaceForms.value.find(f => f.name === prev)
        const removed = !projectStore.workspaces.some(w => w.name === prev)
        const dirty = form && (workspaceBaseline.value[prev] !== JSON.stringify(form) || workspaceNameDraft.value.trim() !== prev)
        const savedRename = workspacesSaving.value === prev && next === workspaceNameDraft.value.trim() && next !== prev
        if (form && removed && dirty && !savedRename && archivingWorkspace.value !== prev) {
          removedWorkspaceDrafts.value.push({
            name: prev,
            content: JSON.stringify({ ...form, name: prev, workspace_name_draft: workspaceNameDraft.value }, null, 2),
          })
        }
        discardWorkspace(prev)
      }
      workspaceNameDraft.value = next || ''
    },
    { immediate: true, flush: 'sync' },
  )

  // A switch the user starts while the active workspace has unsaved edits asks
  // first and stays put when declined, instead of dropping the draft silently.
  async function confirmWorkspaceSwitch(from: string): Promise<boolean> {
    const form = workspaceForms.value.find((f) => f.name === from)
    if (!form || !workspaceDirty(form)) return true
    return askConfirm(t('Discard unsaved changes to {name}?').replace('{name}', () => from), {
      title: 'Unsaved workspace changes',
      confirmLabel: 'Discard',
      cancelLabel: 'Keep editing',
      destructive: true,
    })
  }
  projectStore.setWorkspaceSwitchGuard(confirmWorkspaceSwitch)
  // Clear only our own guard: a newer instance may already have replaced it.
  onScopeDispose(() => projectStore.clearWorkspaceSwitchGuard(confirmWorkspaceSwitch))

  return {
    workspaceProviderFieldLabel,
    workspacesLoaded,
    workspacesError,
    workspaceRegistryStale,
    invalidateWorkspaceDraft,
    workspacesSaving,
    workspacesResult,
    archivingWorkspace,
    primaryWorkspace,
    archivedWorkspaces,
    archivedLoading,
    archivedLoadError,
    restoringArchiveId,
    showNewWorkspace,
    workspaceForms,
    newWorkspaceForm,
    workspaceBaseline,
    workspaceNameDraft,
    removedWorkspaceDrafts,
    workspaceLinkStatus,
    defaultWorkspaceProvider,
    blankWorkspaceForm,
    normalizeWorkspaceProvider,
    workspaceToForm,
    activeWorkspaceForm,
    workspaceDirty,
    discardWorkspace,
    openWorkspaceSettings,
    workspaceSummary,
    workspaceProviderOptions,
    disallowedToolsPayload,
    fetchWorkspacesList,
    renameConfirmMessage,
    saveWorkspace,
    createNewWorkspace,
    workspaceArchivable,
    archiveWorkspace,
    fetchArchivedWorkspaces,
    formatArchivedAt,
    restoreWorkspace,
  }
}

export type WorkspaceAdmin = ReturnType<typeof useWorkspaceAdmin>
// What SettingsView provides: the admin state plus the shared row-menu helpers
// (one "..." menu open at a time, Esc handled before ChatLayout's handler).
export type WorkspaceAdminContext = WorkspaceAdmin & {
  settingsMenu: Ref<string | null>
  setSettingsMenu: (key: string, open: boolean) => void
  closeSettingsMenuOnEscape: (event: KeyboardEvent) => void
}
export const WORKSPACE_ADMIN_KEY: InjectionKey<WorkspaceAdminContext> = Symbol('workspace-admin')
