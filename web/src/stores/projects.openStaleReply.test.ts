// @vitest-environment jsdom
//
// Opening chat B after its turn finished while the user was in chat A shows
// the user's message as the last row and no reply, until a full page reload
// (BrandMark) rebuilds the store from scratch.
//
// Every scenario is driven through the store's real entry points: switchChat,
// sendMessage, the /ws/events socket (snapshot, chat_streaming_started/done)
// and the per-chat /ws/chat/<id> socket (broker frames).
import { snapshot as transcript, toolCall } from '../test/agUiFixtures'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useProjectStore } from './projects'

const apiGet = vi.hoisted(() => vi.fn())
vi.mock('../lib/api', () => ({
  api: { get: apiGet, post: vi.fn().mockResolvedValue({}), patch: vi.fn(), del: vi.fn() },
}))
vi.mock('../router', () => ({
  router: { push: vi.fn(), currentRoute: { value: { params: {}, path: '/' } } },
}))

class FakeWebSocket {
  static OPEN = 1
  readyState = 1
  onmessage: ((e: { data: string }) => void) | null = null
  onclose: unknown = null
  onerror: unknown = null
  send = vi.fn()
  // As far as the store cares, the handshake completes synchronously.
  set onopen(fn: (() => void) | null) { fn?.() }
  get onopen() { return null }
  constructor(public url: string) { sockets.push(this) }
  close() { this.readyState = 3 }
}
let sockets: FakeWebSocket[] = []
function frame(path: string, data: object) {
  const ws = sockets.filter(s => s.url.endsWith(path) && s.readyState === 1).at(-1)
  if (!ws) throw new Error(`no open socket for ${path}`)
  ws.onmessage?.({ data: JSON.stringify(data) })
}

const chat = (id: string) => ({
  chat_id: id, project_id: 'p1', title: id, model: '', provider: 'claude', mode: '', session_id: 's', created_at: '',
})
const snapshot = (active_streams: object[] = []) => ({
  type: 'snapshot', active_streams, chat_pins: {},
})

// What GET /api/chats/<id>/messages returns right now, per chat.
let history: Record<string, object[]> = {}
const envelope = (items: object[]) => ({ events: transcript(items), total: items.length, offset: 0, limit: 50, hasMore: false, nextOffset: null })

beforeEach(() => {
  // restoreState() reads the last active chat; a leftover 'B' would make
  // switchChat('B') take its already-active early return.
  localStorage.clear()
  setActivePinia(createPinia())
  sockets = []
  history = {}
  apiGet.mockReset()
  apiGet.mockImplementation((url: string) => {
    const m = url.match(/^\/api\/chats\/([^/?]+)\/messages/)
    if (m) return Promise.resolve(envelope(history[m[1]] || []))
    if (url.startsWith('/api/chats?active_only=1')) return Promise.resolve([chat('A'), chat('B')])
    return Promise.resolve([])
  })
  vi.stubGlobal('WebSocket', FakeWebSocket)
})
afterEach(() => { vi.unstubAllGlobals() })

const PROMPT = 'Build the report'
const REPLY = 'Here is the report.'
const earlier = [
  { role: 'user', content: 'hi', i: 0, turn_index: 0, sent_at: '2026-11-04T10:00:00Z' },
  { role: 'assistant', content: 'hello', i: 1, sent_at: '2026-11-04T10:00:05Z', phase: 'final_answer' },
]
// B's turn, finished server-side: the reply is in the session and carries its
// completion overlay (`sent_at`).
const finishedTurn = [
  ...earlier,
  { role: 'user', content: PROMPT, i: 2, turn_index: 1, sent_at: '2026-11-04T10:01:00Z' },
  { role: 'system', content: 'Read report guide', tool_name: '_activity', i: 3 },
  { role: 'assistant', content: REPLY, i: 4, sent_at: '2026-11-04T10:02:00Z', phase: 'final_answer' },
]

/**
 * The user is in B, sends PROMPT, watches the first tool step, then clicks
 * chat A in the sidebar while B's turn is still running. B's turn then
 * finishes server-side and the events socket reports it.
 */
