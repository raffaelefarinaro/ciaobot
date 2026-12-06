import { defineStore } from 'pinia'
import { ref, watch } from 'vue'
import { api } from '../lib/api'
import { CARE_SCHEDULE_PREFIX } from '../lib/automationWorkspace'
import type { SkillProposalList } from '../lib/skillProposals'
import { useTaskStore } from './tasks'

/**
 * The active workspace's open skill-edit proposals
 * (`GET /api/memory/skill-proposals`), shared by Memory · Skills and the
 * sidebar's counts. Read-only: Approve opens a chat and Reject saves the file's
 * `status:` line (`lib/proposalDecision.ts`); the page calls `refresh` after
 * either. The list is re-read when the page opens, when the tab comes back and
 * when the care schedule's row moves, since a care run can write proposals.
 * A passive re-read joins one already in flight; a care-completion or
 * post-write refresh forces a new request so a read started before the write
 * cannot answer for it.
 */
function proposalStore(id: string, endpoint: string) {
 return defineStore(id, () => {
  const tasks = useTaskStore()
  const list = ref<SkillProposalList | null>(null)
  const workspace = ref('')
  const settled = ref(false)
  const loading = ref(false)
  const error = ref('')
  let seq = 0
  let inflight: { ws: string, promise: Promise<void> } | null = null

  function load(ws: string, force = false): Promise<void> {
    // A passive surface that mounts while another read for the same workspace
    // is in flight joins it, rather than spending a second request on the same
    // answer. A mutation or care-completion refresh passes `force`, because
    // that read started before the write and cannot answer for it.
    if (!force && inflight?.ws === ws) return inflight.promise
    const mine = ++seq
    loading.value = true
    const promise = (async () => {
      try {
        const body = await api.get<SkillProposalList>(`${endpoint}?workspace=${encodeURIComponent(ws)}`)
        if (mine !== seq || ws !== workspace.value) return
        list.value = body
        error.value = ''
      } catch (cause) {
        if (mine !== seq || ws !== workspace.value) return
        error.value = cause instanceof Error ? cause.message : String(cause)
      } finally {
        if (mine === seq && ws === workspace.value) {
          settled.value = true
          loading.value = false
        }
      }
    })()
    inflight = { ws, promise }
    void promise.finally(() => {
      if (inflight?.promise === promise) inflight = null
    })
    return promise
  }

  /** Show `ws`'s list, or clear and pause reads when no workspace is selected. */
  function show(ws: string): void {
    if (ws === workspace.value) return
    workspace.value = ws
    list.value = null
    settled.value = false
    error.value = ''
    // A read started for the workspace we just left must not be reused when
    // the user switches back before it settles; a fresh read is the one that
    // belongs to this visit.
    inflight = null
    if (ws) void load(ws)
    else {
      seq += 1
      loading.value = false
    }
  }

  async function refresh(options: { force?: boolean } = {}): Promise<void> {
    if (workspace.value) await load(workspace.value, options.force === true)
  }

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') void refresh()
    })
  }

  watch(
    () => {
      const row = tasks.schedules.find(s => s.schedule_id === `${CARE_SCHEDULE_PREFIX}${workspace.value}`)
      return row ? `${row.last_status ?? ''}|${row.last_dispatched_at ?? ''}` : ''
    },
    (next, previous) => { if (previous && next !== previous) void refresh({ force: true }) },
  )

  return { list, workspace, settled, loading, error, show, refresh }
 })
}

export const useSkillProposalsStore = proposalStore('skillProposals', '/api/memory/skill-proposals')
export const useMemoryProposalsStore = proposalStore('memoryProposals', '/api/memory/proposals')
