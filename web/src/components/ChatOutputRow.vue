<template>
  <button
    type="button"
    class="cd-row cd-row--link outputs-link"
    :title="output.title || output.file_path"
    @click.stop="emit('open-file', output.file_path)"
  >
    <AppIcon class="cd-icon" :name="output.artifactId ? 'grid' : fileCardIcon(output.file_path)" :size="16" />
    <span class="cd-main">
      <span class="cd-primary outputs-name">{{ output.title || fileCardBasename(output.file_path) }}</span>
      <span class="cd-detail">
        <span class="outputs-tag">{{ outputActionTag(output.action) }}</span>
        <template v-if="folder"> · {{ folder }}</template>
      </span>
    </span>
    <span v-if="output.artifactId" class="badge badge--muted">{{ t('Artifact') }}</span>
  </button>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { t } from '../i18n'
import { fileCardBasename, fileCardIcon, outputActionTag, shortDirname, type TraceOutput } from '../lib/chatActivity'
import AppIcon from './AppIcon.vue'
import './chatDetails.css'

const props = defineProps<{ output: TraceOutput }>()
const emit = defineEmits<{ 'open-file': [path: string] }>()
const folder = computed(() => props.output.artifactId ? '' : shortDirname(props.output.file_path))
</script>

<style scoped>
.outputs-link {
  padding-block: var(--space-1);
  grid-template-columns: 16px minmax(0, 1fr) auto;
}
.outputs-name { font-size: var(--text-sm); }
.cd-detail { font-size: var(--text-xs); }
.outputs-tag { text-transform: capitalize; }
</style>
