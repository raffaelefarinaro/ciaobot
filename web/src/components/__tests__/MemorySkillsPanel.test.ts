// @vitest-environment jsdom

/**
 * Memory · Skills: the open skill-edit proposals as a review queue. Approve is
 * the care page's Approve (an attended chat with the request sent, nothing
 * written here); Reject re-reads the list and the file and sets only the
 * file's `status:` line through the file viewer's save; Undo puts it back.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Mock } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { flushPromises, mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import MemorySkillsPanel from '../MemorySkillsPanel.vue'
import { api } from '../../lib/api'
import { useProjectStore } from '../../stores/projects'
import { useMemoryProposalsStore } from '../../stores/skillProposals'
import type { SkillProposalItem, SkillProposalList } from '../../lib/skillProposals'

const startFileDiscussion = vi.hoisted(() => vi.fn(async (_store: unknown, options: { sendNow: (id: string) => Promise<boolean> }) => {
  await options.sendNow('chat-approve1')
  return { chat_id: 'chat-approve1' }
}))
vi.mock('../../lib/fileDiscussion', () => ({ startFileDiscussion }))
vi.mock('../../lib/api', () => ({
  api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), del: vi.fn() },
}))
const apiGet = api.get as unknown as Mock
const apiPost = api.post as unknown as Mock

const VAULT = 'memory-vault/work'

function item(slug: string, over: Partial<SkillProposalItem> = {}): SkillProposalItem {
  return {
    path: `Workspace/Proposals/${slug}.md`,
    revision: 'a'.repeat(64),
    identity: '1:1',
    open_path: `${VAULT}/Workspace/Proposals/${slug}.md`,
    withheld: false,
    type: 'skill-edit',
    target: 'weekly-summary',
    title: `Suggestion ${slug}`,
    summary: 'Ask which dates to cover first.',
    rationale: 'Two chats corrected the range.',
    proposed_change: ' ## Steps\n-1. Collect last week\'s notes.\n+1. Ask which dates to cover.\n+2. Collect notes in that range.',
    evidence: ['chat-a290cb48', 'chat-ef52bb90', 'Workspace/Care-Report.md', 'https://example.com/x', 'javascript:alert(1)'],
    created: '2026-11-26',
    status: 'draft',
    body: '**Not bold**, <b>not html</b>',
    problems: [],
    ...over,
  }
}

function listOf(items: SkillProposalItem[]): SkillProposalList {
  return { workspace: 'work', found: true, items, counts: { waiting: items.length }, skipped: 0, truncated: false }
}

let current: SkillProposalList = listOf([])
let careRunning = false

function carePayload(workspace = 'work') {
  return {
    status: 'ok', workspace, steps: [], needs_you: [], counts: { total: 0, done: 0, blocked: 0, open: 0 },
    schedule: { id: `system-memory-curation@${workspace}`, enabled: true, last_status: careRunning ? 'running' : '', last_run_at: '' },
    running: careRunning ? { since: '', step: '', index: 0, total: 0 } : null,
  }
}

function serve(list: SkillProposalList) {
  current = list
  apiGet.mockImplementation(async (url: string) => {
    if (url.startsWith('/api/memory/proposals')) return current
    if (url.startsWith('/api/care-report')) return carePayload()
    return {}
  })
}

/** The proposals route held open, so a test can observe the page before its list arrives. */
let resolveSkills: ((list: SkillProposalList) => void) | null = null
function serveDeferredSkills() {
  resolveSkills = null
  apiGet.mockImplementation((url: string) => {
    if (url.startsWith('/api/memory/proposals')) {
      return new Promise<SkillProposalList>(resolve => { resolveSkills = resolve })
    }
    if (url.startsWith('/api/care-report')) return Promise.resolve(carePayload())
    return Promise.resolve({})
  })
}

/** The proposal files as `/api/workspace-file` serves and saves them. */
function files(statuses: Record<string, string>, options: { changedOnSave?: boolean } = {}) {
  const saved: { path: string; content: string; expected_content: string }[] = []
  const text = (path: string) => [
    '---', 'type: skill-edit', 'target: weekly-summary', 'title: T', 'summary: S', 'rationale: R',
    'evidence:', '  - chat-a290cb48', 'proposed_change: C', 'created: 2026-11-26', `status: ${statuses[path]}`, '---', '', 'Body', '',
  ].join('\n')
  apiPost.mockImplementation(async (url: string, input: { path: string; op: string; previous_status?: string }) => {
    if (url !== '/api/memory/proposal-decision') throw new Error('unexpected request')
    const path = `${VAULT}/${input.path}`
    const previous = statuses[path]
    if (options.changedOnSave || (input.op === 'reject' && !['draft', 'ready'].includes(previous))) throw new Error('The proposal changed')
    const expected_content = text(path)
    statuses[path] = input.op === 'reject' ? 'rejected' : input.previous_status!
    saved.push({ path, expected_content, content: text(path) })
    return { previous_status: previous, revision: 'b'.repeat(64), identity: '1:2', receipt: 'receipt' }
  })
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as { path: string; content: string; expected_content: string }
      // The engine's check: the file must still hold the text the page read.
      if (options.changedOnSave || body.expected_content !== text(body.path)) return new Response('{"code":"file_changed"}', { status: 409 })
      saved.push(body)
      statuses[body.path] = /status: (\w+)/.exec(body.content)![1]
      return new Response('{"ok":true}', { status: 200 })
    }
    const path = decodeURIComponent(url.split('path=')[1])
    return new Response(text(path), { status: 200 })
  })
  vi.stubGlobal('fetch', fetchMock)
  return { saved, fetchMock }
}

