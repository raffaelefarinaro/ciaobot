<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { useEventListener, useNow, useStorage } from '@vueuse/core'
import { formatLocale, t } from '../i18n'
import { useArchiveChat } from '../composables/useArchiveChat'
import { CHAT_DRAFTS_STORAGE_KEY, chatDraftIds } from '../lib/chatDrafts'
import type { ChatInfo } from '../lib/types'
import { useHomePinOrderStore } from '../stores/homePinOrder'
import { useProjectStore } from '../stores/projects'
import AppIcon from './AppIcon.vue'

const props = defineProps<{ chat?: ChatInfo; chats?: ChatInfo[] }>()
const store = useProjectStore()
const { archiveChatWithTaskCheck } = useArchiveChat()
const pins = useHomePinOrderStore()
const workspace = store.activeWorkspace
const day = 86_400_000
const now = useNow({ interval: 60_000 })
const pausedUntil = useStorage(`${pins.scope}.archiveReview`, 0, undefined, { writeDefaults: false, flush: 'sync' })
const reviewing = ref(false)
const busy = ref(false)
const selected = ref<string[]>([])
const heading = ref<HTMLElement>()
const draftRevision = ref(0)
useEventListener('storage', event => {
  if (!event.key || event.key === CHAT_DRAFTS_STORAGE_KEY) draftRevision.value++
})

function eligible(chat: ChatInfo, drafts: Set<string>, time: number) {
  const id = chat.chat_id
  const age = time - Date.parse(chat.last_activity_at || '')
  return workspace && workspace === store.activeWorkspace && chat.archive_eligible
    && (props.chat ? chat.archive_suggested && age < 30 * day : age >= 30 * day)
    && !chat.archived && chat.local !== false && !pins.keys.has(`chat:${id}`)
    && !store.dismissedArchiveSuggestions.has(id)
    && store.rejectedArchiveVersions.get(id) !== chat.last_activity_at
    && !drafts.has(id) && !store.hasStagedAttachments(id) && !store.queuedFor(id).length
    && !store.pendingQueueTakes[id]?.length && !store.chatIsRunning(id) && !store.chatNeedsYou(id)
    && store.projectFor(id)?.workspace === workspace
}

