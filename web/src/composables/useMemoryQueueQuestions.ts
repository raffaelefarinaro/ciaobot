import { t } from '../i18n'
import { onScopeDispose, ref, watch } from 'vue'
import { getActivePinia } from 'pinia'
import { api } from '../lib/api'
import { useHomeQueueStore } from '../stores/homeQueue'

export interface QueueQuestion {
  id: string
  revision: number
  item_id?: string | null
  binding_current?: boolean
  status: 'open' | 'answered'
  question: string
  choices: { id: string; label: string }[]
  sources: { path: string; label: string }[]
  answer?: { choice: string; comment: string } | null
}

type QueueQuestionPage = { workspace: string; questions?: QueueQuestion[]; next_questions_after?: string | null }

export function useMemoryQueueQuestions(workspace: () => string, requested: () => string | undefined = () => undefined) {
  const home = getActivePinia() ? useHomeQueueStore() : undefined
  const questions = ref<QueueQuestion[]>([])
  const error = ref('')
  const linkError = ref('')
  const nextAfter = ref<string | null>(null)
  const loading = ref(false)
  const loaded = ref(false)
  let scope = 0
  let read = 0

  function url(name: string) {
    return `/api/memory/managed-queue?${new URLSearchParams({ workspace: name })}`
  }

  async function refresh(after?: string) {
    const name = workspace()
    if (!name) return
    const request = ++read
    const id = requested()
    loading.value = true
    try {
      const cursor = after ? `&questions_after=${encodeURIComponent(after)}` : ''
      const page = await (home && !after
        // The same read as the Queue's proposals, so the two share one request.
        ? home.firstPage<QueueQuestionPage>(`${url(name)}&actionable=1`)
        : api.get<QueueQuestionPage>(url(name) + cursor))
      if (request !== read) return
      if (page.workspace !== name) throw new Error(t('Could not confirm these questions belong to the current workspace.'))
      const rows = new Map((after ? questions.value : []).map(row => [row.id, row]))
      for (const row of page.questions ?? []) rows.set(row.id, row)
      nextAfter.value = page.next_questions_after ?? null
      linkError.value = ''
      if (id && /^q-[0-9a-f]{32}$/.test(id) && !rows.has(id)) {
        try {
          const exact = await api.get<QueueQuestionPage>(`${url(name)}&question_id=${encodeURIComponent(id)}`)
          if (request !== read) return
          const row = exact.workspace === name && exact.questions?.find(candidate => candidate.id === id)
          if (row) rows.set(row.id, row)
          else linkError.value = t('This question is no longer available in this workspace.')
        } catch {
          if (request !== read) return
          linkError.value = t('Could not open this question in the current workspace.')
        }
      }
      questions.value = [...rows.values()]
      error.value = ''
      loaded.value = true
    } catch (cause) {
      if (request === read) {
        error.value = cause instanceof Error ? cause.message : t('Could not read Queue questions.')
      }
    } finally {
      if (request === read) loading.value = false
    }
  }

  async function checkItem(itemId: string) {
    const name = workspace()
    const current = scope
    if (!name) throw new Error(t('No active workspace.'))
    const page = await api.get<QueueQuestionPage>(`${url(name)}&question_item_id=${encodeURIComponent(itemId)}`)
    if (current !== scope) return
    if (page.workspace !== name || !Array.isArray(page.questions)) {
      throw new Error(t('Could not verify this finding’s question.'))
    }
    const candidate = page.questions.find(row => row.item_id === itemId)
    if (candidate) {
      const known = questions.value.find(row => row.id === candidate.id)
      if (!known || known.revision <= candidate.revision) {
        questions.value = [...questions.value.filter(row => row.id !== candidate.id), candidate]
      }
    }
  }

  async function answer(question: QueueQuestion, response: { choiceId: string; comment: string }) {
    const name = workspace()
    const current = scope
    if (!name || !questions.value.some(row => row.id === question.id && row.revision === question.revision)) {
      throw new Error(t('This question changed. Refresh the Queue and try again.'))
    }
    const saved = await api.post<QueueQuestion>(url(name), {
      action: 'answer_question', question_id: question.id, revision: question.revision,
      choice: response.choiceId, comment: response.comment,
    })
    if (workspace() === name) void home?.refresh(name, { force: true })
    if (current !== scope) return
    if (saved.id !== question.id || saved.status !== 'answered' || !saved.answer) {
      throw new Error(t('Ciaobot could not verify the saved answer. Refresh the Queue before trying again.'))
    }
    read += 1
    loading.value = false
    questions.value = questions.value.map(row => row.id === saved.id ? saved : row)
  }

  function reset() {
    scope += 1
    read += 1
    questions.value = []
    error.value = ''
    linkError.value = ''
    nextAfter.value = null
    loading.value = false
    loaded.value = false
  }

  watch(workspace, () => {
    reset()
    void refresh()
  }, { immediate: true, flush: 'sync' })
  watch(requested, () => { void refresh() })
  onScopeDispose(reset)

  return { questions, error, linkError, nextAfter, loading, loaded, refresh, checkItem, answer }
}
