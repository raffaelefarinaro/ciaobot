// @vitest-environment jsdom

import { createPinia, setActivePinia } from 'pinia'
import { describe, expect, it, vi } from 'vitest'
import { nextTick, ref } from 'vue'
import { api } from '../lib/api'
import { useTaskSignalsStore } from '../stores/taskSignals'
import { useMentionTasks } from './useMentionTasks'
import {
  buildMentionItems,
  filterMentionItems,
  findMentionTrigger,
  useMentionPicker,
} from './useMentionPicker'

vi.mock('../lib/api', () => ({ api: { get: vi.fn() } }))

function makeTextarea(value: string, cursor = value.length): HTMLTextAreaElement {
  const textarea = document.createElement('textarea')
  textarea.value = value
  textarea.selectionStart = cursor
  textarea.selectionEnd = cursor
  return textarea
}

describe('useMentionPicker', () => {
  it('finds a token at the caret without treating email addresses as mentions', () => {
    const pathDraft = 'read @memory-vault/personal/README.md'
    expect(findMentionTrigger(pathDraft, pathDraft.length)).toEqual({
      start: 5,
      end: pathDraft.length,
      query: 'memory-vault/personal/README.md',
    })
    const emailDraft = 'mail me@example.com'
    expect(findMentionTrigger(emailDraft, emailDraft.length)).toBeNull()
    expect(findMentionTrigger('before@agent', 12)).toBeNull()
  })

  it('filters agents and vault files together and deduplicates sources', () => {
    const items = buildMentionItems(
      [
        { path: 'README.md', vault_path: 'memory-vault/personal/README.md' },
        { path: 'README.md', vault_path: 'memory-vault/personal/README.md' },
      ],
      [
        { name: 'researcher', description: 'Find evidence' },
        { name: 'Researcher', description: 'Duplicate name' },
      ],
    )

    expect(filterMentionItems(items, 'read')).toEqual([
      expect.objectContaining({ kind: 'file', insertText: 'memory-vault/personal/README.md' }),
    ])
    expect(filterMentionItems(items, 'RESEARCH')).toEqual([
      expect.objectContaining({ kind: 'agent', insertText: 'researcher' }),
    ])
    expect(items).toHaveLength(2)
  })

  it('includes active chats and projects with stable reference tokens', () => {
    const items = buildMentionItems(
      [],
      [],
      [
        { chat_id: 'chat-1', title: 'Planning', project_id: 'project-1', project_name: 'Ciaobot', workspace: 'personal' },
        { chat_id: 'chat-archived', title: 'Old chat', project_id: 'project-1', archived: true },
      ],
      [
        { project_id: 'project-1', name: 'Ciaobot', workspace: 'personal' },
        { project_id: 'project-completed', name: 'Done', completed: true },
      ],
    )

    expect(items).toEqual([
      expect.objectContaining({ kind: 'chat', label: 'Planning', insertText: 'chat/chat-1' }),
      expect.objectContaining({ kind: 'project', label: 'Ciaobot', insertText: 'project/project-1' }),
    ])
    expect(filterMentionItems(items, 'ciaobot').map(item => item.kind)).toEqual(['chat', 'project'])
  })

  it('finds a task by title, lane or token and inserts only its stable id', async () => {
    const id = 'a'.repeat(32)
    const task = { id, title: 'Check mobile layout', lane: 'In review' }
    const draft = ref('Track @mobile please')
    const input = ref(makeTextarea(draft.value, 'Track @mobile'.length))
    const picker = useMentionPicker({
      draft, input, files: [], agents: [],
      tasks: [task, task, { ...task, id: '' }, { ...task, id: 'b'.repeat(32), title: ' ' }],
    })
    picker.refresh()
    const items = picker.filteredItems.value
    expect(items).toEqual([{
      kind: 'task', label: task.title, insertText: `task/${id}`, description: 'Task · In review',
    }])
    expect(filterMentionItems(items, 'REVIEW')).toEqual(items)
    expect(filterMentionItems(items, 'task/aaa')).toEqual(items)
    expect(picker.handleKeydown(new KeyboardEvent('keydown', { key: 'Enter' }))).toBe(true)
    await nextTick()
    expect(draft.value).toBe(`Track @task/${id} please`)
    expect(input.value.selectionStart).toBe(`Track @task/${id}`.length)
    expect(picker.showPicker.value).toBe(false)
  })

  it('offers only fresh readable tasks shared by the chat and active workspace', async () => {
    setActivePinia(createPinia())
    const signals = useTaskSignalsStore()
    const chat = ref<string>()
    const active = ref('personal')
    const tasks = useMentionTasks(() => chat.value, () => active.value)
    const draft = ref('@task/')
    const picker = useMentionPicker({ draft, input: ref(makeTextarea(draft.value)), files: [], agents: [], tasks })
    picker.refresh()
    const id = 'b'.repeat(32)
    const get = vi.mocked(api.get)
    get.mockResolvedValueOnce({ tasks: [
      { id, title: 'Personal', status: 'backlog' },
      { id: 'broken/path', title: 'Invalid reference' },
      { id: 'c'.repeat(32), code: 'invalid', title: 'Unreadable' },
    ] })
    await signals.reload('personal')
    expect(picker.showPicker.value).toBe(false)
    chat.value = 'personal'
    expect(tasks.value).toEqual([{ id, title: 'Personal', lane: 'To do' }])
    expect(picker.showPicker.value).toBe(true)
    active.value = 'work'
    expect(picker.showPicker.value).toBe(false)
    chat.value = 'work'
    expect(tasks.value).toEqual([])
    get.mockResolvedValueOnce({ tasks: [{ id, title: 'Work', status: 'done' }] })
    await signals.reload('work')
    expect(tasks.value).toEqual([{ id, title: 'Work', lane: 'Done' }])
    get.mockRejectedValueOnce(new Error('Access denied'))
    await signals.reload('work')
    expect(signals.tasks).toHaveLength(1)
    expect(picker.showPicker.value).toBe(false)
  })

  it('inserts plain mention text and restores the caret after the token', async () => {
    const draft = ref('Review @read')
    const input = ref<HTMLTextAreaElement | undefined>(makeTextarea(draft.value))
    const picker = useMentionPicker({
      draft,
      input,
      files: [{ path: 'README.md', vault_path: 'memory-vault/personal/README.md' }],
      agents: [{ name: 'researcher', description: 'Find evidence' }],
    })

    picker.refresh()
    expect(picker.filteredItems.value[0]?.insertText).toBe('memory-vault/personal/README.md')
    picker.select(picker.filteredItems.value[0])
    await nextTick()

    expect(draft.value).toBe('Review @memory-vault/personal/README.md ')
    expect(input.value?.selectionStart).toBe(draft.value.length)
    expect(input.value?.selectionEnd).toBe(draft.value.length)
    expect(picker.showPicker.value).toBe(false)
  })

  it('keeps the menu session local to the active token and handles Escape', () => {
    const draft = ref('@res')
    const input = ref<HTMLTextAreaElement | undefined>(makeTextarea(draft.value))
    const picker = useMentionPicker({ draft, input, files: [], agents: [{ name: 'researcher' }] })
    picker.refresh()
    expect(picker.showPicker.value).toBe(true)

    const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })
    picker.handleKeydown(event)
    expect(picker.showPicker.value).toBe(false)
    expect(draft.value).toBe('@res')
  })
})
