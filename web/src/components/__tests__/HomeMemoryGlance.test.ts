// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { RouterLinkStub, flushPromises, mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import HomeMemoryGlance from '../HomeMemoryGlance.vue'
import { api } from '../../lib/api'
import { changesFeed, emptyChangesFeed } from '../../lib/changesFeedFixture'
import type { ChangesFeed } from '../../lib/changesFeed'
import type { SkillProposalList } from '../../lib/skillProposals'
import { useChangesStore } from '../../stores/changes'
import { useProjectStore } from '../../stores/projects'
import { useSkillProposalsStore } from '../../stores/skillProposals'

vi.mock('../../lib/api', () => ({
  api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), del: vi.fn() },
}))

const get = vi.mocked(api.get)

function suggestions(waiting: number, workspace = 'personal', over: Partial<SkillProposalList> = {}): SkillProposalList {
  return { workspace, found: true, items: [], counts: { waiting }, skipped: 0, truncated: false, ...over }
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

function serve(waiting: number | 'held' | 'failed' | SkillProposalList, feed: ChangesFeed | 'held' | 'failed' = 'held', workspace = 'personal') {
  get.mockImplementation((path: string) => {
    if (path.startsWith('/api/memory/skill-proposals')) {
      if (waiting === 'held') return new Promise<never>(() => {})
      if (waiting === 'failed') return Promise.reject(new Error('Synthetic read failed.')) as never
      return Promise.resolve(typeof waiting === 'number' ? suggestions(waiting, workspace) : { ...waiting, workspace }) as never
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

  it('draws two rows that link to Memory Skills and Memory Changes', async () => {
    serve(2, feedFor())
    const wrapper = mountGlance()
    await flushPromises()

    const links = wrapper.findAllComponents(RouterLinkStub)
    expect(links.map(link => link.props('to'))).toEqual([{ path: '/memory/queue', query: { section: 'skills' } }, '/memory/changes'])
    expect(links[0].text()).toContain('Skill suggestions')
    expect(links[0].text()).toContain('2 skill suggestions waiting for a decision.')
    expect(links[0].attributes('aria-label')).toBe('Skill suggestions. 2 skill suggestions waiting for a decision.')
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
      '/api/memory/skill-proposals?workspace=personal',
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
      '/api/memory/skill-proposals?workspace=work',
      '/api/memory/changes?workspace=work',
    ])
    expect(wrapper.text()).toContain('3 skill suggestions waiting for a decision.')
    expect(wrapper.text()).toContain('Nov 28 · 4 lines changed · 1 chat read for memory.')
    wrapper.unmount()
  })

  it('says it is checking before either first read settles, never a zero', async () => {
    const wrapper = mountGlance()
    await flushPromises()
    expect(wrapper.text()).toContain('Skill suggestions')
    expect(wrapper.text()).toContain('Checking suggestions.')
    expect(wrapper.text()).toContain('Changes')
    expect(wrapper.text()).toContain('Checking recent changes.')
    expect(wrapper.text()).not.toContain('No skill suggestions waiting.')
    expect(wrapper.text()).not.toContain('No changes found in the records read.')
    wrapper.unmount()
  })

  it('says plainly when both lists are empty', async () => {
    serve(0, { ...emptyChangesFeed, workspace: 'personal' })
    const wrapper = mountGlance()
    await flushPromises()
    expect(wrapper.text()).toContain('No skill suggestions waiting.')
    expect(wrapper.text()).toContain('Nov 27 · No changes found in the records read.')
    wrapper.unmount()
  })

  it('says a failed first read could not be read', async () => {
    serve('failed', 'failed')
    const wrapper = mountGlance()
    await flushPromises()
    expect(wrapper.text()).toContain('Could not read the suggestions.')
    expect(wrapper.text()).toContain('Could not read recent changes.')
    wrapper.unmount()
  })

  it('keeps the last read and says it could not refresh', async () => {
    const skills = useSkillProposalsStore()
    skills.workspace = 'personal'
    skills.settled = true
    skills.list = suggestions(2)
    skills.error = 'Could not refresh.'
    const changes = useChangesStore()
    changes.workspace = 'personal'
    changes.settled = true
    changes.feed = feedFor()
    changes.error = 'Could not refresh.'
    get.mockRejectedValue(new Error('Synthetic refresh failed.'))

    const wrapper = mountGlance()
    await flushPromises()
    expect(wrapper.text()).toContain('2 skill suggestions waiting for a decision. Could not refresh.')
    expect(wrapper.text()).toContain('Nov 27 · 2 lines changed · 1 skill suggestion. Could not refresh.')
    // Reopening Home refreshes both sources for the workspace it already shows.
    expect(get.mock.calls.map(call => call[0])).toEqual([
      '/api/memory/skill-proposals?workspace=personal',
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

  it('does not turn skipped or truncated skill files into a confirmed zero', async () => {
    const skills = useSkillProposalsStore()
    skills.workspace = 'personal'
    skills.settled = true
    skills.list = suggestions(0, 'personal', { skipped: 2, truncated: true })
    const changes = useChangesStore()
    changes.workspace = 'personal'
    changes.settled = true
    changes.feed = { ...emptyChangesFeed, workspace: 'personal' }

    const wrapper = mountGlance()
    await flushPromises()
    expect(wrapper.text()).toContain('No waiting suggestions in the files read; 2 proposal files could not be read and the list is truncated.')
    expect(wrapper.text()).not.toContain('No skill suggestions waiting.')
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
    const skills = deferred<SkillProposalList>()
    const changes = deferred<ChangesFeed>()
    get.mockImplementation((path: string) => (
      path.startsWith('/api/memory/skill-proposals') ? skills.promise : changes.promise
    ) as never)

    const wrapper = mountGlance()
    await flushPromises()
    const skillStatus = wrapper.get('[data-glance-status="skills"]')
    const changeStatus = wrapper.get('[data-glance-status="changes"]')
    for (const status of [skillStatus, changeStatus]) {
      expect(status.attributes('role')).toBe('status')
      expect(status.attributes('aria-live')).toBe('polite')
      expect(status.attributes('aria-atomic')).toBe('true')
    }
    expect(skillStatus.text()).toBe('Checking suggestions.')
    expect(changeStatus.text()).toBe('Checking recent changes.')

    skills.resolve(suggestions(2))
    await flushPromises()
    expect(skillStatus.text()).toBe('2 skill suggestions waiting for a decision.')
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
    expect(first.text()).toContain('Could not read the suggestions.')
    expect(first.text()).toContain('Could not read recent changes.')
    first.unmount()

    serve(2, feedFor())
    const second = mountGlance()
    await flushPromises()
    expect(second.text()).toContain('2 skill suggestions waiting for a decision.')
    expect(second.text()).toContain('Nov 27 · 2 lines changed · 1 skill suggestion.')
    expect(second.text()).not.toContain('Could not read')
    second.unmount()
  })

  it('reuses an in-flight read when Home remounts before it settles', async () => {
    const skills = deferred<SkillProposalList>()
    const changes = deferred<ChangesFeed>()
    get.mockImplementation((path: string) => (
      path.startsWith('/api/memory/skill-proposals') ? skills.promise : changes.promise
    ) as never)

    const first = mountGlance()
    await flushPromises()
    expect(get).toHaveBeenCalledTimes(2)
    first.unmount()

    const second = mountGlance()
    await flushPromises()
    expect(get).toHaveBeenCalledTimes(2)

    skills.resolve(suggestions(2))
    changes.resolve(feedFor())
    await flushPromises()
    expect(second.text()).toContain('2 skill suggestions waiting for a decision.')
    expect(second.text()).toContain('Nov 27 · 2 lines changed · 1 skill suggestion.')
    second.unmount()
  })

  it('ignores delayed responses from the workspace it no longer shows', async () => {
    const personalSkills = deferred<SkillProposalList>()
    const personalChanges = deferred<ChangesFeed>()
    const workSkills = deferred<SkillProposalList>()
    const workChanges = deferred<ChangesFeed>()
    get.mockImplementation((path: string) => {
      const work = path.includes('workspace=work')
      if (path.startsWith('/api/memory/skill-proposals')) return (work ? workSkills : personalSkills).promise as never
      return (work ? workChanges : personalChanges).promise as never
    })

    const wrapper = mountGlance()
    await flushPromises()
    useProjectStore().activeWorkspace = 'work'
    await nextTick()
    await flushPromises()

    workSkills.resolve(suggestions(3, 'work'))
    workChanges.resolve({
      ...emptyChangesFeed,
      workspace: 'work',
      today: { date: '2026-11-28', lines_changed: 4, skill_suggestions: 0, chats_processed: 1 },
    })
    await flushPromises()
    expect(wrapper.text()).toContain('3 skill suggestions waiting for a decision.')
    expect(wrapper.text()).toContain('Nov 28 · 4 lines changed · 1 chat read for memory.')

    personalSkills.resolve(suggestions(9, 'personal'))
    personalChanges.resolve(feedFor('personal', { today: { date: '2026-11-27', lines_changed: 9, skill_suggestions: 0, chats_processed: 0 } }))
    await flushPromises()

    expect(wrapper.text()).toContain('3 skill suggestions waiting for a decision.')
    expect(wrapper.text()).toContain('Nov 28 · 4 lines changed · 1 chat read for memory.')
    expect(wrapper.text()).not.toContain('9 skill suggestions')
    expect(wrapper.text()).not.toContain('9 lines changed')
    wrapper.unmount()
  })
})
