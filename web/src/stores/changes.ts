import { defineStore } from 'pinia'
import { ref } from 'vue'
import { api } from '../lib/api'
import type { ChangesFeed } from '../lib/changesFeed'

/**
 * The active workspace's Changes feed (`GET /api/memory/changes`), shared by
 * Memory · Changes, its This week window and the care card's summary line. Read-only: Undo opens a chat, it writes nothing here.
 * A surface that opens re-reads it, since a care run or a memory pass may have
 * written since.
 */
export const useChangesStore = defineStore('changes', () => {
  const feed = ref<ChangesFeed | null>(null)
  const workspace = ref('')
  /** The first read for `workspace` has answered or failed. */
  const settled = ref(false)
  const error = ref('')
  let seq = 0
  let inflight: { ws: string, promise: Promise<void> } | null = null

  function load(ws: string, force = false): Promise<void> {
    // A passive surface that mounts while another read for the same workspace
    // is in flight joins it; a user retry passes `force` so a read started
    // before the retry cannot answer for it.
    if (!force && inflight?.ws === ws) return inflight.promise
    const mine = ++seq
    const promise = (async () => {
      try {
        const body = await api.get<ChangesFeed>(`/api/memory/changes?workspace=${encodeURIComponent(ws)}`)
        if (mine !== seq || ws !== workspace.value) return
        feed.value = body
        error.value = ''
      } catch (cause) {
        if (mine !== seq || ws !== workspace.value) return
        error.value = cause instanceof Error ? cause.message : String(cause)
      } finally {
        if (mine === seq && ws === workspace.value) settled.value = true
      }
    })()
    inflight = { ws, promise }
    void promise.finally(() => {
      if (inflight?.promise === promise) inflight = null
    })
    return promise
  }

  /** Show `ws`'s feed: a new workspace starts from nothing, the same one is kept. */
  function show(ws: string): void {
    if (!ws || ws === workspace.value) return
    workspace.value = ws
    feed.value = null
    settled.value = false
    error.value = ''
    // A read started for the workspace we just left must not be reused when
    // the user switches back before it settles; a fresh read is the one that
    // belongs to this visit.
    inflight = null
    void load(ws)
  }

  async function refresh(options: { force?: boolean } = {}): Promise<void> {
    if (workspace.value) await load(workspace.value, options.force === true)
  }

  return { feed, workspace, settled, error, show, refresh }
})