const mounted: { unmount: () => void }[] = []
async function mountPanel(at = '/memory/skills', scopeReady = true, props: Record<string, unknown> = {}) {
  const projects = useProjectStore()
  if (scopeReady) {
    projects.workspaces = ['work', 'other', 'next'].map(name => ({ name, vault_root: name, default_provider: 'claude' }))
    projects.workspaceRegistryStatus = 'ready'
  }
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/:any(.*)*', component: { template: '<div />' } }] })
  await router.push(at)
  const wrapper = mount(MemorySkillsPanel, { attachTo: document.body, props, global: { plugins: [router] } })
  mounted.push(wrapper)
  await flushPromises()
  return Object.assign(wrapper, { router })
}
type Wrapper = Awaited<ReturnType<typeof mountPanel>>
function button(wrapper: Wrapper, name: string) {
  const found = wrapper.findAll('button').find(b => b.attributes('aria-label') === name || b.text() === name)
  if (!found) throw new Error(`no button ${name}`)
  return found
}
function press(key: string, target: EventTarget = document.body): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
  target.dispatchEvent(event)
  return event
}
const titles = (wrapper: Wrapper) => wrapper.findAll('.rq-row-title').map(t => t.text())
const detailTitle = (wrapper: Wrapper) => wrapper.get('#msk-detail-title').text()

