import { t } from '../i18n'
import { useProjectStore } from '../stores/projects'
import { writeClipboard } from '../lib/codeCopy'
import { askConfirm } from '../lib/confirm'
import { errorMessage } from '../lib/errorMessage'
import type { ChatInfo } from '../lib/types'

export function useChatActions() {
  const store = useProjectStore()

  function moveTargets(chat: ChatInfo | null | undefined) {
    if (!chat) return []
    return store.workspaceProjects
      .filter(project => project.project_id !== chat.project_id)
      .sort((a, b) => (a.name === 'General' ? -1 : b.name === 'General' ? 1 : a.name.localeCompare(b.name)))
  }

  async function copyChatId(chatId: string) {
    try {
      if (!await writeClipboard(chatId)) throw new Error('copy failed')
      store.pushToast({ chat_id: chatId, title: t('Chat ID copied'), body: chatId })
    } catch (e) {
      store.pushErrorToast(t('Could not copy chat ID'), errorMessage(e), { source: { chatId } })
    }
  }

  async function moveChat(chatId: string, targetProjectId: string) {
    try {
      await store.moveChat(chatId, targetProjectId)
      return true
    } catch (e) {
      store.pushErrorToast(t('Could not move chat'), errorMessage(e), { source: { chatId } })
      return false
    }
  }

  async function setRetry(chatId: string) {
    if (!await askConfirm(t('This schedules the last request and its images again, and may repeat actions already performed.'), {
      title: 'Schedule literal rerun?', confirmLabel: 'Schedule rerun',
    })) return
    try {
      await store.loadMessages(chatId)
      const lastUser = [...(store.messages[chatId] || [])].reverse().find(message => message.role === 'user')
      const text = lastUser?.content?.trim()
      if (!text) {
        store.pushToast({ chat_id: '', title: t('Nothing to retry'), body: t('Open the chat or send a message first — there is no user turn to retry.') })
        return
      }
      await store.setChatRetry(chatId, text, lastUser?.images)
    } catch (e) {
      store.pushErrorToast(t('Could not schedule rerun'), `${t('The retry slot may have changed. Inspect the saved schedule.')} ${errorMessage(e)}`, { source: { chatId } })
    }
  }

  async function stopLiteralRetry(chatId: string, scheduleId: string) {
    if (!await askConfirm(t('Stop this scheduled prompt? A replacement schedule will not be stopped.'), {
      title: 'Stop scheduled prompt?', confirmLabel: 'Stop trying',
    })) return
    try {
      await store.stopChatRetry(chatId, scheduleId)
    } catch (e) {
      store.pushErrorToast(t('Could not stop scheduled prompt'), `${t('The schedule may have changed. Inspect it before trying again.')} ${errorMessage(e)}`, { source: { chatId, scheduleId } })
    }
  }

  async function deleteChat(chatId: string) {
    if (!await askConfirm(t('Delete this chat permanently? It cannot be recovered.'), {
      title: 'Delete chat',
      confirmLabel: 'Delete chat',
    })) return
    try {
      await store.deleteChat(chatId)
    } catch (e) {
      store.pushErrorToast(t('Could not delete chat'), errorMessage(e), { source: { chatId } })
    }
  }

  return { moveTargets, copyChatId, moveChat, setRetry, stopLiteralRetry, deleteChat }
}
