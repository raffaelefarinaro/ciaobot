<template>
  <div ref="host" class="home-chat-row">
    <SwipeRow :key="mode ? `${chat.failure_id}:${mode}` : 'read'"
      :label="chat.title" :right-label="rightLabel" :left-label="working ? '' : t('Archive')"
      :right-icon="rightIcon" left-icon="archive" :disabled="chat.local === false"
      long-press-menu @ready="onSwipeReady" @right="act(primary)" @left="act(archive)">
      <slot :replay-warning="replayWarning" />
      <template #desktop>
        <div class="home-chat-actions">
          <button
            type="button"
            class="home-chat-action"
            :title="replayWarning ? `${rightLabel} · ${replayWarning}` : rightLabel"
            :aria-label="[rightLabel, chat.title, replayWarning].filter(Boolean).join(' · ')"
            :disabled="busy"
            @click="act(primary, $event)"
          ><AppIcon :name="rightIcon" /></button>
          <button
            v-if="!working"
            type="button"
            class="home-chat-action"
            :title="t('Archive')"
            :aria-label="`${t('Archive')} · ${chat.title}`"
            @click="act(archive, $event)"
          ><AppIcon name="archive" /></button>
        </div>
      </template>
    </SwipeRow>
  </div>
</template>

<script setup lang="ts">
/*
 * Quick actions over a Home chat row's time, shown while the row is hovered or
 * holds keyboard focus. The row is itself a button, so these are its siblings.
 * The host runs each action, because acting usually moves or removes the row
 * and only the host can hand keyboard focus to its neighbour. On touch the
 * SwipeRow hides the ⋯ trigger and opens its menu with a long press instead.
 */
import { computed, ref } from 'vue'
import { t } from '../i18n'
import { nativeHaptic } from '../lib/pwaPlatform'
import type { ChatInfo } from '../lib/types'
import { useArchiveChat } from '../composables/useArchiveChat'
import { useHomeRetry } from '../composables/useHomeRetry'
import { useProjectStore } from '../stores/projects'
import AppIcon from './AppIcon.vue'
import SwipeRow from './SwipeRow.vue'

const props = defineProps<{ chat: ChatInfo; working?: boolean; needsYou?: boolean }>()
const emit = defineEmits<{ act: [host: HTMLElement | null, run: () => Promise<unknown>] }>()
const host = ref<HTMLElement | null>(null)
const store = useProjectStore()
const { archiveChatWithTaskCheck, toggleChatRead } = useArchiveChat()
const unread = computed(() => store.chatUnread(props.chat.chat_id) > 0)
const { mode, busy, retry } = useHomeRetry(props)
const replayWarning = computed(() => mode.value === 'replay' ? t('The session ended. Retrying the original request may repeat work.') : '')
const rightLabel = computed(() => busy.value ? t('Retrying…') : mode.value ? t('Retry') : unread.value ? t('Mark read') : t('Mark unread'))
const rightIcon = computed(() => mode.value || busy.value ? 'refresh' : unread.value ? 'check' : 'unread')

function onSwipeReady(direction: 'left' | 'right') {
  if (direction === 'right' && (mode.value || busy.value)) return
  nativeHaptic('selection')
}

function act(run: () => Promise<unknown>, event?: MouseEvent) {
  const keyboard = event ? event.detail === 0 : document.activeElement?.matches('[role="menuitem"]:focus-visible')
  emit('act', keyboard ? host.value : null, run)
}

const primary = computed(() => mode.value || busy.value ? retry : () => toggleChatRead(props.chat))
// A failed archive already put the row back and showed a toast.
const archive = () => archiveChatWithTaskCheck(props.chat).catch(() => {})
</script>

<style scoped>
.home-chat-actions {
  position: absolute;
  inset-block: 0;
  /* Lines the icon, not its button, up with the time it replaces. */
  right: -6px;
  display: none;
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
@media (min-width: 768px) and (hover: hover) and (pointer: fine) {
  .home-chat-actions { display: flex; }
  .home-chat-row:is(:hover, :has(:focus-visible)) .home-chat-actions { opacity: 1; pointer-events: auto; }
  .home-chat-row :deep(.list-row-end) { min-width: 68px; }
  .home-chat-row:is(:hover, :has(:focus-visible)) :deep(.list-row:not(:disabled) .list-row-end) { visibility: hidden; }
}
@media (prefers-reduced-motion: reduce) {
  .home-chat-action { transition: none; }
}
</style>
