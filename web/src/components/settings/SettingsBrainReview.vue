<template>
  <section id="settings-shared-brains" class="card brain-review">
    <div class="settings-card-header">
      <h2 class="section-title">{{ t('Review') }} · {{ t('Shared brains') }}</h2>
    </div>
    <SkeletonLoader v-if="loading && !draft" :label="t('Checking the shared brains')" variant="custom">
      <div v-for="i in 4" :key="i" class="review-row">
        <span class="sk-line sk-line--label"></span>
        <span class="sk-line sk-line--title"></span>
      </div>
      <div class="action-row settings-actions"><span class="sk-btn"></span><span class="sk-btn"></span></div>
    </SkeletonLoader>
    <template v-if="draft">
      <dl>
        <div class="review-row"><dt>{{ t('Workspace') }}</dt><dd>{{ workspace }}</dd></div>
        <div class="review-row"><dt>{{ t('Name') }}</dt><dd>{{ draft.brain }}</dd></div>
        <div class="review-row"><dt>{{ t('Folder') }}</dt><dd><code dir="ltr">{{ draft.path }}</code></dd></div>
        <div class="review-row">
          <dt>{{ t('Chat scope') }}</dt>
          <dd v-if="draft.action === 'brain_unlink'">{{ t('Unlink') }} · {{ t('Entire workspace') }}</dd>
          <dd v-else>
            <strong v-if="!draft.enabled">{{ t('Disabled') }} · </strong>
            {{ draft.project_ids.length ? t('Selected projects') : t('Entire workspace') }}
            <div v-for="id in draft.project_ids" :key="id">
              {{ store.workspaceProjects.find(p => p.project_id === id)?.name }} <code>{{ id }}</code>
            </div>
          </dd>
        </div>
        <div v-if="draft.action === 'brain_create' || draft.action === 'brain_link'" class="review-row">
          <dt>{{ t('Audience') }}</dt><dd>{{ draft.audience || t('Not set') }}</dd>
        </div>
        <template v-if="draft.action === 'brain_create'">
          <div class="review-row"><dt>{{ t('Public purpose') }}</dt><dd>{{ draft.purpose }}</dd></div>
          <div v-if="draft.conventions.length" class="review-row">
            <dt>{{ t('Conventions') }}</dt><dd><div v-for="line in draft.conventions" :key="line">{{ line }}</div></dd>
          </div>
          <div v-if="draft.examples.length" class="review-row">
            <dt>{{ t('Examples') }}</dt><dd><div v-for="line in draft.examples" :key="line">{{ line }}</div></dd>
          </div>
        </template>
      </dl>
      <p v-if="draft.action === 'brain_create'" class="hint">
        {{ t('Add the README, index, folders and templates. After an interruption, only missing items are added. Existing files must match the originals.') }}
      </p>
      <p v-if="draft.action === 'brain_create'" class="hint">
        {{ t('The README shares the public purpose, conventions and examples. The audience stays private.') }}
      </p>
      <p v-if="draft.action === 'brain_link'" class="hint">
        {{ t('Linking adds no files. Afterwards, check the setup status and next step in Shared brains.') }}
      </p>
      <p v-if="draft.action === 'brain_unlink'" class="hint">
        {{ t('Remove the link for all projects. Files stay in the folder.') }}
      </p>
      <p v-if="draft.action === 'brain_create' || draft.action === 'brain_link'" class="hint">
        {{ t('Local only by default') }}
      </p>
      <p v-if="draft.action !== 'brain_unlink'" class="hint hint--compact">
        {{ t('Scope controls chat references, not file access or the Memory Map. For selected projects, Care reports totals only.') }}
      </p>
    </template>
    <p v-if="error" class="hint hint--warn" role="alert">{{ t(error) }}</p>
    <p v-if="saved" class="hint" role="status">{{ t('Saved') }}</p>
    <div v-if="!loading || draft" class="action-row settings-actions">
      <button v-if="error === loadFailure" type="button" class="btn-small" :disabled="loading" @click="load">{{ t('Retry') }}</button>
      <button v-else-if="!error && draft && !saved" type="button" class="btn-small btn-primary" :disabled="saving || loading"
              @click="apply">{{ saving ? t('Saving...') : `${t('Confirm')} · ${action}` }}</button>
      <button type="button" class="btn-small" :disabled="saving" @click="router.replace('/settings/workspace#settings-shared-brains')">
        {{ saved || error ? t('Close') : t('Cancel') }}
      </button>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { t } from '../../i18n'
