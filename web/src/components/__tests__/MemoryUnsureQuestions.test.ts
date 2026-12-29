// @vitest-environment jsdom

import { createPinia } from 'pinia'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, expect, it, vi } from 'vitest'
import { createMemoryHistory, createRouter } from 'vue-router'
import MemoryUnsurePanel from '../MemoryUnsurePanel.vue'
import { api } from '../../lib/api'
import { useFileViewerStore } from '../../stores/fileViewer'
import { useProjectStore } from '../../stores/projects'

vi.mock('../../lib/api', () => ({ api: { get: vi.fn(), post: vi.fn() } }))

const question = {
  id: 'q1', item_id: 'row-1', revision: 1, status: 'open',
  question: 'Is this still the current process?', choices: [],
  sources: [{ path: 'Projects/Brief.md', label: 'Project brief' }],
}

const list = {
  workspace: 'work', path: 'memory-vault/work/Workspace/Unsure.md', found: true,
  items: [{
    id: 'row-1', title: 'A finding about the process', text: 'A finding about the process',
    raw: '- [ ] A finding about the process', checked: false, malformed: false,
    kind: '', qualifier: '', reason: '', source: '', date: '', proposal: '', destination: '', destination_ok: false,
  }],
  counts: { waiting: 1, ticked: 0 },
}

const mounted: { unmount: () => void }[] = []
afterEach(() => {
  for (const wrapper of mounted.splice(0)) {
    try { wrapper.unmount() } catch { /* already unmounted */ }
  }
  document.body.innerHTML = ''
  vi.restoreAllMocks()
})

async function mountPanel(questions: unknown[], items = list.items, props: Record<string, unknown> = {}) {
  const pinia = createPinia()
  const store = useProjectStore(pinia)
  store.activeWorkspace = 'work'
  vi.mocked(api.get).mockReset()
  vi.mocked(api.get).mockImplementation(async url => {
    if (url.startsWith('/api/memory/unsure')) return { ...list, items, counts: { waiting: items.filter(i => !i.checked).length, ticked: items.filter(i => i.checked).length } }
    if (url.startsWith('/api/memory/managed-queue')) return { workspace: 'work', questions }
    return {}
  })
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/', component: { template: '<div />' } }] })
  const wrapper = mount(MemoryUnsurePanel, { attachTo: document.body, props, global: { plugins: [pinia, router] } })
  mounted.push(wrapper)
  await flushPromises()
  return { wrapper, open: vi.spyOn(useFileViewerStore(pinia), 'open').mockResolvedValue(true) }
}

it('answers the selected Unsure question row in place and previews sources without changing the row', async () => {
  vi.mocked(api.post).mockReset()
  vi.mocked(api.post).mockResolvedValue({
    ...question, revision: 2, status: 'answered', answer: { choice: '', comment: 'Use the project brief.' },
  })
  const { wrapper, open } = await mountPanel([question])
  expect(wrapper.get('#mu-detail-title').text()).toBe(question.question)
  expect(wrapper.find('button[aria-keyshortcuts="A"]').exists()).toBe(false)
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }))
  expect(api.post).not.toHaveBeenCalled()
  expect(wrapper.get('.rq-kind').text()).toBe('Question')
  expect(wrapper.emitted('summary')?.at(-1)).toEqual([{ count: 1, ready: true, partial: false }])

  await wrapper.get('button[title="Projects/Brief.md"]').trigger('click')
  expect(open).toHaveBeenCalledWith('memory-vault/work/Projects/Brief.md')
  expect(wrapper.get('#mu-detail-title').text()).toBe(question.question)
  await wrapper.get('textarea').setValue('Use the project brief.')
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  expect(wrapper.get('#mu-detail-title').text()).toBe(question.question)
  expect(wrapper.get('strong[role="status"]').text()).toBe('Answer sent')
  expect(api.post).toHaveBeenCalledExactlyOnceWith('/api/memory/managed-queue?workspace=work', {
    action: 'answer_question', question_id: 'q1', revision: 1, choice: '', comment: 'Use the project brief.',
  })
})