async function leaveBMidTurnAndLetItFinish() {
  const store = useProjectStore()
  store.chats = [chat('A'), chat('B')] as never
  store.connectEventsWs()
  frame('/ws/events', snapshot())
  history.A = earlier
  history.B = earlier
  await store.switchChat('B')
  store.sendMessage('B', PROMPT)
  frame('/ws/events', { type: 'chat_streaming_started', chat_id: 'B', project_id: 'p1' })
  frame('/ws/chat/B', { type: 'CUSTOM', name: 'ciao.user_echo', value: { text: PROMPT, turn_index: 1 } })
  toolCall('Read', '{}', undefined, { description: 'Read report guide' }).forEach(part => frame('/ws/chat/B', part))
  await store.switchChat('A')
  history.B = finishedTurn
  frame('/ws/events', { type: 'chat_streaming_done', chat_id: 'B', project_id: 'p1' })
  return store
}

const hasReply = (store: ReturnType<typeof useProjectStore>) =>
  (store.messages.B || []).some(m => m.role === 'assistant' && m.content === REPLY)

// The engine starts a turn of its own in B while the user is still in A: a
// background shell (or CLI task) finished and `_deliver_wake` ran
// `start_stream(origin="cli_task_wake")`; a queued follow-up drained by the
// server is the same shape with a plain user row. Both are ordinary
// (non-background) streams, so the events socket says chat_streaming_started
// without `background`. The user then clicks B. `/messages` answers before the
// broker's replayed user_echo for the engine turn reaches the store.
const engineTurns = [
  ['cli_task_wake turn', { role: 'user', content: 'Background task finished: report.sh', origin: 'cli_task_wake' }],
  ['queued follow-up drained by the server', { role: 'user', content: 'And email it to me' }],
] as const
for (const [label, engineRow] of engineTurns) {
  test(`reopening B while a ${label} runs keeps the finished reply of the turn before it`, async () => {
    const store = await leaveBMidTurnAndLetItFinish()
    frame('/ws/events', { type: 'chat_streaming_started', chat_id: 'B', project_id: 'p1' })
    history.B = [
      ...finishedTurn,
      { ...engineRow, i: 5, turn_index: 2, sent_at: '2026-11-04T10:05:00Z' },
      { role: 'system', content: 'Read report guide and locate html-artifact skill', tool_name: '_activity', i: 6 },
    ]

    await store.switchChat('B')
    // The broker replay of the running engine turn lands after history.
    frame('/ws/chat/B', { type: 'CUSTOM', name: 'ciao.user_echo', value: { text: engineRow.content, turn_index: 2, ...('origin' in engineRow ? { origin: engineRow.origin } : {}) } })
    toolCall('Read', '{}', undefined, { description: 'Read report guide and locate html-artifact skill' }).forEach(part => frame('/ws/chat/B', part))

    // Screenshot 1: "Working · Read report guide and locate html-artifact
    // skill", composer "Reply — it is queued until Ciao finishes" ...
    expect(store.isChatStreaming('B')).toBe(true)
    // ... and the reply to PROMPT, which the server holds, is gone.
    expect(hasReply(store)).toBe(true)
    // The engine turn's own progress stays out of history: the live trace owns it.
    expect((store.messages.B || []).some(m => m.tool_name === '_activity' && m.content.includes('html-artifact'))).toBe(false)
  })
}

// The engine turn above ends while the events socket is between connections
// (the desktop window was hidden; resumeActiveChat closes the events socket on
// visibilitychange), so the client never sees chat_streaming_done for B, and
// the broker stream had finished before B's chat socket attached, so nothing
// was replayed and local `streaming.B` is false. The fresh snapshot no longer
// lists B. Screenshot 2: no spinner, composer "Reply to Ciao", last row the
// user's message.
test('a snapshot that ends the stream of the open chat refetches the history it truncated', async () => {
  const store = await leaveBMidTurnAndLetItFinish()
  frame('/ws/events', { type: 'chat_streaming_started', chat_id: 'B', project_id: 'p1' })
  history.B = [
    ...finishedTurn,
    { role: 'user', content: 'Background task finished: report.sh', origin: 'cli_task_wake', i: 5, turn_index: 2, sent_at: '2026-11-04T10:05:00Z' },
    { role: 'system', content: 'Read x', tool_name: '_activity', i: 6 },
  ]
  await store.switchChat('B')

  history.B = [
    ...history.B,
    { role: 'assistant', content: 'Report sent.', i: 7, sent_at: '2026-11-04T10:06:00Z', phase: 'final_answer' },
  ]
  frame('/ws/events', snapshot([]))

  expect(store.isChatStreaming('B')).toBe(false)
  // Nothing refetches B now; only the next 15 s syncLatest tick or a reload.
  await vi.waitFor(() => expect(hasReply(store)).toBe(true), { timeout: 1000 })
})