import { api } from '../../lib/api'
import { apiErrorMessage } from '../../lib/errorMessage'
import { useProjectStore } from '../../stores/projects'
import SkeletonLoader from '../SkeletonLoader.vue'

interface Review {
  workspace: string
  brain: string
  action: 'brain_create' | 'brain_link' | 'brain_scope' | 'brain_unlink'
  path: string
  enabled: boolean
  project_ids: string[]
  /** Private routing for the new link. The next three are written to the shared README. */
  audience: string
  purpose: string
  conventions: string[]
  examples: string[]
  confirmation: string
}
const props = defineProps<{ workspace: string; reviewId: string }>()
const router = useRouter()
const store = useProjectStore()
const endpoint = `/api/workspaces/${encodeURIComponent(props.workspace)}`
const draft = ref<Review>()
const loading = ref(true)
const saving = ref(false)
const saved = ref(false)
const error = ref('')
const loadFailure = 'The request failed.'
const expired = 'Review expired or folder unavailable. Check the path and request a new review.'
const conflict = 'This folder contains other files or changed starters. Keep them and choose a new empty folder.'
const volume = 'This volume cannot safely publish starter files. Choose a local folder on the system volume.'
const interrupted = 'Check Shared brains first. If the folder is not linked, request a new creation review for the same path and scope. Keep all files in place.'

// Keep the English key until render so a late catalog or language change updates the alert.
// Only a failed preview can safely reuse the link. A save can consume it even if the response is lost.
function failure(e: unknown, applying: boolean) {
  const detail = apiErrorMessage(e, loadFailure)
  if (detail === expired || detail === conflict || detail === volume) return detail
  if (detail === 'Shared brains changed. Review the refreshed list and try again.') {
    return 'Check Shared brains before requesting a new review.'
  }
  if (!applying) return loadFailure
  return draft.value?.action === 'brain_create' ? interrupted : 'Check Shared brains before requesting a new review.'
}
const action = computed(() => {
  switch (draft.value?.action) {
    case 'brain_create': return t('Create and link')
    case 'brain_link': return t('Link folder')
    case 'brain_scope': return draft.value.enabled ? t('Save changes') : t('Turn off')
    case 'brain_unlink': return t('Unlink')
    default: return ''
  }
})

async function load() {
  loading.value = true
  error.value = ''
  try {
    const review = await api.get<Review>(`${endpoint}/shared-brains?review=${props.reviewId}`)
    if (review.workspace !== props.workspace || !review.confirmation) throw new Error(t('The request failed.'))
    draft.value = review
  } catch (e) {
    error.value = failure(e, false)
  } finally {
    loading.value = false
  }
}

async function apply() {
  if (!draft.value || saving.value || saved.value || error.value || loading.value
      || props.workspace !== store.activeWorkspace || router.currentRoute.value.query.brainReview !== props.reviewId) return
  saving.value = true
  try {
    await api.patch(endpoint, { brain_review: props.reviewId, confirmation: draft.value.confirmation })
    saved.value = true
  } catch (e) {
    error.value = failure(e, true)
  } finally {
    saving.value = false
  }
}
onMounted(load)
</script>

<style scoped>
.review-row { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 2fr); gap: var(--space-3); padding-block: var(--space-2); overflow-wrap: anywhere; }
dt { color: var(--fg2); }
dd { margin: 0; }
code { white-space: pre-wrap; }
.settings-actions { flex-wrap: wrap; }
.settings-actions button { min-height: 44px; white-space: normal; overflow-wrap: anywhere; }
@container (max-width: 400px) {
  .review-row { grid-template-columns: minmax(0, 1fr); gap: var(--space-1); }
}
</style>
