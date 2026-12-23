// @vitest-environment jsdom
import { createPinia, setActivePinia } from 'pinia'
import { effectScope, nextTick } from 'vue'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { api } from '../lib/api'
import { readChatDraft, writeChatDraft } from '../lib/chatDrafts'
import type { ChatInfo, ProjectInfo } from '../lib/types'
import { useProjectStore } from '../stores/projects'
import { useArtifactDispatch } from './useArtifactDispatch'

const sockets: Socket[] = []
class Socket {
  static OPEN = 1
  readyState = 0
  onopen?: () => void
  onclose?: (event: CloseEvent) => void
  onmessage?: (event: { data: string }) => void
  send = vi.fn<(data: string) => void>()
  close = vi.fn()
  constructor(readonly url: string) { sockets.push(this) }
  async open() {
    this.readyState = Socket.OPEN
    this.onopen?.()
    await nextTick()
  }
  emit(event: object) { this.onmessage?.({ data: JSON.stringify(event) }) }
  runs() { return this.send.mock.calls.map(([data]) => JSON.parse(data)).filter(row => row.runId) }
}

const chat = (chat_id: string) => ({ chat_id, project_id: 'p', archived: false, title: 'Chat' }) as ChatInfo
let scope: ReturnType<typeof effectScope>
beforeEach(() => {
  localStorage.clear()
  vi.useFakeTimers()
  vi.stubGlobal('WebSocket', Socket)
  sockets.length = 0
  setActivePinia(createPinia())
  scope = effectScope()
})
afterEach(() => {
  scope.stop()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

function setup() {
  const store = useProjectStore()
  store.projects = [{ project_id: 'p', workspace: store.activeWorkspace } as ProjectInfo]
  store.chats = [chat('a')]
  store.activeChatId = 'a'
  const events: string[] = []
  const dispatch = scope.run(() => useArtifactDispatch(() => 'a', value => events.push(value)))!
  return { store, events, ...dispatch }
}

it('waits for the matching live receipt and never sends composer attachments or a second click', async () => {
  const { store, dispatch, pending, events, status } = setup()
  writeChatDraft('a', 'unfinished')
  store.pendingImages = ['draft.png']
  const result = dispatch(' reviewed ', 'current')
  expect(await dispatch(' reviewed ', 'current')).toBe(false)
  const [socket] = sockets
  await socket.open()
  const [{ runId, messages, forwardedProps }] = socket.runs()
  expect(runId).toMatch(/^[a-f0-9-]{36}$/)
  expect(messages).toEqual([{ id: runId, role: 'user', content: 'reviewed' }])
  expect(forwardedProps.ciao.images).toBeUndefined()
  expect(store.pendingImages).toEqual(['draft.png'])
  expect(socket.runs()).toHaveLength(1)
  expect(pending.value).toBe(true)
  expect(events).toEqual([])
  socket.emit({ type: 'RUN_STARTED', threadId: 'a', runId })
  expect(await result).toBe(true)
  expect(await dispatch('reviewed', 'current')).toBe(false)
  expect(readChatDraft('a')).toBe('unfinished')
  expect(events).toEqual(['accepted', 'working'])
  socket.emit({ type: 'RUN_FINISHED', threadId: 'a', runId, outcome: { type: 'success' }, result: { text: 'done' } })
  expect(status.value).toBe('completed')
})

it('distinguishes queue confirmation from an optimistic chip and the previous turn finishing', async () => {
  const { store, dispatch, events } = setup()
  store.streaming.a = true
  const result = dispatch('next', 'current')
  const [socket] = sockets
  await socket.open()
  const [{ runId, forwardedProps }] = socket.runs()
  expect(forwardedProps.ciao.mode).toBe('queue')
  expect(events).toEqual([])
  socket.emit({ type: 'CUSTOM', name: 'ciao.queued', value: { send_id: runId, id: runId, text: 'next' } })
  expect(await result).toBe(true)
  socket.emit({ type: 'RUN_FINISHED', threadId: 'a', runId: 'previous', result: { text: 'done' } })
  expect(events).toEqual(['accepted', 'queued'])
  socket.emit({ type: 'RUN_STARTED', threadId: 'a', runId })
  socket.emit({ type: 'CUSTOM', name: 'ciao.permission_request', value: { tool_name: 'Read', request_id: 'r', message: 'Allow?' } })
  expect(events.at(-1)).toBe('waiting')
  socket.emit({ type: 'RUN_ERROR', message: 'failed' })
  expect(events.at(-1)).toBe('error')
})

it('creates one background chat in the source project and keeps the current view', async () => {
  const { store, dispatch, destination, events } = setup()
  const post = vi.spyOn(api, 'post').mockResolvedValue(chat('b'))
  const result = dispatch('new', 'new')
  expect(await dispatch('new', 'new')).toBe(false)
  await vi.advanceTimersByTimeAsync(0)
  expect(post).toHaveBeenCalledExactlyOnceWith('/api/projects/p/chats', expect.anything())
  expect(destination.value).toBe('b')
  expect(store.activeChatId).toBe('a')
  const [socket] = sockets
  expect(socket.url).toMatch(/\/ws\/chat\/b$/)
  await socket.open()
  const [{ runId }] = socket.runs()
  socket.emit({ type: 'RUN_ERROR', message: 'rejected', ciao: { send_id: runId } })
  expect(await result).toBe(false)
  expect(events).toEqual(['error'])
  expect(socket.close).toHaveBeenCalledOnce()
})

it.each(['snapshot', 'local removal', 'take for editing'])('stops claiming a removed entry is queued: %s', async removal => {
  const { store, dispatch, events } = setup()
  const result = dispatch('same', 'current')
  const [socket] = sockets
  await socket.open()
  const [{ runId }] = socket.runs()
  const entry = { id: 'server-entry', text: 'same' }
  const other = { id: 'other', text: 'same' }
  socket.emit({ type: 'CUSTOM', name: 'ciao.queued', value: { ...entry, send_id: runId } })
  expect(await result).toBe(true)
  socket.emit({ type: 'CUSTOM', name: 'ciao.queue_state', value: { queue: [other, { ...entry, waiting: true }] } })
  await nextTick()
  expect(events).toEqual(['accepted', 'queued', 'waiting'])
  if (removal === 'snapshot') {
    socket.emit({ type: 'CUSTOM', name: 'ciao.queue_state', value: { queue: [other] } })
  } else if (removal === 'local removal') {
    store.removeQueued('a', 1)
  } else {
    socket.emit({ type: 'CUSTOM', name: 'ciao.queue_take_result', value: { ok: true, entry_id: entry.id, text: entry.text } })
  }
  await nextTick()
  expect(events.at(-1)).toBe('unconfirmed')
  expect(socket.runs()).toHaveLength(1)
  // A queue snapshot can race a drain. Only the matching run can resolve it.
  socket.emit({ type: 'RUN_STARTED', threadId: 'a', runId })
  socket.emit({ type: 'CUSTOM', name: 'ciao.queue_state', value: { queue: [] } })
  await nextTick()
  expect(events.at(-1)).toBe('working')
})

it('marks an accepted background run unconfirmed on socket loss without retrying', async () => {
  const { dispatch, events, destination, store } = setup()
  vi.spyOn(api, 'post').mockResolvedValue(chat('b'))
  const result = dispatch('new', 'new')
  await vi.advanceTimersByTimeAsync(0)
  const [socket] = sockets
  await socket.open()
  const [{ runId }] = socket.runs()
  socket.emit({ type: 'RUN_STARTED', threadId: 'b', runId })
  expect(await result).toBe(true)
  socket.readyState = 3
  socket.onclose?.({ code: 1006 } as CloseEvent)
  await vi.advanceTimersByTimeAsync(16_000)
  expect(events).toEqual(['accepted', 'working', 'unconfirmed'])
  expect(destination.value).toBe('b')
  expect(store.activeChatId).toBe('a')
  expect(sockets).toHaveLength(1)
  expect(socket.runs()).toHaveLength(1)
})

it('invalidates an in-flight create even if the user returns to the same chat', async () => {
  const { store, dispatch, events } = setup()
  vi.spyOn(api, 'post').mockResolvedValue(chat('b'))
  const result = dispatch('new', 'new')
  store.activeChatId = null
  store.activeChatId = 'a'
  expect(await result).toBe(false)
  expect(sockets).toHaveLength(0)
  expect(events).toEqual([])
})

it('never resends an ambiguous write, including after a reconnect', async () => {
  const { store, dispatch, events } = setup()
  const result = dispatch('reviewed', 'current')
  await sockets[0].open()
  store.disconnectWs('a')
  store.connectWs('a')
  await sockets[1].open()
  await vi.advanceTimersByTimeAsync(16_000)
  expect(await result).toBe(false)
  expect(await dispatch('reviewed', 'current')).toBe(false)
  expect(events).toEqual(['unconfirmed'])
  expect(sockets[1].runs()).toEqual([])
})

it('stops listening when the preview is disposed', async () => {
  const { dispatch, events } = setup()
  const result = dispatch('reviewed', 'current')
  await sockets[0].open()
  const [{ runId }] = sockets[0].runs()
  scope.stop()
  sockets[0].emit({ type: 'RUN_STARTED', threadId: 'a', runId })
  expect(await result).toBe(false)
  expect(events).toEqual([])
})

it('accepts a matching replay on a replacement socket without a second write', async () => {
  const { store, dispatch, events } = setup()
  const result = dispatch('reviewed', 'current')
  await sockets[0].open()
  const [{ runId }] = sockets[0].runs()
  store.disconnectWs('a')
  store.connectWs('a')
  await sockets[1].open()
  sockets[0].emit({ type: 'RUN_STARTED', threadId: 'a', runId })
  expect(events).toEqual([])
  sockets[1].emit({ type: 'RUN_STARTED', threadId: 'a', runId })
  expect(await result).toBe(true)
  expect(sockets[1].runs()).toEqual([])
  sockets[1].emit({ type: 'RUN_FINISHED', threadId: 'a', runId, outcome: { type: 'cancelled' } })
  expect(events).toEqual(['accepted', 'working', 'error'])
})

it('does not send to a chat in another project or across a workspace change', async () => {
  const { store, dispatch, events } = setup()
  vi.spyOn(api, 'post').mockResolvedValue({ ...chat('b'), project_id: 'other' })
  expect(await dispatch('reviewed', 'new')).toBe(false)
  expect(sockets).toHaveLength(0)
  const result = dispatch('reviewed', 'current')
  store.activeWorkspace = 'elsewhere'
  await sockets[0].open()
  expect(await result).toBe(false)
  expect(sockets[0].runs()).toEqual([])
  expect(events).toEqual(['error'])
})
