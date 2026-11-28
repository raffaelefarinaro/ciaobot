// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { RouterLinkStub, flushPromises, mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import HomeMemoryGlance from '../HomeMemoryGlance.vue'
import { api } from '../../lib/api'
import { changesFeed, emptyChangesFeed } from '../../lib/changesFeedFixture'
import type { SkillProposalList } from '../../lib/skillProposals'
import { useChangesStore } from '../../stores/changes'
import { useProjectStore } from '../../stores/projects'
import { useSkillProposalsStore } from '../../stores/skillProposals'

vi.mock('../../lib/api', () => ({
  api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), del: vi.fn() },
}))

const get = vi.mocked(api.get)

function suggestions(waiting: number, workspace = 'personal'): SkillProposalList {
  return { workspace, found: true, items: [], counts: { waiting }, skipped: 0, truncated: false }
}

function feedFor(workspace = 'personal') {
  return { ...changesFeed, workspace }
}

function mountGlance() {
  return mount(HomeMemoryGlance, { global: { stubs: { RouterLink: RouterLinkStub } } })
}

function serve(waiting: number | 'held' | 'failed', feed: ReturnType<typeof feedFor> | 'held' | 'failed' = 'held', workspace = 'personal') {
  get.mockImplementation((path: string) => {
    if (path.startsWith('/api/memory/skill-proposals')) {
      if (waiting === 'held') return new Promise<never>(() => {})
      if (waiting === 'failed') return Promise.reject(new Error('Synthetic read failed.')) as never
      return Promise.resolve(suggestions(waiting, workspace)) as never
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
    expect(links.map(link => link.props('to'))).toEqual(['/memory/skills', '/memory/changes'])
    expect(links[0].text()).toContain('Skill suggestions')
    expect(links[0].text()).toContain('2 skill suggestions waiting for a decision.')
    expect(links[0].attributes('aria-label')).toBe('Skill suggestions. 2 skill suggestions waiting for a decision.')
    expect(links[1].text()).toContain('Changes today')
    expect(links[1].text()).toContain('2 lines changed · 1 skill suggestion.')
    expect(links[1].attributes('aria-label')).toBe('Changes today. 2 lines changed · 1 skill suggestion.')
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

    serve(3, { ...emptyChangesFeed, workspace: 'work', today: { date: '2026-11-28', lines_changed: 4, skill_suggestions: 0, chats_processed: 1 } }, 'work')
    useProjectStore().activeWorkspace = 'work'
    await nextTick()
    await flushPromises()

    expect(get.mock.calls.slice(2).map(call => call[0])).toEqual([
      '/api/memory/skill-proposals?workspace=work',
      '/api/memory/changes?workspace=work',
    ])
    expect(wrapper.text()).toContain('3 skill suggestions waiting for a decision.')
    expect(wrapper.text()).toContain('4 lines changed · 1 chat read for memory')
    wrapper.unmount()
  })

  it('says it is checking before either first read settles, never a zero', async () => {
    const wrapper = mountGlance()
    await flushPromises()
    expect(wrapper.text()).toContain('Skill suggestions')
    expect(wrapper.text()).toContain('Checking suggestions.')
    expect(wrapper.text()).toContain('Changes today')
    expect(wrapper.text()).toContain('Checking today\'s changes.')
    expect(wrapper.text()).not.toContain('No skill suggestions waiting.')
    expect(wrapper.text()).not.toContain('No changes recorded today.')
    wrapper.unmount()
  })

  it('says plainly when both lists are empty', async () => {
    serve(0, { ...emptyChangesFeed, workspace: 'personal' })
    const wrapper = mountGlance()
    await flushPromises()
    expect(wrapper.text()).toContain('No skill suggestions waiting.')
    expect(wrapper.text()).toContain('No changes recorded today.')
    wrapper.unmount()
  })

  it('says a failed first read could not be read', async () => {
    serve('failed', 'failed')
    const wrapper = mountGlance()
    await flushPromises()
    expect(wrapper.text()).toContain('Could not read the suggestions.')
    expect(wrapper.text()).toContain('Could not read today\'s changes.')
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
    expect(wrapper.text()).toContain('2 lines changed · 1 skill suggestion. Could not refresh.')
    // Reopening Home refreshes a feed that already belongs to the workspace; the
    // skills row keeps the sidebar's read.
    expect(get.mock.calls.map(call => call[0])).toEqual(['/api/memory/changes?workspace=personal'])
    wrapper.unmount()
  })

  it('uses the feed\'s own today counts rather than guessing from groups', async () => {
    serve(0, {
      ...feedFor(),
      groups: [],
      today: { date: '2026-11-28', lines_changed: 5, skill_suggestions: 0, chats_processed: 2 },
    })
    const wrapper = mountGlance()
    await flushPromises()
    expect(wrapper.text()).toContain('5 lines changed · 2 chats read for memory')
    expect(wrapper.text()).not.toContain('Nothing recorded')
    wrapper.unmount()
  })
})
