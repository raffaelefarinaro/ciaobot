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

function serve(waiting: number | 'held' | 'failed', feed: ChangesFeed | 'held' | 'failed' = 'held', workspace = 'personal') {
  get.mockImplementation((path: string) => {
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
    ])

    serve(3, {
      ...emptyChangesFeed,
      workspace: 'work',
      today: { date: '2026-11-28', lines_changed: 4, skill_suggestions: 0, chats_processed: 1 },
    }, 'work')
    useProjectStore().activeWorkspace = 'work'
    await nextTick()
    await flushPromises()

    expect(get.mock.calls.slice(2).map(call => call[0])).toEqual([
      '/api/memory/unsure?workspace=work',
      '/api/memory/changes?workspace=work',
    ])
    expect(wrapper.text()).toContain('3 waiting in Unsure.')
    expect(wrapper.text()).toContain('Nov 28 · 4 lines changed · 1 chat read for memory.')
    wrapper.unmount()
  })

  it('says it is checking before either first read settles, never a zero', async () => {
    const wrapper = mountGlance()
    await flushPromises()
    expect(wrapper.text()).toContain('Memory Queue')
    expect(wrapper.text()).toContain('Checking Unsure.')
    expect(wrapper.text()).toContain('Changes')
    expect(wrapper.text()).toContain('Checking recent changes.')
    expect(wrapper.text()).not.toContain('Open Unsure, Proposals, or Captured activity.')
    expect(wrapper.text()).not.toContain('No changes found in the records read.')
    wrapper.unmount()
  })

  it('keeps the Queue discoverable without claiming all sections are empty', async () => {
    serve(0, { ...emptyChangesFeed, workspace: 'personal' })
    const wrapper = mountGlance()
    await flushPromises()
    expect(wrapper.text()).toContain('Open Unsure, Proposals, or Captured activity.')
    expect(wrapper.text()).toContain('Nov 27 · No changes found in the records read.')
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
    expect(wrapper.text()).toContain('Nov 27 · 2 lines changed · 1 skill suggestion. Could not refresh.')
    // Reopening Home refreshes both sources for the workspace it already shows.
    expect(get.mock.calls.map(call => call[0])).toEqual([
      '/api/memory/unsure?workspace=personal',
      '/api/memory/changes?workspace=personal',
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
    expect(tail.text()).toContain('Nov 27 · No changes in the newest log entries.')
    expect(tail.text()).not.toContain('No changes found in the records read.')
    tail.unmount()
  })

  it('announces each settled source independently while its sibling is still checking', async () => {
    const unsure = deferred<UnsureList>()
    const changes = deferred<ChangesFeed>()
    get.mockImplementation((path: string) => (
      path.startsWith('/api/memory/unsure') ? unsure.promise : changes.promise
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
    expect(queueStatus.text()).toBe('Checking Unsure.')
    expect(changeStatus.text()).toBe('Checking recent changes.')

    unsure.resolve(unsureList(2))
    await flushPromises()
    expect(queueStatus.text()).toBe('2 waiting in Unsure.')
    // The sibling's own status is still the held state, not a settled claim.
    expect(changeStatus.text()).toBe('Checking recent changes.')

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
      path.startsWith('/api/memory/unsure') ? unsure.promise : changes.promise
    ) as never)

    const first = mountGlance()
    await flushPromises()
    expect(get).toHaveBeenCalledTimes(2)
    first.unmount()

    const second = mountGlance()
    await flushPromises()
    expect(get).toHaveBeenCalledTimes(2)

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
