// @vitest-environment jsdom

import { flushPromises } from '@vue/test-utils'
import { effectScope, ref } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { useProjectStore } from '../../stores/projects'
import { describe, expect, it, vi } from 'vitest'
import { api } from '../../lib/api'
import { useMemoryQueueQuestions, type QueueQuestion } from '../useMemoryQueueQuestions'

vi.mock('../../lib/api', () => ({ api: { get: vi.fn(), post: vi.fn() } }))

const question: QueueQuestion = {
  id: 'queue-q', revision: 1, item_id: 'unsure-row', status: 'open', question: 'Keep this as history?',
  choices: [{ id: 'keep', label: 'Keep it' }], sources: [],
}

describe('useMemoryQueueQuestions', () => {
  it.each(['work', 'other'])('refreshes after an unmounted answer only if still in its workspace (%s)', async active => {
    setActivePinia(createPinia())
    const projects = useProjectStore()
    projects.activeWorkspace = 'work'
    const scope = effectScope()
    let finish!: () => void
    vi.mocked(api.get).mockClear().mockResolvedValueOnce({ workspace: 'work', questions: [question] })
      .mockResolvedValue({ workspace: 'work', actionable_proposals: 0, questions: [] })
    vi.mocked(api.post).mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve }))
    try {
      const queue = scope.run(() => useMemoryQueueQuestions(() => projects.activeWorkspace))!
      await flushPromises()
      const saving = queue.answer(question, { choiceId: 'keep', comment: '' })
      scope.stop()
      projects.activeWorkspace = active
      finish()
      await saving
      expect(api.get).toHaveBeenCalledTimes(active === 'work' ? 2 : 1)
      if (active === 'work') expect(api.get).toHaveBeenLastCalledWith('/api/memory/managed-queue?workspace=work&summary=1')
      expect(queue.questions.value).toEqual([])
    } finally {
      scope.stop()
      setActivePinia(undefined)
    }
  })

  it('submits context with the shown question revision and retains the answer on that item', async () => {
    const scope = effectScope()
    const answered: QueueQuestion = { ...question, status: 'answered', revision: 2, answer: { choice: 'keep', comment: 'For history' } }
    vi.mocked(api.get).mockResolvedValue({ workspace: 'work', questions: [question] })
    vi.mocked(api.post).mockResolvedValue(answered)
    const queue = scope.run(() => useMemoryQueueQuestions(() => 'work'))!
    try {
      await flushPromises()
      await queue.answer(question, { choiceId: 'keep', comment: 'For history' })
      expect(api.post).toHaveBeenLastCalledWith('/api/memory/managed-queue?workspace=work', {
        action: 'answer_question', question_id: 'queue-q', revision: 1, choice: 'keep', comment: 'For history',
      })
      expect(queue.questions.value).toEqual([answered])
    } finally {
      scope.stop()
    }
  })

  it('does not populate the active workspace with an old workspace response', async () => {
    const workspace = ref('work')
    let resolveOld: (page: unknown) => void = () => {}
    vi.mocked(api.get).mockReturnValueOnce(new Promise(resolve => { resolveOld = resolve }))
      .mockResolvedValueOnce({ workspace: 'personal', questions: [] })
    const scope = effectScope()
    const queue = scope.run(() => useMemoryQueueQuestions(() => workspace.value))!
    try {
      workspace.value = 'personal'
      await flushPromises()
      resolveOld({ workspace: 'work', questions: [question] })
      await flushPromises()
      expect(queue.questions.value).toEqual([])
    } finally {
      scope.stop()
    }
  })

  it('loads an exact question link even if it is outside the first page', async () => {
    const linked = { ...question, id: `q-${'e'.repeat(32)}` }
    vi.mocked(api.get).mockResolvedValueOnce({ workspace: 'work', questions: [], next_questions_after: 'next' })
      .mockResolvedValueOnce({ workspace: 'work', questions: [linked] })
    const scope = effectScope()
    const queue = scope.run(() => useMemoryQueueQuestions(() => 'work', () => linked.id))!
    try {
      await flushPromises()
      expect(queue.questions.value).toEqual([linked])
      expect(queue.nextAfter.value).toBe('next')
      expect(api.get).toHaveBeenLastCalledWith(`/api/memory/managed-queue?workspace=work&question_id=${linked.id}`)
    } finally {
      scope.stop()
    }
  })

  it('checks the selected finding independently of the question page', async () => {
    vi.mocked(api.get).mockResolvedValueOnce({ workspace: 'work', questions: [], next_questions_after: 'next' })
      .mockResolvedValueOnce({ workspace: 'work', questions: [question] })
    const scope = effectScope()
    const queue = scope.run(() => useMemoryQueueQuestions(() => 'work'))!
    try {
      await flushPromises()
      await queue.checkItem('unsure-row')
      expect(queue.questions.value).toEqual([question])
      expect(api.get).toHaveBeenLastCalledWith('/api/memory/managed-queue?workspace=work&question_item_id=unsure-row')
    } finally {
      scope.stop()
    }
  })
})
