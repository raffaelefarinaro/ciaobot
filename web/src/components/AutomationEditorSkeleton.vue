<script setup lang="ts">
import { t } from '../i18n'
import SkeletonLoader from './SkeletonLoader.vue'
import DockedWindow from './DockedWindow.vue'

defineProps<{ draft?: boolean }>()
</script>

<template>
  <SkeletonLoader variant="custom" :label="draft ? t('Loading draft…').replace(/…$/, '') : t('Loading automations')">
    <div class="page-grid schedule-grid">
      <div class="page-main">
        <span v-if="draft" class="sk-input"></span>
        <span v-else class="sk-line sk-line--title"></span>
        <span class="sk-line sk-line--sub"></span>
        <span class="sk-line sk-line--label"></span>
        <span v-if="draft" class="sk-block" style="height: 12rem"></span>
        <template v-else>
          <span class="sk-line"></span><span class="sk-line sk-line--sub"></span>
        </template>
        <div v-for="n in 3" :key="n" class="editor-row">
          <span class="sk-line sk-line--label"></span>
          <span :class="draft ? 'sk-input' : 'sk-pill'"></span>
        </div>
      </div>
      <div v-if="draft" class="page-rail">
        <span class="sk-line sk-line--title"></span>
        <div v-for="n in 4" :key="n" class="rail-kv">
          <span class="sk-line sk-line--label"></span><span class="sk-line sk-line--sub"></span>
        </div>
      </div>
      <div v-else class="page-rail">
        <DockedWindow :title="t('Status')">
          <div class="docked-facts docked-facts--end">
            <div v-for="n in 3" :key="n" class="docked-fact">
              <span class="sk-line sk-line--label"></span><span class="sk-pill"></span>
            </div>
          </div>
        </DockedWindow>
      </div>
    </div>
  </SkeletonLoader>
</template>

<style scoped>
.page-main { display: grid; gap: var(--space-4); }
.editor-row { display: flex; align-items: center; justify-content: space-between; gap: var(--space-4); min-height: var(--touch); border-top: 1px solid var(--border); }
.page-rail > .sk-line { margin-bottom: var(--space-3); }
</style>
