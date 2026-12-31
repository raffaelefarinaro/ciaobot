<template>
  <span :id="headingId" class="sr-only">
    {{ workspace ? t('Chats in {workspace}').replace('{workspace}', () => workspace) : t('Chats in this workspace') }}
  </span>
  <ChatSwitcherTabs v-model="filter" :heading-id="headingId" :rows="activity" :labels="labels" />
  <div ref="panel" :id="`${headingId}-panel`" role="tabpanel" :aria-labelledby="`${headingId}-${filter}`">
    <template v-for="{ key, entries } in groups" :key="key">
      <p :id="`${headingId}-group-${key}`" class="recent-chat-heading">{{ labels[key] }}</p>
      <ul class="recent-chat-list" :aria-labelledby="`${headingId}-group-${key}`">
        <li v-for="{ chat, project } in entries" :key="chat.chat_id">
          <button type="button" class="recent-chat-row" :data-chat-id="chat.chat_id" @click="$emit('select', chat.chat_id)">
            <span class="recent-chat-copy">
              <span class="recent-chat-title" :title="chat.title">{{ chat.title || t('New chat') }}</span>
              <span class="recent-chat-project" :title="project">{{ project }}</span>
            </span>
            <ChatSignals :chat-id="chat.chat_id" :hue="hue" />
          </button>
        </li>
      </ul>
    </template>
    <p v-if="!groups.length" class="recent-chat-empty" role="status">
      {{ filter === 'all' ? t('No other chats opened in this workspace yet.') : t('No matching active chats.') }}
    </p>
  </div>
</template>

<script setup lang="ts">
import { t } from '../i18n'
import { computed, nextTick, ref, watch } from 'vue'
import { chatActivityRows, switcherGroups, type ChatActivityRows, type ChatFilter } from '../lib/chatSwitcher'
import { workspaceAccent } from '../lib/workspaceColors'
import { useProjectStore } from '../stores/projects'
import ChatSignals from './ChatSignals.vue'
import ChatSwitcherTabs from './ChatSwitcherTabs.vue'

const props = defineProps<{
  chatId: string
  workspace: string
  headingId: string
  rows?: ChatActivityRows
}>()
defineEmits<{ select: [chatId: string] }>()

const store = useProjectStore()
const hue = computed(() => workspaceAccent(store.workspaces, props.workspace, store.activeWorkspace))
const filter = ref<ChatFilter>('all')
const labels = computed(() => ({
  all: t('All'), recent: t('Recently opened'), needs: t('Needs you'),
  unread: t('To read'), working: t('Working'), earlier: t('Earlier'),
}))
const activity = computed(() => props.rows ?? chatActivityRows(store, props.workspace, props.chatId))
const groups = computed(() => switcherGroups(activity.value, props.workspace, filter.value))
const panel = ref<HTMLElement | null>(null)
watch(filter, () => {
  const popup = panel.value?.closest<HTMLElement>('[data-recent-chats]')
  if (popup) popup.scrollTop = 0
}, { flush: 'post' })

// A live update can move the focused chat to another group or out of the filter.
watch(groups, async () => {
  const root = panel.value
  const focused = document.activeElement
  if (!root || !(focused instanceof HTMLButtonElement) || !root.contains(focused)) return
  const rows = () => Array.from(root.querySelectorAll<HTMLButtonElement>('.recent-chat-row'))
  const index = rows().indexOf(focused)
  await nextTick()
  if (!root.isConnected || document.activeElement !== document.body) return
  const next = rows()
  const target = next.find(row => row.dataset.chatId === focused.dataset.chatId)
    ?? next[Math.min(index, next.length - 1)]
    ?? document.getElementById(`${props.headingId}-${filter.value}`)
  target?.focus()
})
</script>

<style scoped>
.recent-chat-heading,
.recent-chat-empty {
  margin: 0;
  padding: var(--space-2) var(--space-3);
  color: var(--fg2);
}
.recent-chat-heading { font-size: var(--text-sm); font-weight: 600; overflow-wrap: anywhere; }
.recent-chat-empty { font-size: var(--text-sm); }
.recent-chat-list { list-style: none; margin: 0; padding: 0; }
.recent-chat-row {
  scroll-margin-block-start: calc(var(--touch) + var(--space-2));
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  width: 100%;
  min-height: var(--touch);
  padding: var(--space-1) var(--space-3);
  border: 0;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--fg);
  font: inherit;
  text-align: start;
  cursor: pointer;
}
@media (max-width: 340px) {
  .recent-chat-row { scroll-margin-block-start: calc(2 * var(--touch) + var(--space-2)); }
}
.recent-chat-row:hover,
.recent-chat-row:focus-visible { background: var(--bg3); }
.recent-chat-row:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
.recent-chat-copy { min-width: 0; }
.recent-chat-title,
.recent-chat-project { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.recent-chat-title { font-size: var(--text-sm); font-weight: 600; }
.recent-chat-project { font-size: var(--text-xs); color: var(--fg2); }
</style>
