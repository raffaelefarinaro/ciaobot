// @vitest-environment jsdom

/**
 * The Memory rail's always-loaded budget reads `<workspace>/AGENTS.md`.
 *
 * A bare `AGENTS.md` would let /api/workspace-file's fuzzy lookup resolve to
 * whichever workspace sorts first, so the card — and its Open/Discuss actions —
 * could expose another workspace's instructions.
 *
 * Its health stats must also reject impossible calendar dates the way the
 * backend validator (`ciao/memory_tool.expiration_tag_error`) does: `new Date`
 * rolls 2026-02-30 over to March 2 instead of failing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { flushPromises, mount } from '@vue/test-utils'
import MemoryGuideBudget from '../MemoryGuideBudget.vue'
import { tokensFor } from '../../lib/workspaceGuide'
import { useProjectStore } from '../../stores/projects'

vi.mock('../../lib/api', () => ({
  api: { get: vi.fn().mockResolvedValue({ rows: [] }), post: vi.fn(), patch: vi.fn(), del: vi.fn() },
}))

function guideFile(body: string): string {
  return `# Guide\n\n<!-- ciao:memory:start -->\n${body}\n<!-- ciao:memory:end -->\n`
}

/** Serve `content` for `path` only; every other path 404s. */
function stubWorkspaceFile(served: Record<string, string>) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    const raw = new URL(url, 'http://localhost').searchParams.get('path') || ''
    if (raw in served) {
      return { ok: true, status: 200, text: async () => served[raw] } as unknown as Response
    }
    return { ok: false, status: 404, text: async () => '' } as unknown as Response
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

function guidePaths(fetchMock: ReturnType<typeof vi.fn>): string[] {
  return fetchMock.mock.calls
    .map(c => String(c[0]))
    .filter(u => u.startsWith('/api/workspace-file'))
    .map(u => new URL(u, 'http://localhost').searchParams.get('path') || '')
}

async function mountBudget() {
  const wrapper = mount(MemoryGuideBudget, { attachTo: document.body })
  await flushPromises()
  return wrapper
}

