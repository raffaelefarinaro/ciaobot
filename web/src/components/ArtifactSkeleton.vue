<script setup lang="ts">
import { t } from '@/i18n'
import SkeletonLoader from './SkeletonLoader.vue'
import ArtifactDetailShape from './ArtifactDetailShape.vue'

defineProps<{ list?: boolean; archived?: boolean; detail?: boolean; history?: boolean }>()
</script>

<template>
  <SkeletonLoader variant="custom" class="artifact-skeleton"
    :label="(history ? t('Loading history…') : detail ? t('Loading artifact…') : t('Loading artifacts…')).replace(/…$/, '')">
    <ArtifactDetailShape v-if="detail" />
    <div v-else :class="list || history ? 'rows' : 'tiles'">
      <div v-for="n in (history ? 3 : list ? 6 : 5)" :key="n" class="entry">
        <div class="open">
          <span v-if="!list && !history" class="sk-block" />
          <span class="description"><span class="sk-line sk-line--title" :style="{width: n % 2 ? '78%' : '62%'}" /></span>
          <span class="sk-line sk-line--sub" />
        </div>
        <div v-if="!archived" class="actions">
          <span v-if="!history" class="sk-line sk-line--label" />
          <span class="sk-btn" />
        </div>
      </div>
    </div>
  </SkeletonLoader>
</template>

<style scoped src="./artifactLayout.css"></style>
<style scoped>
.artifact-skeleton { container-type: inline-size; }
.sk-block { aspect-ratio: 1; margin-bottom: var(--space-2); border-radius: var(--radius); }
.open, .actions { display: flex; gap: var(--space-2); }
.actions { align-items: center; min-height: var(--touch); flex-wrap: wrap; }
.entry .sk-line--sub { width: min(112px, 72%); }
.entry .sk-line--label { width: 52px; }
</style>