it('shows standalone questions as rows, counts only open ones, and answers them in place', async () => {
  vi.mocked(api.post).mockReset()
  vi.mocked(api.post).mockResolvedValue({
    ...question, id: 'q-standalone', item_id: null, revision: 2, status: 'answered',
    answer: { choice: '', comment: 'Keep the brief.' },
  })
  const standalone = { ...question, id: 'q-standalone', item_id: null }
  const answered = {
    ...question, id: 'q-done', item_id: null, status: 'answered',
    question: 'An answered question?', answer: { choice: '', comment: 'Done already.' },
  }
  const { wrapper } = await mountPanel([standalone, answered], [])
  expect(wrapper.findAll('[data-unsure-row]')).toHaveLength(2)
  expect(wrapper.findAll('.rq-kind').map(k => k.text())).toEqual(['Question', 'Question'])
  expect(wrapper.get('article .mq-detail #mu-detail-title').text()).toBe(standalone.question)
  // One open standalone question; the answered one is shown for its receipt but not counted as waiting.
  expect(wrapper.emitted('summary')?.at(-1)).toEqual([{ count: 1, ready: true, partial: false }])
  await wrapper.get('textarea').setValue('Keep the brief.')
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  expect(api.post).toHaveBeenCalledWith('/api/memory/managed-queue?workspace=work', {
    action: 'answer_question', question_id: 'q-standalone', revision: 1, choice: '', comment: 'Keep the brief.',
  })
  expect(wrapper.emitted('changed')).toBeUndefined()
  expect(wrapper.emitted('summary')?.at(-1)).toEqual([{ count: 0, ready: true, partial: false }])
  expect(wrapper.get('.rq-row-sub').text()).toContain('Answered')
})

it('opens the exact standalone question named by the link even while inactive, then shows it when activated', async () => {
  const standalone = { ...question, id: 'q-standalone', item_id: null }
  const { wrapper } = await mountPanel([standalone], [], { active: false, questionId: 'q-standalone' })
  expect(wrapper.get('[data-unsure-row]').attributes('aria-expanded')).toBe('false')
  expect(wrapper.emitted('activate')).toHaveLength(1)
  await wrapper.setProps({ active: true })
  await flushPromises()
  expect(wrapper.get('[data-unsure-row]').attributes('aria-expanded')).toBe('true')
  expect(wrapper.get('#mu-detail-title').text()).toBe(standalone.question)
})

it('reports partial when more questions remain and when the question read fails', async () => {
  const pinia = createPinia()
  useProjectStore(pinia).activeWorkspace = 'work'
  vi.mocked(api.get).mockReset()
  vi.mocked(api.get).mockImplementation(async url => {
    if (url.startsWith('/api/memory/unsure')) return list
    if (url.startsWith('/api/memory/managed-queue')) return { workspace: 'work', questions: [question], next_questions_after: 'more' }
    return {}
  })
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/', component: { template: '<div />' } }] })
  const wrapper = mount(MemoryUnsurePanel, { attachTo: document.body, global: { plugins: [pinia, router] } })
  mounted.push(wrapper)
  await flushPromises()
  expect(wrapper.emitted('summary')?.at(-1)).toEqual([{ count: 1, ready: true, partial: true }])
})

it('preserves an unsent choice and comment across collapse and reopen, scoped by workspace, id and revision', async () => {
  vi.mocked(api.post).mockReset()
  const questions = [{
    ...question, id: 'q-draft', item_id: null, revision: 1,
    choices: [{ id: 'keep', label: 'Keep it' }, { id: 'drop', label: 'Drop it' }],
  }]
  const { wrapper } = await mountPanel(questions, [])
  await wrapper.get('input[value="keep"]').setValue(true)
  await wrapper.get('textarea').setValue('Unsent context')
  const row = () => wrapper.get('[data-unsure-row]')
  await row().trigger('click')
  expect(wrapper.find('.mq-detail').exists()).toBe(false)
  await row().trigger('click')
  expect((wrapper.get('input[value="keep"]').element as HTMLInputElement).checked).toBe(true)
  expect((wrapper.get('textarea').element as HTMLTextAreaElement).value).toBe('Unsent context')
  expect(api.post).not.toHaveBeenCalled()

  // A new revision starts clean rather than showing the old draft.
  questions[0] = { ...questions[0], revision: 2 }
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
  document.dispatchEvent(new Event('visibilitychange'))
  await flushPromises()
  expect((wrapper.get('textarea').element as HTMLTextAreaElement).value).toBe('')
  expect((wrapper.get('input[value="keep"]').element as HTMLInputElement).checked).toBe(false)
})

