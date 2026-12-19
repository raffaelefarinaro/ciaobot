<template>
  <p :id="headingId" class="recent-chat-heading">
    {{ workspace ? t('Recently opened in {workspace}').replace('{workspace}', () => workspace) : t('Recently opened') }}
  </p>
  <ul v-if="entries.length" class="recent-chat-list">
    <li v-for="{ chat, project } in entries" :key="chat.chat_id">
      <button type="button" class="recent-chat-row" @click="$emit('select', chat.chat_id)">
        <span class="recent-chat-copy">
          <span class="recent-chat-title" :title="chat.title">{{ chat.title || t('New chat') }}</span>
          <span class="recent-chat-project" :title="project">{{ project }}</span>
        </span>
        <ChatSignals :chat-id="chat.chat_id" :hue="hue" />
      </button>
    </li>
  </ul>
  <p v-else class="recent-chat-empty">{{ t('No other chats opened in this workspace yet.') }}</p>
</template>

<script setup lang="ts">
import { t } from '../i18n'
import { computed } from 'vue'
import { isRecentChat, RECENT_CHAT_LIMIT, recentlyOpenedChatIds } from '../lib/recentChats'
import { workspaceAccent } from '../lib/workspaceColors'
import { useProjectStore } from '../stores/projects'
import ChatSignals from './ChatSignals.vue'

const props = defineProps<{ chatId: string; workspace: string; headingId: string }>()
defineEmits<{ select: [chatId: string] }>()

const store = useProjectStore()
const hue = computed(() => workspaceAccent(store.workspaces, props.workspace, store.activeWorkspace))
const entries = computed(() => recentlyOpenedChatIds(props.workspace).flatMap(id => {
  if (id === props.chatId) return []
  const chat = store.chats.find(candidate => candidate.chat_id === id)
  if (!chat || !isRecentChat(chat)) return []
  const project = store.projectFor(id)
  return project?.workspace === props.workspace ? [{ chat, project: project.name }] : []
}).slice(0, RECENT_CHAT_LIMIT))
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
.recent-chat-row:hover,
.recent-chat-row:focus-visible { background: var(--bg3); }
.recent-chat-row:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
.recent-chat-copy { min-width: 0; }
.recent-chat-title,
.recent-chat-project { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.recent-chat-title { font-size: var(--text-sm); font-weight: 600; }
.recent-chat-project { font-size: var(--text-xs); color: var(--fg2); }
</style>
