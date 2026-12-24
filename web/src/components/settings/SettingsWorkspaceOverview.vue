<template>
  <p v-if="workspaceLinkStatus" class="hint hint--warn workspace-link-status" role="status">{{ workspaceLinkStatus }}</p>
  <SettingsWorkspaceOverviewSkeleton v-if="!workspacesLoaded" :page="page" />
  <div v-if="workspacesLoaded && workspacesError" class="card">
    <p class="hint hint--warn" role="alert">{{ workspacesError }}</p>
    <button type="button" class="btn-small" data-testid="retry-overview-workspaces" @click="fetchWorkspacesList()">{{ t('Retry workspaces') }}</button>
  </div>
  <template v-if="workspacesLoaded && form">
    <div v-if="page === 'workspace'" id="settings-workspace" class="card">
      <div class="settings-card-header">
        <div class="overview-title">
          <WorkspaceTile :name="form.name" />
          <p class="section-title">{{ t('Workspace') }}</p>
        </div>
        <p class="hint">
          {{ t('Name and colour for this workspace.') }}
        </p>
      </div>
      <div class="overview-body">
        <label class="settings-field set-subrow">
          <span class="ws-label set-subrow-label">{{ t('Name') }}</span>
          <input
            id="workspace-name-input"
            class="routine-input set-subrow-control"
            v-model="workspaceNameDraft"
            :disabled="workspacesSaving === form.name"
            :aria-describedby="`workspace-name-hint-${form.name}`"
          />
        </label>
        <p :id="`workspace-name-hint-${form.name}`" class="hint hint--compact set-subrow-hint">{{ t('Letters, numbers, dashes, underscores.') }}</p>
        <div class="set-subrow">
          <span class="ws-label set-subrow-label" :id="`workspace-color-${form.name}`">{{ t('Accent') }}</span>
          <WorkspaceColorPicker
            v-model="form.color"
            class="set-subrow-control"
            :labelledby="`workspace-color-${form.name}`"
            :disabled="workspacesSaving === form.name"
          />
        </div>
      </div>
    </div>

    <SettingsWorkspaceModels v-if="page === 'models' && active" />
    <SettingsBrainReview
      v-if="page === 'brains' && brainReview"
      :key="`${form.name}:${brainReview}`"
      :workspace="form.name"
      :review-id="brainReview"
    />
    <SettingsSharedBrains v-else-if="page === 'brains'" />

    <div v-if="workspacesResult" class="action-result action-result--error" role="alert">{{ workspacesResult }}</div>

    <div v-if="workspaceDirty(form) || workspaceRegistryStale">
      <p v-if="workspaceDirty(form)" class="hint hint--compact">{{ t('Save changes applies to all pending edits for this workspace.') }}</p>
      <p v-if="workspaceRegistryStale" class="hint hint--warn" role="alert">{{ t('The workspace registry changed. Save is unavailable until the latest settings load. Discard any unsaved changes to refresh.') }}</p>
      <div v-if="workspaceDirty(form)" class="workspace-edit-actions">
        <button
          type="button"
          class="btn-primary btn-small workspace-save"
          :disabled="workspaceRegistryStale || workspacesSaving === form.name || archivingWorkspace === form.name"
          @click="saveWorkspace(form.name)"
        >{{ workspacesSaving === form.name ? t('Saving...') : t('Save changes') }}</button>
        <button
          type="button"
          class="btn-small workspace-discard"
          :disabled="workspacesSaving === form.name"
          @click="discardWorkspace(form.name)"
        >{{ t('Discard') }}</button>
      </div>
    </div>

    <div v-if="page === 'workspace' && workspaceArchivable(form.name)" id="settings-archive-this-workspace" class="card">
      <div class="settings-card-header">
        <p class="section-title">{{ t('Archive this workspace') }}</p>
        <p class="hint">
          {{ t('Archiving removes it from the sidebar; nothing is deleted and you can restore it in Settings, Workspace.') }}
        </p>
      </div>
      <div class="action-row settings-actions">
        <button
          type="button"
          class="btn-small settings-menu-item--caution"
          :aria-label="t('Archive workspace {name}').replace('{name}', form.name)"
          :disabled="archivingWorkspace === form.name"
          @click="archiveWorkspace(form.name)"
        >{{ archivingWorkspace === form.name ? t('Archiving...') : t('Archive workspace') }}</button>
      </div>
    </div>
  </template>
  <div v-else-if="workspacesLoaded && !workspacesError" class="card"><p class="hint">{{ t('This workspace is not in the registry.') }}</p></div>
</template>

<script setup lang="ts">
import { t } from '../../i18n'
import { computed, inject, onActivated, onDeactivated, ref } from 'vue'
import { useRoute } from 'vue-router'
import SettingsBrainReview from './SettingsBrainReview.vue'
import SettingsWorkspaceOverviewSkeleton from './SettingsWorkspaceOverviewSkeleton.vue'
import WorkspaceTile from '../WorkspaceTile.vue'
import SettingsWorkspaceModels from './SettingsWorkspaceModels.vue'
import SettingsSharedBrains from './SettingsSharedBrains.vue'
import WorkspaceColorPicker from './WorkspaceColorPicker.vue'
import { WORKSPACE_ADMIN_KEY } from '../../composables/useWorkspaceAdmin'

// Keep the folder picker draft, but reread model availability and engine
// defaults on return: the user may just have changed them under Providers.
const active = ref(true)
const route = useRoute()
const brainReview = computed(() => {
  const id = route.query.brainReview
  return typeof id === 'string' && /^[0-9a-f]{32}$/.test(id) ? id : ''
})
onDeactivated(() => { active.value = false })
onActivated(() => { active.value = true })

// Workspace: the page for the workspace the sidebar has active. The
// editor state belongs to SettingsView's useWorkspaceAdmin (one load, one set
// of drafts for every workspace page); this page only draws the active form.
withDefaults(defineProps<{ page?: string }>(), { page: 'workspace' })
const admin = inject(WORKSPACE_ADMIN_KEY)
if (!admin) throw new Error('SettingsWorkspaceOverview needs the workspace admin SettingsView provides')

const {
  workspacesLoaded,
  workspacesError,
  workspacesSaving,
  workspacesResult,
  workspaceLinkStatus,
  archivingWorkspace,
  workspaceNameDraft,
  activeWorkspaceForm: form,
  workspaceRegistryStale, workspaceDirty, saveWorkspace, discardWorkspace,
  workspaceArchivable,
  archiveWorkspace,
  fetchWorkspacesList,
} = admin
</script>


<style scoped>
.workspace-link-status { margin: var(--space-2) 0; }
.overview-title {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}
.overview-title .section-title { margin: 0; }
.overview-body .set-subrow,
.overview-body .set-subrow-hint { padding-left: 0; }
.action-result--error { color: var(--error-text); }
</style>
