<template>
  <button type="button" :class="{ 'btn-icon touch-hit': !sidebar && !labelled }" :title="labelled ? undefined : label" :aria-label="label" @click="search.emit(scope)">
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="square" aria-hidden="true">
      <circle cx="10.5" cy="10.5" r="6.5" /><path d="m16 16 5 5" />
    </svg>
    <span v-if="labelled">{{ label }}</span>
  </button>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useEventBus } from '@vueuse/core'
import { t } from '../i18n'
import { openListSearch, type SearchScope } from '../lib/listSearch'

const props = defineProps<{ scope: SearchScope; sidebar?: boolean; labelled?: boolean }>()
const search = useEventBus(openListSearch)
const label = computed(() => ({
  chats: props.sidebar ? t('Search chats') : t('Search'), artifacts: t('Search artifacts'), automations: t('Search automations'),
})[props.scope])
</script>
