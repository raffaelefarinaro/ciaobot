import type { useProjectStore } from '../stores/projects'
import { isRecentChat, RECENT_CHAT_LIMIT, recentlyOpenedChatIds } from './recentChats'

// Keep the activity predicates independent: a shell can still be running
// after an unread answer arrives. Only the All view assigns a single group.
export function chatActivityRows(store: ReturnType<typeof useProjectStore>, workspace: string, currentId: string) {
  const projects = new Map(store.projects.filter(p => p.workspace === workspace).map(p => [p.project_id, p.name]))
  const rows = store.chats.flatMap(chat => {
    const id = chat.chat_id
    const project = projects.get(chat.project_id)
    if (id === currentId || project === undefined || !isRecentChat(chat) || store.isHomeUpload(chat)) return []
    const needs = store.chatNeedsYou(id)
    const unread = store.chatUnread(id) > 0
    const working = store.chatIsRunning(id)
    return [{ chat, project, needs, unread, working, earlier: !needs && !unread && !working }]
  })
  rows.sort(({ chat: a }, { chat: b }) =>
    (b.last_activity_at || b.created_at || '').localeCompare(a.last_activity_at || a.created_at || ''))
  return {
    all: rows,
    needs: rows.filter(row => row.needs),
    unread: rows.filter(row => row.unread),
    working: rows.filter(row => row.working),
    earlier: rows.filter(row => row.earlier),
  }
}

export type ChatActivityRows = ReturnType<typeof chatActivityRows>
export type ChatFilter = 'all' | 'unread' | 'working' | 'earlier'

export function switcherGroups(rows: ChatActivityRows, workspace: string, filter: ChatFilter) {
  if (filter !== 'all') return rows[filter].length ? [{ key: filter, entries: rows[filter] }] : []
  const remaining = new Map(rows.all.map(row => [row.chat.chat_id, row]))
  const recent = []
  for (const id of recentlyOpenedChatIds(workspace)) {
    const row = remaining.get(id)
    if (!row) continue
    recent.push(row)
    remaining.delete(id)
    if (recent.length === RECENT_CHAT_LIMIT) break
  }
  const groups = [{ key: 'recent' as const, entries: recent }]
  const rest = (['needs', 'unread', 'working', 'earlier'] as const).map(key => ({
    key,
    entries: rows[key].filter(row => remaining.delete(row.chat.chat_id)),
  }))
  return [...groups, ...rest].filter(group => group.entries.length)
}
