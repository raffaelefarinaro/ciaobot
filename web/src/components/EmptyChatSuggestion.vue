<script setup lang="ts">
import { computed, nextTick, ref } from 'vue'
import { useEventListener, useNow, useStorage } from '@vueuse/core'
import { formatLocale, t } from '../i18n'
import { historyWindow, type HistoryPage } from '../lib/agUi'
import { api } from '../lib/api'
import { CHAT_DRAFTS_STORAGE_KEY, chatDraftIds } from '../lib/chatDrafts'
import { askConfirm } from '../lib/confirm'
import type { ChatInfo } from '../lib/types'
import { useHomePinOrderStore } from '../stores/homePinOrder'
import { DEFAULT_CHAT_TITLE, useProjectStore } from '../stores/projects'
import { useTaskSignalsStore } from '../stores/taskSignals'

const props = defineProps<{ chats: ChatInfo[] }>()
const store = useProjectStore()
const pins = useHomePinOrderStore()
const tasks = useTaskSignalsStore()
const workspace = store.activeWorkspace
const day = 86_400_000
const now = useNow({ interval: 60_000 })
const pausedUntil = useStorage(`${pins.scope}.emptyChatReview`, 0, undefined, { writeDefaults: false, flush: 'sync' })
const busy = ref(false)
const trigger = ref<HTMLButtonElement>()
const hasHistory = ref(new Set<string>())
const revision = ref(0)
useEventListener('storage', event => {
  if (!event.key || event.key === CHAT_DRAFTS_STORAGE_KEY) revision.value++
})

function eligible(chat: ChatInfo, drafts: Set<string>, time: number) {
  const id = chat.chat_id
  return chat.title === DEFAULT_CHAT_TITLE && chat.user_turn_count === 0 && chat.session_id === ''
    && chat.last_activity_at === '' && time - Date.parse(chat.created_at) >= day
    && chat.archived === false && chat.local !== false && !chat.last_snippet && !chat.last_error
    && !chat.forked_from_chat_id && !chat.schedule_id && !chat.helper?.kind && !chat.unsure_discussion
    && tasks.loadedWorkspace === workspace && tasks.health.status === 'ready'
    && !chat.retry && !chat.pinned_file_path && !tasks.isTaskChat(chat) && !pins.keys.has(`chat:${id}`)
    && workspace && workspace === store.activeWorkspace && store.projectFor(id)?.workspace === workspace
    && !store.projectFor(id)?.is_system && !hasHistory.value.has(id)
    && id !== store.activeChatId && id !== store.besideChatId && !store.messages[id]?.length
    && !drafts.has(id) && !store.hasStagedAttachments(id) && !store.queuedFor(id).length
    && !chat.pending_queue?.length && !chat.pending_takes?.length && !store.pendingQueueTakes[id]?.length
    && !store.chatIsRunning(id) && !store.chatNeedsYou(id)
}

const candidates = computed(() => {
  void revision.value
  const time = now.value.getTime()
  if (pausedUntil.value > time) return []
  const drafts = chatDraftIds()
  return props.chats.filter(chat => eligible(chat, drafts, time))
})
const label = computed(() => candidates.value.length === 1 ? t('Delete 1 empty chat')
  : t('Delete {n} empty chats').replace('{n}', candidates.value.length.toLocaleString(formatLocale.value)))

async function remove() {
  if (busy.value || !candidates.value.length) return
  // Never expand consent to include chats added while the dialog is open.
  const batch = candidates.value.map(chat => chat.chat_id)
  if (!await askConfirm(t('This cannot be undone.'), {
    title: label.value, confirmLabel: t('Delete'), destructive: true,
  })) {
    await nextTick()
    trigger.value?.focus()
    return
  }
  busy.value = true
  try {
    let failed = false
    for (const id of batch) {
      const chat = store.chatById(id)
      if (!chat || !eligible(chat, chatDraftIds(), Date.now())) continue
      try {
        // A zero turn count alone doesn't prove an unopened transcript is blank.
        const page = await api.get<HistoryPage>(`/api/chats/${encodeURIComponent(id)}/messages?limit=1`)
        if (page.total !== 0 || historyWindow(page).rows.length) {
          hasHistory.value.add(id)
          continue
        }
        const current = store.chatById(id)
        if (!current || !eligible(current, chatDraftIds(), Date.now())) continue
        if (!await store.deleteChat(id, { onlyIfEmpty: true, selectNext: false })) failed = true
      } catch {
        failed = true
      }
    }
    if (failed) store.pushErrorToast(t('Some chats could not be deleted.'), t('Try again'))
  } finally {
    revision.value++
    busy.value = false
  }
}
</script>

<template>
  <section v-if="candidates.length" class="card empty-chat-suggestion">
    <h3>{{ t('Empty chats') }}</h3>
    <p>{{ t('These chats are at least a day old and have no messages. Drafts on other devices aren’t visible here.') }}</p>
    <div class="actions">
      <button ref="trigger" type="button" class="btn-small btn-danger" :disabled="busy" @click="remove">{{ label }}</button>
      <button type="button" class="btn-small" :disabled="busy" @click="pausedUntil = Date.now() + 7 * day">{{ t('Next week') }}</button>
    </div>
  </section>
</template>

<style scoped>
.empty-chat-suggestion {
  margin-block: var(--space-3);
  min-width: 0;
  overflow-wrap: anywhere;
  font: var(--text-base)/1.5 var(--font);
}
h3 { margin: 0; font-size: var(--text-lg); }
p { margin: 0; }
.actions { display: flex; flex-wrap: wrap; gap: var(--space-2); }
button { min-height: var(--touch); white-space: normal; font-size: inherit; }
</style>
