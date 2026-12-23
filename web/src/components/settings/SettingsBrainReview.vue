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
      </dl>
      <p v-if="draft.action === 'brain_create'" class="hint">
        {{ t('Create a README, index, folders and templates in this new or empty folder.') }}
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
    <p v-if="error" class="hint hint--warn" role="alert">{{ error }}</p>
    <p v-if="saved" class="hint" role="status">{{ t('Saved') }}</p>
    <div v-if="!loading || draft" class="action-row settings-actions">
      <button v-if="error" type="button" class="btn-small" :disabled="loading" @click="load">{{ t('Retry') }}</button>
      <button v-else-if="draft && !saved" type="button" class="btn-small btn-primary" :disabled="saving || loading"
              @click="apply">{{ saving ? t('Saving...') : `${t('Confirm')} · ${action}` }}</button>
      <button type="button" class="btn-small" :disabled="saving" @click="router.replace('/settings/workspace#settings-shared-brains')">
        {{ saved ? t('Close') : t('Cancel') }}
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
    error.value = apiErrorMessage(e, 'The request failed.')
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
    error.value = apiErrorMessage(e, 'The request failed.')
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