const candidates = computed(() => {
  if (!props.chat && pausedUntil.value > now.value.getTime()) return []
  const chats = props.chat ? [props.chat] : props.chats || []
  if (!chats.some(c => c.archive_eligible)) return []
  void draftRevision.value
  const drafts = chatDraftIds()
  return chats.filter(chat => eligible(chat, drafts, now.value.getTime()))
})
// Consent belongs to a particular version of a chat, even across list refreshes.
const version = (chat: ChatInfo) => `${chat.chat_id}:${chat.last_activity_at}`
watch(candidates, chats => {
  const current = new Set(chats.map(version))
  selected.value = selected.value.filter(key => current.has(key))
  if (!chats.length && !busy.value) reviewing.value = false
})
const chosen = computed(() => candidates.value.filter(c => props.chat || selected.value.includes(version(c))))
const primary = computed(() => {
  if (props.chat) return t('Archive chat')
  const n = reviewing.value ? chosen.value.length : candidates.value.length
  if (!reviewing.value) return n === 1 ? t('Review 1 chat') : t('Review {n} chats').replace('{n}', n.toLocaleString(formatLocale.value))
  if (!n) return t('Archive selected')
  return n === 1 ? t('Archive 1 chat') : t('Archive {n} chats').replace('{n}', n.toLocaleString(formatLocale.value))
})
function ageLabel(chat: ChatInfo) {
  const days = Math.floor((now.value.getTime() - Date.parse(chat.last_activity_at!)) / day)
  return new Intl.RelativeTimeFormat(formatLocale.value).format(-days, 'day')
}
function review(open: boolean) {
  selected.value = []
  reviewing.value = open
  nextTick(() => heading.value?.focus())
}
function pause() {
  pausedUntil.value = Date.now() + 7 * day
  review(false)
}
async function keep(item: ChatInfo, temporary = false) {
  if (busy.value) return
  busy.value = true
  try {
    await store.updateChat(item.chat_id, { archive_suggestion_dismissed: true, ...(temporary && { temporary: true as const }) })
    if (!props.chat) await nextTick(() => heading.value?.focus())
  } catch (error) {
    store.pushErrorToast(t('Could not save your choice.'), String(error))
  } finally {
    busy.value = false
  }
}
async function confirm() {
  if (busy.value) return
  if (!props.chat && !reviewing.value) return review(true)
  if (!chosen.value.length) return
  const batch = chosen.value.map(({ chat_id, last_activity_at }) => ({ chat_id, last_activity_at }))
  busy.value = true
  let complete = true
  try {
    for (const { chat_id, last_activity_at } of batch) {
      const current = store.chatById(chat_id)
      if (!current || !last_activity_at || current.last_activity_at !== last_activity_at
        || !eligible(current, chatDraftIds(), Date.now())) {
        complete = false
        draftRevision.value++
        continue
      }
      try {
        if (props.chat) {
          // The optimistic flag is ours. All other eligibility checks still
          // apply when the undo window closes, including drafts in other tabs.
          await archiveChatWithTaskCheck(current, {
            archive_if_unchanged: last_activity_at,
            eligible: latest => latest.last_activity_at === last_activity_at
              && !!eligible({ ...latest, archived: false }, chatDraftIds(), Date.now()),
          })
          return
        }
        await store.archiveChat(chat_id, { archive_if_unchanged: last_activity_at })
      } catch {
        // The store rolls back just this row and reports the failure.
        complete = false
      }
    }
    if (!props.chat && complete) pause()
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <section v-if="candidates.length" class="card archive-suggestion">
    <h3 ref="heading" tabindex="-1">
      <AppIcon name="archive" :size="20" />
      {{ chat ? t('Archive this chat?') : reviewing ? t('Which chats can you archive?') : t('Inactive chats') }}
    </h3>
    <p v-if="chat">{{ t('Archiving removes this chat from your active list and keeps the text in your vault.') }}</p>
    <p v-else-if="!reviewing">{{ t('No activity for at least 30 days. Archive finished chats and keep their transcripts.') }}</p>
    <div v-else class="choices">
      <div v-for="item in candidates" :key="version(item)" class="choice">
        <label>
          <input v-model="selected" type="checkbox" :value="version(item)" :disabled="busy">
          <span><strong>{{ item.title }}</strong> · {{ ageLabel(item) }}
            <span v-if="item.last_snippet" class="snippet">{{ item.last_snippet }}</span>
          </span>
        </label>
        <button type="button" class="dismiss" :disabled="busy" @click="keep(item)"
          :aria-label="`${t('Never suggest again')}: ${item.title}`">{{ t('Never suggest again') }}</button>
      </div>
    </div>
    <details v-if="chat || reviewing">
      <summary>{{ t('What does Ciaobot keep?') }}</summary>
      <p>{{ t('Text stays in your vault. Archiving removes attached images. Only chats without images are suggested.') }}</p>
      <p>{{ t('Eligible chats appear in Memory → Captured activity. You choose what becomes a lasting note.') }}</p>
    </details>
    <div class="actions">
      <button type="button" class="btn-primary" :disabled="busy || (reviewing && !chosen.length)" @click="confirm">{{ primary }}</button>
      <template v-if="chat">
        <button type="button" class="btn-small" :disabled="busy" @click="keep(chat, true)">{{ t('Keep open for now') }}</button>
        <button type="button" class="dismiss" :disabled="busy" @click="keep(chat)">{{ t('Never suggest again') }}</button>
      </template>
      <button v-else type="button" class="btn-small" :disabled="busy" @click="reviewing ? review(false) : pause()">{{ reviewing ? t('Back') : t('Next week') }}</button>
    </div>
  </section>
</template>

<style scoped>
.archive-suggestion {
  flex: none;
  margin-block: var(--space-3);
  min-width: 0;
  font: var(--text-base)/1.5 var(--font);
  color: var(--fg);
  overflow-wrap: anywhere;
}
h3, .actions, label { display: flex; align-items: center; gap: var(--space-2); }
h3 { margin: 0; font-size: var(--text-lg); }
h3 svg { color: var(--accent); flex: none; }
p { margin: 0; }
summary { cursor: pointer; color: var(--accent); font-weight: 600; line-height: 1.5; padding-block: var(--space-3); }
details p + p { margin-top: var(--space-2); }
.actions { flex-wrap: wrap; }
.actions button { min-height: 44px; font-size: inherit; white-space: normal; }
.choices { max-height: 42dvh; overflow-y: auto; }
.choice { display: flex; flex-wrap: wrap; align-items: center; border-top: 1px solid var(--border); }
label { flex: 1 1 17rem; cursor: pointer; min-height: 44px; padding: var(--space-2) var(--space-1); }
.dismiss { min-height: 44px; padding-inline: var(--space-2); background: none; border: 0; cursor: pointer; color: var(--fg2); font: inherit; text-decoration: underline; }
label:hover, .dismiss:hover { background: var(--bg3); }
input { flex: none; width: 19px; height: 19px; accent-color: var(--accent); }
.snippet { display: block; color: var(--fg2); }
</style>
