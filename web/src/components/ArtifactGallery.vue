<script setup lang="ts">
import { computed, ref } from 'vue'
import { useNow } from '@vueuse/core'
import { formatLocale, t } from '@/i18n'
import { useArtifactIndex } from '../composables/useArtifactIndex'
import { useArtifactActions } from '../composables/useArtifactActions'
import { artifactRefreshFailed, type Artifact } from '../lib/artifacts'
import { apiErrorMessage } from '../lib/errorMessage'
import { formatRelative } from '../lib/relativeTime'
import { useProjectStore } from '../stores/projects'
import AppIcon from './AppIcon.vue'
import ArtifactSkeleton from './ArtifactSkeleton.vue'
import ListRow from './ListRow.vue'
import SwipeRow from './SwipeRow.vue'

const props = defineProps<{ workspace: string; project?: string }>()
defineEmits<{ clear: [] }>()
const projects = useProjectStore()
const projectNames = computed(() => new Map(projects.workspaceProjects.map(p => [p.project_id, p.name])))
const now = useNow({ interval: 60_000 })
const date = computed(() => new Intl.DateTimeFormat(formatLocale.value, { dateStyle: 'long', timeStyle: 'short' }))
function updated(iso: string) {
  const stamp = Date.parse(iso)
  return Number.isFinite(stamp) ? t('Last updated {time}').replace('{time}', date.value.format(stamp)) : ''
}
const archived = ref(false)
const actionError = ref('')
const { items, loadError, busy, load } = useArtifactIndex(props)
const actions = useArtifactActions(props.workspace)
const visible = computed(() => items.value?.filter(a => a.archived === archived.value &&
  (!props.project || props.project === a.project_id)) ?? [])
async function change(item: Artifact) {
  actionError.value = ''
  if (item.archived) return actions.setArchived(item, false)
  try { await actions.pin(item) }
  catch (e) { actionError.value = apiErrorMessage(e) }
}
</script>

<template>
  <section class="art-gallery" :aria-label="t('Artifacts')">
    <header>
      <h2>{{ t('Artifacts') }}</h2>
      <button class="btn-small" :aria-pressed="archived" @click="archived = !archived">
        {{ archived ? t('Show active') : t('Archived') }}
      </button>
      <slot v-if="!archived" name="create" :disabled="!!busy || !projects.bootstrapped" />
    </header>
    <slot name="filters" />
    <p v-if="loadError" role="alert">{{ t('Could not load artifacts.') }} {{ loadError }}
      <button class="btn-small" @click="load">{{ t('Retry') }}</button>
    </p>
    <ArtifactSkeleton v-else-if="!items" :archived="archived" />
    <p v-else-if="!visible.length && project" class="hint">
      {{ t('No matching artifacts.') }} <button class="btn-small" @click="$emit('clear')">{{ t('Clear filters') }}</button>
    </p>
    <p v-else-if="!visible.length" class="hint">{{ archived ? t('No archived artifacts.') : t('Create an artifact here or open an HTML file in chat and choose Create artifact.') }}</p>
    <slot name="create-error" />
    <p v-if="actionError" role="alert">{{ actionError }}</p>
    <div v-if="visible.length" class="rows">
      <SwipeRow v-for="item in visible" :key="item.id" class="entry" :label="item.title" :disabled="actions.locked(item.id)"
        :right-label="item.archived ? t('Restore artifact') : item.saved ? t('Unpin from Home') : t('Pin to Home')"
        :left-label="item.archived ? '' : t('Archive')" :right-icon="item.archived ? 'refresh' : 'pin'"
        left-icon="archive" @right="change(item)" @left="actions.setArchived(item, true)">
        <ListRow :to="`/artifacts/${item.id}`" :title="item.title">
          <template #heading>
            <span class="list-row-title">{{ item.title }}</span>
            <template v-if="item.saved && !item.archived">
              <AppIcon class="saved" name="pin" :size="14" /><span class="sr-only">{{ t('Pinned to Home') }}</span>
            </template>
          </template>
          <template v-if="projectNames.has(item.project_id) || item.summary" #sub>
            <span class="summary">{{ [projectNames.get(item.project_id), item.summary].filter(Boolean).join(' · ') }}</span>
          </template>
          <template #detail>
            <span v-if="item.schedules?.some(s => artifactRefreshFailed(s.status))" class="failed"><AppIcon name="warning" /> {{ t('Last update failed') }}</span>
          </template>
          <template #end>
            <time class="list-row-when" :datetime="item.updated_at" :title="updated(item.updated_at)"
              :aria-label="updated(item.updated_at)">{{ formatRelative(item.updated_at, now) }}</time>
          </template>
        </ListRow>
      </SwipeRow>
    </div>
  </section>
</template>

<style scoped>
header { display: flex; align-items: center; gap: var(--space-2); flex-wrap: wrap; margin-bottom: var(--space-2); }
h2 { font-size: var(--text-lg); margin: 0 auto 0 0; }
.btn-small { min-height: var(--touch); min-width: var(--touch); }
.saved { flex: none; fill: currentColor; color: var(--accent); }
.failed { font-size: var(--text-sm); line-height: 1.4; color: var(--error-text); }
.summary { overflow: hidden; text-overflow: ellipsis; }
</style>