it('scopes an unsent question draft to its workspace', async () => {
  const q = { ...question, id: 'q-workspace', item_id: null, revision: 1 }
  const pinia = createPinia()
  const store = useProjectStore(pinia)
  store.workspaces = [
    { name: 'work', vault_root: 'memory-vault/work', default_provider: 'claude' },
    { name: 'other', vault_root: 'memory-vault/other', default_provider: 'claude' },
  ]
  store.activeWorkspace = 'work'
  vi.mocked(api.get).mockReset()
  vi.mocked(api.get).mockImplementation(async url => {
    const workspace = new URL(url, 'https://ciaobot.local').searchParams.get('workspace') || 'work'
    if (url.startsWith('/api/memory/unsure')) {
      return { ...list, workspace, path: `memory-vault/${workspace}/Workspace/Unsure.md`, items: [], counts: { waiting: 0, ticked: 0 } }
    }
    if (url.startsWith('/api/memory/managed-queue')) return { workspace, questions: [q] }
    return {}
  })
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/', component: { template: '<div />' } }] })
  const wrapper = mount(MemoryUnsurePanel, { attachTo: document.body, global: { plugins: [pinia, router] } })
  mounted.push(wrapper)
  await flushPromises()
  await wrapper.get('textarea').setValue('Only in work')
  store.activeWorkspace = 'other'
  await flushPromises()
  expect((wrapper.get('textarea').element as HTMLTextAreaElement).value).toBe('')
})

it('keeps a pending answer locked if the question is closed and reopened', async () => {
  let finish!: (value: unknown) => void
  vi.mocked(api.post).mockReset().mockReturnValue(new Promise(resolve => { finish = resolve }))
  const q = { ...question, id: 'q-pending', item_id: null }
  const { wrapper } = await mountPanel([q], [])
  await wrapper.get('textarea').setValue('Use the brief')
  await wrapper.get('form').trigger('submit')
  const row = wrapper.get('[data-unsure-row]')
  await row.trigger('click')
  await row.trigger('click')
  expect(wrapper.get('button[type=submit]').attributes('disabled')).toBeDefined()
  await wrapper.get('form').trigger('submit')
  expect(api.post).toHaveBeenCalledTimes(1)
  finish({ ...q, revision: 2, status: 'answered', answer: { choice: '', comment: 'Use the brief' } })
  await flushPromises()
  expect(wrapper.get('strong[role="status"]').text()).toBe('Answer sent')
})

it('keeps the receipt after sending and reopening without offering another submit', async () => {
  vi.mocked(api.post).mockReset()
  const q = {
    ...question, id: 'q-receipt', item_id: null, revision: 1,
    choices: [{ id: 'keep', label: 'Keep it' }],
  }
  vi.mocked(api.post).mockResolvedValue({
    ...q, revision: 2, status: 'answered', answer: { choice: 'keep', comment: 'Use it.' },
  })
  const { wrapper } = await mountPanel([q], [])
  await wrapper.get('input[value="keep"]').setValue(true)
  await wrapper.get('textarea').setValue('Use it.')
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  expect(api.post).toHaveBeenCalledTimes(1)
  expect(wrapper.get('strong[role="status"]').text()).toBe('Answer sent')
  const row = wrapper.get('[data-unsure-row]')
  await row.trigger('click')
  expect(wrapper.find('.mq-detail').exists()).toBe(false)
  await row.trigger('click')
  expect(wrapper.find('form').exists()).toBe(false)
  expect(wrapper.find('button[type="submit"]').exists()).toBe(false)
  expect(wrapper.get('strong[role="status"]').text()).toBe('Answer sent')
  expect(api.post).toHaveBeenCalledTimes(1)
})

it('does not let an answered standalone question displace the first open question or finding', async () => {
  const answered = {
    ...question, id: 'q-old', item_id: null, status: 'answered', question: 'An earlier answered question?',
    answer: { choice: '', comment: 'Already done.' },
  }
  const open = { ...question, id: 'q-new', item_id: null, question: 'The open question?' }
  const first = await mountPanel([answered, open], [])
  expect(first.wrapper.findAll('.rq-row-title').map(t => t.text())).toEqual(['The open question?', 'An earlier answered question?'])
  expect(first.wrapper.get('[data-unsure-row]').attributes('aria-expanded')).toBe('true')
  expect(first.wrapper.get('article .mq-detail #mu-detail-title').text()).toBe('The open question?')
  expect(first.wrapper.emitted('summary')?.at(-1)).toEqual([{ count: 1, ready: true, partial: false }])
  first.wrapper.unmount()

  const second = await mountPanel([answered], [{
    ...list.items[0], id: 'finding-row', title: 'The waiting finding', text: 'The waiting finding',
    raw: '- [ ] The waiting finding',
  }])
  expect(second.wrapper.findAll('.rq-row-title').map(t => t.text())).toEqual(['The waiting finding', 'An earlier answered question?'])
  expect(second.wrapper.get('[data-unsure-row]').attributes('aria-expanded')).toBe('true')
  expect(second.wrapper.get('article .mq-detail #mu-detail-title').text()).toBe('The waiting finding')
  expect(second.wrapper.emitted('summary')?.at(-1)).toEqual([{ count: 1, ready: true, partial: false }])
})
