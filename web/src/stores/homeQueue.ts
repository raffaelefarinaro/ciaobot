import { defineStore } from 'pinia'
import { ref } from 'vue'
import type { QueueQuestion } from '../composables/useMemoryQueueQuestions'
import { api } from '../lib/api'

interface QueuePage {
  workspace: string
  captures: unknown[]
  proposals: { status: string; kind: string }[]
  questions: QueueQuestion[]
  next_after: string | null
  next_questions_after: string | null
}

// A page can contain only history or raw captures. Look past it without walking an entire
// archive on Home; stop each cursor as soon as it yields actionable work.
const MAX_PAGES_PER_SECTION = 3

function proposals(page: QueuePage) {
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
    const url = `/api/memory/managed-queue?workspace=${encodeURIComponent(ws)}`
    const read = pending = api.get<QueuePage>(url)
    try {
      const page = await read
      if (pending !== read || page.workspace !== ws) return
      const countSection = async (key: 'after' | 'questions_after', count: (page: QueuePage) => number) => {
        let current = page
        // Captures and proposals share an ID-ordered cursor. Only suppress
        // the budget warning after scanning a run of raw captures alone.
        let capturesOnly = key === 'after'
        for (let i = 1; ; i++) {
          const total = count(current)
          const cursor = key === 'after' ? current.next_after : current.next_questions_after
          capturesOnly &&= current.captures.length > 0 && current.proposals.length === 0
          if (total || !cursor || i >= MAX_PAGES_PER_SECTION || pending !== read) {
            return { total, more: !!cursor && !capturesOnly }
          }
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
