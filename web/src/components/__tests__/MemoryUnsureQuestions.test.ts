// @vitest-environment jsdom

import { createPinia } from 'pinia'
import { flushPromises, mount } from '@vue/test-utils'
import { expect, it, vi } from 'vitest'
import { createMemoryHistory, createRouter } from 'vue-router'
import MemoryUnsurePanel from '../MemoryUnsurePanel.vue'
import { api } from '../../lib/api'
import { useFileViewerStore } from '../../stores/fileViewer'
import { useProjectStore } from '../../stores/projects'

vi.mock('../../lib/api', () => ({ api: { get: vi.fn(), post: vi.fn() } }))

it('answers the selected Unsure row in place and previews sources without changing the row', async () => {
  const pinia = createPinia()
  const store = useProjectStore(pinia)
  const open = vi.spyOn(useFileViewerStore(pinia), 'open').mockResolvedValue(true)
  store.activeWorkspace = 'work'
  const question = {
    id: 'q1', item_id: 'row-1', revision: 1, status: 'open',
    question: 'Is this still the current process?', choices: [],
    sources: [{ path: 'Projects/Brief.md', label: 'Project brief' }],
  }
  vi.mocked(api.get).mockImplementation(async url => {
    if (url.startsWith('/api/memory/unsure')) return {
      workspace: 'work', path: 'memory-vault/work/Workspace/Unsure.md', found: true,
      items: [{
        id: 'row-1', title: 'A finding about the process', text: 'A finding about the process',
        raw: '- [ ] A finding about the process', checked: false, malformed: false,
        kind: '', qualifier: '', reason: '', source: '', date: '', proposal: '', destination: '', destination_ok: false,
      }],
      counts: { waiting: 1, ticked: 0 },
    }
    if (url.startsWith('/api/memory/managed-queue')) return { workspace: 'work', questions: [question] }
    return {}
  })
  vi.mocked(api.post).mockResolvedValue({
    ...question, revision: 2, status: 'answered', answer: { choice: '', comment: 'Use the project brief.' },
  })
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/', component: { template: '<div />' } }] })
  const wrapper = mount(MemoryUnsurePanel, { attachTo: document.body, global: { plugins: [pinia, router] } })
  try {
    await flushPromises()
    expect(wrapper.get('#mu-detail-title').text()).toBe(question.question)
    expect(wrapper.find('button[aria-keyshortcuts="A"]').exists()).toBe(false)
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }))
    expect(api.post).not.toHaveBeenCalled()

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
  } finally {
    wrapper.unmount()
  }
})
