// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { flushPromises } from '@vue/test-utils'
import { nextTick } from 'vue'
import { api } from '../../lib/api'
import { CARE_SCHEDULE_PREFIX } from '../../lib/automationWorkspace'
import { emptyChangesFeed } from '../../lib/changesFeedFixture'
import type { SkillProposalList } from '../../lib/skillProposals'
import { useChangesStore } from '../changes'
import { useMemoryProposalsStore } from '../skillProposals'
import { useTaskStore } from '../tasks'

vi.mock('../../lib/api', () => ({
  api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), del: vi.fn() },
}))

const get = vi.mocked(api.get)

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function suggestions(workspace: string, waiting: number): SkillProposalList {
  return { workspace, found: true, items: [], counts: { waiting }, skipped: 0, truncated: false }
}

describe('workspace read stores', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    get.mockReset()
  })

  describe('changes', () => {
    it('ignores a delayed response for a workspace it no longer shows', async () => {
      const personal = deferred<ReturnType<typeof changesFeedFor>>()
      const work = deferred<ReturnType<typeof changesFeedFor>>()
      get.mockImplementation((path: string) => (
        path.includes('workspace=personal') ? personal.promise : work.promise
      ) as never)
      const store = useChangesStore()

      store.show('personal')
      store.show('work')
      work.resolve(changesFeedFor('work', 4))
      await flushPromises()
      personal.resolve(changesFeedFor('personal', 9))
      await flushPromises()

      expect(store.workspace).toBe('work')
      expect(store.feed?.workspace).toBe('work')
      expect(store.feed?.today.lines_changed).toBe(4)
      expect(store.error).toBe('')
    })

    it('reuses an in-flight read on a same-workspace refresh', async () => {
      const pending = deferred<ReturnType<typeof changesFeedFor>>()
      get.mockReturnValue(pending.promise as never)
      const store = useChangesStore()

      store.show('personal')
      const refresh = store.refresh()
      expect(get).toHaveBeenCalledTimes(1)
      pending.resolve(changesFeedFor('personal', 2))
      await refresh
      expect(get).toHaveBeenCalledTimes(1)
      expect(store.feed?.today.lines_changed).toBe(2)
    })

    it('retries a failed read when a surface refreshes', async () => {
      get.mockRejectedValueOnce(new Error('Synthetic failure'))
        .mockResolvedValueOnce(changesFeedFor('personal', 3))
      const store = useChangesStore()

      store.show('personal')
      await flushPromises()
      expect(store.error).toContain('Synthetic failure')
      expect(store.feed).toBeNull()

      await store.refresh()
      expect(store.error).toBe('')
      expect(store.feed?.today.lines_changed).toBe(3)
    })

    it('starts a fresh read when a workspace is shown again before its old read settles', async () => {
      const first = deferred<ReturnType<typeof changesFeedFor>>()
      const work = deferred<ReturnType<typeof changesFeedFor>>()
      const again = deferred<ReturnType<typeof changesFeedFor>>()
      const queue = [first.promise, work.promise, again.promise]
      get.mockImplementation(() => queue.shift()! as never)
      const store = useChangesStore()

      store.show('personal')
      store.show('work')
      store.show('personal')
      expect(get).toHaveBeenCalledTimes(3)

      again.resolve(changesFeedFor('personal', 7))
      await flushPromises()
      expect(store.feed?.today.lines_changed).toBe(7)

      work.resolve(changesFeedFor('work', 5))
      first.resolve(changesFeedFor('personal', 1))
      await flushPromises()
      expect(store.feed?.workspace).toBe('personal')
      expect(store.feed?.today.lines_changed).toBe(7)
    })

    it('a forced refresh starts a new read while a passive read is in flight and fences the old answer', async () => {
      const initial = deferred<ReturnType<typeof changesFeedFor>>()
      const passive = deferred<ReturnType<typeof changesFeedFor>>()
      const forced = deferred<ReturnType<typeof changesFeedFor>>()
      const queue = [initial.promise, passive.promise, forced.promise]
      get.mockImplementation(() => queue.shift()! as never)
      const store = useChangesStore()

      store.show('personal')
      initial.resolve(changesFeedFor('personal', 1))
      await flushPromises()

      const passiveRead = store.refresh()
      const forcedRead = store.refresh({ force: true })
      expect(get).toHaveBeenCalledTimes(3)

      forced.resolve(changesFeedFor('personal', 7))
      await forcedRead
      passive.resolve(changesFeedFor('personal', 2))
      await passiveRead
      expect(store.feed?.today.lines_changed).toBe(7)
    })
  })

  describe('skill proposals', () => {
    it('ignores a delayed response for a workspace it no longer shows', async () => {
      const personal = deferred<SkillProposalList>()
      const work = deferred<SkillProposalList>()
      get.mockImplementation((path: string) => (
        path.includes('workspace=personal') ? personal.promise : work.promise
      ) as never)
      const store = useMemoryProposalsStore()

      store.show('personal')
      store.show('work')
      work.resolve(suggestions('work', 3))
      await flushPromises()
      personal.resolve(suggestions('personal', 8))
      await flushPromises()

      expect(store.workspace).toBe('work')
      expect(store.list?.workspace).toBe('work')
      expect(store.list?.counts.waiting).toBe(3)
      expect(store.error).toBe('')
    })

    it('reuses an in-flight read on a same-workspace refresh', async () => {
      const pending = deferred<SkillProposalList>()
      get.mockReturnValue(pending.promise as never)
      const store = useMemoryProposalsStore()

      store.show('personal')
      const refresh = store.refresh()
      expect(get).toHaveBeenCalledTimes(1)
      pending.resolve(suggestions('personal', 2))
      await refresh
      expect(get).toHaveBeenCalledTimes(1)
      expect(store.list?.counts.waiting).toBe(2)
    })

    it('retries a failed read when a surface refreshes', async () => {
      get.mockRejectedValueOnce(new Error('Synthetic failure'))
        .mockResolvedValueOnce(suggestions('personal', 3))
      const store = useMemoryProposalsStore()

      store.show('personal')
      await flushPromises()
      expect(store.error).toContain('Synthetic failure')
      expect(store.list).toBeNull()

      await store.refresh()
      expect(store.error).toBe('')
      expect(store.list?.counts.waiting).toBe(3)
    })

    it('starts a fresh read when a workspace is shown again before its old read settles', async () => {
      const first = deferred<SkillProposalList>()
      const work = deferred<SkillProposalList>()
      const again = deferred<SkillProposalList>()
      const queue = [first.promise, work.promise, again.promise]
      get.mockImplementation(() => queue.shift()! as never)
      const store = useMemoryProposalsStore()

      store.show('personal')
      store.show('work')
      store.show('personal')
      expect(get).toHaveBeenCalledTimes(3)

      again.resolve(suggestions('personal', 7))
      await flushPromises()
      expect(store.list?.counts.waiting).toBe(7)

      work.resolve(suggestions('work', 5))
      first.resolve(suggestions('personal', 1))
      await flushPromises()
      expect(store.list?.workspace).toBe('personal')
      expect(store.list?.counts.waiting).toBe(7)
    })

    it('a forced refresh starts a new read while a passive read is in flight and fences the old answer', async () => {
      const initial = deferred<SkillProposalList>()
      const passive = deferred<SkillProposalList>()
      const forced = deferred<SkillProposalList>()
      const queue = [initial.promise, passive.promise, forced.promise]
      get.mockImplementation(() => queue.shift()! as never)
      const store = useMemoryProposalsStore()

      store.show('personal')
      initial.resolve(suggestions('personal', 1))
      await flushPromises()

      const passiveRead = store.refresh()
      const forcedRead = store.refresh({ force: true })
      expect(get).toHaveBeenCalledTimes(3)

      forced.resolve(suggestions('personal', 7))
      await forcedRead
      passive.resolve(suggestions('personal', 2))
      await passiveRead
      expect(store.list?.counts.waiting).toBe(7)
    })

    it('forces a new read when the care schedule finishes while a passive read is held', async () => {
      const tasks = useTaskStore()
      tasks.schedules = [{
        schedule_id: `${CARE_SCHEDULE_PREFIX}personal`,
        last_status: 'running',
        last_dispatched_at: '2026-11-27T10:00:00Z',
      }] as never
      const initial = deferred<SkillProposalList>()
      const passive = deferred<SkillProposalList>()
      const finished = deferred<SkillProposalList>()
      const queue = [initial.promise, passive.promise, finished.promise]
      get.mockImplementation(() => queue.shift()! as never)
      const store = useMemoryProposalsStore()

      store.show('personal')
      initial.resolve(suggestions('personal', 1))
      await flushPromises()
      const held = store.refresh()

      tasks.schedules = [{
        schedule_id: `${CARE_SCHEDULE_PREFIX}personal`,
        last_status: 'ok',
        last_dispatched_at: '2026-11-27T10:00:00Z',
      }] as never
      await nextTick()
      expect(get).toHaveBeenCalledTimes(3)

      finished.resolve(suggestions('personal', 4))
      await flushPromises()
      expect(store.list?.counts.waiting).toBe(4)

      passive.resolve(suggestions('personal', 1))
      await held
      expect(store.list?.counts.waiting).toBe(4)
    })
  })
})

function changesFeedFor(workspace: string, lines: number) {
  return {
    ...emptyChangesFeed,
    workspace,
    today: { ...emptyChangesFeed.today, lines_changed: lines },
  }
}
