// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, RouterLinkStub } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import AgentContextSection from '../AgentContextSection.vue'
import { latestContextUsage } from '../../lib/contextUsage'
import { writeClipboard } from '../../lib/codeCopy'
import type { ProjectInfo } from '../../lib/types'

vi.mock('../../lib/codeCopy', () => ({ writeClipboard: vi.fn() }))

const PROJECT = {
  project_id: 'p1',
  name: 'Launch',
  workspace: 'work',
  context: 'Public beta launch planning. Hub doc: launch.md',
  vault_doc_path: 'work/memory-vault/projects/launch.md',
} as unknown as ProjectInfo

async function mountSection(props: Partial<InstanceType<typeof AgentContextSection>['$props']> = {}) {
  setActivePinia(createPinia())
  vi.stubGlobal('fetch', vi.fn(async (url: string) => (
    url === '/api/system-prompt'
      ? new Response(JSON.stringify({ text: '' }), { status: 200 })
      : url.includes(encodeURIComponent('work/AGENTS.md'))
        ? new Response('x'.repeat(4000), { status: 200 })
        : new Response('', { status: 404 })
  )))
  const wrapper = mount(AgentContextSection, {
    props: { project: PROJECT, contextPct: null, compacting: false, compactDisabled: false, ...props },
    global: { stubs: { RouterLink: RouterLinkStub } },
  })
  await wrapper.get('.context-info').trigger('click')
  await vi.dynamicImportSettled()
  await flushPromises()
  return wrapper
}

