<script setup lang="ts">
import { t } from '@/i18n'
import { computed, ref } from 'vue'
import type { HomePin } from './HomePins.vue'

const props = defineProps<{
  items: HomePin[]
  busy: boolean
  artifactsLoading?: boolean
  tasksLoading?: boolean
  artifactError?: boolean
  taskError?: boolean
}>()
defineEmits<{ save: [item: HomePin]; 'retry-artifacts': []; 'retry-tasks': [] }>()
const filters = ['All', 'Artifact', 'Chat', 'Task'] as const
const kind = ref<typeof filters[number]>('All')
const query = ref('')
const artifactsPending = computed(() => (kind.value === 'All' || kind.value === 'Artifact')
  && (props.artifactsLoading || props.artifactError))
const tasksPending = computed(() => (kind.value === 'All' || kind.value === 'Task')
  && (props.tasksLoading || props.taskError))
function disabled(item: HomePin) {
  return item.kind === 'Artifact' && (props.busy || !!props.artifactsLoading)
}
const results = computed(() => {
  const term = query.value.trim().toLocaleLowerCase()
  return props.items.filter(row => (kind.value === 'All' || kind.value === row.kind)
    && `${row.title} ${row.detail}`.toLocaleLowerCase().includes(term))
})
</script>

<template>
  <input v-model="query" type="search" :aria-label="t('Search items')" :placeholder="t('Search items')">
  <div>
    <button v-for="filter in filters" :key="filter" :aria-pressed="kind === filter" @click="kind = filter">{{ t(filter) }}</button>
  </div>
  <template v-if="artifactsPending">
    <p v-if="artifactError" role="alert">{{ t('Could not load artifacts.') }}
      <button @click="$emit('retry-artifacts')">{{ t('Retry') }}</button>
    </p>
    <p v-else role="status">{{ t('Loading artifacts…') }}</p>
  </template>
  <template v-if="tasksPending">
    <p v-if="taskError" role="alert">{{ t('Could not load tasks.') }}
      <button @click="$emit('retry-tasks')">{{ t('Retry') }}</button>
    </p>
    <p v-else role="status">{{ t('Loading tasks') }}</p>
  </template>
  <p v-if="!artifactsPending && !tasksPending && !results.length" class="hint">{{ t('No matching items.') }}</p>
  <button v-for="item in results" :key="item.key" :aria-disabled="disabled(item)" @click="!disabled(item) && $emit('save', item)">
    <span aria-hidden="true">＋</span>
    <strong>{{ item.title }}</strong>
    <small>{{ t(item.kind) }}</small>
  </button>
</template>

<style scoped>
button {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  width: 100%;
  min-height: var(--touch);
  padding: var(--space-2);
  border: none;
  border-radius: var(--radius);
  background: transparent;
  color: var(--fg);
  font: inherit;
  text-align: left;
  cursor: pointer;
}
button:hover, button:focus-visible { background: var(--bg2); }
button[aria-disabled=true] { cursor: wait; color: var(--fg2); }
span { color: var(--accent); }
strong { flex: 1; overflow-wrap: anywhere; }
small { color: var(--fg2); font-size: var(--text-sm); }
input { width: 100%; min-height: var(--touch); padding: var(--space-2); background: var(--bg2); color: inherit; font: inherit; border: 1px solid var(--border); border-radius: var(--radius); }
div { display: flex; flex-wrap: wrap; margin-block: var(--space-2); }
div button { width: auto; min-width: var(--touch); }
button[aria-pressed=true] { color: var(--accent); background: var(--bg2); }
</style>
