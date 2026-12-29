import { t } from '../i18n'
import { askArchiveTask } from '../lib/archiveTaskChoice'
import { ARCHIVE_CONFIRM_MESSAGE } from '../lib/archiveCopy'
import { askConfirm } from '../lib/confirm'
import { offerUndo } from '../lib/listUndo'
import { apiErrorMessage } from '../lib/errorMessage'
import type { ChatInfo } from '../lib/types'
import { useProjectStore } from '../stores/projects'
import { useTaskSignalsStore } from '../stores/taskSignals'

type ArchiveOptions = {
  next?: string
  archive_if_unchanged?: string
  eligible?: (chat: ChatInfo) => boolean
}

export function useArchiveChat() {
  const store = useProjectStore()
  const taskSignals = useTaskSignalsStore()

  /** True means the archive was accepted, including when Undo is still available. */
  async function archiveChatWithTaskCheck(chat: ChatInfo, options: ArchiveOptions = {}): Promise<boolean> {
    const id = chat.chat_id
    if (chat.archived || store.isArchiving(id)) return false
    const running = store.chatIsRunning(id)
    const origin = store.activeWorkspace
    const task = taskSignals.taskForChat(chat)
    const workspace = taskSignals.loadedWorkspace
    if (task && workspace && task.status !== 'done' && taskSignals.chatHoldsTask(chat, task)) {
      // Approval clears an existing chat's stamp. Capture its origin before
      // opening the dialog so an explicit Archive still takes effect.
      const serverArchives = chat.helper?.kind === 'task_delegation' && !chat.helper.existing_chat
      const choice = await askArchiveTask(task, workspace, taskSignals.isAwaitingReview(task))
      if (origin !== store.activeWorkspace) return false
      if (choice === 'cancel') return false
      if (choice === 'approved' && serverArchives) {
        if (options.next) await store.switchChat(options.next)
        return true
      }
      // Task decisions can already have changed the board. Never imply that
      // undoing the archive could also reverse a completion or approval.
      if (choice !== 'keep') {
        await store.archiveChat(id, options)
        return true
      }
    } else if (running && !await askConfirm(t(ARCHIVE_CONFIRM_MESSAGE), { title: 'Archive chat', confirmLabel: 'Archive', initialFocus: 'confirm' })) {
      return false
    }
    const current = store.chatById(id)
    if (origin !== store.activeWorkspace || !current || current.archived) return false
    const archive = store.beginArchive(id, options)
    if (!archive) return false
    offerUndo({
      key: `chat:archive:${id}`,
      title: t('Archived'),
      body: current.title,
      undo: archive.undo,
      async commit() {
        const latest = store.chatById(id)
        if (!latest || (!running && store.chatIsRunning(id)) || (options.eligible && !options.eligible(latest))) {
          await archive.undo()
          if (latest) store.pushErrorToast(t('Could not archive chat'), latest.title, { source: { chatId: id } })
          return
        }
        // Store rollback already reports the error with its source chat.
        await archive.commit().catch(() => {})
      },
    })
    return true
  }

  async function toggleReadWithUndo(chat: ChatInfo): Promise<void> {
    const id = chat.chat_id
    const origin = store.activeWorkspace
    const read = store.chatUnread(id) > 0
    try {
      const change = await store.changeChatRead(id, read)
      if (origin !== store.activeWorkspace) return change?.commit()
      if (change) offerUndo({
        key: `chat:read:${id}`,
        title: read ? t('Mark read') : t('Mark unread'),
        body: chat.title,
        ...change,
      })
    } catch (error) {
      store.pushErrorToast(t('Could not save your choice.'), apiErrorMessage(error), { source: { chatId: id } })
    }
  }

  return { archiveChatWithTaskCheck, toggleReadWithUndo }
}
