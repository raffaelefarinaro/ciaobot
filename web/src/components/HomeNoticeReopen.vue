<script setup lang="ts">
import { t } from '@/i18n'
import { useHomeNoticeWindows } from '../composables/useHomeNoticeWindows'
import { disclosure } from '../lib/disclosureMotion'

const notices = useHomeNoticeWindows()
</script>

<template>
  <Transition v-bind="disclosure">
  <button
    v-if="notices.closedCount.value"
    type="button"
    class="home-notice-reopen btn-chip btn-small"
    data-home-notices-reopen
    @click="notices.reopenAll()"
  >{{ notices.closedCount.value === 1 ? t('Show 1 closed notice') : t('Show {n} closed notices').replace('{n}', String(notices.closedCount.value)) }}</button>
  </Transition>
</template>

<style scoped>
.home-notice-reopen { align-self: flex-start; margin-top: var(--space-3); }
@media (pointer: coarse) { .home-notice-reopen { min-height: 44px; } }
</style>
