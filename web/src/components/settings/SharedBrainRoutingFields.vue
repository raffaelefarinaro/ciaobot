<template>
  <fieldset class="routing">
    <legend>{{ t('Chat scope') }}</legend>
    <p class="hint hint--compact">{{ t('Scope controls chat references, not file access or the Memory Map. For selected projects, Care reports totals only.') }}</p>
    <div class="choices">
      <label><input v-model="limited" type="radio" name="scope" :value="true" />{{ t('Selected projects') }}</label>
      <label><input v-model="limited" type="radio" name="scope" :value="false" />{{ t('Entire workspace') }}</label>
    </div>
    <template v-if="limited">
      <input v-if="projects.length || query" v-model="query" class="routine-input" type="search"
        :placeholder="t('Search projects')" :aria-label="t('Search projects')" @keydown.enter.prevent />
      <div class="projects">
        <label v-for="id in visible" :key="id">
          <input v-model="draft.project_ids" type="checkbox" :value="id"
            :disabled="atLimit && !draft.project_ids?.includes(id)" />
          <span>{{ projectLabel(id) }}</span>
        </label>
        <p v-if="!visible.length" class="hint" role="status">{{ projects.length ? t('No matching projects') : t('No projects available') }}</p>
      </div>
      <p v-if="!draft.project_ids?.length" class="hint hint--compact" role="status">{{ t('Select at least one project.') }}</p>
      <p v-else-if="atLimit" class="hint hint--compact" role="status">{{ t('You can select up to 100 projects.') }}</p>
    </template>
    <p v-else class="hint hint--compact">{{ t('All projects in this workspace, including future projects.') }}</p>
    <label v-if="pushOrigin">
      <input v-model="draft.git_push" type="checkbox" />
      <span>{{ t('Allow the agent to push shared notes to {origin}').replace('{origin}', () => pushOrigin!) }}</span>
    </label>
    <details :open="hasGuidance">
      <summary>{{ t('Private guidance') }}</summary>
      <p class="hint hint--compact">{{ t('Optional instructions for the agent. These settings stay out of the shared folder. Leave out secrets and private notes.') }}</p>
      <div class="fields">
        <label v-for="field in fields" :key="field.key">
          {{ t(field.label) }}
          <textarea v-model="draft[field.key]" class="routine-input" rows="2" maxlength="1000" />
        </label>
      </div>
    </details>
  </fieldset>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { t } from '../../i18n'
import { useProjectStore } from '../../stores/projects'
import type { SharedBrainRouting } from '../../lib/types'

const props = defineProps<{ pushOrigin?: string; projectLabel: (id: string) => string }>()
const draft = defineModel<SharedBrainRouting>({ required: true })
const limited = defineModel<boolean>('limited', { required: true })
const store = useProjectStore()
const atLimit = computed(() => (draft.value.project_ids?.length ?? 0) >= 100)
const fields = [
  { key: 'purpose', label: 'Purpose' },
  { key: 'audience', label: 'Audience' },
  { key: 'include_topics', label: 'Topics to include' },
  { key: 'exclude_topics', label: 'Topics to exclude' },
] as const
const hasGuidance = fields.some(({ key }) => draft.value[key])
// Keep unavailable IDs visible and removable, including while the catalog loads.
const projects = computed(() => {
  return [...new Set([...store.workspaceProjects.map(p => p.project_id), ...(draft.value.project_ids ?? [])])]
})
const query = ref('')
const visible = computed(() => {
  const term = query.value.trim().toLocaleLowerCase()
  return projects.value.filter(id => props.projectLabel(id).toLocaleLowerCase().includes(term))
})
</script>

<style scoped>
.routing { min-width: 0; margin: 0; padding: var(--space-1) 0 0; border: 0; font-size: var(--text-sm); overflow-wrap: anywhere; }
legend, summary { padding: 0; font-weight: 600; }
.choices { display: flex; flex-wrap: wrap; column-gap: var(--space-4); }
.projects, .fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(14rem, 100%), 1fr)); column-gap: var(--space-3); }
input[type=search] { width: 100%; margin-block: var(--space-2); }
.projects { max-height: 13rem; overflow: auto; border-block: 1px solid var(--border); }
.projects label { padding-inline: var(--space-2); }
.projects label:hover, .projects label:focus-within { background: var(--bg-elev); }
.projects label:has(:checked) { background: color-mix(in srgb, var(--accent) 9%, transparent); }
.projects + label { margin-top: var(--space-3); }
label { display: flex; align-items: center; gap: var(--space-2); min-width: 0; min-height: 2.25rem; cursor: pointer; }
input { flex: none; margin: 0; accent-color: var(--accent); }
details { border-top: 1px solid var(--border); margin-top: var(--space-2); }
summary { padding-block: var(--space-2); cursor: pointer; color: var(--fg); }
.fields { row-gap: var(--space-2); margin-top: var(--space-3); }
.fields label { display: grid; gap: var(--space-1); cursor: text; }
textarea { width: 100%; min-width: 0; resize: vertical; font: inherit; }
@media (pointer: coarse) {
  .routing label, .routing summary { min-height: var(--touch); }
  textarea, input[type=search] { font-size: 16px; }
}
</style>
