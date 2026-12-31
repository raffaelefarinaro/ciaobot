<template>
  <a v-if="typeof target === 'object'" ref="link" class="chat-link chat-mention"
    :href="`/chat/${chatId}`" :data-chat-id="chatId" :title="label" :aria-label="label">
    {{ title }}<svg v-if="target.archived" class="mark" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="21 8 21 21 3 21 3 8"/><rect x="1" y="3" width="22" height="5"/><line x1="10" y1="12" x2="14" y2="12"/></svg><ChatSignals
      v-else ref="signals" class="mark" :chat-id="chatId" density="row" :mention-chat="target" aria-hidden="true" />
  </a>
  <span v-else ref="notice" role="status" tabindex="-1">
    <template v-if="target === 'error'">
      {{ t('Couldn’t load chat') }}
      <button type="button" @click.stop="retry">{{ t('Retry') }}</button>
    </template>
    <template v-else>{{ target === 'loading' ? t('Loading chat…') : t('Chat unavailable') }}</template>
  </span>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { t } from '../i18n'
import type { ChatInfo } from '../lib/types'
import ChatSignals from './ChatSignals.vue'

const props = defineProps<{
  chatId: string
  target: 'loading' | 'error' | 'unavailable' | ChatInfo
}>()
const emit = defineEmits<{ retry: [] }>()
const signals = ref<InstanceType<typeof ChatSignals>>()
const title = computed(() => typeof props.target === 'object' && props.target.title?.trim() || t('Untitled chat'))
const label = computed(() => {
  const state = typeof props.target === 'object' && props.target.archived
    ? t('Archived') : signals.value?.description || t('Open')
  return `${title.value} · ${state}`
})
const notice = ref<HTMLElement>()
const link = ref<HTMLAnchorElement>()
function retry() {
  notice.value?.focus({ preventScroll: true })
  emit('retry')
}
watch(() => props.target, () => {
  // Only follow the retry if the reader hasn't moved elsewhere.
  if (typeof props.target !== 'object' || notice.value !== document.activeElement) return
  void nextTick(() => {
    if (document.activeElement === document.body) link.value?.focus({ preventScroll: true })
  })
})
</script>

<style scoped>
.chat-mention { font-weight: 550; overflow-wrap: anywhere; outline-offset: 3px; }
.mark { vertical-align: middle; margin-inline-start: var(--space-1); pointer-events: none; }
.mark:empty { display: none; }
button { margin-inline-start: var(--space-1); color: var(--accent); text-decoration: underline; }
@media (pointer: coarse) {
  button { min-height: var(--touch, 44px); min-width: var(--touch, 44px); }
}
</style>