describe('MemoryGuideBudget', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    const store = useProjectStore()
    store.workspaces = [
      { name: 'personal', vault_root: '/tmp/p', default_provider: 'claude' },
      { name: 'work', vault_root: '/tmp/w', default_provider: 'claude' },
    ]
    store.activeWorkspace = 'work'
    store.projects = []
    store.chats = []
  })

  afterEach(() => {
    document.body.innerHTML = ''
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('asks for the active workspace guide before any bare basename', async () => {
    const fetchMock = stubWorkspaceFile({ 'work/AGENTS.md': guideFile('A note') })
    const wrapper = await mountBudget()

    expect(guidePaths(fetchMock)[0]).toBe('work/AGENTS.md')
    expect(guidePaths(fetchMock)).not.toContain('AGENTS.md')
    expect(wrapper.find('.guide-card-title').text()).toContain('work/AGENTS.md')
  })

  it('lists the generated vocabulary, without a meter or a trim call', async () => {
    const list = '## Vocabulary and terminology\nSpelling hints.\n- People: `Ada`'
    stubWorkspaceFile({
      'work/AGENTS.md': `${guideFile('A note')}\n<!-- ciao:vocabulary:start cap=60 digest=0123456789abcdef -->\n${list}\n<!-- ciao:vocabulary:end -->\n`,
    })
    const wrapper = await mountBudget()

    const row = wrapper.get('.guide-vocabulary')
    expect(row.text()).toContain('Vocabulary')
    expect(row.text()).toContain(`${list.length} / 60`)
    expect(row.find('[role="meter"]').exists()).toBe(false)
    expect(wrapper.find('.guide-budget-optimize').exists()).toBe(false)
  })

  it('shows no vocabulary row for a guide without one', async () => {
    stubWorkspaceFile({ 'work/AGENTS.md': guideFile('A note') })
    const wrapper = await mountBudget()

    expect(wrapper.find('.guide-vocabulary').exists()).toBe(false)
  })

  it('still finds a pre-migration CLAUDE.md, after AGENTS.md', async () => {
    const fetchMock = stubWorkspaceFile({ 'work/CLAUDE.md': guideFile('A note') })
    const wrapper = await mountBudget()

    // AGENTS.md is asked for first and 404s; the legacy name still resolves,
    // so an install that has not run the guide migration keeps its card.
    expect(guidePaths(fetchMock).slice(0, 2)).toEqual(['work/AGENTS.md', 'work/CLAUDE.md'])
    expect(wrapper.find('.guide-card-title').text()).toContain('work/CLAUDE.md')
  })

  it('keeps probing when a candidate fails with something other than 404', async () => {
    // Regression: any non-404 used to break the loop, so a transient 503 on
    // the first name (the engine restarting) blanked the card even though the
    // next name would have served it.
    const fetchMock = stubWorkspaceFile({ 'work/CLAUDE.md': guideFile('A note') })
    const original = fetchMock.getMockImplementation()!
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      if (String(input).includes(encodeURIComponent('work/AGENTS.md'))) {
        return { ok: false, status: 503, text: async () => '' } as unknown as Response
      }
      return original(input)
    })
    const wrapper = await mountBudget()

    expect(wrapper.find('.guide-card-title').text()).toContain('work/CLAUDE.md')
    expect(wrapper.text()).not.toContain('HTTP 503')
  })

  it('re-fetches under the new workspace when the active one changes', async () => {
    const fetchMock = stubWorkspaceFile({
      'work/AGENTS.md': guideFile('Work note'),
      'personal/AGENTS.md': guideFile('Personal note'),
    })
    const wrapper = await mountBudget()
    const store = useProjectStore()
    store.activeWorkspace = 'personal'
    await flushPromises()

    expect(guidePaths(fetchMock)).toContain('personal/AGENTS.md')
    expect(wrapper.find('.guide-card-title').text()).toContain('personal/AGENTS.md')
  })

  it('never reads a bare basename: a workspace with no guide says so', async () => {
    const fetchMock = stubWorkspaceFile({ 'AGENTS.md': guideFile('Root note') })
    const wrapper = await mountBudget()

    expect(guidePaths(fetchMock)).toEqual(['work/AGENTS.md', 'work/CLAUDE.md'])
    expect(wrapper.text()).toContain('No guide file found for this workspace.')
    expect(wrapper.get('button.guide-budget-link').attributes('disabled')).toBeDefined()
  })

  it('is the docked Always loaded window, with the plain line and the whole-file total', async () => {
    stubWorkspaceFile({ 'work/AGENTS.md': guideFile('A note') })
    const wrapper = await mountBudget()

    const root = wrapper.get('.docked-window')
    expect(root.get('.docked-window-head #guide-budget-title').text()).toBe('Always loaded')
    expect(root.get('.docked-window-head-end').text()).toMatch(/tokens$/)
    expect(root.text()).toContain('Loaded into every chat; keep it short.')
    expect(root.text()).toContain('Trim these with a chat. Ciaobot asks before changing anything.')
  })

  it('folds into its title bar when stacked, and opens again when it returns to the rail', async () => {
    stubWorkspaceFile({ 'work/AGENTS.md': guideFile('A note') })
    const wrapper = mount(MemoryGuideBudget, { props: { collapsible: true }, attachTo: document.body })
    await flushPromises()

    const toggle = wrapper.get('.dock-toggle')
    expect(toggle.attributes('aria-expanded')).toBe('false')
    expect(wrapper.get('.dock-body').attributes('hidden')).toBeDefined()
    expect(wrapper.get('.docked-window-head-end').text()).toMatch(/tokens$/)
    await toggle.trigger('click')
    expect(toggle.attributes('aria-expanded')).toBe('true')
    expect(wrapper.get('.dock-body').attributes('hidden')).toBeUndefined()

    await toggle.trigger('click')
    await wrapper.setProps({ collapsible: false })
    expect(wrapper.find('.dock-toggle').exists()).toBe(false)
    expect(wrapper.find('.docked-window--closed').exists()).toBe(false)
    expect(wrapper.find('.guide-region').exists()).toBe(true)
  })

  it('puts Optimize forward only when a region is at 85% or more', async () => {
    stubWorkspaceFile({ 'work/AGENTS.md': guideFile('short') })
    const quiet = await mountBudget()
    const quietButton = quiet.findAll('button').find(b => b.text() === 'Optimize')!
    expect(quietButton.classes()).toContain('guide-budget-link')
    quiet.unmount()

    // 2,600 of the default 3,000 characters: 86.7%, under the cap.
    stubWorkspaceFile({ 'work/AGENTS.md': guideFile('x'.repeat(2599)) })
    const full = await mountBudget()
    const fullButton = full.findAll('button').find(b => b.text() === 'Optimize')!
    expect(fullButton.classes()).toContain('btn-small')
    expect(full.find('.guide-budget-actions--trim').exists()).toBe(true)
  })

  it('Optimize starts the trim chat with the guide it read', async () => {
    const optimize = await import('../../lib/memoryOptimize')
    const spy = vi.spyOn(optimize, 'startMemoryOptimizeChat').mockResolvedValue(null)
    stubWorkspaceFile({ 'work/AGENTS.md': guideFile('A note') })
    const wrapper = await mountBudget()
    await wrapper.findAll('button').find(b => b.text() === 'Optimize')!.trigger('click')
    expect(spy).toHaveBeenCalledWith(expect.anything(), { guidePath: 'work/AGENTS.md' })
  })

  it('counts region bars from entry text and the token line from the whole file', async () => {
    // Markers, the heading, and the prose outside the region are part of the
    // file sent with every chat. They must not be in the region count. The
    // token line must follow content.length: swapping it for the sum of the
    // region entry lengths would show regionTokens instead of wholeTokens.
    const memoryEntry = 'Remember the launch date'
    const profileEntry = 'Lives in Rome'
    const content = [
      '# Guide',
      '',
      'x'.repeat(80),
      '',
      '<!-- ciao:memory:start cap=3000 -->',
      '## Agent memory',
      memoryEntry,
      '<!-- ciao:memory:end -->',
      '',
      '<!-- ciao:profile:start cap=1375 -->',
      '## User profile',
      profileEntry,
      '<!-- ciao:profile:end -->',
      '',
    ].join('\n')
    // serializeLen adds the trailing newline the serializer writes.
    const memoryChars = memoryEntry.length + 1
    const profileChars = profileEntry.length + 1
    const wholeTokens = tokensFor(content.length)
    const regionTokens = tokensFor(memoryChars + profileChars)
    const wholePhrase = `: ${wholeTokens.toLocaleString()} `
    const regionPhrase = `: ${regionTokens.toLocaleString()} `
    expect(wholeTokens).not.toBe(regionTokens)
    expect(wholePhrase).not.toContain(regionPhrase)

    stubWorkspaceFile({ 'work/AGENTS.md': content })
    const wrapper = await mountBudget()

    const memory = wrapper.findAll('.guide-region').find(r => r.text().includes('Agent memory'))
    const profile = wrapper.findAll('.guide-region').find(r => r.text().includes('User profile'))
    expect(memory).toBeTruthy()
    expect(profile).toBeTruthy()
    const memoryCount = memory!.get('.guide-region-count').text()
    const profileCount = profile!.get('.guide-region-count').text()
    expect(memoryCount.startsWith(`${memoryChars.toLocaleString()} /`)).toBe(true)
    expect(profileCount.startsWith(`${profileChars.toLocaleString()} /`)).toBe(true)
    expect(memoryCount.startsWith(`${content.length.toLocaleString()} /`)).toBe(false)

    // Stated once, in the title bar; the exact count is its tooltip.
    const total = wrapper.get('.docked-window-head-end span')
    expect(total.attributes('title')).toContain(wholePhrase)
    expect(total.attributes('title')).not.toContain(regionPhrase)
    expect(wrapper.get('.guide-card-title').text()).toBe('work/AGENTS.md')
  })

  it('counts an impossible calendar date as malformed, not valid', async () => {
    stubWorkspaceFile({ 'work/AGENTS.md': guideFile('Expires soon [expires: 2026-02-30]') })
    const wrapper = await mountBudget()

    expect(wrapper.find('.guide-card-regions').text()).toContain('1 malformed tag')
  })

  it('accepts a real calendar date', async () => {
    stubWorkspaceFile({ 'work/AGENTS.md': guideFile('Expires soon [expires: 2026-02-28]') })
    const wrapper = await mountBudget()

    expect(wrapper.find('.guide-card-regions').text()).not.toContain('malformed')
  })

  it('never falls back to another workspace\'s guide after an error', async () => {
    // Regression: a bare basename fuzzy-resolves to the primary root, so
    // continuing past a transient error on the qualified probes could render
    // `work/AGENTS.md` as `personal`'s guide, with Open/Discuss acting on it.
    const fetchMock = stubWorkspaceFile({ 'AGENTS.md': guideFile("another workspace") })
    const original = fetchMock.getMockImplementation()!
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes(encodeURIComponent('work/'))) {
        return { ok: false, status: 503, text: async () => '' } as unknown as Response
      }
      return original(input)
    })
    const wrapper = await mountBudget()

    expect(wrapper.text()).not.toContain('another workspace')
    expect(guidePaths(fetchMock)).not.toContain('AGENTS.md')
  })
})
