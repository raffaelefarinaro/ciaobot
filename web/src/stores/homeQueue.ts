import { defineStore } from 'pinia'
import { onScopeDispose, ref, watch } from 'vue'
import type { QueueQuestion } from '../composables/useMemoryQueueQuestions'
import { api } from '../lib/api'
import { CARE_SCHEDULE_PREFIX } from '../lib/automationWorkspace'
import { useProjectStore } from './projects'
import { useTaskStore } from './tasks'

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

// Bound full-detail reads everywhere and summary scans away from Home.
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
  // A mounted Queue may have loaded more pages than Home's bounded summary.
  const visibleQueue = ref<{ workspace: string; count: number; partial: boolean }>()
  const managedRevision = ref(0)
  const counts = ref<{ proposals: number; questions: number; moreProposals: boolean; moreQuestions: boolean }>()
  const failed = ref(false)
  // Last-known counts remain useful on Home after a failed refresh. Only
  // verified rows can contribute to the sidebar's "at least" total.
  const verifiedWaiting = ref(0)
  const incomplete = ref(true)
  const workspace = ref('')
  const projects = useProjectStore()
  const tasks = useTaskStore()
  let pending: Promise<QueuePage> | undefined
  let homeViews = 0
  function attachHome() {
    homeViews++
    return () => { homeViews-- }
  }

  // Questions and proposals mount together and consume different fields of
  // the same response. Share only this turn, never a pre-mutation read.
  let first: { url: string; read: Promise<unknown> } | undefined
  function firstPage<T>(url: string): Promise<T> {
    if (first?.url !== url) {
      first = { url, read: api.get(url) }
      queueMicrotask(() => { first = undefined })
    }
    return first.read as Promise<T>
  }

  function invalidate(ws: string) {
    if (!ws || ws !== projects.activeWorkspace) return
    managedRevision.value++
    void refresh(ws, { force: true })
  }

  async function refresh(ws: string, options: { force?: boolean } = {}) {
    if (workspace.value === ws && pending && !options.force) return
    if (workspace.value !== ws) {
      workspace.value = ws
      counts.value = undefined
      verifiedWaiting.value = 0
      incomplete.value = true
      failed.value = false
      pending = undefined
    }
    if (!ws) return
    const url = `/api/memory/managed-queue?workspace=${encodeURIComponent(ws)}&summary=1`
    const read = pending = api.get<QueuePage>(url)
    try {
      const page = await read
      if (pending !== read) return
      if (page.workspace !== ws) throw new Error('Queue workspace changed.')
      let paused: { page: QueuePage; previous: string } | undefined
      const countSection = async (
        key: 'after' | 'questions_after', count: (page: QueuePage) => number, resume?: typeof paused,
      ) => {
        let current = resume?.page ?? page
        let previous = resume?.previous ?? ''
        let capturesOnly = key === 'after'
        for (let i = resume ? MAX_PAGES_PER_SECTION : 1; ; i++) {
          const total = count(current)
          const cursor = key === 'after' ? current.next_after : current.next_questions_after
          const summary = key === 'after' && 'actionable_proposals' in current
          capturesOnly &&= 'captures' in current && current.captures.length > 0 && current.proposals.length === 0
          const limited = i >= MAX_PAGES_PER_SECTION && (!summary || !homeViews)
          if (total || !cursor || limited || pending !== read) {
            if (summary && limited && !total && cursor) paused = { page: current, previous }
            return { total, more: !!cursor && !capturesOnly, incomplete: !!cursor }
          }
          if (summary && cursor <= previous) throw new Error('Queue cursor did not advance.')
          previous = cursor
          current = await api.get<QueuePage>(`${url}&${key}=${encodeURIComponent(cursor)}`)
          if (current.workspace !== ws) throw new Error('Queue workspace changed.')
        }
      }
      const results = await Promise.allSettled([countSection('after', proposals), countSection('questions_after', questions)])
      // Home can mount after the sidebar hit its limit while questions
      // were still loading. Resume that scan without repeating page one.
      if (pending === read && homeViews && paused) {
        const [resumed] = await Promise.allSettled([countSection('after', proposals, paused)])
        results[0] = resumed
      }
      const [activity, open] = results
      if (pending !== read) return
      counts.value = {
        proposals: activity.status === 'fulfilled' ? activity.value.total : 0,
        moreProposals: activity.status === 'rejected' || activity.value.more,
        questions: open.status === 'fulfilled' ? open.value.total : 0,
        moreQuestions: open.status === 'rejected' || open.value.more,
      }
      failed.value = activity.status === 'rejected' || open.status === 'rejected'
      verifiedWaiting.value = counts.value.proposals + counts.value.questions
      incomplete.value = activity.status === 'rejected' || activity.value.incomplete
        || open.status === 'rejected' || open.value.incomplete
    } catch {
      if (pending === read) {
        verifiedWaiting.value = 0
        incomplete.value = true
        failed.value = true
      }
    } finally {
      if (pending === read) pending = undefined
    }
  }

  // Home and the sidebar can be mounted together. Invalidate a pre-archive
  // read once, even when the user has already left Home.
  watch([() => projects.activeWorkspace, () => projects.recentArchiveCount], ([ws, count], [previous, before]) => {
    if (ws === previous && count > before) invalidate(ws)
  })
  watch([workspace, () => {
    const row = tasks.schedules.find(s => s.schedule_id === `${CARE_SCHEDULE_PREFIX}${workspace.value}`)
    return row ? `${row.last_status ?? ''}|${row.last_dispatched_at ?? ''}` : ''
  }], ([ws, next], [prior, previous]) => {
    if (ws === prior && previous && next !== previous) invalidate(ws)
  })
  if (typeof document !== 'undefined') {
    const onVisible = () => {
      if (document.visibilityState === 'visible') invalidate(projects.activeWorkspace)
    }
    document.addEventListener('visibilitychange', onVisible)
    onScopeDispose(() => document.removeEventListener('visibilitychange', onVisible))
  }

  return { workspace, counts, visibleQueue, verifiedWaiting, incomplete, failed, refresh, firstPage, invalidate, managedRevision, attachHome }
})
