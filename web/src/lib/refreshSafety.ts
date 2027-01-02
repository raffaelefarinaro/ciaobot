import { composerFilesPending, retainedHomeDrafts } from '../composables/useComposerInputs'
import { OVERLAY_STATE_KEY } from '../composables/useOverlayBackEntry'
import { router } from '../router'
import { useFileViewerStore } from '../stores/fileViewer'
import { useItemPeekStore } from '../stores/itemPeek'
import { useProjectStore } from '../stores/projects'
import { chatDraftIds } from './chatDrafts'
import { pendingConfirm } from './confirm'
import { pendingNewChat } from './newChat'
import { pendingPrompt } from './prompt'
import { voiceSource } from './voiceSource'

// unsentFor excludes frames still awaiting acknowledgement, and the chat
// list can omit workspaces with staged attachments. Empty buckets are removed.
function hasStoredWork(): boolean {
  try {
    const populated = (raw: string | null) => !!raw && Object.keys(JSON.parse(raw)).length > 0
    return populated(sessionStorage.getItem('ciao-unconfirmed-messages'))
      || ['ciao-unacked-sends', 'ciao-pending-images', 'ciao-pending-files', 'ciao-pending-comments',
        'ciao-pending-chat-comments'].some(key => populated(localStorage.getItem(key)))
  } catch {
    return true
  }
}

/** Called only after detecting a different frontend build, immediately before reload. */
export function safeToRefresh(): boolean {
  const route = router.currentRoute.value
  if (route.name !== 'chat' && route.name !== 'chat-detail') return false
  const store = useProjectStore()
  if (!store.bootstrapped || store.serverRestarting || store.besideChatId || store.toasts.length) return false
  if (route.params.chatId && route.params.chatId !== store.activeChatId) return false
  if (pendingConfirm.value || pendingPrompt.value || pendingNewChat.value || history.state?.[OVERLAY_STATE_KEY]
    || useFileViewerStore().isOpen || useItemPeekStore().isOpen) return false

  if (voiceSource.value || composerFilesPending() || store.hasHomeDraft() || retainedHomeDrafts.get(store)?.()
    || chatDraftIds().size || hasStoredWork()) return false
  if (Object.values(store.streaming).some(Boolean) || Object.values(store.projectStreaming).some(Boolean)
    || Object.values(store.creatingChatProjectIds).some(Boolean) || Object.values(store.archivingChats).some(Boolean)
    || Object.values(store.pendingChatModeWrites).some(Boolean)
    || Object.values(store.queuedMessages).some(rows => rows.length)
    || Object.values(store.pendingQueueTakes).some(rows => rows.length)
    || Object.keys(store.permissionSubmissions).length || Object.keys(store.questionSubmissions).length) return false
  if (store.activeChatId && (store.chatIsRunning(store.activeChatId) || store.chatNeedsInput(store.activeChatId)
    || store.hasStagedAttachments(store.activeChatId) || store.unsentFor(store.activeChatId).length)) return false
  if (store.chats.some(({ chat_id }) => store.hasStagedAttachments(chat_id) || store.unsentFor(chat_id).length)) return false

  // Some editors, IME text and popovers live only in mounted components.
  // Desktop chats autofocus their empty composer on open. Focus alone
  // would keep those tabs on the old release indefinitely.
  if (document.activeElement?.closest('input, textarea:not([data-idle-composer]), select, [contenteditable], [role="textbox"], iframe')
    || document.querySelector(`dialog[open], [aria-modal="true"], [role="dialog"], [role="alertdialog"],
      [role="menu"], [role="listbox"], .terminal-pane--open, .pinned-file-panel, .voice-dock,
      .composer-bar--dictating, .dictation-preparing, .recording, .pending-attachments`)) return false
  return !Array.from(document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
    'textarea, input:not([type]), input[type="text"], input[type="search"], input[type="file"]',
  )).some(field => field.value)
}
