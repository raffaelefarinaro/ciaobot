<template>
  <main class="legacy-review" aria-labelledby="legacy-title">
    <h2 id="legacy-title">{{ t('Earlier proposal review') }}</h2>
    <SkeletonLoader v-if="loading" variant="custom" :label="t('Looking for the original proposal…').replace(/…$/, '')">
      <p><span class="sk-line"></span></p>
      <p><span class="sk-pill"></span></p>
      <p><span class="sk-line" style="width: 80%"></span></p>
      <p><span class="sk-line sk-line--sub"></span></p>
      <p><span class="sk-line"></span></p>
    </SkeletonLoader>
    <template v-else-if="item && !item.withheld">
      <p>{{ t('This is the original 1.10 queue entry, shown read-only. Its presence does not mean it is approved.') }}</p>
      <p><strong>{{ item.kind }}</strong><span v-if="item.target"> · {{ item.target }}</span></p>
      <p>{{ item.text }}</p>
      <p v-if="item.source">{{ t('Source:') }} {{ item.source }}</p>
      <p v-if="item.decider">{{ t('Original decision routing:') }} {{ item.decider }}<span v-if="item.reason"> · {{ item.reason }}</span></p>
      <p>{{ t('To decide it, review the current Queue and the workspace\'s records. This page makes no changes.') }}</p>
    </template>
    <p v-else-if="item?.withheld">{{ t('This entry contains credential-shaped text and cannot be displayed here.') }}</p>
    <p v-else role="status">{{ t('This exact earlier proposal could not be found safely. It may be settled, removed, migrated without its original record, or in a different workspace. No approval or rejection was made.') }}</p>
    <RouterLink to="/memory/queue">{{ t('Open the current Queue') }}</RouterLink>
  </main>
</template>

<script setup lang="ts">
import { t } from '../i18n'
import { ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { api } from '../lib/api'
import SkeletonLoader from './SkeletonLoader.vue'

interface LegacyItem {
  kind?: string; target?: string; text?: string; source?: string
  decider?: string; reason?: string; withheld: boolean
}
const route = useRoute()
const item = ref<LegacyItem | null>(null)
const loading = ref(false)
let epoch = 0
watch(() => [route.query.workspace, route.query.proposal, route.query.show], async ([workspace, key, show]) => {
  const current = ++epoch
  item.value = null
  if (typeof workspace !== 'string' || typeof key !== 'string' || show !== 'suggested' || !/^prv_[0-9a-f]{64}$/.test(key)) {
    loading.value = false
    return
  }
  loading.value = true
  try {
    const result = await api.get<{ workspace: string; item: LegacyItem | null }>(
      `/api/memory/proposals?workspace=${encodeURIComponent(workspace)}&legacy_key=${encodeURIComponent(key)}`,
    )
    if (current === epoch && result.workspace === workspace) item.value = result.item
  } catch {
    // An inaccessible workspace and an unreadable or removed entry are not decisions.
  } finally {
    if (current === epoch) loading.value = false
  }
}, { immediate: true })
</script>

<style scoped>
.legacy-review { max-width: 48rem; padding: var(--space-6); }
.legacy-review p { white-space: pre-line; overflow-wrap: anywhere; }
</style>
