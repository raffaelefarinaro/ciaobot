import { isMemoryPassChat } from './memoryPass'
import { isCareChat } from './automationWorkspace'
import type { ChatInfo } from './types'

export const RECENT_CHAT_LIMIT = 5
const sessionHistory = new Map<string, string[]>()

export function isRecentChat(chat: ChatInfo): boolean {
  return !chat.archived && chat.local !== false && !isMemoryPassChat(chat) && !isCareChat(chat)
}

export function recentlyOpenedChatIds(workspace: string): string[] {
  const unsaved = sessionHistory.get(workspace)
  if (unsaved) return unsaved
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(`ciao-recent-chats:${workspace}`) ?? 'null')
    if (Array.isArray(raw)) {
      return [...new Set(raw.filter((id): id is string => typeof id === 'string' && id !== ''))]
    }
  } catch { /* The switcher also works when browser storage is unavailable. */ }
  return []
}

export function rememberOpenedChat(workspace: string, id: string, chats: ChatInfo[]): void {
  const previous = recentlyOpenedChatIds(workspace)
  // Retain one entry per available chat. Pruning here lets the list still fill
  // its five slots if several newer chats are later removed.
  const available = new Set(chats.filter(isRecentChat).map(chat => chat.chat_id))
  const next = [id, ...previous.filter(other => other !== id && available.has(other))]
  if (previous[0] === id && next.length === previous.length) return
  try {
    localStorage.setItem(`ciao-recent-chats:${workspace}`, JSON.stringify(next))
    sessionHistory.delete(workspace)
  } catch {
    sessionHistory.set(workspace, next)
  }
}
