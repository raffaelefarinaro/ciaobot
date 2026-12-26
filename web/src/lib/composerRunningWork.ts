import { t } from '../i18n'
import type { useProjectStore } from '../stores/projects'
import { runningWorkFrom, type RunningWork, type WorkCard } from './runningWork'

/** Project live work only when a chat composer needs it, never from stale agent history. */
export function composerRunningWork(store: ReturnType<typeof useProjectStore>, chatId: string): RunningWork {
  const live: WorkCard[] = []
  for (const entry of store.timelineFor(chatId)) {
    if (entry.kind === 'subagent') live.push({ kind: 'subagent', card: entry.card, started_at: entry.started_at })
    else if (entry.kind === 'shell') live.push({ kind: 'shell', card: entry.card, started_at: entry.started_at })
  }
  const history: WorkCard[] = []
  for (const message of store.messagesFor(chatId)) {
    if (message.shell) history.push({ kind: 'shell', card: message.shell })
  }
  const work = runningWorkFrom(live, history)
  const foreground = store.isChatStreaming(chatId) && !store.isChatWakeStreaming(chatId)
  work.agents = foreground ? work.agents.filter(row =>
    !row.tool_use_id.startsWith('child:') && !row.tool_use_id.startsWith('child-round:'),
  ) : []
  const anonymous = store.chatRunningAgents(chatId) - work.agents.length
  for (let index = 0; index < anonymous; index++) {
    work.agents.push({ tool_use_id: `live-agent-${index}`, label: t('Subagent'), detail: '' })
  }
  if (work.shells.length && store.chatRunningShells(chatId) === 0) return { ...work, shells: [] }
  return work
}