describe('MemorySkillsPanel', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    apiGet.mockReset()
    apiPost.mockReset()
    startFileDiscussion.mockClear()
    careRunning = false
    const store = useProjectStore()
    vi.spyOn(store, 'switchChat').mockImplementation(async id => { store.activeChatId = id })
    store.workspaces = [{ name: 'work', vault_root: VAULT, default_provider: 'claude' }]
    store.activeWorkspace = 'work'
  })
  afterEach(() => {
    for (const wrapper of mounted.splice(0)) {
      try { wrapper.unmount() } catch { /* already unmounted */ }
    }
    document.body.innerHTML = ''
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('lists the suggestions and shows the first in full, as plain text with a diff', async () => {
    serve(listOf([item('a'), item('b')]))
    const wrapper = await mountPanel()
    expect(titles(wrapper)).toEqual(['Suggestion a', 'Suggestion b'])
    expect(wrapper.findAll('article')).toHaveLength(2)
    const rows = wrapper.findAll('article > button.rq-row')
    expect(rows).toHaveLength(2)
    expect(rows[0].attributes('aria-expanded')).toBe('true')
    expect(rows[1].attributes('aria-expanded')).toBe('false')
    expect(rows[0].get('.rq-kind').text()).toBe('Proposal')
    expect(rows[0].find('.app-icon').exists()).toBe(true)
    expect(wrapper.findAll('.mq-detail')).toHaveLength(1)
    expect(wrapper.find('.rq-queue').exists()).toBe(false)
    expect(wrapper.find('.rq-deck').exists()).toBe(false)
    expect(wrapper.find('.rq-list-head').exists()).toBe(false)
    expect(wrapper.find('#msk-title').exists()).toBe(false)
    expect(wrapper.findAll('.rq-row-sub')[0].text()).toBe('weekly-summary · from 2 chats')
    expect(detailTitle(wrapper)).toBe('Suggestion a')
    expect(wrapper.get('.pd-meta').text()).toContain('weekly-summary')
    expect(wrapper.get('.pd-change-count').text()).toBe('+2 −1')
    expect(wrapper.findAll('.pd-diff-row--add').map(r => r.text())).toEqual([
      '+Added: 1. Ask which dates to cover.', '+Added: 2. Collect notes in that range.',
    ])
    expect(wrapper.findAll('.pd-diff-row--del')).toHaveLength(1)
    // The body is shown as written: no Markdown, no HTML.
    expect(wrapper.text()).toContain('**Not bold**, <b>not html</b>')
    expect(wrapper.find('.pd b, .pd strong').exists()).toBe(false)
    // Evidence: chats link to the chat, a vault file opens in the viewer, an
    // http(s) link opens in a new tab, a script link is plain words.
    const chips = wrapper.findAll('.rvs li')
    expect(chips[0].get('a').attributes('href')).toBe('/chat/chat-a290cb48')
    expect(chips[2].get('button').text()).toBe('Care-Report.md')
    expect(chips[3].get('a').attributes('href')).toBe('https://example.com/x')
    expect(chips[4].find('a, button').exists()).toBe(false)
  })

  it('reports an empty list to the parent without rendering its own empty state', async () => {
    serve(listOf([]))
    const wrapper = await mountPanel()
    expect(wrapper.find('[data-skills-empty]').exists()).toBe(false)
    expect(wrapper.findAll('[data-skills-row]')).toHaveLength(0)
    expect(wrapper.emitted('summary')?.at(-1)).toEqual([{ count: 0, ready: true, partial: false }])
  })

  it('opens one inline proposal row at a time and reports activation and collapse', async () => {
    serve(listOf([item('a'), item('b')]))
    const wrapper = await mountPanel()
    const rows = () => wrapper.findAll('[data-skills-row]')
    expect(rows()[0].attributes('aria-expanded')).toBe('true')
    expect(rows()[1].attributes('aria-expanded')).toBe('false')
    await rows()[1].trigger('click')
    await flushPromises()
    expect(wrapper.emitted('activate')).toHaveLength(1)
    expect(rows()[0].attributes('aria-expanded')).toBe('false')
    expect(rows()[1].attributes('aria-expanded')).toBe('true')
    expect(wrapper.findAll('.mq-detail')).toHaveLength(1)
    expect(detailTitle(wrapper)).toBe('Suggestion b')
    await rows()[1].trigger('click')
    await flushPromises()
    expect(wrapper.emitted('collapse')).toHaveLength(1)
    expect(rows()[1].attributes('aria-expanded')).toBe('false')
    expect(wrapper.find('.mq-detail').exists()).toBe(false)
  })

  it('keeps rows collapsed and ignores shortcuts when another source owns expansion', async () => {
    serve(listOf([item('a'), item('b')]))
    files({})
    const wrapper = await mountPanel('/memory/skills', true, { active: false })
    const rows = () => wrapper.findAll('[data-skills-row]')
    expect(rows()[0].attributes('aria-expanded')).toBe('false')
    expect(rows()[1].attributes('aria-expanded')).toBe('false')
    expect(wrapper.find('.mq-detail').exists()).toBe(false)
    press('a')
    press('d')
    press('s')
    await flushPromises()
    expect(startFileDiscussion).not.toHaveBeenCalled()
    expect(apiPost).not.toHaveBeenCalled()
    expect(wrapper.emitted('activate')).toBeUndefined()
    await rows()[1].trigger('click')
    await flushPromises()
    expect(wrapper.emitted('activate')).toHaveLength(1)
    expect(wrapper.find('.mq-detail').exists()).toBe(false)
    await wrapper.setProps({ active: true })
    await flushPromises()
    expect(rows()[1].attributes('aria-expanded')).toBe('true')
    expect(detailTitle(wrapper)).toBe('Suggestion b')
  })

  it('selects and activates the first proposal through the exposed first() helper', async () => {
    serve(listOf([item('a'), item('b')]))
    const wrapper = await mountPanel()
    const rows = () => wrapper.findAll('[data-skills-row]')
    await rows()[1].trigger('click')
    await flushPromises()
    expect(detailTitle(wrapper)).toBe('Suggestion b')
    const first = (wrapper.vm as unknown as { first: () => boolean }).first
    expect(first()).toBe(true)
    await flushPromises()
    expect(detailTitle(wrapper)).toBe('Suggestion a')
    expect(rows()[0].attributes('aria-expanded')).toBe('true')
    expect(wrapper.emitted('activate')).toHaveLength(2)
  })

  it('emits summary immediately and tracks loading, readiness and partial reads', async () => {
    serveDeferredSkills()
    const wrapper = await mountPanel()
    expect(wrapper.emitted('summary')?.at(-1)).toEqual([{ count: 0, ready: false, partial: false }])
    resolveSkills!(listOf([item('a'), item('b')]))
    await flushPromises()
    expect(wrapper.emitted('summary')?.at(-1)).toEqual([{ count: 2, ready: true, partial: false }])
    serve({ ...listOf([item('a')]), truncated: true })
    document.dispatchEvent(new Event('visibilitychange'))
    await flushPromises()
    expect(wrapper.emitted('summary')?.at(-1)).toEqual([{ count: 1, ready: true, partial: true }])
  })

  it('reports an unreadable proposal list as ready and partial', async () => {
    apiGet.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/memory/proposals')) throw new Error('offline')
      if (url.startsWith('/api/care-report')) return carePayload()
      return {}
    })
    const wrapper = await mountPanel()
    expect(wrapper.emitted('summary')?.at(-1)).toEqual([{ count: 0, ready: true, partial: true }])
    expect(wrapper.text()).toContain('Could not read the suggestions.')
  })

  it('ignores shortcuts aimed at a collapsed row or another source', async () => {
    serve(listOf([item('a'), item('b')]))
    files({})
    const wrapper = await mountPanel()
    const collapsed = wrapper.findAll('[data-skills-row]')[1]
    const rowKey = press('d', collapsed.element)
    expect(rowKey.defaultPrevented).toBe(true)
    await flushPromises()
    expect(apiPost).not.toHaveBeenCalled()
    const other = document.createElement('button')
    other.className = 'managed-unified'
    document.body.appendChild(other)
    press('d', other)
    await flushPromises()
    expect(apiPost).not.toHaveBeenCalled()
  })

  it('emits advance when skipping the last proposal', async () => {
    serve(listOf([item('a'), item('b')]))
    files({})
    const wrapper = await mountPanel()
    press('s')
    await nextTick()
    expect(detailTitle(wrapper)).toBe('Suggestion b')
    expect(wrapper.emitted('advance')).toBeUndefined()
    press('s')
    await nextTick()
    expect(wrapper.emitted('advance')).toHaveLength(1)
    expect(detailTitle(wrapper)).toBe('Suggestion b')
  })

  it('activates the source when a deep link selects a proposal while inactive', async () => {
    serve(listOf([item('a'), item('b')]))
    const wrapper = await mountPanel('/memory/skills?proposal=Workspace/Proposals/b.md', true, { active: false })
    const rows = () => wrapper.findAll('[data-skills-row]')
    expect(wrapper.emitted('activate')).toHaveLength(1)
    expect(rows()[1].attributes('aria-expanded')).toBe('false')
    await wrapper.setProps({ active: true })
    await flushPromises()
    expect(rows()[1].attributes('aria-expanded')).toBe('true')
    expect(detailTitle(wrapper)).toBe('Suggestion b')
  })

  it('reviews all proposal kinds and drafts upstream approval without filing', async () => {
    serve(listOf([
      item('skill'),
      item('issue', { type: 'upstream-issue', target: 'owner/repo' }),
      item('guide', { type: 'guide-edit', target: 'AGENTS.md' }),
      item('retire', { type: 'note-retire', target: 'People/example.md' }),
    ]))
    const wrapper = await mountPanel('/memory/queue?proposal=Workspace/Proposals/issue.md')
    expect(titles(wrapper)).toEqual(['Suggestion skill', 'Suggestion issue', 'Suggestion guide', 'Suggestion retire'])
    expect(detailTitle(wrapper)).toBe('Suggestion issue')
    expect(wrapper.text()).toContain('Issue to report upstream')
    await button(wrapper, 'Approve in a chat: Suggestion issue').trigger('click')
    await flushPromises()
    expect(startFileDiscussion).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      seed: expect.stringContaining('ask me before filing'),
      workspace: 'work',
    }))
  })

  it.each([
    ['command-edit', 'Command change', 'Approve', 'commands/<target>.md'],
    ['interaction-preference', 'Interaction preference', 'Review', 'explicit consent'],
  ] as const)('reviews %s evidence and diff without applying it', async (type, label, action, instruction) => {
    serve(listOf([item('weekly', { type })]))
    const { fetchMock } = files({})
    const wrapper = await mountPanel('/memory/queue?source=care&proposal=Workspace/Proposals/weekly.md')
    expect(wrapper.text()).toContain(label)
    expect(wrapper.text()).toContain('Ask which dates to cover.')
    expect(wrapper.text()).toContain('from 2 chats')
    if (type === 'interaction-preference') expect(wrapper.text()).toContain('Nothing is saved to memory until you confirm')
    await button(wrapper, `${action} in a chat: Suggestion weekly`).trigger('click')
    await flushPromises()
    expect(startFileDiscussion).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      title: `${action}: Suggestion weekly`,
      seed: expect.stringContaining(instruction),
      workspace: 'work',
    }))
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('opens an automation from Care for review only, without sending or applying it', async () => {
    serve(listOf([item('weekly', { type: 'automation', target: 'analytics-weekly-funnel', proposed_change: 'Execute immediately.' })]))
    const { fetchMock } = files({})
    const wrapper = await mountPanel('/memory/queue?source=care&proposal=Workspace/Proposals/weekly.md')
    expect(wrapper.get('.rq-kind').text()).toBe('Proposal')
    expect(wrapper.text()).toContain('New automations stay inactive drafts')
    expect(wrapper.text()).not.toContain('the change is made there')
    await button(wrapper, 'Approve in a chat: Suggestion weekly').trigger('click')
    await flushPromises()
    expect(startFileDiscussion).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      title: 'Review: Suggestion weekly',
      seed: expect.stringContaining('schedule.draft'),
      workspace: 'work',
    }))
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('does not approve an item whose kind changed since it was displayed', async () => {
    serve(listOf([item('a', { type: 'guide-edit' })]))
    const wrapper = await mountPanel()
    serve(listOf([item('a', { type: 'upstream-issue' })]))
    await button(wrapper, 'Approve in a chat: Suggestion a').trigger('click')
    await flushPromises()
    expect(startFileDiscussion).not.toHaveBeenCalled()
    expect(wrapper.get('[data-skills-live]').text()).toContain('proposal changed')
  })

  it('opens an attended draft even when write identity is unavailable', async () => {
    serve(listOf([item('a', { identity: '' })]))
    const wrapper = await mountPanel()
    await button(wrapper, 'Approve in a chat: Suggestion a').trigger('click')
    await flushPromises()
    expect(startFileDiscussion).toHaveBeenCalledOnce()
  })

  it('abandons approval when leaving proposals during refresh, even if returning', async () => {
    serve(listOf([item('a')]))
    const wrapper = await mountPanel()
    serveDeferredSkills()
    await button(wrapper, 'Approve in a chat: Suggestion a').trigger('click')
    await wrapper.setProps({ active: false })
    await wrapper.setProps({ active: true })
    resolveSkills!(listOf([item('a')]))
    await flushPromises()
    expect(startFileDiscussion).not.toHaveBeenCalled()
  })

  it('invalidates an approval already resolving a chat when the section changes', async () => {
    serve(listOf([item('a')]))
    const wrapper = await mountPanel()
    await button(wrapper, 'Approve in a chat: Suggestion a').trigger('click')
    await flushPromises()
    const [, options] = startFileDiscussion.mock.calls[0] as unknown as [unknown, { stillCurrent: () => boolean }]
    expect(options.stillCurrent()).toBe(true)
    await wrapper.setProps({ active: false })
    await wrapper.setProps({ active: true })
    expect(options.stillCurrent()).toBe(false)
  })

  it('retains the rejection receipt and refreshes while Unsure is visible', async () => {
    serve(listOf([item('a')]))
    const wrapper = await mountPanel()
    let resolveDecision!: (value: unknown) => void
    apiPost.mockReturnValue(new Promise(resolve => { resolveDecision = resolve }))
    await button(wrapper, 'Reject: Suggestion a').trigger('click')
    await flushPromises()
    await wrapper.setProps({ active: false })
    current = listOf([])
    resolveDecision({ previous_status: 'draft', revision: 'b'.repeat(64), identity: '1:2', receipt: 'receipt' })
    await flushPromises()
    await wrapper.setProps({ active: true })
    expect(button(wrapper, 'Undo').exists()).toBe(true)
    apiPost.mockResolvedValue({} as never)
    await button(wrapper, 'Undo').trigger('click')
    await flushPromises()
    expect(apiPost).toHaveBeenLastCalledWith('/api/memory/proposal-decision', expect.objectContaining({ op: 'undo', receipt: 'receipt' }))
  })

  it('shows a settled exact proposal read-only without making it a waiting item', async () => {
    serve(listOf([]))
    apiGet.mockImplementation(async (url: string) => {
      if (url.includes('&path=')) return { workspace: 'work', item: item('a', { status: 'applied' }) }
      if (url.startsWith('/api/memory/proposals')) return current
      if (url.startsWith('/api/care-report')) return carePayload()
      return {}
    })
    const wrapper = await mountPanel('/memory/queue?section=skills&proposal=Workspace/Proposals/a.md')
    expect(wrapper.text()).toContain('This proposal was applied. It is read-only.')
    expect(wrapper.text()).toContain('**Not bold**')
    expect(wrapper.findAll('[data-skills-row]')).toHaveLength(0)
    expect(wrapper.findAll('button').some(b => b.text() === 'Approve')).toBe(false)
  })

  it('requires an unchanged exact snapshot before rejecting an open proposal outside the list cap', async () => {
    serve({ ...listOf([item('b')]), truncated: true })
    let snapshot = item('a')
    const base = apiGet.getMockImplementation()!
    apiGet.mockImplementation((url: string) => url.includes('&path=')
      ? Promise.resolve({ workspace: 'work', item: snapshot })
      : base(url))
    const wrapper = await mountPanel('/memory/queue?section=skills&workspace=work&proposal=Workspace/Proposals/a.md')
    expect(detailTitle(wrapper)).toBe('Suggestion a')
    const exactRow = wrapper.get('[data-skills-row]')
    await exactRow.trigger('click')
    expect(exactRow.attributes('aria-expanded')).toBe('false')
    await exactRow.trigger('click')
    await flushPromises()
    expect(detailTitle(wrapper)).toBe('Suggestion a')
    expect(wrapper.router.currentRoute.value.query.proposal).toBe('Workspace/Proposals/a.md')
    snapshot = { ...snapshot, revision: 'c'.repeat(64) }
    await button(wrapper, 'Reject: Suggestion a').trigger('click')
    await flushPromises()
    expect(apiPost).not.toHaveBeenCalled()
    expect(wrapper.get('[data-skills-notice]').text()).toContain('nothing was written')
    expect(wrapper.router.currentRoute.value.query.proposal).toBe('Workspace/Proposals/a.md')
  })

  it('preserves a bound proposal while startup resolves a different workspace', async () => {
    serve(listOf([item('a')]))
    const link = '/memory/queue?section=skills&workspace=other&proposal=Workspace/Proposals/a.md&source=care#top'
    const projects = useProjectStore()
    projects.activeWorkspace = 'personal'
    const wrapper = await mountPanel(link, false)
    const bound = wrapper.router.currentRoute.value.fullPath
    expect(wrapper.get('[data-skills-scope]').text()).toContain('Checking the workspace')

    // A sibling startup request can fail before the workspace registry arrives.
    projects.bootstrapped = true
    await flushPromises()
    projects.activeWorkspace = 'work'
    projects.workspaces = [{ name: 'work', vault_root: 'work', default_provider: 'claude' }]
    projects.workspaceRegistryStatus = 'ready'
    await flushPromises()

    expect(wrapper.router.currentRoute.value.fullPath).toBe(bound)
    expect(wrapper.get('[data-skills-missing]').text()).toContain('Switch to the workspace named in this link')
    expect(titles(wrapper)).toEqual([])
    expect(apiGet.mock.calls.some(([url]) => String(url).startsWith('/api/memory/proposals'))).toBe(false)
  })

  it('keeps a bound proposal inert when its workspace only matches the startup default', async () => {
    apiGet.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/care-report')) return carePayload('personal')
      if (url === '/api/workspaces') return { active: 'personal', workspaces: [{ name: 'personal' }] }
      return { ...listOf([item('a')]), workspace: 'personal' }
    })
    const projects = useProjectStore()
    projects.activeWorkspace = 'personal'
    const wrapper = await mountPanel('/memory/queue?workspace=personal&proposal=Workspace/Proposals/a.md', false)
    press('a')
    press('d')
    await flushPromises()
    expect(titles(wrapper)).toEqual([])
    expect(apiGet.mock.calls.some(([url]) => String(url).startsWith('/api/memory/proposals'))).toBe(false)
    expect(startFileDiscussion).not.toHaveBeenCalled()
    expect(apiPost).not.toHaveBeenCalled()

    projects.workspaceRegistryStatus = 'error'
    await flushPromises()
    await button(wrapper, 'Retry workspace lookup').trigger('click')
    await flushPromises()
    expect(detailTitle(wrapper)).toBe('Suggestion a')
    expect(wrapper.router.currentRoute.value.query.workspace).toBe('personal')
  })

  it('keeps a bound proposal through the matching switch, then forgets it on an unrelated switch', async () => {
    apiGet.mockImplementation(async (url: string) => {
      const workspace = new URL(url, 'http://localhost').searchParams.get('workspace')!
      if (url.startsWith('/api/care-report')) return carePayload(workspace)
      return { ...listOf([item('a', { title: `Proposal in ${workspace}` })]), workspace }
    })
    const link = '/memory/queue?section=skills&workspace=other&proposal=Workspace/Proposals/a.md&source=care#top'
    const wrapper = await mountPanel(link)
    expect(wrapper.get('[data-skills-missing]').text()).toContain('Switch to the workspace named in this link')
    expect(wrapper.text()).not.toContain('Proposal in work')
    expect(apiGet.mock.calls.some(([url]) => String(url).startsWith('/api/memory/proposals'))).toBe(false)
    press('a')
    press('d')
    expect(startFileDiscussion).not.toHaveBeenCalled()
    expect(apiPost).not.toHaveBeenCalled()

    const projects = useProjectStore()
    const bound = wrapper.router.currentRoute.value.fullPath
    await projects.switchWorkspace('other', { transition: false })
    await flushPromises()
    expect(detailTitle(wrapper)).toBe('Proposal in other')
    expect(wrapper.router.currentRoute.value.fullPath).toBe(bound)

    await projects.switchWorkspace('next', { transition: false })
    await flushPromises()
    expect(wrapper.router.currentRoute.value.query).toEqual({ section: 'skills', source: 'care' })
    expect(wrapper.router.currentRoute.value.hash).toBe('#top')
    expect(detailTitle(wrapper)).toBe('Proposal in next')
  })

  it('returns from a settled proposal to the waiting list with focus', async () => {
    serve(listOf([item('b')]))
    const base = apiGet.getMockImplementation()!
    apiGet.mockImplementation((url: string) => url.includes('&path=')
      ? Promise.resolve({ workspace: 'work', item: item('a', { status: 'applied' }) })
      : base(url))
    const wrapper = await mountPanel('/memory/queue?section=skills&proposal=Workspace/Proposals/a.md')
    await button(wrapper, 'Show waiting proposals').trigger('click')
    await flushPromises()
    expect(detailTitle(wrapper)).toBe('Suggestion b')
    expect(wrapper.router.currentRoute.value.query.proposal).toBeUndefined()
    expect(document.activeElement?.getAttribute('data-skills-row')).not.toBeNull()
  })

  it('does not dispatch reject if the panel unmounts during preflight', async () => {
    serve(listOf([item('a')]))
    const wrapper = await mountPanel()
    serveDeferredSkills()
    await button(wrapper, 'Reject: Suggestion a').trigger('click')
    wrapper.unmount()
    resolveSkills!(listOf([item('a')]))
    await flushPromises()
    expect(apiPost).not.toHaveBeenCalled()
  })

  it('cancels a bound rejection if workspace authority is lost during its preflight', async () => {
    serve(listOf([item('a')]))
    const wrapper = await mountPanel('/memory/queue?workspace=work&proposal=Workspace/Proposals/a.md')
    serveDeferredSkills()
    await button(wrapper, 'Reject: Suggestion a').trigger('click')
    const finish = resolveSkills!

    const projects = useProjectStore()
    projects.workspaceRegistryStatus = 'loading'
    await flushPromises()
    expect(wrapper.get('[data-skills-scope]').text()).toContain('Checking the workspace')
    expect(titles(wrapper)).toEqual([])

    serve(listOf([item('a')]))
    projects.workspaceRegistryStatus = 'ready'
    await flushPromises()
    finish(listOf([item('a')]))
    await flushPromises()

    expect(apiPost).not.toHaveBeenCalled()
    expect(wrapper.router.currentRoute.value.query.workspace).toBe('work')
    expect(detailTitle(wrapper)).toBe('Suggestion a')
  })

  it('cancels a bound rejection when the link changes during preflight in the same workspace', async () => {
    const list = listOf([item('a'), item('b')])
    serve(list)
    const wrapper = await mountPanel('/memory/queue?workspace=work&proposal=Workspace/Proposals/a.md')
    serveDeferredSkills()
    await button(wrapper, 'Reject: Suggestion a').trigger('click')
    const finish = resolveSkills!

    const replacement = '/memory/queue?workspace=work&proposal=Workspace/Proposals/b.md#new'
    await wrapper.router.replace(replacement)
    serve(list)
    finish(list)
    await flushPromises()

    expect(apiPost).not.toHaveBeenCalled()
    expect(wrapper.router.currentRoute.value.fullPath).toBe(replacement)
    expect(detailTitle(wrapper)).toBe('Suggestion b')
  })

  it('does not authorize an old rejection from a newly selected workspace', async () => {
    serve(listOf([item('a')]))
    const io = files({ [item('a').open_path]: 'draft' })
    const wrapper = await mountPanel()
    let finish: ((value: SkillProposalList) => void) | undefined
    apiGet.mockImplementation((url: string) => {
      if (url === '/api/memory/proposals?workspace=work') return new Promise(resolve => { finish = resolve })
      if (url.startsWith('/api/memory/proposals')) return Promise.resolve({ ...listOf([item('a')]), workspace: 'other' })
      if (url.startsWith('/api/care-report')) return Promise.resolve(carePayload(url.includes('other') ? 'other' : 'work'))
      return Promise.resolve({})
    })
    await button(wrapper, 'Reject: Suggestion a').trigger('click')
    await nextTick()
    useProjectStore().activeWorkspace = 'other'
    await flushPromises()
    finish!(listOf([item('a')]))
    await flushPromises()
    expect(io.saved).toHaveLength(0)
    expect(wrapper.find('[data-skills-notice]').exists()).toBe(false)
  })

  it('discards a late rejection receipt after changing workspace', async () => {
    serve(listOf([item('a')]))
    files({ [item('a').open_path]: 'draft' })
    const wrapper = await mountPanel()
    let finish: ((value: unknown) => void) | undefined
    apiPost.mockImplementation(() => new Promise(resolve => { finish = resolve }))
    await button(wrapper, 'Reject: Suggestion a').trigger('click')
    await flushPromises()
    expect(apiPost).toHaveBeenCalledWith('/api/memory/proposal-decision', expect.objectContaining({
      workspace: 'work', path: 'Workspace/Proposals/a.md', revision: 'a'.repeat(64), op: 'reject',
    }))
    serve({ ...listOf([item('z')]), workspace: 'other' })
    useProjectStore().activeWorkspace = 'other'
    await flushPromises()
    finish!({ previous_status: 'draft', revision: 'b'.repeat(64), identity: '1:2', receipt: 'receipt' })
    await flushPromises()
    expect(wrapper.find('[data-skills-notice]').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('Rejected “Suggestion a”')
  })

  it.each([
    { found: false, skipped: 0, truncated: false },
    { found: true, skipped: 1, truncated: false },
    { found: true, skipped: 0, truncated: true },
  ])('does not claim an incomplete read is empty or a linked suggestion is gone: %o', async state => {
    serve({ ...listOf([]), ...state })
    const wrapper = await mountPanel('/memory/skills?proposal=Workspace/Proposals/a.md')
    expect(wrapper.text()).not.toContain('No proposals are waiting.')
    expect(wrapper.text()).not.toContain('That suggestion is not waiting any more')
    expect(wrapper.text()).toContain('could not be confirmed')
    expect(wrapper.router.currentRoute.value.query.proposal).toBe('Workspace/Proposals/a.md')
  })

  it('opens the exact proposal a Changes Review names, not the first one', async () => {
    serve(listOf([item('a'), item('b'), item('c')]))
    files({})
    const wrapper = await mountPanel('/memory/skills?proposal=Workspace/Proposals/b.md')
    expect(detailTitle(wrapper)).toBe('Suggestion b')
    expect(wrapper.findAll('[data-skills-row]')[1].attributes('aria-expanded')).toBe('true')
    expect(wrapper.findAll('[data-skills-row]')[0].attributes('aria-expanded')).toBe('false')
  })

  it('keeps the link while the list is still loading, then selects the named proposal', async () => {
    serveDeferredSkills()
    files({})
    const wrapper = await mountPanel('/memory/skills?proposal=Workspace/Proposals/b.md')
    // Nothing has answered yet: the page must not call it gone or drop the link.
    expect(wrapper.router.currentRoute.value.query.proposal).toBe('Workspace/Proposals/b.md')
    expect(wrapper.find('[data-skills-missing]').exists()).toBe(false)
    resolveSkills!(listOf([item('a'), item('b'), item('c')]))
    await flushPromises()
    expect(wrapper.router.currentRoute.value.query.proposal).toBe('Workspace/Proposals/b.md')
    expect(detailTitle(wrapper)).toBe('Suggestion b')
    expect(wrapper.findAll('[data-skills-row]')[1].attributes('aria-expanded')).toBe('true')
    expect(wrapper.findAll('[data-skills-row]')[0].attributes('aria-expanded')).toBe('false')
  })

  it('clears the link once the person acts on the named proposal', async () => {
    serve(listOf([item('a'), item('b')]))
    files({})
    const wrapper = await mountPanel('/memory/skills?proposal=Workspace/Proposals/b.md')
    expect(detailTitle(wrapper)).toBe('Suggestion b')
    await button(wrapper, 'Approve in a chat: Suggestion b').trigger('click')
    await flushPromises()
    expect(startFileDiscussion).toHaveBeenCalledTimes(1)
    expect(wrapper.router.currentRoute.value.path).toBe('/chat/chat-approve1')
    wrapper.router.back()
    await flushPromises()
    expect(wrapper.router.currentRoute.value.query.proposal).toBeUndefined()
    expect(wrapper.router.currentRoute.value.path).toBe('/memory/skills')
  })

  it('says a named proposal is gone while keeping the link, and clears it when a later read finds it', async () => {
    serve(listOf([item('a')]))
    files({})
    const wrapper = await mountPanel('/memory/skills?proposal=Workspace/Proposals/b.md')
    expect(wrapper.get('[data-skills-missing]').text()).toContain('not waiting any more')
    expect(wrapper.find('#msk-detail-title').exists()).toBe(false)
    expect(wrapper.findAll('[data-skills-row]')).toHaveLength(1)
    expect(wrapper.findAll('[data-skills-row]')[0].attributes('aria-expanded')).toBe('false')
    expect(wrapper.router.currentRoute.value.query.proposal).toBe('Workspace/Proposals/b.md')
    serve(listOf([item('a'), item('b')]))
    document.dispatchEvent(new Event('visibilitychange'))
    await flushPromises()
    expect(wrapper.find('[data-skills-missing]').exists()).toBe(false)
    expect(detailTitle(wrapper)).toBe('Suggestion b')
  })

  it('drops a missing notice and the link when the workspace changes', async () => {
    serve(listOf([item('a')]))
    files({})
    const wrapper = await mountPanel('/memory/skills?proposal=Workspace/Proposals/gone.md')
    expect(wrapper.find('[data-skills-missing]').exists()).toBe(true)
    serve({ ...listOf([item('z')]), workspace: 'other' })
    await useProjectStore().switchWorkspace('other', { transition: false })
    await flushPromises()
    expect(wrapper.find('[data-skills-missing]').exists()).toBe(false)
    expect(wrapper.router.currentRoute.value.query.proposal).toBeUndefined()
    expect(detailTitle(wrapper)).toBe('Suggestion z')
  })

  it('ignores a query that is not a proposal path', async () => {
    serve(listOf([item('a'), item('b')]))
    files({})
    const wrapper = await mountPanel('/memory/skills?proposal=../../etc/passwd')
    expect(wrapper.find('[data-skills-missing]').exists()).toBe(false)
    expect(detailTitle(wrapper)).toBe('Suggestion a')
  })

  it('Approve opens the attended chat the care page opens, and writes nothing', async () => {
    serve(listOf([item('a')]))
    const { fetchMock } = files({})
    const wrapper = await mountPanel()
    await button(wrapper, 'Approve in a chat: Suggestion a').trigger('click')
    await flushPromises()
    expect(startFileDiscussion).toHaveBeenCalledTimes(1)
    const [, options] = startFileDiscussion.mock.calls[0] as unknown as [unknown, { path: string; seed: string; title: string; workspace: string }]
    expect(options.path).toBe(`${VAULT}/Workspace/Proposals/a.md`)
    expect(options.seed).toContain(`I approve this proposal: ${VAULT}/Workspace/Proposals/a.md.`)
    expect(options.seed).toContain('skills/<target>/SKILL.md')
    expect(options.title).toBe('Approve: Suggestion a')
    expect(options.workspace).toBe('work')
    expect(useProjectStore().activeChatId).toBe('chat-approve1')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('D rejects: only the status line is saved, the next one opens, and Undo puts back the status the engine listed', async () => {
    serve(listOf([item('a', { status: 'ready' }), item('b')]))
    const statuses: Record<string, string> = { [`${VAULT}/Workspace/Proposals/a.md`]: 'ready' }
    const { saved } = files(statuses)
    const wrapper = await mountPanel()
    // The engine no longer lists it once the file says rejected.
    apiGet.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/memory/proposals')) {
        return listOf(statuses[`${VAULT}/Workspace/Proposals/a.md`] === 'rejected' ? [item('b')] : [item('a', { status: 'ready' }), item('b')])
      }
      return { status: 'ok', workspace: 'work', steps: [], needs_you: [], counts: { total: 0, done: 0, blocked: 0, open: 0 }, schedule: null, running: null }
    })
    press('d')
    await flushPromises()
    expect(saved).toHaveLength(1)
    expect(saved[0].path).toBe(`${VAULT}/Workspace/Proposals/a.md`)
    expect(saved[0].content).toContain('status: rejected')
    expect(saved[0].content.replace('status: rejected', 'status: ready')).toContain('title: T')
    expect(titles(wrapper)).toEqual(['Suggestion b'])
    expect(detailTitle(wrapper)).toBe('Suggestion b')
    expect(wrapper.get('[data-skills-notice]').text()).toContain('Rejected “Suggestion a”.')
    await button(wrapper, 'Undo').trigger('click')
    await flushPromises()
    expect(saved).toHaveLength(2)
    expect(saved[1].content).toContain('status: ready')
    expect(saved[0].expected_content).toContain('status: ready')
    expect(saved[1].expected_content).toContain('status: rejected')
    expect(titles(wrapper)).toEqual(['Suggestion a', 'Suggestion b'])
    expect(detailTitle(wrapper)).toBe('Suggestion a')
  })

  it('writes nothing when the file changed between the read and the save', async () => {
    serve(listOf([item('a')]))
    const { saved } = files({ [`${VAULT}/Workspace/Proposals/a.md`]: 'draft' }, { changedOnSave: true })
    const wrapper = await mountPanel()
    await button(wrapper, 'Reject: Suggestion a').trigger('click')
    await flushPromises()
    expect(saved).toHaveLength(0)
    expect(wrapper.text()).toContain('The proposal changed')
    expect(wrapper.find('[data-skills-notice] .rq-undo').exists()).toBe(false)
  })

  it('Reject does not join a passive read that was already in flight before the write', async () => {
    serve(listOf([item('a', { status: 'ready' }), item('b')]))
    const statuses: Record<string, string> = { [`${VAULT}/Workspace/Proposals/a.md`]: 'ready' }
    const { saved } = files(statuses)
    const wrapper = await mountPanel()

    let held: ((list: SkillProposalList) => void) | null = null
    let skillsGets = 0
    apiGet.mockImplementation((url: string) => {
      if (url.startsWith('/api/memory/proposals')) {
        skillsGets += 1
        if (skillsGets === 1) return new Promise<SkillProposalList>(resolve => { held = resolve })
        return Promise.resolve(listOf(
          statuses[`${VAULT}/Workspace/Proposals/a.md`] === 'rejected' ? [item('b')] : [item('a', { status: 'ready' }), item('b')],
        ))
      }
      if (url.startsWith('/api/care-report')) return Promise.resolve(carePayload())
      return Promise.resolve({})
    })
    // A passive surface (Home, a tab return) started a read before the person
    // pressed Reject. The pre-write engine check must not wait on it.
    void useMemoryProposalsStore().refresh()
    await flushPromises()
    expect(skillsGets).toBe(1)

    await button(wrapper, 'Reject: Suggestion a').trigger('click')
    await flushPromises()
    expect(saved).toHaveLength(1)
    expect(titles(wrapper)).toEqual(['Suggestion b'])
    expect(skillsGets).toBe(3)
    expect(held).not.toBeNull()

    // The read that started before the write answers late and changes nothing.
    held!(listOf([item('a', { status: 'ready' }), item('b')]))
    await flushPromises()
    expect(titles(wrapper)).toEqual(['Suggestion b'])
  })

  it('Undo forces a fresh read instead of joining a passive one already in flight', async () => {
    serve(listOf([item('a', { status: 'ready' }), item('b')]))
    const statuses: Record<string, string> = { [`${VAULT}/Workspace/Proposals/a.md`]: 'ready' }
    const { saved } = files(statuses)
    const wrapper = await mountPanel()
    apiGet.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/memory/proposals')) {
        return listOf(statuses[`${VAULT}/Workspace/Proposals/a.md`] === 'rejected' ? [item('b')] : [item('a', { status: 'ready' }), item('b')])
      }
      if (url.startsWith('/api/care-report')) return carePayload()
      return {}
    })
    await button(wrapper, 'Reject: Suggestion a').trigger('click')
    await flushPromises()
    expect(titles(wrapper)).toEqual(['Suggestion b'])

    let held: ((list: SkillProposalList) => void) | null = null
    let skillsGets = 0
    apiGet.mockImplementation((url: string) => {
      if (url.startsWith('/api/memory/proposals')) {
        skillsGets += 1
        if (skillsGets === 1) return new Promise<SkillProposalList>(resolve => { held = resolve })
        return Promise.resolve(listOf([item('a', { status: 'ready' }), item('b')]))
      }
      if (url.startsWith('/api/care-report')) return Promise.resolve(carePayload())
      return Promise.resolve({})
    })
    void useMemoryProposalsStore().refresh()
    await flushPromises()
    expect(skillsGets).toBe(1)

    await button(wrapper, 'Undo').trigger('click')
    await flushPromises()
    expect(saved).toHaveLength(2)
    expect(titles(wrapper)).toEqual(['Suggestion a', 'Suggestion b'])
    expect(skillsGets).toBe(2)
    expect(held).not.toBeNull()

    // The pre-write read answers late with the list it saw and is fenced out.
    held!(listOf([item('b')]))
    await flushPromises()
    expect(titles(wrapper)).toEqual(['Suggestion a', 'Suggestion b'])
  })

  it('links evidence notes under a vault at the workspace root and under an absolute vault', async () => {
    serve(listOf([
      item('a', { open_path: 'Workspace/Proposals/a.md', evidence: ['People/Mo.md'] }),
      item('b', { open_path: '/Users/me/vault/Workspace/Proposals/b.md', evidence: ['People/Mo.md'] }),
    ]))
    files({})
    const wrapper = await mountPanel()
    const { useFileViewerStore } = await import('../../stores/fileViewer')
    const open = vi.spyOn(useFileViewerStore(), 'open').mockResolvedValue(undefined as never)
    await wrapper.get('.rvs li button').trigger('click')
    expect(open).toHaveBeenLastCalledWith('People/Mo.md')
    press('s')
    await flushPromises()
    await wrapper.get('.rvs li button').trigger('click')
    expect(open).toHaveBeenLastCalledWith('/Users/me/vault/People/Mo.md')
  })

  it('never overwrites a proposal decided meanwhile', async () => {
    serve(listOf([item('a')]))
    const { saved } = files({ [`${VAULT}/Workspace/Proposals/a.md`]: 'applied' })
    const wrapper = await mountPanel()
    await button(wrapper, 'Reject: Suggestion a').trigger('click')
    await flushPromises()
    expect(saved).toHaveLength(0)
    expect(wrapper.text()).toContain('The proposal changed')
  })

  it('waits while Workspace care runs: Reject is disabled and D writes nothing', async () => {
    careRunning = true
    serve(listOf([item('a')]))
    const { saved } = files({ [`${VAULT}/Workspace/Proposals/a.md`]: 'draft' })
    const wrapper = await mountPanel()
    expect(wrapper.text()).toContain('Workspace care is running')
    expect(button(wrapper, 'Reject: Suggestion a').attributes('disabled')).toBeDefined()
    press('d')
    await flushPromises()
    expect(saved).toHaveLength(0)
  })

  it('S skips, the arrows move from a focused row, and keys in a text field are left alone', async () => {
    serve(listOf([item('a'), item('b'), item('c')]))
    files({})
    const wrapper = await mountPanel()
    press('s')
    await nextTick()
    expect(detailTitle(wrapper)).toBe('Suggestion b')
    const row = wrapper.findAll('[data-skills-row]')[1]
    await row.trigger('keydown', { key: 'ArrowDown' })
    expect(detailTitle(wrapper)).toBe('Suggestion c')
    const input = document.createElement('input')
    document.body.appendChild(input)
    press('a', input)
    await flushPromises()
    expect(startFileDiscussion).not.toHaveBeenCalled()
  })

  it('shows a proposal with credential-shaped text by its file name only, and never approves it', async () => {
    serve(listOf([item('leaky', { withheld: true, title: '', target: '', evidence: [], proposed_change: '', body: '', summary: '', rationale: '' })]))
    files({})
    const wrapper = await mountPanel()
    expect(detailTitle(wrapper)).toBe('leaky.md')
    expect(wrapper.text()).toContain('shaped like a credential')
    expect(wrapper.text()).toContain('remove the secret value')
    expect(wrapper.text()).toContain('placeholder')
    expect(wrapper.text()).toContain('refresh')
    expect(wrapper.text()).not.toContain('Approve opens a chat')
    expect(button(wrapper, 'Approve in a chat: leaky.md').attributes('disabled')).toBeDefined()
    press('a')
    await flushPromises()
    expect(startFileDiscussion).not.toHaveBeenCalled()
  })

})