// ── Opening a chat paints only a transcript known to be current ──────────
//
// The maintainer's report: opening B showed its old tail (the user's message,
// no reply) for seconds, then the reply of a turn that had finished long
// before appeared. The rule lives in cachedHistoryIsCurrent.

/** Hold B's next /messages answer until release() is called. */
function gateHistory(chatId: string) {
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const base = apiGet.getMockImplementation()!
  apiGet.mockImplementation((url: string) => {
    if (url.startsWith(`/api/chats/${chatId}/messages`)) {
      apiGet.mockImplementation(base)
      const rows = history[chatId] || []
      return gate.then(() => envelope(rows))
    }
    return base(url)
  })
  return { release }
}
const historyCalls = (chatId: string) =>
  apiGet.mock.calls.filter(([url]) => String(url).startsWith(`/api/chats/${chatId}/messages`)).length

test('a turn that finished while the chat was closed is not painted from the stale cache', async () => {
  const store = await leaveBMidTurnAndLetItFinish()
  // The stale cache really is there: the user's prompt, no reply.
  expect((store.messages.B || []).some(m => m.role === 'user' && m.content === PROMPT)).toBe(true)
  expect(hasReply(store)).toBe(false)

  const gate = gateHistory('B')
  const open = store.switchChat('B')
  await vi.waitFor(() => expect(store.activeChatId).toBe('B'))
  // Loading state, not the old tail.
  expect(store.messagesFor('B')).toEqual([])
  expect(store.isMessageHistoryLoading('B')).toBe(true)

  gate.release()
  await open
  expect(store.messagesFor('B').at(-1)?.content).toBe(REPLY)
})

test('an older refresh cannot reveal a prompt while the reopen is waiting for its answer', async () => {
  const store = await leaveBMidTurnAndLetItFinish()
  history.B = finishedTurn.slice(0, 3)
  const old = gateHistory('B')
  const refresh = store.loadMessages('B', { background: true })
  history.B = finishedTurn
  const fresh = gateHistory('B')
  const open = store.switchChat('B')
  await vi.waitFor(() => expect(store.activeChatId).toBe('B'))
  old.release()
  await refresh
  expect(store.messagesFor('B')).toEqual([])
  fresh.release()
  await open
  expect(store.messagesFor('B').at(-1)?.content).toBe(REPLY)
})

test('a newer refresh can show the reply before a stalled reopen returns', async () => {
  const store = await leaveBMidTurnAndLetItFinish()
  history.B = finishedTurn.slice(0, 3)
  const gate = gateHistory('B')
  const open = store.switchChat('B')
  await vi.waitFor(() => expect(store.activeChatId).toBe('B'))
  history.B = finishedTurn
  await store.loadMessages('B', { background: true })
  expect(store.messagesFor('B').at(-1)?.content).toBe(REPLY)
  expect(store.isMessageHistoryLoading('B')).toBe(false)
  gate.release()
  await open
  expect(store.messagesFor('B').at(-1)?.content).toBe(REPLY)
})

test('an unchanged chat whose history ends settled reopens instantly, with one history request', async () => {
  const store = useProjectStore()
  store.chats = [{ ...chat('A'), last_activity_at: '2026-11-04T10:00:00Z' }, { ...chat('B'), last_activity_at: '2026-11-04T10:02:01Z' }] as never
  store.connectEventsWs()
  frame('/ws/events', snapshot())
  history.A = earlier
  history.B = finishedTurn
  await store.switchChat('B')
  await store.switchChat('A')

  const before = historyCalls('B')
  const gate = gateHistory('B')
  const open = store.switchChat('B')
  await vi.waitFor(() => expect(store.activeChatId).toBe('B'))
  expect(store.messagesFor('B').at(-1)?.content).toBe(REPLY)
  gate.release()
  await open
  expect(historyCalls('B') - before).toBe(1)
  expect(store.messagesFor('B').at(-1)?.content).toBe(REPLY)
})

