// @vitest-environment jsdom
//
// The Outputs section of an assistant turn: one collapsed disclosure listing
// the files the turn produced. Guards the two reported faults — the same file
// listed twice because two tool calls spelled its path differently, and a
// heavy always-open pill grid sitting between the answer and the next turn.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { defineComponent, h } from 'vue'
import { routerKey } from 'vue-router'
import { flushPromises, shallowMount, type VueWrapper } from '@vue/test-utils'
import { api } from '../../lib/api'
import { historyRows, type ChatEvent } from '../../lib/agUi'
import type { ChatInfo, ProjectInfo } from '../../lib/types'
import { useFileViewerStore } from '../../stores/fileViewer'
import { useProjectStore } from '../../stores/projects'
import { useTaskStore } from '../../stores/tasks'
import { useTaskSignalsStore } from '../../stores/taskSignals'
import ChatPanel from '../ChatPanel.vue'

const PaneHeaderStub = defineComponent({
  name: 'PaneHeaderStub',
  setup(_, { slots }) {
    return () => h('header', { class: 'pane-header' }, [
      slots.title?.(),
      h('div', { class: 'header-actions' }, slots.actions?.()),
    ])
  },
})

const ChildStub = defineComponent({
  name: 'ChildStub',
  setup() {
    return () => h('div')
  },
})

const ChatCommentPopoverStub = defineComponent({
  name: 'ChatCommentPopoverStub',
  setup(_, { expose }) {
    expose({
      openId: null,
      close: vi.fn(),
      clearPendingClose: vi.fn(),
      onTargetOver: vi.fn(),
      onTargetOut: vi.fn(),
      pinFromEvent: vi.fn(),
      show: vi.fn(),
    })
    return () => h('div')
  },
})

const MODELS_RESPONSE = {
  models: ['haiku', 'sonnet', 'opus', 'fable'],
  default: 'sonnet',
  provider_models: { claude: ['haiku', 'sonnet', 'opus', 'fable'] },
  provider_defaults: { claude: 'sonnet' },
  thinking_levels: {},
  model_reasoning_levels: {},
  model_options: {},
  backends: { anthropic: true },
}

function makeProject(): ProjectInfo {
  return {
    project_id: 'project-1',
    name: 'General',
    workspace: 'personal',
    context: '',
    created_at: '',
    order: 0,
    vault_folder: '',
  }
}

function makeChat(chatId: string): ChatInfo {
  return {
    chat_id: chatId,
    project_id: 'project-1',
    title: chatId,
    model: 'sonnet',
    provider: 'opencode',
    mode: 'normal',
    session_id: '',
    created_at: '',
    archived: false,
  }
}

class MemoryStorage {
  private values = new Map<string, string>()
  getItem(key: string): string | null { return this.values.get(key) ?? null }
  setItem(key: string, value: string): void { this.values.set(key, value) }
  removeItem(key: string): void { this.values.delete(key) }
  clear(): void { this.values.clear() }
}

const mounted: VueWrapper[] = []
const navigate = vi.fn()

async function mountPanel(extraStubs: Record<string, unknown> = {}): Promise<{
  wrapper: VueWrapper
  store: ReturnType<typeof useProjectStore>
  pinia: ReturnType<typeof createPinia>
}> {
  const pinia = createPinia()
  setActivePinia(pinia)
  const store = useProjectStore()
  store.projects = [makeProject()]
  store.chats = [makeChat('chat-1')]
  store.activeChatId = 'chat-1'
  store.messages = { 'chat-1': [] }
  store.bootstrapped = true

  const taskStore = useTaskStore()
  vi.spyOn(taskStore, 'fetchSchedules').mockResolvedValue()

  vi.spyOn(api, 'get').mockImplementation((path: string) => {
    if (path === '/api/models') return Promise.resolve(MODELS_RESPONSE) as never
    if (path.startsWith('/api/commands')) return Promise.resolve({ commands: [], skills: [] }) as never
    return Promise.resolve([]) as never
  })

  const wrapper = shallowMount(ChatPanel, {
      props: { chatId: 'chat-1' },
    global: {
      plugins: [pinia],
      provide: { [routerKey as symbol]: { push: navigate } },
      stubs: {
        ChatOutputRow: false,
        PaneHeader: PaneHeaderStub,
        ModelSelector: ChildStub,
        ChatCommentPopover: ChatCommentPopoverStub,
        CommentComposePopover: ChildStub,
        RouterLink: ChildStub,
        ...extraStubs,
      },
    },
  })
  await flushPromises()
  mounted.push(wrapper)
  return { wrapper, store, pinia }
}

