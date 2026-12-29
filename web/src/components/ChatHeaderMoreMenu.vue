<template>
  <div class="chat-more">
    <DropdownMenuRoot v-model:open="menuOpen" :modal="false">
      <DropdownMenuTrigger as-child>
        <button
          ref="triggerEl"
          type="button"
          class="btn-icon chat-more-btn"
          :aria-label="triggerLabel"
          :title="t('More chat actions')"
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.6" /><circle cx="12" cy="12" r="1.6" /><circle cx="19" cy="12" r="1.6" /></svg>
          <span v-if="inbox.count > 0" class="chat-more-dot" aria-hidden="true"></span>
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuPortal>
        <!-- as-child, with the menu box in this template: the scoped styles only
             reach elements rendered here, not the popper wrapper reka builds. -->
        <DropdownMenuContent
          as-child
          align="end"
          :side-offset="6"
          :collision-padding="8"
          @close-auto-focus="onCloseAutoFocus"
        >
          <div class="chat-more-menu">
            <ChatHomePinItem v-if="chat" :key="store.activeWorkspace" :chat="chat" v-slot="{ label }">
              <svg class="chat-more-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
                <path d="m14 3 7 7m-8-6-4 6-4 1 8 8 1-4 6-6M9 15l-6 6" />
              </svg>
              <span class="chat-more-label">{{ label }}</span>
            </ChatHomePinItem>
            <DropdownMenuItem as-child @select="emit('details')">
              <button type="button">
                <svg class="chat-more-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9" /><line x1="12" y1="11" x2="12" y2="16" /><line x1="12" y1="8" x2="12.01" y2="8" /></svg>
                <span class="chat-more-label">{{ t('Chat details') }}</span>
              </button>
            </DropdownMenuItem>
            <DropdownMenuItem as-child @select="requestSheet">
              <button type="button">
                <svg class="chat-more-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="square" stroke-linejoin="miter" aria-hidden="true"><path d="M6 17V10a6 6 0 0 1 12 0v7" /><line x1="4" y1="17" x2="20" y2="17" /><line x1="10" y1="21" x2="14" y2="21" /></svg>
                <span class="chat-more-label">{{ t('Notifications') }}</span>
                <span v-if="inbox.count > 0" class="chat-more-count" aria-hidden="true">{{ inbox.badgeText }}</span>
              </button>
            </DropdownMenuItem>
            <template v-if="chat && !chat.archived">
              <DropdownMenuSeparator class="chat-more-sep" />
              <DropdownMenuItem as-child @select="actions.copyChatId(chat.chat_id)">
                <button type="button"><span class="chat-more-label">{{ t('Copy chat ID') }}</span></button>
              </DropdownMenuItem>
              <DropdownMenuItem as-child @select="queueRename">
                <button type="button"><span class="chat-more-label">{{ t('Rename') }}</span></button>
              </DropdownMenuItem>
              <DropdownMenuSub v-if="moveTargets.length" v-model:open="moveOpen">
                <DropdownMenuSubTrigger as-child>
                  <button ref="moveTrigger" type="button">
                    <span class="chat-more-label">{{ t('Move to...') }}</span>
                    <svg class="chat-more-chevron" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="m9 6 6 6-6 6" /></svg>
                  </button>
                </DropdownMenuSubTrigger>
                <DropdownMenuPortal>
                  <DropdownMenuSubContent as-child :collision-padding="8" :side-offset="4">
                    <div class="chat-more-menu">
                      <DropdownMenuItem
                        v-for="project in moveTargets"
                        :key="project.project_id"
                        as-child
                        @select="actions.moveChat(chat.chat_id, project.project_id)"
                      >
                        <button type="button" :title="project.name"><span class="chat-more-label">{{ project.name }}</span></button>
                      </DropdownMenuItem>
                      <DropdownMenuSeparator class="chat-more-sep" />
                      <DropdownMenuItem as-child @select.prevent="closeMoveMenu">
                        <button type="button"><span class="chat-more-label">{{ t('Back') }}</span></button>
                      </DropdownMenuItem>
                    </div>
                  </DropdownMenuSubContent>
                </DropdownMenuPortal>
              </DropdownMenuSub>
              <template v-if="chat.retry?.status === 'pending'">
                <DropdownMenuItem v-if="chat.retry.mode !== 'continue_recovery' && chat.retry.schedule_id" as-child @select="actions.stopLiteralRetry(chat.chat_id, chat.retry.schedule_id!)">
                  <button type="button"><span class="chat-more-label">{{ t('Stop trying') }}</span></button>
                </DropdownMenuItem>
                <DropdownMenuItem v-else as-child disabled>
                  <button type="button" disabled><span class="chat-more-label">{{ t('Inspect schedule in chat') }}</span></button>
                </DropdownMenuItem>
              </template>
              <DropdownMenuItem v-else as-child @select="actions.setRetry(chat.chat_id)">
                <button type="button"><span class="chat-more-label">{{ t('Schedule literal rerun…') }}</span></button>
              </DropdownMenuItem>
              <DropdownMenuItem as-child @select="toggleReadWithUndo(chat)">
                <button type="button"><span class="chat-more-label">{{ store.chatUnread(chat.chat_id) ? t('Mark read') : t('Mark unread') }}</span></button>
              </DropdownMenuItem>
              <DropdownMenuItem as-child @select="emit('archive')">
                <button type="button"><span class="chat-more-label">{{ t(ARCHIVE_MENU_LABEL) }}</span></button>
              </DropdownMenuItem>
              <DropdownMenuItem as-child @select="actions.deleteChat(chat.chat_id)">
                <button type="button" class="chat-more-delete"><span class="chat-more-label">{{ t('Delete') }}</span></button>
              </DropdownMenuItem>
            </template>
            <template v-if="historyNav.canBack.value">
              <DropdownMenuSeparator class="chat-more-sep" />
              <DropdownMenuItem as-child @select="historyNav.back">
                <!-- The label names the page behind this one, so it can be any
                     length: it truncates, and the title carries the whole of it. -->
                <button type="button" :title="historyNav.backLabel.value">
                  <svg class="chat-more-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 18 9 12 15 6" /></svg>
                  <span class="chat-more-label">{{ historyNav.backLabel.value }}</span>
                </button>
              </DropdownMenuItem>
            </template>
          </div>
        </DropdownMenuContent>
      </DropdownMenuPortal>
    </DropdownMenuRoot>
    <!-- The sheet has no button of its own here: the ⋯ trigger is its anchor. -->
    <NotificationBell ref="bell" :trigger="false" variant="sheet" />
  </div>
