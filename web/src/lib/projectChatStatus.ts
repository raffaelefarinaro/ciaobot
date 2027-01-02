import { t } from '../i18n'
import type { useProjectStore } from '../stores/projects'
import { runningShellsLabel } from './runningShellsLabel'
import type { ChatInfo } from './types'

// Home's tier order: a question or permission beats work in flight, which
// beats an unread reply.
export function projectChatStatus(store: ReturnType<typeof useProjectStore>, chat: ChatInfo): string {
  if (store.chatNeedsYou(chat.chat_id)) return store.chatPendingQuestion(chat.chat_id) || t('waiting for you')
  if (store.chatIsWorking(chat.chat_id)) return t('agent is working')
  const agents = store.chatRunningAgents(chat.chat_id)
  if (agents) return agents === 1 ? t('1 subagent running') : t('{n} subagents running').replace('{n}', String(agents))
  if (store.chatReplyPending(chat.chat_id)) return t('Reply pending')
  // After unread, as on Home: a fresh reply files a chat under Unread there too.
  if (store.chatUnread(chat.chat_id) > 0) return t('new reply')
  const shells = store.chatRunningShells(chat.chat_id)
  if (shells > 0) return runningShellsLabel(shells)
  return t('no new activity')
}
