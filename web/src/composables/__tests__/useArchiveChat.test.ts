// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises } from '@vue/test-utils'
import { api } from '../../lib/api'
import { createPinia, setActivePinia } from 'pinia'
import { useArchiveChat } from '../useArchiveChat'
import { useProjectStore } from '../../stores/projects'
import { useTaskSignalsStore } from '../../stores/taskSignals'
import type { ChatInfo, Task } from '../../lib/types'

const askConfirm = vi.hoisted(() => vi.fn())
const askArchiveTask = vi.hoisted(() => vi.fn())
vi.mock('../../lib/confirm', () => ({ askConfirm }))
vi.mock('../../lib/archiveTaskChoice', () => ({ askArchiveTask }))

function task(overrides: Partial<Task> = {}): Task {
  return {
    id: 'ship',
    title: 'Ship the board',
    status: 'in_progress',
    project_id: '',
    due: '',
    assignee: 'agent',
    chat_id: 'chat-1',
    attempt_id: 'att-1',
    linked_chats: [],
    created_at: '',
    updated_at: '',
    revision: 'a'.repeat(64),
    relative_path: 'Tasks/ship.md',
    attempt_state: 'running',
    attempt_outcome: '',
    attempt_summary: '',
    attempt_detail: '',
    live_attempt_id: 'att-1',
    completed_at: null,
    has_resolution: false,
    ...overrides,
  }
}

const HOLDER = {
  chat_id: 'chat-1',
  helper: { kind: 'task_delegation', task_id: 'ship', task_revision: '', attempt_id: 'att-1' },
} as unknown as ChatInfo