</template>

<script setup lang="ts">
import { t } from '../i18n'
import {
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuPortal,
  DropdownMenuRoot,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from 'reka-ui'
import { computed, nextTick, ref } from 'vue'
import NotificationBell from './NotificationBell.vue'
import ChatHomePinItem from './ChatHomePinItem.vue'
import { useNotificationInboxStore } from '../stores/notificationInbox'
import { useHistoryNav } from '../composables/useHistoryNav'
import { useChatActions } from '../composables/useChatActions'
import { useArchiveChat } from '../composables/useArchiveChat'
import { useProjectStore } from '../stores/projects'
import { ARCHIVE_MENU_LABEL } from '../lib/archiveCopy'
import type { ChatInfo } from '../lib/types'

const props = defineProps<{ chat?: ChatInfo }>()
const emit = defineEmits<{ details: []; archive: []; rename: [chatId: string] }>()

const inbox = useNotificationInboxStore()
const historyNav = useHistoryNav()
const store = useProjectStore()
const actions = useChatActions()
const { toggleReadWithUndo } = useArchiveChat()
const moveTargets = computed(() => actions.moveTargets(props.chat))

const menuOpen = ref(false)
const moveOpen = ref(false)
const moveTrigger = ref<HTMLButtonElement | null>(null)
const triggerEl = ref<HTMLButtonElement | null>(null)
const bell = ref<InstanceType<typeof NotificationBell> | null>(null)
let sheetRequested = false
let renameChatId: string | undefined

const triggerLabel = computed(() => [
  t('More chat actions'),
  inbox.count > 0 ? t(inbox.count === 1 ? '1 unread notifications' : '{n} unread notifications').replace('{n}', String(inbox.count)) : '',
].filter(Boolean).join(', '))

// Choosing Notifications closes the menu. Reka would then return focus to the
// trigger, which would take it off the sheet that opens next, so that focus
// return is suppressed and the sheet takes focus itself.
function requestSheet() {
  sheetRequested = true
}

function queueRename() {
  renameChatId = props.chat?.chat_id
}

function closeMoveMenu() {
  moveOpen.value = false
  moveTrigger.value?.focus()
}

function onCloseAutoFocus(event: Event) {
  if (renameChatId) {
    const chatId = renameChatId
    renameChatId = undefined
    event.preventDefault()
    emit('rename', chatId)
    return
  }
  if (!sheetRequested) return
  sheetRequested = false
  event.preventDefault()
  void nextTick(() => bell.value?.open(triggerEl.value ?? undefined))
}

function focusTrigger() {
  triggerEl.value?.focus()
}

defineExpose({ focusTrigger })
</script>

<style scoped>
.chat-more-btn { position: relative; }
/* The dot hangs off the glyph's top-right corner: the trigger is 44px with the
   18px icon centred, so the glyph corner sits 13px in from the box edge. */
.chat-more-dot {
  position: absolute;
  top: 9px;
  right: 9px;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--accent);
  box-shadow: 0 0 0 2px var(--bg);
  pointer-events: none;
}
.chat-more-menu {
  z-index: 100;
  box-sizing: border-box;
  min-width: min(220px, calc(100vw - 2 * var(--space-2)));
  /* A menu, not a sheet: capped, and never wider than the screen less the 8px
     the popper keeps from each edge and the safe-area insets. */
  max-width: min(320px, calc(100vw - 2 * var(--space-2) - var(--safe-left) - var(--safe-right)));
  max-height: var(--reka-popper-available-height);
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: var(--space-1);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius);
  background: var(--bg-elev);
  box-shadow: 0 16px 36px -12px rgb(0 0 0 / 60%);
}
.chat-more-menu button {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  width: 100%;
  min-height: var(--touch);
  padding: 0 var(--space-3);
  border: 0;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--fg);
  font: inherit;
  font-size: var(--text-base);
  text-align: left;
}
.chat-more-icon {
  flex-shrink: 0;
  color: var(--fg2);
}
.chat-more-chevron { flex: none; margin-inline-start: auto; color: var(--fg2); }
.chat-more-menu .chat-more-delete { color: var(--error-text); }
.chat-more-menu button:disabled { color: var(--fg3); }
/* One line each; a long Back label gives up its tail rather than widening the menu. */
.chat-more-label {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.chat-more-menu button:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: -2px;
}
.chat-more-menu button:hover,
.chat-more-menu button[data-highlighted] { background: var(--bg3); }
.chat-more-count {
  flex: none;
  margin-left: auto;
  color: var(--fg3);
  font: 600 var(--text-xs) var(--font-mono);
  font-variant-numeric: tabular-nums;
}
.chat-more-sep {
  height: 1px;
  margin: var(--space-1) 0;
  background: var(--border);
}
</style>