test('a settled cache is hidden once the chat list shows activity it has not seen', async () => {
  const store = useProjectStore()
  store.chats = [{ ...chat('A'), last_activity_at: '2026-11-04T10:00:00Z' }, { ...chat('B'), last_activity_at: '2026-11-04T10:02:01Z' }] as never
  store.connectEventsWs()
  frame('/ws/events', snapshot())
  history.A = earlier
  history.B = finishedTurn
  await store.switchChat('B')
  await store.switchChat('A')
  // Another device ran a turn in B; only the chat list has heard.
  const later = [
    ...finishedTurn,
    { role: 'user', content: 'And one more', i: 5, turn_index: 2, sent_at: '2026-11-04T11:00:00Z' },
    { role: 'assistant', content: 'Done again.', i: 6, sent_at: '2026-11-04T11:01:00Z', phase: 'final_answer' },
  ]
  history.B = later
  store.chats = [store.chats[0], { ...chat('B'), last_activity_at: '2026-11-04T11:01:01Z' }] as never

  const gate = gateHistory('B')
  const open = store.switchChat('B')
  await vi.waitFor(() => expect(store.activeChatId).toBe('B'))
  expect(store.messagesFor('B')).toEqual([])
  gate.release()
  await open
  expect(store.messagesFor('B').at(-1)?.content).toBe('Done again.')
})

test('the beside chat follows the same rule', async () => {
  const store = await leaveBMidTurnAndLetItFinish()
  const gate = gateHistory('B')
  const attach = store.attachBesideChat('B')
  await Promise.resolve()
  expect(store.messagesFor('B')).toEqual([])
  gate.release()
  await attach
  expect(store.messagesFor('B').at(-1)?.content).toBe(REPLY)
})

test('a failed history request shows the cache rather than an empty chat', async () => {
  const store = await leaveBMidTurnAndLetItFinish()
  const base = apiGet.getMockImplementation()!
  apiGet.mockImplementation((url: string) => url.startsWith('/api/chats/B/messages')
    ? Promise.reject(new Error('offline'))
    : base(url))
  await store.switchChat('B')
  expect(store.messagesFor('B').some(m => m.content === PROMPT)).toBe(true)
})

test('resuming a page whose events socket went quiet holds the cache until the reload answers', async () => {
  const store = useProjectStore()
  store.chats = [{ ...chat('B'), last_activity_at: '2026-11-04T10:02:01Z' }] as never
  store.connectEventsWs()
  frame('/ws/events', snapshot())
  history.B = earlier
  await store.switchChat('B')
  // The page slept: the events socket is dead and B's turn ran meanwhile.
  for (const s of sockets) s.readyState = 3
  history.B = finishedTurn
  const gate = gateHistory('B')
  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })
  document.dispatchEvent(new Event('visibilitychange'))
  await Promise.resolve()
  expect(store.messagesFor('B')).toEqual([])
  gate.release()
  await vi.waitFor(() => expect(store.messagesFor('B').at(-1)?.content).toBe(REPLY))
})

test('the 15 s poll does not refetch an idle chat whose history is current', async () => {
  // A chat no earlier test sent in: the send ledger is module state.
  const store = useProjectStore()
  let listed = [{ ...chat('C'), last_activity_at: '2026-11-04T10:02:01Z' }]
  const base = apiGet.getMockImplementation()!
  apiGet.mockImplementation((url: string) => url.startsWith('/api/chats?active_only=1')
    ? Promise.resolve(listed)
    : base(url))
  store.chats = listed as never
  store.connectEventsWs()
  frame('/ws/events', snapshot())
  history.C = finishedTurn
  await store.switchChat('C')
  const before = historyCalls('C')

  for (let tick = 0; tick < 5; tick++) await store.syncLatest()
  expect(historyCalls('C')).toBe(before)

  // New activity: the next tick fetches, once.
  history.C = [
    ...finishedTurn,
    { role: 'user', content: 'More', i: 5, turn_index: 2, sent_at: '2026-11-04T11:00:00Z' },
    { role: 'assistant', content: 'More done.', i: 6, sent_at: '2026-11-04T11:01:00Z', phase: 'final_answer' },
  ]
  listed = [{ ...chat('C'), last_activity_at: '2026-11-04T11:01:01Z' }]
  await store.syncLatest()
  await store.syncLatest()
  expect(historyCalls('C')).toBe(before + 1)
  expect(store.messagesFor('C').at(-1)?.content).toBe('More done.')
})