describe('AgentContextSection', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

  const SYSTEM_PROMPT = 'You are Ciao.\n'.repeat(400)

  async function mountWithSystemPrompt(promptResponse: () => Response | Promise<Response>) {
    setActivePinia(createPinia())
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/system-prompt') return promptResponse()
      return url.includes(encodeURIComponent('work/AGENTS.md'))
        ? new Response('x'.repeat(4000), { status: 200 })
        : new Response('', { status: 404 })
    }))
    const wrapper = mount(AgentContextSection, {
      props: { project: PROJECT, contextPct: null, compacting: false, compactDisabled: false },
      global: { stubs: { RouterLink: RouterLinkStub } },
    })
    await wrapper.get('.context-info').trigger('click')
    await vi.dynamicImportSettled()
    await flushPromises()
    return wrapper
  }
  const promptOk = () => new Response(JSON.stringify({ text: SYSTEM_PROMPT, chars: SYSTEM_PROMPT.length }), { status: 200 })

  it('lists the Ciaobot system prompt first, with its tokens in the total', async () => {
    const wrapper = await mountWithSystemPrompt(promptOk)
    const row = wrapper.get('.agent-context-system')
    expect(wrapper.get('.agent-context-rows').element.firstElementChild).toBe(row.element)
    expect(row.text()).toContain('Ciaobot system prompt')
    expect(row.text()).toContain('1.4k tokens')
    expect(row.text()).toContain('Sent to every session')
    // 1.4k prompt + 1k guide + a small brief; without the prompt the total would read 1k.
    expect(wrapper.get('.agent-context-summary .agent-context-meta').text()).toBe('2.4k tokens')
  })

  it('shows the system prompt text only once its toggle is opened', async () => {
    const wrapper = await mountWithSystemPrompt(promptOk)
    expect(wrapper.find('.agent-context-system-text').exists()).toBe(false)
    const toggle = wrapper.get('.agent-context-system-toggle')
    expect(toggle.attributes('aria-expanded')).toBe('false')
    await toggle.trigger('click')
    expect(toggle.attributes('aria-expanded')).toBe('true')
    expect(wrapper.get('pre.agent-context-system-text').text()).toContain('You are Ciao.')
    expect(toggle.attributes('aria-controls')).toBe(wrapper.get('.agent-context-system-body').attributes('id'))
  })

  it('shows an error row, not a partial total, when the fetch fails', async () => {
    const wrapper = await mountWithSystemPrompt(() => new Response('boom', { status: 500 }))
    expect(wrapper.find('.agent-context-system').exists()).toBe(false)
    expect(wrapper.get('.agent-context-system-error').text()).toContain('Could not be read just now')
    expect(wrapper.find('.agent-context-summary .agent-context-meta').exists()).toBe(false)
  })

  it('hides the system prompt row when the text is empty', async () => {
    const wrapper = await mountWithSystemPrompt(() => new Response(JSON.stringify({ text: '', chars: 0 }), { status: 200 }))
    expect(wrapper.find('.agent-context-system').exists()).toBe(false)
    expect(wrapper.get('.agent-context-summary .agent-context-meta').text()).toBe('1k tokens')
  })

  describe('copying the system prompt', () => {
    afterEach(() => { vi.useRealTimers() })

    async function openedSection() {
      const wrapper = await mountWithSystemPrompt(promptOk)
      await wrapper.get('.agent-context-system-toggle').trigger('click')
      return wrapper
    }

    it('says Copied, writes the text, then goes back to Copy after 1.5 seconds', async () => {
      vi.useFakeTimers()
      vi.mocked(writeClipboard).mockResolvedValue(true)
      const wrapper = await openedSection()
      const copy = wrapper.get('.agent-context-system-body button')
      expect(copy.text()).toBe('Copy')
      await copy.trigger('click')
      await flushPromises()
      expect(writeClipboard).toHaveBeenCalledWith(SYSTEM_PROMPT)
      expect(copy.text()).toBe('Copied')
      vi.advanceTimersByTime(1500)
      await flushPromises()
      expect(copy.text()).toBe('Copy')
    })

    it('keeps Copy when the clipboard write fails', async () => {
      vi.useFakeTimers()
      vi.mocked(writeClipboard).mockResolvedValue(false)
      const wrapper = await openedSection()
      const copy = wrapper.get('.agent-context-system-body button')
      await copy.trigger('click')
      await flushPromises()
      expect(copy.text()).toBe('Copy')
    })

    it('clears the Copied timer on unmount', async () => {
      vi.useFakeTimers()
      vi.mocked(writeClipboard).mockResolvedValue(true)
      const wrapper = await openedSection()
      await wrapper.get('.agent-context-system-body button').trigger('click')
      await flushPromises()
      wrapper.unmount()
      expect(() => vi.advanceTimersByTime(1500)).not.toThrow()
      expect(vi.getTimerCount()).toBe(0)
    })
  })

  it('keeps Always loaded closed behind a summary that names its cost', async () => {
    localStorage.removeItem('ciao.chatDetails.alwaysLoadedOpen')
    const wrapper = await mountSection()
    const details = wrapper.get('details.agent-context-loaded')
    expect(details.attributes('open')).toBeUndefined()
    const summary = details.get('summary')
    expect(details.element.firstElementChild).toBe(summary.element)
    expect(summary.get('.agent-context-summary-label').text()).toBe('Always loaded')
    // The guide (1k) and the brief together, so the closed row still says what it costs.
    expect(summary.get('.agent-context-meta').text()).toMatch(/tokens$/)
    expect(details.find('.agent-context-rows').exists()).toBe(true)
    expect(summary.classes()).toContain('cd-row')
  })

  it('remembers an opened Always loaded', async () => {
    localStorage.removeItem('ciao.chatDetails.alwaysLoadedOpen')
    const wrapper = await mountSection()
    const details = wrapper.get('details.agent-context-loaded')
    ;(details.element as HTMLDetailsElement).open = true
    await details.trigger('toggle')
    expect(localStorage.getItem('ciao.chatDetails.alwaysLoadedOpen')).toBe('1')
    localStorage.setItem('ciao.chatDetails.alwaysLoadedOpen', '0')
    const closed = await mountSection()
    expect(closed.get('details.agent-context-loaded').attributes('open')).toBeUndefined()
  })

  it('puts the meter and Always loaded under one Context heading', async () => {
    const wrapper = await mountSection({ contextPct: 42 })
    const section = wrapper.get('section.agent-context')
    expect(section.get('.cd-heading').text()).toBe('Context')
    expect(section.attributes('aria-labelledby')).toBe(section.get('.cd-heading').attributes('id'))
    expect(section.find('[role="meter"]').exists()).toBe(true)
    expect(section.find('details.agent-context-loaded').exists()).toBe(true)
    expect(wrapper.findAll('section')).toHaveLength(1)
    expect(wrapper.text()).not.toContain('Context usage')
  })

  it('shows reported context usage once, as the meter figure', async () => {
    const wrapper = await mountSection({ contextPct: 56 })
    expect(wrapper.get('[role="meter"]').text()).toContain('56%')
    expect(wrapper.find('.agent-context-usage-note').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('of context window used')
  })

  it('keeps the section and Compact button but no meter when a compaction left usage unknown', async () => {
    const wrapper = await mountSection({ contextPct: null, compacted: true })
    expect(wrapper.get('.cd-heading').text()).toBe('Context')
    expect(wrapper.find('[role="meter"]').exists()).toBe(false)
    expect(wrapper.get('.agent-context-compact').text()).toBe('Compact')
  })

  it('keeps usage unknown rather than inventing a percentage', async () => {
    const wrapper = await mountSection({ contextPct: null, hasSession: true })
    expect(wrapper.get('.agent-context-compact').text()).toBe('Compact')
    expect(wrapper.get('.cd-heading').text()).toBe('Context')
    expect(wrapper.find('.agent-context-usage-note').exists()).toBe(false)
    expect(wrapper.find('[role="meter"]').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('of context window used')
    // The always-loaded group stands on its own without a reported figure.
    expect(wrapper.get('.agent-context-summary-label').text()).toBe('Always loaded')
  })

  it('lists the guide and the project brief with their sizes', async () => {
    const wrapper = await mountSection()
    const rows = wrapper.findAll('.agent-context-row')
    expect(rows[0].text()).toContain('AGENTS.md')
    expect(rows[0].text()).toContain('1k tokens')
    expect(rows[1].text()).toContain('Launch')
    expect(rows[1].get('.agent-context-description').text()).toBe(PROJECT.context)
    expect(rows[1].find('pre').exists()).toBe(false)
    expect(rows[1].text()).not.toContain('project_context=')
    expect(rows[1].text()).not.toContain('Project brief, sent')
    expect(rows[1].find('.agent-context-doc').exists()).toBe(false)
    expect(rows[1].get('.agent-context-description a').text()).toBe('launch.md')
    await rows[1].get('.agent-context-description a').trigger('click')
    expect(wrapper.emitted('open-file')?.[0]).toEqual(['work/memory-vault/projects/launch.md'])
    expect(wrapper.getComponent(RouterLinkStub).props('to')).toBe('/project/p1')
    await rows[0].trigger('click')
    expect(wrapper.emitted('open-file')?.[1]).toEqual(['work/AGENTS.md'])
  })

  it('links a full canonical path in place and escapes HTML in the context', async () => {
    const context = `Read ${PROJECT.vault_doc_path}. <img src=x onerror=alert(1)>`
    const wrapper = await mountSection({ project: { ...PROJECT, context } })
    const description = wrapper.get('.agent-context-description')
    expect(description.text()).toBe(context)
    expect(description.find('img').exists()).toBe(false)
    await description.get('a').trigger('click')
    expect(wrapper.emitted('open-file')?.[0]).toEqual([PROJECT.vault_doc_path])
  })

  it('does not add a separate document link when context does not mention it', async () => {
    const wrapper = await mountSection({ project: { ...PROJECT, context: 'Public beta planning.' } })
    expect(wrapper.get('.agent-context-description').text()).toBe('Public beta planning.')
    expect(wrapper.find('.agent-context-brief button').exists()).toBe(false)
    expect(wrapper.find('.agent-context-description a').exists()).toBe(false)
  })

  it('drops the brief row when General sends no brief', async () => {
    const wrapper = await mountSection({
      project: { project_id: 'g', name: 'General', workspace: 'work' } as unknown as ProjectInfo,
    })
    expect(wrapper.find('.agent-context-brief').exists()).toBe(false)
  })

  it('shows the meter and Compact for an ACP usage report, with its tokens in the meter title', async () => {
    const wrapper = await mountSection({ contextPct: 2.5, contextUsed: 24992, contextSize: 1000000 })
    const meter = wrapper.get('[role="meter"]')
    expect(meter.text()).toBe('2.5% used')
    expect(meter.attributes('title')).toBe('25k of 1M tokens')
    expect(meter.attributes('aria-valuetext')).toBe('2.5%, 25k of 1M tokens')
    expect(wrapper.get('.agent-context-compact').text()).toBe('Compact')
  })

  it('does not report impossible context occupancy', async () => {
    const { pct } = latestContextUsage([{ role: 'assistant', usage: {
      context_pct: '172.0%', context_used: '172000', context_size: '100000',
    } }])
    const wrapper = await mountSection({ contextPct: pct, hasSession: true })
    expect(wrapper.text()).not.toContain('172% used')
    expect(wrapper.find('[role="meter"]').exists()).toBe(false)
    expect(wrapper.text()).toContain('Usage not reported yet.')
    expect(wrapper.get('.agent-context-compact').text()).toBe('Compact')
  })

  it('shows the context used from a string percentage', async () => {
    const wrapper = await mountSection({ contextPct: 13.2 })
    expect(wrapper.get('[role="meter"]').text()).toBe('13% used')
  })

  it('says the guide could not be read, with a retry, instead of dropping the row', async () => {
    setActivePinia(createPinia())
    let failing = true
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/system-prompt') return new Response(JSON.stringify({ text: '' }), { status: 200 })
      if (failing) throw new Error('network down')
      return url.includes(encodeURIComponent('work/AGENTS.md'))
        ? new Response('guide', { status: 200 })
        : new Response('', { status: 404 })
    }))
    const wrapper = mount(AgentContextSection, {
      props: { project: PROJECT, contextPct: null, compacting: false, compactDisabled: false },
      global: { stubs: { RouterLink: RouterLinkStub } },
    })
    await flushPromises()
    await wrapper.get('.context-info').trigger('click')
    await vi.dynamicImportSettled()
    await flushPromises()
    const error = wrapper.get('.agent-context-error')
    expect(error.text()).toContain('network down')

    failing = false
    await error.get('button').trigger('click')
    await flushPromises()
    expect(wrapper.find('.agent-context-error').exists()).toBe(false)
    expect(wrapper.text()).toContain('AGENTS.md')
  })

  it('puts Compact in the Context heading and emits compact', async () => {
    const wrapper = await mountSection({ contextPct: 42 })
    const button = wrapper.get('.cd-head .agent-context-compact')
    expect(button.text()).toBe('Compact')
    expect(button.classes()).toContain('cd-action')
    expect(button.attributes('disabled')).toBeUndefined()
    await button.trigger('click')
    expect(wrapper.emitted('compact')).toHaveLength(1)
  })

  it('shows no Compact button until the provider has reported a context figure', async () => {
    const wrapper = await mountSection({ contextPct: null })
    expect(wrapper.find('.agent-context-compact').exists()).toBe(false)
  })

  it('disables Compact while the chat streams, and says so while a request is in flight', async () => {
    const busy = await mountSection({ contextPct: 42, compactDisabled: true })
    const disabled = busy.get('.agent-context-compact')
    expect(disabled.attributes('disabled')).toBeDefined()
    await disabled.trigger('click')
    expect(busy.emitted('compact')).toBeUndefined()

    const pending = await mountSection({ contextPct: 42, compacting: true, compactDisabled: true })
    const label = pending.get('.agent-context-compact')
    expect(label.text()).toBe('Compacting…')
    expect(label.attributes('aria-busy')).toBe('true')
  })

  const repoProject = (
    instructions: { name: 'AGENTS.md' | 'CLAUDE.md'; chars: number } | null,
    missing = false,
  ) => ({
    ...PROJECT,
    repo: { path: '/r/upwordo', branch: 'main', dirty: false, missing, instructions },
  }) as unknown as ProjectInfo

  it('lists the repository instructions of a linked project with their size', async () => {
    const wrapper = await mountSection({ project: repoProject({ name: 'AGENTS.md', chars: 4000 }) })
    const row = wrapper.get('.agent-context-repo')
    expect(row.text()).toContain('upwordo/AGENTS.md')
    expect(row.text()).toContain('1k tokens')
    expect(row.text()).toContain('Repository instructions')
    await row.trigger('click')
    expect(wrapper.emitted('open-file')?.[0]).toEqual(['/r/upwordo/AGENTS.md'])
  })

  it('says not found when the repository has no instructions', async () => {
    const wrapper = await mountSection({ project: repoProject(null) })
    const row = wrapper.get('.agent-context-repo')
    expect(row.text()).toContain('Repository instructions')
    expect(row.text()).toContain('not found')
  })

  it('has no repository row outside code mode: no linked repo, or its folder is missing', async () => {
    const unlinked = await mountSection({ project: PROJECT })
    expect(unlinked.find('.agent-context-repo').exists()).toBe(false)
    const missing = await mountSection({ project: repoProject(null, true) })
    expect(missing.find('.agent-context-repo').exists()).toBe(false)
  })
})