describe('useArchiveChat', () => {
  let archiveChat: ReturnType<typeof vi.fn>
  const other = { chat_id: 'other', title: 'Other', archived: false, last_activity_at: '2025-01-01' } as ChatInfo

  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  beforeEach(() => {
    setActivePinia(createPinia())
    askConfirm.mockReset()
    askArchiveTask.mockReset()
    archiveChat = vi.fn().mockResolvedValue(undefined)
    useProjectStore().archiveChat = archiveChat as never
    useProjectStore().chats = [{ ...HOLDER, archived: false }, { ...other }]
    const signals = useTaskSignalsStore()
    signals.tasks = [task()]
    signals.loadedWorkspace = 'personal'
  })

  it('hides the row across refreshes and Undo cancels the POST', async () => {
    const store = useProjectStore()
    const post = vi.spyOn(api, 'post').mockResolvedValue({})
    await expect(useArchiveChat().archiveChatWithTaskCheck(other)).resolves.toBe(true)
    expect(askConfirm).not.toHaveBeenCalled()
    expect(askArchiveTask).not.toHaveBeenCalled()
    expect(store.chatById('other')?.archived).toBe(true)
    store.reconcileChatList([{ ...other }])
    expect(store.chatById('other')?.archived).toBe(true)
    expect(await useArchiveChat().archiveChatWithTaskCheck(other)).toBe(false)
    const toast = store.toasts[0]
    toast.onAction!()
    store.dismissToast(toast.id)
    expect(store.chatById('other')?.archived).toBe(false)
    expect(store.isArchiving('other')).toBe(false)
    expect(post).not.toHaveBeenCalled()
  })

  it('commits once after eight seconds and restores on failure with one error', async () => {
    vi.useFakeTimers()
    const store = useProjectStore()
    const post = vi.spyOn(api, 'post').mockRejectedValue(new Error('offline'))
    await useArchiveChat().archiveChatWithTaskCheck(other)
    await vi.advanceTimersByTimeAsync(7999)
    expect(post).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(post).toHaveBeenCalledExactlyOnceWith('/api/chats/other/archive')
    expect(store.chatById('other')?.archived).toBe(false)
    expect(store.toasts.map(t => t.title)).toEqual(['Could not archive chat'])
  })

  it('does not end work started inside the undo window', async () => {
    const store = useProjectStore()
    const post = vi.spyOn(api, 'post').mockResolvedValue({})
    await useArchiveChat().archiveChatWithTaskCheck(other)
    store.streaming.other = true
    store.dismissToast(store.toasts[0].id)
    await flushPromises()
    expect(post).not.toHaveBeenCalled()
    expect(store.chatById('other')?.archived).toBe(false)
  })

  it.each([true, false])('undoes manual read changes (initially unread: %s)', async unread => {
    const store = useProjectStore()
    if (!unread) store.chatById('other')!.last_read_at = '2025-02-01'
    const post = vi.spyOn(api, 'post').mockResolvedValue({})
    await useArchiveChat().toggleReadWithUndo(other)
    expect(store.chatUnread('other')).toBe(Number(!unread))
    store.toasts[0].onAction!()
    await flushPromises()
    expect(store.chatUnread('other')).toBe(Number(unread))
    expect(post.mock.calls.map(([url]) => url)).toEqual(unread
      ? ['/api/chats/other/read', '/api/chats/other/unread']
      : ['/api/chats/other/unread', '/api/chats/other/read'])
  })

  it('restores a failed manual read and reports it without offering Undo', async () => {
    const store = useProjectStore()
    vi.spyOn(api, 'post').mockRejectedValue(new Error('offline'))
    await useArchiveChat().toggleReadWithUndo(other)
    expect(store.chatUnread('other')).toBe(1)
    expect(store.toasts.map(t => t.variant)).toEqual(['error'])
  })

  it('an old Undo cannot clear a new reply', async () => {
    const store = useProjectStore()
    store.chatById('other')!.last_read_at = '2025-02-01'
    const post = vi.spyOn(api, 'post').mockResolvedValue({})
    await useArchiveChat().toggleReadWithUndo(other)
    store.chatById('other')!.last_activity_at = '2025-03-01'
    store.toasts[0].onAction!()
    await flushPromises()
    expect(post).toHaveBeenCalledExactlyOnceWith('/api/chats/other/unread', {})
    expect(store.chatUnread('other')).toBe(1)
  })

  it('hands the next chat to the store, so archiving opens it rather than Home', async () => {
    const begin = vi.spyOn(useProjectStore(), 'beginArchive')
    await expect(useArchiveChat().archiveChatWithTaskCheck({ chat_id: 'other' } as ChatInfo, { next: 'chat-2' })).resolves.toBe(true)
    expect(begin).toHaveBeenCalledWith('other', { next: 'chat-2' })
  })

  it('an approval opens the next chat itself, since the server archives the chat', async () => {
    askArchiveTask.mockResolvedValue('approved')
    const switchChat = vi.fn().mockResolvedValue(undefined)
    useProjectStore().switchChat = switchChat as never
    await expect(useArchiveChat().archiveChatWithTaskCheck(HOLDER, { next: 'chat-2' })).resolves.toBe(true)
    expect(archiveChat).not.toHaveBeenCalled()
    expect(switchChat).toHaveBeenCalledWith('chat-2')
  })

  it('honours explicit Archive after approval in a pre-existing chat', async () => {
    useTaskSignalsStore().tasks = [task({ status: 'in_review', attempt_state: 'ready_for_review' })]
    const chat: ChatInfo = {
      ...HOLDER,
      helper: { kind: 'task_delegation', task_id: 'ship', task_revision: '', attempt_id: 'att-1', existing_chat: true },
    }
    askArchiveTask.mockResolvedValue('approved')
    await expect(useArchiveChat().archiveChatWithTaskCheck(chat, { next: 'chat-2' })).resolves.toBe(true)
    expect(archiveChat).toHaveBeenCalledExactlyOnceWith('chat-1', { next: 'chat-2' })
  })

  it('still asks before ending running work', async () => {
    useProjectStore().streaming.other = true
    askConfirm.mockResolvedValue(false)
    await expect(useArchiveChat().archiveChatWithTaskCheck({ chat_id: 'other' } as ChatInfo)).resolves.toBe(false)
    expect(askConfirm).toHaveBeenCalledOnce()
    expect(archiveChat).not.toHaveBeenCalled()
  })

  it('a chat holding an open task asks the task question; keep archives', async () => {
    askArchiveTask.mockResolvedValue('keep')
    await expect(useArchiveChat().archiveChatWithTaskCheck(HOLDER)).resolves.toBe(true)
    expect(askArchiveTask).toHaveBeenCalledWith(expect.objectContaining({ id: 'ship' }), 'personal', false)
    expect(askConfirm).not.toHaveBeenCalled()
    expect(useProjectStore().isArchiving('chat-1')).toBe(true)
  })

  it('marked-done archives the chat', async () => {
    askArchiveTask.mockResolvedValue('marked-done')
    await expect(useArchiveChat().archiveChatWithTaskCheck(HOLDER)).resolves.toBe(true)
    expect(archiveChat).toHaveBeenCalledWith('chat-1', {})
  })

  it('approved does not archive from the client', async () => {
    useTaskSignalsStore().tasks = [task({ status: 'in_review', attempt_state: 'ready_for_review' })]
    askArchiveTask.mockResolvedValue('approved')
    await expect(useArchiveChat().archiveChatWithTaskCheck(HOLDER)).resolves.toBe(true)
    expect(askArchiveTask).toHaveBeenCalledWith(expect.anything(), 'personal', true)
    expect(archiveChat).not.toHaveBeenCalled()
  })

  it('cancel archives nothing', async () => {
    askArchiveTask.mockResolvedValue('cancel')
    await expect(useArchiveChat().archiveChatWithTaskCheck(HOLDER)).resolves.toBe(false)
    expect(archiveChat).not.toHaveBeenCalled()
  })

  it('a done task or superseded attempt gets Undo', async () => {
    useTaskSignalsStore().tasks = [task({ status: 'done' })]
    await useArchiveChat().archiveChatWithTaskCheck(HOLDER)
    expect(useProjectStore().isArchiving('chat-1')).toBe(true)
    useProjectStore().toasts[0].onAction!()
    useTaskSignalsStore().tasks = [task({ attempt_id: 'att-2', chat_id: 'chat-2' })]
    await useArchiveChat().archiveChatWithTaskCheck(HOLDER)
    expect(askArchiveTask).not.toHaveBeenCalled()
    expect(askConfirm).not.toHaveBeenCalled()
    expect(useProjectStore().isArchiving('chat-1')).toBe(true)
  })

  it('a chat only linked to a task gets Undo', async () => {
    useTaskSignalsStore().tasks = [task({ chat_id: '', linked_chats: ['linked-only'] })]
    const linked = { chat_id: 'linked-only' } as ChatInfo
    useProjectStore().chats.push(linked)
    await expect(useArchiveChat().archiveChatWithTaskCheck(linked)).resolves.toBe(true)

    // A link is a relation, not a delegation: the chat holds no task, so the
    // task is never completed or detached on the way out.
    expect(askConfirm).not.toHaveBeenCalled()
    expect(askArchiveTask).not.toHaveBeenCalled()
    expect(useProjectStore().isArchiving('linked-only')).toBe(true)
    const held = useTaskSignalsStore().tasks[0]!
    expect(held.status).toBe('in_progress')
    expect(held.live_attempt_id).toBe('att-1')
  })
})