// ── A stream the events socket never saw end ─────────────────────────────
//
// The events socket slept through B's chat_streaming_done (a hidden window, a
// sleeping Mac), so the store still says B is working and ChatPanel leaves the
// last turn to the live trace: the reply stays hidden even after a fresh
// history page that holds it. History that ends the newest turn in a settled
// reply is the server's word that the stream is over.
// Chat D: no earlier test sent in it (the send ledger is module state).
async function openDWhileItRuns(rows: object[]) {
  const store = useProjectStore()
  store.chats = [chat('A'), chat('D')] as never
  store.connectEventsWs()
  frame('/ws/events', snapshot())
  history.A = earlier
  history.D = rows
  await store.switchChat('D')
  return store
}
const dReply = (store: ReturnType<typeof useProjectStore>) =>
  (store.messages.D || []).some(m => m.role === 'assistant' && m.content === REPLY)

test('a fresh page whose newest turn is settled ends a stream the events socket missed', async () => {
  const store = await openDWhileItRuns(earlier)
  frame('/ws/events', { type: 'chat_streaming_started', chat_id: 'D', project_id: 'p1' })
  frame('/ws/chat/D', { type: 'CUSTOM', name: 'ciao.user_echo', value: { text: PROMPT, turn_index: 1 } })
  await store.switchChat('A')
  history.D = finishedTurn
  // No chat_streaming_done: the socket missed it.
  expect(store.isChatStreaming('D')).toBe(true)

  // The list also hasn't refreshed. A remembered stream is not evidence
  // that the prompt left in memory is still the latest row.
  const gate = gateHistory('D')
  const open = store.switchChat('D')
  await vi.waitFor(() => expect(store.activeChatId).toBe('D'))
  expect(store.messagesFor('D')).toEqual([])
  gate.release()
  await open
  expect(store.isChatStreaming('D')).toBe(false)
  expect(store.streaming.D).toBeFalsy()
  expect(dReply(store)).toBe(true)
})

test('a live turn the history has not caught up with keeps streaming', async () => {
  const store = await openDWhileItRuns(finishedTurn)
  frame('/ws/events', { type: 'chat_streaming_started', chat_id: 'D', project_id: 'p1' })
  frame('/ws/chat/D', { type: 'CUSTOM', name: 'ciao.user_echo', value: { text: 'And email it', turn_index: 2 } })
  await store.switchChat('A')
  // The server's history still ends on the settled turn 1 reply.
  await store.switchChat('D')
  expect(store.isChatStreaming('D')).toBe(true)
  expect(store.projectStreaming.D).toBe(true)
})

test('a turn that starts while the history request is in flight keeps streaming', async () => {
  const store = await openDWhileItRuns(earlier)
  frame('/ws/events', { type: 'chat_streaming_started', chat_id: 'D', project_id: 'p1' })
  frame('/ws/chat/D', { type: 'CUSTOM', name: 'ciao.user_echo', value: { text: PROMPT, turn_index: 1 } })
  await store.switchChat('A')
  history.D = finishedTurn
  const gate = gateHistory('D')
  const open = store.switchChat('D')
  await vi.waitFor(() => expect(historyCalls('D')).toBeGreaterThan(1))
  // The engine starts the next turn (a drained queued follow-up) meanwhile.
  frame('/ws/events', { type: 'chat_streaming_started', chat_id: 'D', project_id: 'p1' })
  gate.release()
  await open
  expect(store.projectStreaming.D).toBe(true)
})

test('a wake stream after a settled turn keeps streaming', async () => {
  const store = await openDWhileItRuns(finishedTurn)
  frame('/ws/events', { type: 'chat_streaming_started', chat_id: 'D', project_id: 'p1', background: true })
  await store.switchChat('A')
  await store.switchChat('D')
  expect(store.projectStreaming.D).toBe(true)
})
