<template>
  <div class="home-chat-actions">
    <button
      type="button"
      class="home-chat-action"
      :title="readLabel"
      :aria-label="`${readLabel} · ${chat.title}`"
      @click="emit('act', $event, toggleRead)"
    ><AppIcon :name="unread ? 'check' : 'unread'" /></button>
    <!-- Not on a running chat: archiving ends its turn, too much for a quick button. -->
    <button
      v-if="!working"
      type="button"
      class="home-chat-action"
      :title="t('Archive')"
      :aria-label="`${t('Archive')} · ${chat.title}`"
      @click="emit('act', $event, archive)"
    ><AppIcon name="archive" /></button>
  </div>
</template>

<script setup lang="ts">
/*
 * Quick actions over a Home chat row's time, shown while the row is hovered or
 * holds keyboard focus. The row is itself a button, so these are its siblings.
 * The host runs each action, because acting usually moves or removes the row
 * and only the host can hand keyboard focus to its neighbour.
 */
import { computed } from 'vue'
import { t } from '../i18n'
import type { ChatInfo } from '../lib/types'
import { useArchiveChat } from '../composables/useArchiveChat'
import { useProjectStore } from '../stores/projects'
import AppIcon from './AppIcon.vue'

const props = defineProps<{ chat: ChatInfo; working?: boolean }>()
const emit = defineEmits<{ act: [event: MouseEvent, run: () => Promise<unknown>] }>()
const store = useProjectStore()
const { archiveChatWithTaskCheck } = useArchiveChat()
const unread = computed(() => store.chatUnread(props.chat.chat_id) > 0)
const readLabel = computed(() => unread.value ? t('Mark read') : t('Mark unread'))

const toggleRead = () => unread.value ? store.markRead(props.chat.chat_id) : store.markUnread(props.chat.chat_id)
// A failed archive already put the row back and showed a toast.
const archive = () => archiveChatWithTaskCheck(props.chat).catch(() => {})
</script>

<style scoped>
.home-chat-actions {
  position: absolute;
  inset-block: 0;
  /* Lines the icon, not its button, up with the time it replaces. */
  right: -6px;
  display: flex;
  align-items: center;
  /* Transparent rather than hidden, so Tab and screen readers still reach them. */
  opacity: 0;
  pointer-events: none;
}
.home-chat-action {
  display: grid;
  place-items: center;
  width: 36px;
  height: 36px;
  padding: 0;
  border: 0;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--fg2);
  cursor: pointer;
  transition: background 120ms var(--ease), color 120ms var(--ease);
}
.home-chat-action:hover { background: var(--bg3); color: var(--accent); }
.home-chat-action:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; color: var(--accent); }
/* A touch screen has no hover to reveal them; a connected keyboard still does. */
@media (hover: none) {
  .home-chat-actions { visibility: hidden; }
}
@media (pointer: coarse) {
  .home-chat-action { width: var(--touch); height: var(--touch); }
}
@media (prefers-reduced-motion: reduce) {
  .home-chat-action { transition: none; }
}
</style>