/** One turn that wrote a resume twice under two path spellings and edited a
 *  second file — the shape from the reported screenshot. */
function turnWithOutputs() {
  return [
    { role: 'user' as const, content: 'update my resume', timestamp: '2026-09-20T09:00:00Z', turn_index: 0 },
    {
      role: 'system' as const,
      tool_name: '_filecard',
      content: '/Users/me/vault/Workspace/Resume 2026-09.md',
      file_path: '/Users/me/vault/Workspace/Resume 2026-09.md',
      action: 'created',
      timestamp: '2026-09-20T09:00:05Z',
    },
    {
      role: 'system' as const,
      tool_name: '_filecard',
      content: 'Workspace/Resume 2026-09.md',
      file_path: 'Workspace/Resume 2026-09.md',
      action: 'edited',
      timestamp: '2026-09-20T09:00:07Z',
    },
    {
      role: 'system' as const,
      tool_name: '_filecard',
      content: 'Workspace/cover-letter.md',
      file_path: 'Workspace/cover-letter.md',
      action: 'edited',
      timestamp: '2026-09-20T09:00:09Z',
    },
    {
      role: 'assistant' as const,
      content: 'Done. The resume and the cover letter are updated.',
      timestamp: '2026-09-20T09:00:12Z',
    },
  ]
}

