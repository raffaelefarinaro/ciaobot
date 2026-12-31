// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { RouterLinkStub, flushPromises, mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import HomeMemoryGlance from '../HomeMemoryGlance.vue'
import { api } from '../../lib/api'
import { changesFeed, emptyChangesFeed } from '../../lib/changesFeedFixture'
import type { ChangesFeed } from '../../lib/changesFeed'
import type { UnsureList } from '../../lib/unsureList'
import { useChangesStore } from '../../stores/changes'
import { useHomeQueueStore } from '../../stores/homeQueue'
import { useProjectStore } from '../../stores/projects'
import { useUnsureStore } from '../../stores/unsure'

vi.mock('../../lib/api', () => ({
  api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), del: vi.fn() },
}))

const get = vi.mocked(api.get)

function unsureList(waiting: number, workspace = 'personal'): UnsureList {
  return { workspace, path: 'Workspace/Unsure.md', found: true, items: [], counts: { waiting, ticked: 0 } }
}

function feedFor(workspace = 'personal', over: Partial<ChangesFeed> = {}): ChangesFeed {
  return { ...changesFeed, workspace, ...over }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function mountGlance() {
  return mount(HomeMemoryGlance, { global: { stubs: { RouterLink: RouterLinkStub } } })
}

function serve(waiting: number | 'held' | 'failed', feed: ChangesFeed | 'held' | 'failed' = 'held', workspace = 'personal', proposals = 0, captures = 0) {
  let activityPage = 0
  get.mockImplementation((path: string) => {
    if (path.startsWith('/api/memory/proposals')) return Promise.resolve({ workspace, found: true, counts: { waiting: proposals } }) as never
    if (path.startsWith('/api/memory/managed-queue')) return Promise.resolve({
      workspace, captures: Array(captures).fill({}), proposals: [], questions: [],
      next_after: captures === 25 ? String(++activityPage * captures) : null,
    }) as never
    if (path.startsWith('/api/memory/unsure')) {
      if (waiting === 'held') return new Promise<never>(() => {})
      if (waiting === 'failed') return Promise.reject(new Error('Synthetic read failed.')) as never
      return Promise.resolve(unsureList(waiting, workspace)) as never
    }
    if (feed === 'held') return new Promise<never>(() => {})
    if (feed === 'failed') return Promise.reject(new Error('Synthetic read failed.')) as never
    return Promise.resolve({ ...feed, workspace }) as never
  })
}

describe('HomeMemoryGlance', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    get.mockReset()
    get.mockImplementation(() => new Promise(() => {}))
    useProjectStore().activeWorkspace = 'personal'
  })

  it('links to the Queue and Changes without a standalone Skill suggestions row', async () => {
    serve(2, feedFor())
    const wrapper = mountGlance()
    await flushPromises()

    const links = wrapper.findAllComponents(RouterLinkStub)
    expect(links.map(link => link.props('to'))).toEqual(['/memory/queue', '/memory/changes'])
    expect(links[0].text()).toContain('Memory Queue')
    expect(links[0].text()).toContain('2 waiting in Unsure.')
    expect(links[0].attributes('aria-label')).toBe('Memory Queue. 2 waiting in Unsure.')
    expect(wrapper.text()).not.toContain('Skill suggestions')
    expect(links[1].text()).toContain('Changes')
    expect(links[1].text()).toContain('Nov 27 · 2 lines changed · 1 skill suggestion.')
    expect(links[1].attributes('aria-label')).toBe('Changes. Nov 27 · 2 lines changed · 1 skill suggestion.')
    wrapper.unmount()
  })

  it('reads the active workspace\'s counts and follows a workspace switch', async () => {
    serve(2, feedFor())
    const wrapper = mountGlance()
    await flushPromises()
    expect(get.mock.calls.map(call => call[0])).toEqual([
      '/api/memory/unsure?workspace=personal',
      '/api/memory/changes?workspace=personal',
      '/api/memory/proposals?workspace=personal',
      '/api/memory/managed-queue?workspace=personal&summary=1',
    ])

    serve(3, {
      ...emptyChangesFeed,
      workspace: 'work',
      today: { date: '2026-11-28', lines_changed: 4, skill_suggestions: 0, chats_processed: 1 },
    }, 'work')
    useProjectStore().activeWorkspace = 'work'
    await nextTick()
    await flushPromises()

    expect(get.mock.calls.slice(4).map(call => call[0])).toEqual([
      '/api/memory/unsure?workspace=work',
      '/api/memory/changes?workspace=work',
      '/api/memory/proposals?workspace=work',
      '/api/memory/managed-queue?workspace=work&summary=1',
    ])
    expect(wrapper.text()).toContain('3 waiting in Unsure.')
    expect(wrapper.text()).toContain('Nov 28 · 4 lines changed · 1 chat read for memory.')
    wrapper.unmount()
  })

  it('does not flash placeholder rows during the first read', async () => {
    const wrapper = mountGlance()
    await flushPromises()
    expect(wrapper.findAll('a')).toHaveLength(0)
    expect(wrapper.text()).toBe('')
    expect(wrapper.text()).not.toContain('Open Unsure, Proposals, or Captured activity.')
    expect(wrapper.text()).not.toContain('No changes found in the records read.')
    wrapper.unmount()
  })

  it('leaves no rows for a clear queue and a quiet day', async () => {
    serve(0, { ...emptyChangesFeed, workspace: 'personal' })
    const wrapper = mountGlance()
    await flushPromises()
    expect(wrapper.findAllComponents(RouterLinkStub)).toHaveLength(0)
    expect(wrapper.text()).toBe('')
    wrapper.unmount()
  })

  it('opens the unified Queue for file proposals and skips zero counts', async () => {
    serve(0, emptyChangesFeed, 'personal', 3, 2)
    const wrapper = mountGlance()
    await flushPromises()
    const links = wrapper.findAllComponents(RouterLinkStub)
    expect(links).toHaveLength(1)
    expect(links[0].props('to')).toBe('/memory/queue')
    expect(links[0].attributes('aria-label')).toBe('Memory Queue. 3 proposals.')
    expect(wrapper.text()).not.toContain('captured')
    expect(links[0].text()).not.toContain('Unsure')
    wrapper.unmount()
  })

  it('refreshes after an archive without surfacing the new capture', async () => {
    const store = useProjectStore()
    store.projects = [{ project_id: 'p', workspace: 'personal' }] as typeof store.projects
    store.chats = [{ chat_id: 'c', project_id: 'p', archived: false }] as typeof store.chats
    const wrapper = mountGlance() // initial queue read still pending
    serve(0, emptyChangesFeed, 'personal', 0, 1)
    await store.archiveChat('c')
    await flushPromises()
    expect(get.mock.calls.filter(([path]) => path.startsWith('/api/memory/managed-queue'))).toHaveLength(2)
    expect(wrapper.find('.home-memory-list').exists()).toBe(false)
    wrapper.unmount()
  })

  it.each([1, 25])('hides the row, divider and announcement for %i captures alone', async captures => {
    serve(0, emptyChangesFeed, 'personal', 0, captures)
    const wrapper = mountGlance()
    await flushPromises()
    expect(wrapper.find('.home-memory-list').exists()).toBe(false)
    expect(wrapper.get('[data-glance-status="queue"]').text()).toBe('')
    expect(get).toHaveBeenCalledTimes(captures === 25 ? 6 : 4)
    if (captures === 25) {
      expect(get.mock.calls.slice(4).map(([path]) => path)).toEqual([
        '/api/memory/managed-queue?workspace=personal&summary=1&after=25',
        '/api/memory/managed-queue?workspace=personal&summary=1&after=50',
      ])
    }
    wrapper.unmount()
  })

  it('limits background scans, shares a pending read with Home and restores the limit on unmount', async () => {
    const url = '/api/memory/managed-queue?workspace=personal&summary=1'
    const queue = useHomeQueueStore()
    const requests: string[] = []
    get.mockImplementation(async path => {
      if (!path.startsWith(url)) return new Promise<never>(() => {})
      requests.push(path)
      const offset = Number(new URLSearchParams(path.split('?')[1]).get('after'))
      return { workspace: 'personal', questions: [], actionable_proposals: offset === 3 ? 1 : 0,
        next_after: offset < 3 ? String(offset + 1) : null }
    })
    const read = queue.refresh('personal')
    const wrapper = mountGlance()
    await read
    expect(requests).toEqual([url, `${url}&after=1`, `${url}&after=2`, `${url}&after=3`])
    expect(queue.verifiedWaiting).toBe(1)
    expect(queue.incomplete).toBe(false)
    wrapper.unmount()
    requests.length = 0
    await queue.refresh('personal')
    expect(requests).toEqual([url, `${url}&after=1`, `${url}&after=2`])
    expect(queue.verifiedWaiting).toBe(0)
    expect(queue.incomplete).toBe(true)
  })

  it('resumes a capped summary if Home mounts while question pagination is pending', async () => {
    const url = '/api/memory/managed-queue?workspace=personal&summary=1'
    const questions = deferred<{ workspace: string; questions: never[] }>()
    get.mockImplementation(async path => {
      if (!path.startsWith(url)) return new Promise<never>(() => {})
      if (path.endsWith('&questions_after=q')) return questions.promise
      const offset = Number(new URLSearchParams(path.split('?')[1]).get('after'))
      return { workspace: 'personal', questions: [], next_questions_after: 'q',
        actionable_proposals: offset === 3 ? 1 : 0, next_after: offset < 3 ? String(offset + 1) : null }
    })
    const read = useHomeQueueStore().refresh('personal')
    await flushPromises()
    expect(get).toHaveBeenCalledTimes(4)
    const wrapper = mountGlance()
    questions.resolve({ workspace: 'personal', questions: [] })
    await read
    await nextTick()
    expect(get.mock.calls.filter(([path]) => path === url)).toHaveLength(1)
    expect(wrapper.get('[data-glance-status="queue"]').text()).toBe('1 proposal.')
    wrapper.unmount()
  })

  it.each([0, 1])('follows empty summary batches to find %i proposals beyond 75 captures', async total => {
    const url = '/api/memory/managed-queue?workspace=personal&summary=1'
    get.mockImplementation(async path => {
      if (!path.startsWith(url)) return new Promise<never>(() => {})
      const offset = Number(new URLSearchParams(path.split('?')[1]).get('after'))
      return { workspace: 'personal', questions: [], actionable_proposals: offset === 75 ? total : 0,
        next_after: offset < 75 ? String(offset + 25) : null }
    })
    const wrapper = mountGlance()
    await flushPromises()
    expect(get).toHaveBeenCalledWith(`${url}&after=75`)
    expect(wrapper.get('[data-glance-status="queue"]').text()).toBe(total ? '1 proposal.' : '')
    expect(wrapper.find('.home-memory-list').exists()).toBe(Boolean(total))
    wrapper.unmount()
  })

  it('keeps independent questions and lower bounds from a summary', async () => {
    get.mockImplementation(async path => {
      if (!path.startsWith('/api/memory/managed-queue')) return new Promise<never>(() => {})
      if (path.endsWith('&questions_after=q1')) return {
        workspace: 'personal', actionable_proposals: 0, questions: [{ status: 'open', item_id: 'old', binding_current: false }],
      }
      return { workspace: 'personal', actionable_proposals: 2, next_after: 'more',
        questions: [{ status: 'open', item_id: 'bound', binding_current: true }], next_questions_after: 'q1' }
    })
    const wrapper = mountGlance()
    await flushPromises()
    expect(wrapper.get('[data-glance-status="queue"]').text()).toBe('1 open question · 2+ proposals.')
    wrapper.unmount()
  })

  it('reports a stalled summary cursor instead of looping or silently clearing the queue', async () => {
    get.mockImplementation(async path => {
      if (!path.startsWith('/api/memory/managed-queue')) return new Promise<never>(() => {})
      return { workspace: 'personal', actionable_proposals: 0, next_after: 'same', questions: [] }
    })
    const wrapper = mountGlance()
    await flushPromises()
    expect(wrapper.get('[data-glance-status="queue"]').text()).toBe('Could not refresh captured activity or questions.')
    wrapper.unmount()
  })

  it('finds a managed proposal after a full page of 25 raw captures', async () => {
    get.mockImplementation(async path => {
      if (!path.startsWith('/api/memory/managed-queue')) return new Promise<never>(() => {})
      if (path.endsWith('&after=c25')) return { workspace: 'personal', captures: [], proposals: [{ status: 'pending' }], questions: [] }
      return { workspace: 'personal', captures: Array(25).fill({}), proposals: [], questions: [], next_after: 'c25' }
    })
    const wrapper = mountGlance()
    await flushPromises()
    expect(wrapper.get('[data-glance-status="queue"]').text()).toBe('1 proposal.')
    expect(wrapper.getComponent(RouterLinkStub).props('to')).toBe('/memory/queue')
    wrapper.unmount()
  })

  it('reports a failed continuation after raw captures', async () => {
    get.mockImplementation(async path => {
      if (!path.startsWith('/api/memory/managed-queue')) return new Promise<never>(() => {})
      if (path.endsWith('&after=c25')) throw new Error('Synthetic continuation failed.')
      return { workspace: 'personal', captures: Array(25).fill({}), proposals: [], questions: [], next_after: 'c25' }
    })
    const wrapper = mountGlance()
    await flushPromises()
    expect(wrapper.get('[data-glance-status="queue"]').text()).toBe('Could not refresh captured activity or questions.')
    wrapper.unmount()
  })

  it('keeps Changes independently when only captures remain', async () => {
    serve(0, feedFor(), 'personal', 0, 25)
    const wrapper = mountGlance()
    await flushPromises()
    expect(wrapper.findAllComponents(RouterLinkStub).map(link => link.props('to'))).toEqual(['/memory/changes'])
    wrapper.unmount()
  })

  it('links actionable managed proposals to the unified Queue', async () => {
    get.mockImplementation(async path => {
      if (!path.startsWith('/api/memory/managed-queue')) return new Promise<never>(() => {})
      return { workspace: 'personal', captures: [{}], questions: [], proposals: [
        { status: 'pending' }, { status: 'approved_unapplied' }, { status: 'approved_unapplied', kind: 'external_care' },
      ] }
    })
    const wrapper = mountGlance()
    await flushPromises()
    expect(wrapper.getComponent(RouterLinkStub).props('to')).toBe('/memory/queue')
    expect(wrapper.get('[data-glance-status="queue"]').text()).toBe('2 proposals.')
    wrapper.unmount()
  })

  it('excludes answered and bound questions and retained outcomes from the counts', async () => {
    get.mockImplementation(async path => {
      if (path.startsWith('/api/memory/unsure')) return unsureList(1)
      if (path.startsWith('/api/memory/changes')) return { ...emptyChangesFeed, workspace: 'personal' }
      if (path.startsWith('/api/memory/proposals')) return { workspace: 'personal', found: true, counts: { waiting: 0 } }
      return {
        workspace: 'personal', captures: [{}], next_after: 'more',
        proposals: [{ status: 'pending' }, { status: 'archived' }, { status: 'reviewed' }],
        questions: [{ status: 'open' }, { status: 'answered' }, { status: 'open', item_id: 'bound' }],
      }
    })
    const wrapper = mountGlance()
    await flushPromises()
    expect(wrapper.get('[data-glance-status="queue"]').text()).toBe('1 waiting in Unsure · 1 open question · 1+ proposals.')
    wrapper.unmount()
  })

  it('finds work past a page of retained outcomes and answered questions', async () => {
    get.mockImplementation(async path => {
      if (!path.startsWith('/api/memory/managed-queue')) return new Promise<never>(() => {})
      const page = { workspace: 'personal', captures: [], proposals: [], questions: [] }
      if (path.endsWith('&after=c1')) return { ...page, captures: [{}] }
      if (path.endsWith('&questions_after=q1')) return { ...page, questions: [{ status: 'open' }] }
      return { ...page, proposals: [{ status: 'reviewed' }], questions: [{ status: 'answered' }], next_after: 'c1', next_questions_after: 'q1' }
    })
    const wrapper = mountGlance()
    await flushPromises()
    expect(wrapper.get('[data-glance-status="queue"]').text()).toBe('1 open question.')
    expect(wrapper.getComponent(RouterLinkStub).props('to')).toBe('/memory/queue')
    wrapper.unmount()
  })

  it('keeps a bounded question check incomplete even with paginated captures', async () => {
    get.mockImplementation(async path => {
      if (!path.startsWith('/api/memory/managed-queue')) return new Promise<never>(() => {})
      return { workspace: 'personal', captures: [{}], proposals: [], next_after: 'more',
        questions: [{ status: 'answered' }], next_questions_after: 'next' }
    })
    const wrapper = mountGlance()
    await flushPromises()
    expect(wrapper.get('[data-glance-status="queue"]').text()).toBe('Queue check incomplete.')
    wrapper.unmount()
  })

  it('says a failed first read could not be read', async () => {
    serve('failed', 'failed')
    const wrapper = mountGlance()
    await flushPromises()
    expect(wrapper.text()).toContain('Could not read Unsure.')
    expect(wrapper.text()).toContain('Could not read recent changes.')
    wrapper.unmount()
  })

  it('keeps the last read and says it could not refresh', async () => {
    const unsure = useUnsureStore()
    unsure.workspace = 'personal'
    unsure.settled = true
    unsure.list = unsureList(2)
    unsure.error = 'Could not refresh.'
    const changes = useChangesStore()
    changes.workspace = 'personal'
    changes.settled = true
    changes.feed = feedFor()
    changes.error = 'Could not refresh.'
    get.mockRejectedValue(new Error('Synthetic refresh failed.'))

    const wrapper = mountGlance()
    await flushPromises()
    expect(wrapper.text()).toContain('2 waiting in Unsure on last check. Could not refresh.')
    expect(wrapper.text()).toContain('Could not refresh captured activity or questions.')
    expect(wrapper.text()).toContain('Nov 27 · 2 lines changed · 1 skill suggestion. Could not refresh.')
    // Reopening Home refreshes both sources for the workspace it already shows.
    expect(get.mock.calls.map(call => call[0])).toEqual([
      '/api/memory/unsure?workspace=personal',
      '/api/memory/changes?workspace=personal',
      '/api/memory/proposals?workspace=personal',
      '/api/memory/managed-queue?workspace=personal&summary=1',
    ])
    wrapper.unmount()
  })

  it('uses the feed\'s own dated counts rather than guessing from groups', async () => {
    serve(0, {
      ...feedFor(),
      groups: [],
      today: { date: '2026-11-28', lines_changed: 5, skill_suggestions: 0, chats_processed: 2 },
    })
    const wrapper = mountGlance()
    await flushPromises()
    expect(wrapper.text()).toContain('Nov 28 · 5 lines changed · 2 chats read for memory.')
    expect(wrapper.text()).not.toContain('Nothing recorded')
    wrapper.unmount()
  })

  it('does not turn an unreadable or tail-only undo log into a confirmed zero', async () => {
    serve(0, { ...emptyChangesFeed, workspace: 'personal', undo_log: 'unreadable' })
    const unreadable = mountGlance()
    await flushPromises()
    expect(unreadable.text()).toContain('Nov 27 · Could not read the undo log.')
    expect(unreadable.text()).not.toContain('No changes found in the records read.')
    unreadable.unmount()

    setActivePinia(createPinia())
    useProjectStore().activeWorkspace = 'personal'
    serve(0, { ...emptyChangesFeed, workspace: 'personal', undo_log: 'tail' })
    const tail = mountGlance()
    await flushPromises()
    expect(tail.find('[data-glance="changes"]').exists()).toBe(false)
    expect(tail.text()).not.toContain('No changes found in the records read.')
    tail.unmount()
  })

  it('announces each settled source independently while its sibling is still checking', async () => {
    const unsure = deferred<UnsureList>()
    const changes = deferred<ChangesFeed>()
    get.mockImplementation((path: string) => (
      path.startsWith('/api/memory/unsure') ? unsure.promise : path.startsWith('/api/memory/changes') ? changes.promise : new Promise(() => {})
    ) as never)

    const wrapper = mountGlance()
    await flushPromises()
    const queueStatus = wrapper.get('[data-glance-status="queue"]')
    const changeStatus = wrapper.get('[data-glance-status="changes"]')
    for (const status of [queueStatus, changeStatus]) {
      expect(status.attributes('role')).toBe('status')
      expect(status.attributes('aria-live')).toBe('polite')
      expect(status.attributes('aria-atomic')).toBe('true')
    }
    expect(queueStatus.text()).toBe('')
    expect(changeStatus.text()).toBe('')

    unsure.resolve(unsureList(2))
    await flushPromises()
    expect(queueStatus.text()).toBe('2 waiting in Unsure.')
    // The sibling's own status is still the held state, not a settled claim.
    expect(changeStatus.text()).toBe('')

    changes.resolve(feedFor())
    await flushPromises()
    expect(changeStatus.text()).toBe('Nov 27 · 2 lines changed · 1 skill suggestion.')
    wrapper.unmount()
  })

  it('refreshes both sources on Home re-entry and recovers a failed read', async () => {
    serve('failed', 'failed')
    const first = mountGlance()
    await flushPromises()
    expect(first.text()).toContain('Could not read Unsure.')
    expect(first.text()).toContain('Could not read recent changes.')
    first.unmount()

    serve(2, feedFor())
    const second = mountGlance()
    await flushPromises()
    expect(second.text()).toContain('2 waiting in Unsure.')
    expect(second.text()).toContain('Nov 27 · 2 lines changed · 1 skill suggestion.')
    expect(second.text()).not.toContain('Could not read')
    second.unmount()
  })

  it('reuses an in-flight read when Home remounts before it settles', async () => {
    const unsure = deferred<UnsureList>()
    const changes = deferred<ChangesFeed>()
    get.mockImplementation((path: string) => (
      path.startsWith('/api/memory/unsure') ? unsure.promise : path.startsWith('/api/memory/changes') ? changes.promise : new Promise(() => {})
    ) as never)

    const first = mountGlance()
    await flushPromises()
    expect(get).toHaveBeenCalledTimes(4)
    first.unmount()

    const second = mountGlance()
    await flushPromises()
    expect(get).toHaveBeenCalledTimes(4)

    unsure.resolve(unsureList(2))
    changes.resolve(feedFor())
    await flushPromises()
    expect(second.text()).toContain('2 waiting in Unsure.')
    expect(second.text()).toContain('Nov 27 · 2 lines changed · 1 skill suggestion.')
    second.unmount()
  })

  it('ignores delayed responses from the workspace it no longer shows', async () => {
    const personalUnsure = deferred<UnsureList>()
    const personalChanges = deferred<ChangesFeed>()
    const workUnsure = deferred<UnsureList>()
    const workChanges = deferred<ChangesFeed>()
    get.mockImplementation((path: string) => {
      const work = path.includes('workspace=work')
      if (path.startsWith('/api/memory/unsure')) return (work ? workUnsure : personalUnsure).promise as never
      if (!path.startsWith('/api/memory/changes')) return new Promise<never>(() => {})
      return (work ? workChanges : personalChanges).promise as never
    })

    const wrapper = mountGlance()
    await flushPromises()
    useProjectStore().activeWorkspace = 'work'
    await nextTick()
    await flushPromises()

    workUnsure.resolve(unsureList(3, 'work'))
    workChanges.resolve({
      ...emptyChangesFeed,
      workspace: 'work',
      today: { date: '2026-11-28', lines_changed: 4, skill_suggestions: 0, chats_processed: 1 },
    })
    await flushPromises()
    expect(wrapper.text()).toContain('3 waiting in Unsure.')
    expect(wrapper.text()).toContain('Nov 28 · 4 lines changed · 1 chat read for memory.')

    personalUnsure.resolve(unsureList(9, 'personal'))
    personalChanges.resolve(feedFor('personal', { today: { date: '2026-11-27', lines_changed: 9, skill_suggestions: 0, chats_processed: 0 } }))
    await flushPromises()

    expect(wrapper.text()).toContain('3 waiting in Unsure.')
    expect(wrapper.text()).toContain('Nov 28 · 4 lines changed · 1 chat read for memory.')
    expect(wrapper.text()).not.toContain('9 waiting in Unsure')
    expect(wrapper.text()).not.toContain('9 lines changed')
    wrapper.unmount()
  })
})
