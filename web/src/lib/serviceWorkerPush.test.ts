import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

interface FakeClient {
  visibilityState: string
  focused: boolean
  received: unknown[]
  postMessage(message: unknown, transfer?: MessagePort[]): void
}

/** A window client. `answer` is what its page replies to a handed-over push;
 *  `undefined` is a page that never answers (an older build, or a hung tab). */
function windowClient(visibilityState: string, focused: boolean, answer?: boolean): FakeClient {
  const received: unknown[] = []
  return {
    visibilityState,
    focused,
    received,
    postMessage(message, transfer) {
      received.push(message)
      if (answer !== undefined) transfer?.[0]?.postMessage({ shown: answer })
    },
  }
}

function loadWorker(options: { clients: FakeClient[]; endpoint?: string | null }) {
  const listeners = new Map<string, (event: unknown) => void>()
  const shown: Array<{ title: string; tag: string }> = []
  const stored = new Map<string, string>()
  const badges: number[] = []
  const opened: string[] = []
  let notificationData: unknown
  const cache = {
    async match(key: string) {
      const body = stored.get(key)
      return body === undefined ? undefined : { json: async () => JSON.parse(body) }
    },
    async put(key: string, response: { body: string }) { stored.set(key, response.body) },
    async delete(key: string) { stored.delete(key) },
  }
  class FakeResponse {
    body: string
    constructor(body: string) { this.body = body }
  }
  const endpoint = options.endpoint === undefined ? 'https://fcm.googleapis.com/fcm/send/abc' : options.endpoint
  const self = {
    location: { origin: 'https://ciao.example' },
    navigator: { setAppBadge: async (total: number) => { badges.push(total) }, clearAppBadge: async () => { badges.push(0) } },
    addEventListener(name: string, handler: (event: unknown) => void) { listeners.set(name, handler) },
    clients: { matchAll: async () => options.clients, openWindow: async (path: string) => opened.push(path) },
    registration: {
      showNotification: async (title: string, opts: { tag: string; data?: unknown }) => {
        notificationData = opts.data
        shown.push({ title, tag: opts.tag })
      },
      pushManager: { getSubscription: async () => (endpoint ? { endpoint } : null) },
    },
  }
  runInNewContext(readFileSync(new URL('../../public/sw.js', import.meta.url), 'utf8'), {
    self, URL, Response: FakeResponse, Date, Promise, MessageChannel, setTimeout, clearTimeout,
    caches: { open: async () => cache, keys: async () => [] },
  })
  async function push(payload: Record<string, unknown>) {
    const pending: Promise<unknown>[] = []
    listeners.get('push')!({
      data: { json: () => payload, text: () => JSON.stringify(payload) },
      waitUntil(promise: Promise<unknown>) { pending.push(promise) },
    })
    await Promise.all(pending)
  }
  const unread = () => JSON.parse(stored.get('/__unread__') ?? '{}') as Record<string, number>
  async function click() {
    const pending: Promise<unknown>[] = []
    listeners.get('notificationclick')!({
      notification: { data: notificationData, close() {} },
      waitUntil(promise: Promise<unknown>) { pending.push(promise) },
    })
    await Promise.all(pending)
  }
  return { push, shown, unread, stored, click, opened, badges }
}

const result = { event_id: 'result-1', kind: 'result', title: 'Trip plan', body: 'Done.', chat_id: 'chat-1' }

describe('service worker push', () => {
  it('keeps server alerts out of chat badges and pending chat navigation', async () => {
    const worker = loadWorker({ clients: [] })
    await worker.push({ kind: 'server_health', title: 'Server', body: 'Disk space is low' })
    expect(worker.shown).toEqual([{ title: 'Server', tag: 'ciaobot-server-health' }])
    await worker.click()
    expect(worker.opened).toEqual(['/settings/advanced'])
    expect(worker.badges).toEqual([])
    expect(worker.unread()).toEqual({})
    expect(worker.stored.has('/__pending_target__')).toBe(false)
  })

  it('shows the notification when no window is open', async () => {
    const worker = loadWorker({ clients: [] })
    await worker.push(result)
    expect(worker.shown).toEqual([{ title: 'Trip plan', tag: 'chat-1' }])
    expect(worker.unread()).toEqual({ 'chat-1': 1 })
    expect(worker.stored.has('/__pending_target__')).toBe(true)
  })

  it('hands the push to a focused, visible window and shows nothing once it confirms', async () => {
    const page = windowClient('visible', true, true)
    const worker = loadWorker({ clients: [page] })
    await worker.push(result)
    expect(page.received).toEqual([{ type: 'push-foreground-event', deadline: expect.any(Number), event_id: 'result-1', kind: 'result', chat_id: 'chat-1', title: 'Trip plan', body: 'Done.' }])
    expect(worker.shown).toEqual([])
    // The page owns unread while it is in front; nothing to tap, so no target.
    expect(worker.unread()).toEqual({})
    expect(worker.stored.has('/__pending_target__')).toBe(false)
  })

  it('does not ask a window that is hidden, minimised or behind another app', async () => {
    const hidden = windowClient('hidden', false, true)
    const unfocused = windowClient('visible', false, true)
    const worker = loadWorker({ clients: [hidden, unfocused] })
    await worker.push(result)
    expect(hidden.received).toEqual([])
    expect(unfocused.received).toEqual([])
    expect(worker.shown).toEqual([{ title: 'Trip plan', tag: 'chat-1' }])
  })

  it('shows the notification when the focused window declines', async () => {
    const worker = loadWorker({ clients: [windowClient('visible', true, false)] })
    await worker.push(result)
    expect(worker.shown).toHaveLength(1)
    expect(worker.unread()).toEqual({ 'chat-1': 1 })
  })

  it('shows the notification when the focused window never answers', async () => {
    const worker = loadWorker({ clients: [windowClient('visible', true)] })
    await worker.push(result)
    expect(worker.shown).toHaveLength(1)
  })

  it('delivers untyped pushes from an older engine without guessing from their text', async () => {
    const page = windowClient('visible', true, true)
    const worker = loadWorker({ clients: [page] })
    await worker.push({ title: result.title, body: result.body, chat_id: result.chat_id })
    expect(page.received).toEqual([])
    expect(worker.shown).toHaveLength(1)
  })

  it('always shows on the Safari transport, which revokes silent subscriptions', async () => {
    const page = windowClient('visible', true, true)
    const worker = loadWorker({ clients: [page], endpoint: 'https://web.push.apple.com/QOabc' })
    await worker.push(result)
    expect(page.received).toEqual([])
    expect(worker.shown).toHaveLength(1)
  })

  it('always shows when the transport cannot be read', async () => {
    const page = windowClient('visible', true, true)
    const worker = loadWorker({ clients: [page], endpoint: null })
    await worker.push(result)
    expect(page.received).toEqual([])
    expect(worker.shown).toHaveLength(1)
  })

  it('still clears on a clear control without asking any window', async () => {
    const page = windowClient('visible', true, true)
    const worker = loadWorker({ clients: [page] })
    await worker.push({ kind: 'clear', chat_id: 'chat-1' })
    expect(page.received).toEqual([])
    expect(worker.shown).toEqual([])
  })
})