describe('ChatPanel Outputs section', () => {
  beforeEach(() => {
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: new MemoryStorage(),
    })
    localStorage.clear()
  })

  afterEach(() => {
    for (const w of mounted.splice(0)) w.unmount()
    vi.restoreAllMocks()
    localStorage.clear()
  })

  it('includes delivered screenshots in both lists without a write card', async () => {
    const { wrapper, store } = await mountPanel()
    store.projects[0].repo = { path: '/src/app', branch: 'main', dirty: true, missing: false }
    store.messages['chat-1'] = [
      { role: 'user', content: 'Show both', timestamp: '2026-09-20T09:00:00Z', turn_index: 0 },
      { role: 'assistant', content: '[wide](Workspace/wide.png) [small](Workspace/small.png)', timestamp: '2026-09-20T09:00:02Z' },
    ]
    await flushPromises()
    await wrapper.get('.work-inspector-trigger').trigger('click')
    expect(wrapper.findAll('.chat-rail-file')).toHaveLength(2)
    await wrapper.get('.outputs-summary').trigger('click')
    expect(wrapper.findAll('.outputs-list .outputs-link')).toHaveLength(2)
    const viewer = vi.spyOn(useFileViewerStore(), 'openImage').mockResolvedValue(true)
    await wrapper.get('.chat-rail-file').trigger('click')
    expect(viewer).toHaveBeenCalledWith('Workspace/wide.png', 'chat-1')
  })

  it('shows a confirmed save in an already-open Files list and only on its own answer', async () => {
    const { wrapper, store } = await mountPanel()
    vi.mocked(api.get).mockResolvedValue({ artifacts: [] })
    const timestamp = '2026-09-20T09:00:00Z'
    store.messages['chat-1'] = [
      { role: 'user', content: 'Plan a demo', timestamp },
      { role: 'assistant', content: 'Here is the plan', timestamp },
      { role: 'user', content: 'Build it', timestamp },
    ]
    await wrapper.get('.work-inspector-trigger').trigger('click')
    await flushPromises()
    expect(wrapper.findAll('.chat-rail-file')).toHaveLength(0)
    // The workspace index predates the save. Neither the wrapper's name nor
    // the final text identifies a file; only the managed receipt does.
    const artifact = { id: 'voice', title: 'Voice controls', action: 'created' }
    store.messages['chat-1'].push(...historyRows([
      { type: 'RUN_STARTED', threadId: 'chat-1', runId: 'r' },
      { type: 'TOOL_CALL_START', toolCallId: 'outer', toolCallName: 'execute' },
      { type: 'TOOL_CALL_END', toolCallId: 'outer' },
      { type: 'TOOL_CALL_RESULT', toolCallId: 'save', messageId: 'm', content: '', ciao: { artifact } },
      { type: 'RUN_FINISHED', threadId: 'chat-1', runId: 'r', result: { text: 'Ready' } },
    ] as ChatEvent[]))
    await flushPromises()
    expect(wrapper.findAll('.outputs-summary')).toHaveLength(1)
    expect(wrapper.get('.outputs-summary').element.closest('.message-wrap')?.textContent).toContain('Ready')
    await wrapper.get('.outputs-summary').trigger('click')
    for (const selector of ['.chat-rail-file', '.outputs-list .outputs-link']) {
      expect(wrapper.findAll(selector)).toHaveLength(1)
      expect(wrapper.get(selector).text()).toContain('Voice controls')
    }
  })

  it('opens the named artifact in this chat, badges it and keeps one latest revision in Files', async () => {
    const { wrapper, store } = await mountPanel()
    const file_path = 'Artifacts/active/sales/index.html'
    const timestamp = '2026-09-20T09:00:00Z'
    const saved = { role: 'system' as const, tool_name: '_filecard', file_path, tool: 'artifact', timestamp }
    store.messages['chat-1'] = [
      { role: 'user', content: 'Build chart', timestamp },
      { ...saved, content: 'Sales', action: 'created' },
      { role: 'assistant', content: 'Created', timestamp },
      { role: 'user', content: 'Update chart', timestamp },
      { ...saved, content: 'Regional sales', action: 'edited' },
      { ...saved, tool: 'file_surface', content: file_path, action: 'surfaced' },
      { role: 'assistant', content: 'Updated', timestamp },
    ]
    await flushPromises()
    await wrapper.get('.work-inspector-trigger').trigger('click')
    expect(wrapper.findAll('.outputs-summary')).toHaveLength(2)
    await wrapper.findAll('.outputs-summary')[1].trigger('click')
    for (const selector of ['.outputs-list .outputs-link', '.chat-rail-file']) {
      const rows = wrapper.findAll(selector)
      expect(rows).toHaveLength(1)
      expect(rows[0].text()).toContain('Regional sales')
      expect(rows[0].text()).toContain('edited')
      expect(rows[0].text()).not.toContain('index.html')
      expect(rows[0].get('.badge').text()).toBe('Artifact')
      const open = vi.spyOn(useFileViewerStore(), 'open').mockResolvedValue(true)
      navigate.mockClear()
      await rows[0].trigger('click')
      expect(open).toHaveBeenCalledWith(file_path, null, 'chat-1')
      expect(navigate).not.toHaveBeenCalled()
    }
  })

  it('links an artifact save before indexing without claiming existing links or paths', async () => {
    const { wrapper, store } = await mountPanel()
    const id = 'f'.repeat(32)
    const file_path = `Artifacts/active/${id}/index.html`
    const timestamp = '2026-09-20T09:00:00Z'
    store.messages['chat-1'] = [
      { role: 'system', tool_name: '_filecard', file_path, tool: 'artifact', content: 'Weekly', timestamp },
      { role: 'assistant', content: `Artifact id: \`${id}\`. [${id}](https://example.org) \`dir/${id}\` \`${id}0\``, timestamp },
    ]
    await flushPromises()
    const links = wrapper.findAll('.message-content a.file-link')
    expect(links.map(link => link.attributes('data-file-path'))).toEqual([file_path])
  })

  it('opens a published ID and its data in the current chat and leaves unrelated IDs alone', async () => {
    const { wrapper, store } = await mountPanel()
    const id = 'a'.repeat(32)
    const other = 'b'.repeat(32)
    const folder = `Artifacts/archived/${id}`
    vi.mocked(api.get).mockResolvedValue({ artifacts: [
      { id, title: 'Weekly', archived: true, origin_chat_id: 'chat-1' },
      { id: other, title: 'Other', origin_chat_id: 'chat-2' },
    ] })
    const timestamp = '2026-09-20T09:00:00Z'
    store.messages['chat-1'] = [
      { role: 'assistant', content: `Artifact id: \`${id}\` (published). See \`index.html\` and \`data.json\`.`, timestamp },
      { role: 'user', content: 'Compare', timestamp },
      { role: 'assistant', content: `${id} and ${other}: \`data.json\`.\n\n\`\`\`\n${id}\n\`\`\``, timestamp },
    ]
    await flushPromises()
    const links = wrapper.findAll('.message-content a.file-link')
    expect(links.map(link => link.text())).toEqual([id, 'index.html', 'data.json', id])
    const open = vi.spyOn(useFileViewerStore(), 'openLink').mockResolvedValue(true)
    await links[0].trigger('click')
    expect(open).toHaveBeenCalledWith(`${folder}/index.html`, null, 'chat-1')
    await links[2].trigger('click')
    expect(open).toHaveBeenCalledWith(`${folder}/data.json`, null, 'chat-1')
  })

  it('recovers older surfaced entries only for artifacts originating in this workspace chat', async () => {
    const { wrapper, store } = await mountPanel()
    vi.mocked(api.get).mockResolvedValue({ artifacts: [
      { id: 'sales', title: 'Sales', folder: 'Artifacts/archived/sales', origin_chat_id: 'chat-1' },
      { id: 'other', title: 'Other', folder: 'Artifacts/active/other', origin_chat_id: 'chat-2' },
    ] })
    const timestamp = '2026-09-20T09:00:00Z'
    store.messages['chat-1'] = [
      ...['sales', 'other'].map(id => ({
        role: 'system' as const, tool_name: '_filecard', action: 'surfaced',
        content: `memory-vault/Artifacts/active/${id}/index.html`, timestamp,
      })),
      { role: 'assistant', content: 'Done', timestamp },
    ]
    await flushPromises()
    expect(api.get).toHaveBeenCalledWith('/api/artifacts?workspace=personal')
    await wrapper.get('.work-inspector-trigger').trigger('click')
    await wrapper.get('.outputs-summary').trigger('click')
    expect(wrapper.findAll('.outputs-name').map(row => row.text())).toEqual(['Sales', 'Sales'])
  })

  it('lists each file once and starts collapsed', async () => {
    const { wrapper, store } = await mountPanel()
    store.messages['chat-1'] = turnWithOutputs()
    await flushPromises()

    const summary = wrapper.find('.answer-outputs .outputs-summary')
    expect(summary.exists()).toBe(true)
    // Two files, not three: the absolute and workspace-relative spellings of
    // the resume are one file.
    expect(summary.text()).toContain('Outputs')
    expect(summary.text()).toContain('2 files')
    expect(summary.attributes('aria-expanded')).toBe('false')
    // Collapsed by default: no list rendered until the reader asks for it.
    expect(wrapper.find('.outputs-list').exists()).toBe(false)
  })

  it('shares only recorded deliverables with Files and leaves checkout edits in Activity', async () => {
    const { wrapper, store } = await mountPanel({ ChatTurnActivity: false })
    store.projects[0].repo = { path: '/src/app', branch: 'main', dirty: true, missing: false }
    store.chats[0].repo_location = { path: '/branches/app', is_worktree: true, exists: true }
    const card = (file_path: string, action = 'edited') => ({
      role: 'system' as const, tool_name: '_filecard', file_path, content: file_path, action,
      timestamp: '2026-09-20T09:00:01Z',
    })
    store.messages['chat-1'] = [
      { role: 'user', content: 'Update both budgets', timestamp: '2026-09-20T09:00:00Z', turn_index: 0 },
      card('/src/app/docs/help.md'), card('/branches/app/cover.png'), card('src/index.ts'),
      card('before.pdf', 'surfaced'), card('/tmp/preview.png'), card('London/Budget.xlsx'),
      card('Zurich/Budget.xlsx'), card('./London/Budget.xlsx'),
      { role: 'assistant', content: 'See `notes/info.md` and [details](docs/report.md).', timestamp: '2026-09-20T09:00:02Z' },
    ]
    await flushPromises()
    await wrapper.get('.outputs-summary').trigger('click')
    await wrapper.get('.trace-summary').trigger('click')
    await wrapper.get('.work-inspector-trigger').trigger('click')
    await flushPromises()
    const paths = (selector: string) => wrapper.findAll(selector).map(row => row.attributes('title'))
    expect(paths('.outputs-list .outputs-link')).toEqual(['./London/Budget.xlsx', 'Zurich/Budget.xlsx'])
    expect(paths('.chat-rail-file')).toEqual(paths('.outputs-list .outputs-link'))
    expect(paths('.file-card')).toEqual(expect.arrayContaining(['/src/app/docs/help.md', '/branches/app/cover.png', 'src/index.ts']))
  })

  it('leads the reply footer, on the Copy and Fork row', async () => {
    const { wrapper, store } = await mountPanel()
    store.messages['chat-1'] = turnWithOutputs()
    await flushPromises()

    const row = wrapper.get('.message-wrap.assistant .message-row > .message-actions')
    const summary = row.get('.answer-outputs--footer .outputs-summary')
    expect(summary.text()).toContain('Outputs')
    expect(row.text()).toContain('Copy')
    expect(row.text()).toContain('Fork')
    // Not inside the answer bubble any more.
    expect(wrapper.find('.message .answer-outputs').exists()).toBe(false)
    await summary.trigger('click')
    expect(row.find('.outputs-list').exists()).toBe(true)
  })

  it('expands into one row per file with an action and folder', async () => {
    const { wrapper, store } = await mountPanel()
    store.messages['chat-1'] = turnWithOutputs()
    await flushPromises()

    const summary = wrapper.find('.answer-outputs .outputs-summary')
    await summary.trigger('click')

    expect(summary.attributes('aria-expanded')).toBe('true')
    const list = wrapper.find('.outputs-list')
    expect(list.exists()).toBe(true)
    // The summary controls the list it reveals.
    expect(summary.attributes('aria-controls')).toBe(list.attributes('id'))

    const rows = list.findAll('.outputs-row')
    expect(rows.length).toBe(2)

    // Both lists use the most recent spelling and order.
    const links = rows.map(r => r.find('.outputs-link'))
    expect(links[0].text()).toContain('cover-letter.md')
    expect(links[1].attributes('title')).toBe('Workspace/Resume 2026-09.md')
    expect(links[1].text()).toContain('Resume 2026-09.md')

    // Action tags map from the backend's values: created -> new, edited.
    expect(rows[0].find('.outputs-tag').text()).toBe('edited')
    expect(rows[1].find('.outputs-tag').text()).toBe('new')
  })

  it('collapses again on a second activation', async () => {
    const { wrapper, store } = await mountPanel()
    store.messages['chat-1'] = turnWithOutputs()
    await flushPromises()

    const summary = wrapper.find('.answer-outputs .outputs-summary')
    await summary.trigger('click')
    expect(wrapper.find('.outputs-list').exists()).toBe(true)
    await summary.trigger('click')
    expect(summary.attributes('aria-expanded')).toBe('false')
    expect(wrapper.find('.outputs-list').exists()).toBe(false)
  })

  it('links an archived source chat to its memory pass', async () => {
    const { wrapper, store } = await mountPanel()
    // The pass runs in a project the sidebar hides, so the archived chat is the
    // durable way back to it.
    const chat = store.chats[0]
    chat.archived = true
    chat.postprocess = {
      steps: { memory_pass: { status: 'ok', extra: { chat_id: 'pass-1' } } },
    }
    await flushPromises()

    const button = wrapper.find('.archive-memory-pass-btn')
    expect(button.exists()).toBe(true)
    expect(button.text()).toBe('Open memory pass')

    const switchChat = vi.spyOn(store, 'switchChat').mockResolvedValue(undefined)
    await button.trigger('click')
    expect(switchChat).toHaveBeenCalledWith('pass-1')
  })

  it('offers no memory pass link on an archived chat that spawned none', async () => {
    const { wrapper, store } = await mountPanel()
    const chat = store.chats[0]
    chat.archived = true
    chat.postprocess = { steps: {} }
    await flushPromises()

    expect(wrapper.find('.archive-memory-pass-btn').exists()).toBe(false)

    // A record that is not even a chat id must not become a navigation target.
    chat.postprocess = { steps: { memory_pass: { status: 'queued', extra: { chat_id: 7 } } } } as never
    await flushPromises()
    expect(wrapper.find('.archive-memory-pass-btn').exists()).toBe(false)
  })

  it('renders the archived notice and no composer for an archived chat', async () => {
    // #619: the panel already had an archived branch, but nothing could ever
    // reach it — a deep link to an archived chat resolved to no active chat, so
    // ChatLayout mounted no panel at all and this footer was unreachable. Now
    // that the store can select one, what renders here is the whole contract:
    // read-only, with a way forward and no way to type.
    const { wrapper, store } = await mountPanel()
    store.chats[0].archived = true
    store.chats[0].archive_path = 'archive/chat-1.jsonl'
    await flushPromises()

    const notice = wrapper.find('.archived-notice')
    expect(notice.exists()).toBe(true)
    expect(notice.text()).toContain('This chat is archived.')
    expect(notice.find('.continue-chat-btn').text()).toBe('Continue in new chat')
    expect(wrapper.find('textarea.chat-input').exists()).toBe(false)
  })

  it('continues an archived task chat as a new attempt, not a plain chat', async () => {
    // A plain continuation carries no delegation: its report is refused and the
    // card stays stuck on the archived chat's interrupted attempt.
    const { wrapper, store } = await mountPanel()
    const attemptId = 'b'.repeat(32)
    const chat = store.chats[0]
    chat.archived = true
    chat.helper = { kind: 'task_delegation', task_id: 't1', task_revision: 'r'.repeat(64), attempt_id: attemptId }
    const signals = useTaskSignalsStore()
    signals.loadedWorkspace = 'personal'
    signals.tasks = [{
      id: 't1', title: 'Decide on proposals', status: 'in_progress', chat_id: chat.chat_id,
      attempt_id: attemptId, attempt_state: 'interrupted', live_attempt_id: '',
    } as never]
    const post = vi.spyOn(api, 'post').mockResolvedValue({
      workspace: 'personal', chat_id: 'chat-next', attempt: { attempt_id: 'c'.repeat(32), chat_id: 'chat-next' },
    })
    const switchChat = vi.spyOn(store, 'switchChat').mockResolvedValue()
    const continuePlain = vi.spyOn(store, 'continueArchivedChat')
    await flushPromises()

    const button = wrapper.get('.continue-chat-btn')
    expect(button.text()).toBe('Continue the task in a new chat')
    await button.trigger('click')
    await flushPromises()

    expect(post).toHaveBeenCalledWith(`/api/tasks/t1/attempt/${attemptId}/retry`, { workspace: 'personal' })
    expect(switchChat).toHaveBeenCalledWith('chat-next')
    expect(continuePlain).not.toHaveBeenCalled()
  })

  it('deduplicates repeated action/path pairs in the Work inspector', async () => {
    const { wrapper, store } = await mountPanel()
    store.messages['chat-1'] = [
      ...turnWithOutputs(),
      {
        role: 'system' as const,
        tool_name: '_filecard',
        content: 'Workspace/cover-letter.md',
        file_path: 'Workspace/cover-letter.md',
        action: 'edited',
        timestamp: '2026-09-20T09:01:00Z',
      },
    ]
    await flushPromises()

    await wrapper.get('.work-inspector-trigger').trigger('click')
    await flushPromises()
    const files = wrapper.get('#chat-work-rail').get('[aria-labelledby="chat-rail-files"]')
    const rows = files.findAll('.chat-rail-file')
    expect(rows).toHaveLength(2)
    expect(new Set(rows.map(row => row.get('.cd-detail').text().split(' · ')[0])).size).toBe(2)
  })

  it('lists the five newest files first and keeps the rest behind Show all', async () => {
    const { wrapper, store } = await mountPanel()
    const card = (name: string, minute: number) => ({
      role: 'system' as const,
      tool_name: '_filecard',
      content: `Workspace/${name}`,
      file_path: `Workspace/${name}`,
      action: 'created',
      timestamp: `2026-09-20T09:${String(minute).padStart(2, '0')}:00Z`,
    })
    store.messages['chat-1'] = [
      ...turnWithOutputs(),
      ...['a.md', 'b.md', 'c.md', 'd.md', 'e.md', 'f.md', 'g.md'].map((name, i) => card(name, 10 + i)),
    ]
    await flushPromises()

    await wrapper.get('.work-inspector-trigger').trigger('click')
    await flushPromises()
    const files = wrapper.get('#chat-work-rail').get('[aria-labelledby="chat-rail-files"]')
    const names = () => files.findAll('.chat-rail-file').map(row => row.get('.cd-primary').text())
    expect(names()).toHaveLength(5)
    expect(names()[0]).toBe('g.md')
    const more = files.get('.cd-more')
    expect(more.attributes('aria-expanded')).toBe('false')
    expect(more.text()).toMatch(/^Show all \d+$/)
    await more.trigger('click')
    expect(names().length).toBeGreaterThan(5)
    expect(more.text()).toBe('Show fewer')
  })

  it('shows a short file list without "None yet." or Show all', async () => {
    const { wrapper, store } = await mountPanel()
    store.messages['chat-1'] = turnWithOutputs()
    await flushPromises()

    await wrapper.get('.work-inspector-trigger').trigger('click')
    await flushPromises()
    const files = wrapper.get('#chat-work-rail').get('[aria-labelledby="chat-rail-files"]')
    expect(files.findAll('.chat-rail-file').length).toBeGreaterThan(0)
    expect(files.find('.cd-empty').exists()).toBe(false)
    expect(files.find('.cd-more').exists()).toBe(false)
  })

  it('shows "None yet." in an empty Files section', async () => {
    const { wrapper } = await mountPanel()
    await flushPromises()

    await wrapper.get('.work-inspector-trigger').trigger('click')
    await flushPromises()
    const files = wrapper.get('#chat-work-rail').get('[aria-labelledby="chat-rail-files"]')
    expect(files.get('.cd-empty').text()).toBe('None yet.')
    expect(files.find('.cd-count').exists()).toBe(false)
    expect(files.get('.cd-heading').text()).toBe('Files')
  })

  it('leaves Always loaded closed on a plain Chat details open', async () => {
    localStorage.removeItem('ciao.chatDetails.alwaysLoadedOpen')
    const { wrapper } = await mountPanel({ AgentContextSection: false })
    await wrapper.get('.work-inspector-trigger').trigger('click')
    await flushPromises()
    expect(wrapper.find('#chat-work-rail details.agent-context-loaded').exists()).toBe(false)
  })

  it('opens Always loaded from "See what Ciao knows" when the drawer was closed', async () => {
    localStorage.removeItem('ciao.chatDetails.alwaysLoadedOpen')
    const { wrapper } = await mountPanel({ AgentContextSection: false, ContextInstructions: false })
    expect(wrapper.find('#chat-work-rail').exists()).toBe(false)
    const link = wrapper.findAll('button').find(b => b.text() === 'See what Ciao knows')
    expect(link).toBeTruthy()
    await link!.trigger('click')
    await vi.dynamicImportSettled()
    await flushPromises()
    expect(wrapper.get('#chat-work-rail details.agent-context-loaded').attributes('open')).toBeDefined()
  })

  it('opens the memory source from the pass itself, not the browser chat list', async () => {
    // After a reload the archived source is not in the active chat list, so the
    // origin link has to read the path and title the engine sent on this pass.
    const { wrapper, store, pinia } = await mountPanel()
    const viewer = useFileViewerStore(pinia)
    const open = vi.spyOn(viewer, 'open').mockResolvedValue(undefined as never)
    store.chats = [{
      ...makeChat('pass-1'),
      helper: {
        kind: 'memory_pass',
        source_chat_id: 'src-1',
        source_title: 'Stale title',
        source_project: 'General',
        archive_path: '',
        doc_path: '',
        state: 'done',
        archive_policy: 'when_clean',
      } as never,
      memory_source: {
        chat_id: 'src-1',
        title: 'Planning notes',
        created_at: '',
        last_activity_at: '',
        archive_path: 'archive/src-1.md',
      },
    }]
    store.activeChatId = 'pass-1'
    await wrapper.setProps({ chatId: 'pass-1' })
    await flushPromises()

    const link = wrapper.get('.chat-origin-link')
    expect(link.text()).toBe('Planning notes')
    await link.trigger('click')
    expect(open).toHaveBeenCalledWith('archive/src-1.md')
  })

  it('opens the memory source from its Origin row in Chat details', async () => {
    const { wrapper, store, pinia } = await mountPanel()
    const viewer = useFileViewerStore(pinia)
    const open = vi.spyOn(viewer, 'open').mockResolvedValue(undefined as never)
    store.chats = [{
      ...makeChat('pass-1'),
      helper: {
        kind: 'memory_pass',
        source_chat_id: 'src-1',
        source_title: 'Stale title',
        source_project: 'General',
        archive_path: '',
        doc_path: '',
        state: 'done',
        archive_policy: 'when_clean',
      } as never,
      memory_source: {
        chat_id: 'src-1',
        title: 'Planning notes',
        created_at: '',
        last_activity_at: '',
        archive_path: 'archive/src-1.md',
      },
    }]
    store.activeChatId = 'pass-1'
    await wrapper.setProps({ chatId: 'pass-1' })
    await flushPromises()
    await wrapper.get('.work-inspector-trigger').trigger('click')
    await flushPromises()

    const row = wrapper.get('#chat-work-rail .chat-rail-memory')
    expect(row.get('.cd-primary').text()).toBe('Planning notes')
    expect(row.get('.cd-detail').text()).toBe('Memory insight')
    expect(wrapper.get('#chat-work-rail .chat-rail-origin .cd-heading').text()).toBe('Origin')
    await row.trigger('click')
    expect(open).toHaveBeenCalledWith('archive/src-1.md')
  })

  it('opens the file viewer from a row link, as the old pill did', async () => {
    const { wrapper, store, pinia } = await mountPanel()
    const viewer = useFileViewerStore(pinia)
    const open = vi.spyOn(viewer, 'open').mockResolvedValue(undefined as never)
    store.messages['chat-1'] = turnWithOutputs()
    await flushPromises()

    await wrapper.find('.answer-outputs .outputs-summary').trigger('click')
    const link = wrapper.find('.outputs-link')
    // Native button: keyboard activation and focus come for free.
    expect(link.element.tagName).toBe('BUTTON')
    await link.trigger('click')
    await flushPromises()
    expect(open).toHaveBeenCalledWith('Workspace/cover-letter.md', null, 'chat-1')
  })
})
