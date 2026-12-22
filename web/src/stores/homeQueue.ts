import { defineStore } from 'pinia'
import { ref } from 'vue'
import type { QueueQuestion } from '../composables/useMemoryQueueQuestions'
import { api } from '../lib/api'

interface QueueBase {
  workspace: string
  questions: QueueQuestion[]
  next_after: string | null
  next_questions_after: string | null
}

// Older engines ignore summary=1 and return the original review page.
type QueuePage = QueueBase & ({ actionable_proposals: number } | {
  captures: unknown[]
  proposals: { status: string; kind: string }[]
})

// Limit full-detail reads (questions and legacy review pages).
const MAX_PAGES_PER_SECTION = 3

function proposals(page: QueuePage) {
  if ('actionable_proposals' in page) return page.actionable_proposals
  return page.proposals.filter(p =>
    p.status === 'pending' || (p.status === 'approved_unapplied' && p.kind !== 'external_care')).length
}

function questions(page: QueuePage) {
  // Bound questions already count as an Unsure item.
  return page.questions.filter(q => q.status === 'open' && (!q.item_id || q.binding_current === false)).length
}

export const useHomeQueueStore = defineStore('homeQueue', () => {
  const counts = ref<{ proposals: number; questions: number; moreProposals: boolean; moreQuestions: boolean }>()
  const failed = ref(false)
  let workspace = ''
  let pending: Promise<QueuePage> | undefined

  async function refresh(ws: string, options: { afterArchive?: boolean } = {}) {
    if (workspace === ws && pending && !options.afterArchive) return
    if (workspace !== ws) {
      workspace = ws
      counts.value = undefined
      failed.value = false
      pending = undefined
    }
    if (!ws) return
    const url = `/api/memory/managed-queue?workspace=${encodeURIComponent(ws)}&summary=1`
    const read = pending = api.get<QueuePage>(url)
    try {
      const page = await read
      if (pending !== read || page.workspace !== ws) return
      const countSection = async (key: 'after' | 'questions_after', count: (page: QueuePage) => number) => {
        let current = page
        let previous = ''
        let capturesOnly = key === 'after'
        for (let i = 1; ; i++) {
          const total = count(current)
          const cursor = key === 'after' ? current.next_after : current.next_questions_after
          const summary = key === 'after' && 'actionable_proposals' in current
          capturesOnly &&= 'captures' in current && current.captures.length > 0 && current.proposals.length === 0
          if (total || !cursor || (!summary && i >= MAX_PAGES_PER_SECTION) || pending !== read) {
            return { total, more: !!cursor && !capturesOnly }
          }
          if (summary && cursor <= previous) throw new Error('Queue cursor did not advance.')
          previous = cursor
          current = await api.get<QueuePage>(`${url}&${key}=${encodeURIComponent(cursor)}`)
          if (current.workspace !== ws) throw new Error('Queue workspace changed.')
        }
      }
      const [activity, open] = await Promise.all([countSection('after', proposals), countSection('questions_after', questions)])
      if (pending !== read) return
      counts.value = {
        proposals: activity.total, moreProposals: activity.more,
        questions: open.total, moreQuestions: open.more,
      }
      failed.value = false
    } catch {
      if (pending === read) failed.value = true
    } finally {
      if (pending === read) pending = undefined
    }
  }

  return { counts, failed, refresh }
})
