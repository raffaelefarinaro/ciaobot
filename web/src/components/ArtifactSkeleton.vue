<script setup lang="ts">
import { t } from '@/i18n'
import SkeletonLoader from './SkeletonLoader.vue'
import ArtifactDetailShape from './ArtifactDetailShape.vue'

defineProps<{ archived?: boolean; detail?: boolean; history?: boolean }>()
</script>

<template>
  <SkeletonLoader variant="custom" class="artifact-skeleton"
    :label="(history ? t('Loading history…') : detail ? t('Loading artifact…') : t('Loading artifacts…')).replace(/…$/, '')">
    <ArtifactDetailShape v-if="detail" />
    <div v-else class="rows">
      <div v-for="n in (history ? 3 : 6)" :key="n" class="entry">
        <div class="open">
          <span class="sk-line sk-line--title" :style="{width: n % 2 ? '78%' : '62%'}" />
          <span class="sk-line sk-line--sub" />
        </div>
        <div v-if="!history || !archived" class="actions">
          <span v-if="!history" class="sk-line sk-line--label" />
          <span v-else class="sk-btn" />
        </div>
      </div>
    </div>
  </SkeletonLoader>
</template>

<style scoped>
.entry { display: flex; align-items: center; min-height: calc(57px + 2 * var(--space-1)); border-bottom: 1px solid var(--border); }
.open, .actions { display: flex; gap: var(--space-2); }
.open { flex: 1; min-width: 0; flex-direction: column; }
.actions { align-items: center; min-height: var(--touch); flex-wrap: wrap; }
.entry .sk-line--sub { width: min(112px, 72%); }
.entry .sk-line--label { width: 52px; }
</style>
