const CACHE_NAME = 'ciaobot-v2.4.0'
const STATIC_ASSETS = ['/', '/index.html', '/manifest.json', '/icons/icon-192.png', '/icons/icon-512.png', '/brand/ciaobot-wordmark.png', '/brand/ciaobot-wordmark-light.png']
const ICON = '/icons/icon-192.png'
const BADGE = '/icons/icon-192.png'
const UNREAD_CACHE = 'ciaobot-unread'
const LEGACY_UNREAD_CACHE_PREFIX = 'ciaobot-unread-v'
const UNREAD_KEY = '/__unread__'
const SHARE_DB = 'ciaobot-shared-content'
const SHARE_STORE = 'pending'
const MAX_SHARED_FILE_BYTES = 20 * 1024 * 1024

function openShareDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(SHARE_DB, 1)
    request.onupgradeneeded = () => request.result.createObjectStore(SHARE_STORE, { keyPath: 'id' })
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

async function saveSharedContent(record) {
  const db = await openShareDb()
  try {
    await new Promise((resolve, reject) => {
      const transaction = db.transaction(SHARE_STORE, 'readwrite')
      const store = transaction.objectStore(SHARE_STORE)
      const existing = store.getAll()
      existing.onsuccess = () => {
        for (const item of existing.result) {
          if (Date.now() - item.createdAt > 24 * 60 * 60 * 1000) store.delete(item.id)
        }
        store.put(record)
      }
      transaction.oncomplete = resolve
      transaction.onerror = () => reject(transaction.error)
    })
  } finally {
    db.close()
  }
}

async function receiveShare(request) {
  try {
    const form = await request.formData()
    const files = form.getAll('files').filter(value => value instanceof File)
    if (files.reduce((total, file) => total + file.size, 0) > MAX_SHARED_FILE_BYTES) {
      return Response.redirect(new URL('/?share-error=size', self.location.origin), 303)
    }
    const id = self.crypto.randomUUID()
    await saveSharedContent({
      id,
      createdAt: Date.now(),
      title: String(form.get('title') || '').slice(0, 2048),
      text: String(form.get('text') || '').slice(0, 32768),
      url: String(form.get('url') || '').slice(0, 4096),
      files,
    })
    return Response.redirect(new URL(`/?shared=${encodeURIComponent(id)}`, self.location.origin), 303)
  } catch {
    return Response.redirect(new URL('/?share-error=save', self.location.origin), 303)
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(STATIC_ASSETS))
  )
  self.skipWaiting()
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    migrateUnreadCaches().then(() =>
      caches.keys().then((keys) =>
        Promise.all(
          keys
            .filter((k) => k !== CACHE_NAME && k !== UNREAD_CACHE)
            .map((k) => caches.delete(k))
        )
      )
    )
  )
  self.clients.claim()
})

// The unread cache contains user state, unlike the versioned asset cache. Move
// entries from older releases before activation removes their caches.
async function migrateUnreadCaches() {
  const keys = await caches.keys()
  const legacyKeys = keys.filter((key) => key.startsWith(LEGACY_UNREAD_CACHE_PREFIX))
  if (!legacyKeys.length) return
  const current = await caches.open(UNREAD_CACHE)
  for (const key of legacyKeys) {
    const legacy = await caches.open(key)
    for (const request of [UNREAD_KEY, PENDING_TARGET_KEY]) {
      if (!(await current.match(request))) {
        const response = await legacy.match(request)
        if (response) await current.put(request, response)
      }
    }
  }
}

// --- Unread badge state -----------------------------------------------------
// Stored in a Cache entry as JSON: { [chat_id]: count }. Cache survives SW
// restarts. We update navigator.setAppBadge with the total.

async function readUnread() {
  try {
    const cache = await caches.open(UNREAD_CACHE)
    const res = await cache.match(UNREAD_KEY)
    if (!res) return {}
    return await res.json()
  } catch {
    return {}
  }
}

async function writeUnread(state) {
  const cache = await caches.open(UNREAD_CACHE)
  await cache.put(
    UNREAD_KEY,
    new Response(JSON.stringify(state), {
      headers: { 'Content-Type': 'application/json' },
    })
  )
}

async function updateBadge(state) {
  let total = 0
  for (const k of Object.keys(state)) total += state[k] || 0
  try {
    if (total > 0 && self.navigator.setAppBadge) {
      await self.navigator.setAppBadge(total)
    } else if (self.navigator.clearAppBadge) {
      await self.navigator.clearAppBadge()
    }
  } catch {
    // setAppBadge unsupported; ignore.
  }
  return total
}

// A push without a chat_id counts its unread under one shared key.
function unreadKey(chatId) {
  return chatId || '_'
}

async function incUnread(chatId) {
  const state = await readUnread()
  const key = unreadKey(chatId)
  state[key] = (state[key] || 0) + 1
  await writeUnread(state)
  await updateBadge(state)
}

// Targeted, never wildcard. '' used to mean "clear everything" here, which made
// every caller that forwarded a notification's chat_id one missing field away
// from wiping the user's entire unread state: the chat-less token-health banner
// did exactly that when tapped or swiped. Clearing all of it is a separate,
// explicit call now, and an empty id clears the shared bucket it was counted in.
async function clearUnread(chatId) {
  const state = await readUnread()
  delete state[unreadKey(chatId)]
  await writeUnread(state)
  await updateBadge(state)
}

async function clearAllUnread() {
  await writeUnread({})
  await updateBadge({})
}

// Everything one delivered notification should clear. Sibling banners and the
// pending target are per-chat, so they only apply when there is a chat.
async function clearNotificationUnread(chatId) {
  await clearUnread(chatId)
  if (!chatId) return
  await Promise.all([closeNotifications(chatId), clearPendingTarget(chatId)])
}

// Replace the SW unread cache wholesale with the page's view of truth.
// Used by the page to reconcile drift after suspend/resume, cross-device
// reads, or swipe-dismissed notifications that don't fire notificationclick.
async function setUnread(state) {
  const cleaned = {}
  for (const k of Object.keys(state || {})) {
    const v = Number(state[k]) || 0
    if (v > 0) cleaned[k] = v
  }
  await writeUnread(cleaned)
  await updateBadge(cleaned)
}

// --- Pending notification target (iOS cold-start fallback) ------------------
// When notificationclick doesn't fire on iOS, the PWA opens to start_url.
// We store the target chat here so the frontend can check on boot/resume.
const PENDING_TARGET_KEY = '/__pending_target__'

async function setPendingTarget(chatId) {
  try {
    const cache = await caches.open(UNREAD_CACHE)
    await cache.put(
      PENDING_TARGET_KEY,
      new Response(JSON.stringify({ chat_id: chatId, ts: Date.now() }), {
        headers: { 'Content-Type': 'application/json' },
      })
    )
  } catch { /* ignore */ }
}

async function getPendingTarget() {
  try {
    const cache = await caches.open(UNREAD_CACHE)
    const res = await cache.match(PENDING_TARGET_KEY)
    if (!res) return null
    const data = await res.json()
    // Stale after 5 minutes
    if (Date.now() - (data.ts || 0) > 5 * 60 * 1000) return null
    return data.chat_id || null
  } catch {
    return null
  }
}

async function clearPendingTarget(chatId = '') {
  try {
    if (chatId && (await getPendingTarget()) !== chatId) return
    const cache = await caches.open(UNREAD_CACHE)
    await cache.delete(PENDING_TARGET_KEY)
  } catch { /* ignore */ }
}

// --- Push -------------------------------------------------------------------

async function closeNotifications(chatId = '') {
  if (!self.registration.getNotifications) return
  try {
    const notifications = await self.registration.getNotifications(
      chatId ? { tag: chatId } : {}
    )
    for (const notification of notifications) notification.close()
  } catch {
    // Notification Center access is not available on every browser/version.
  }
}

// A push for an event the app is already showing must not also raise a system
// notification on this device. "Showing" is decided by the page, not guessed
// here: a focused, visible window is asked to present the event in-app (toast,
// or the open chat itself) and the system notification is skipped only when
// it confirms. No such window, no answer in time, or an older page that does
// not know the message: the notification is shown as before.
const FOREGROUND_ACK_TIMEOUT_MS = 1500

// Safari (macOS and iOS Home Screen apps) revokes a push subscription that
// receives pushes without showing a notification, so its transport is never
// suppressed. The transport is read off the subscription endpoint; when it
// cannot be read, assume the strict one.
async function mustAlwaysShowNotification() {
  try {
    const subscription = await self.registration.pushManager.getSubscription()
    if (!subscription || !subscription.endpoint) return true
    const host = new URL(subscription.endpoint).hostname
    return host === 'push.apple.com' || host.endsWith('.push.apple.com')
  } catch {
    return true
  }
}

function askClientToPresent(client, message) {
  return new Promise((resolve) => {
    let settled = false
    let timer
    let channel
    const deadline = Date.now() + FOREGROUND_ACK_TIMEOUT_MS
    const finish = (shown) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      channel?.port1.close()
      resolve(shown && Date.now() < deadline)
    }
    try {
      channel = new MessageChannel()
      channel.port1.onmessage = (reply) => finish(reply.data?.shown === true)
      timer = setTimeout(() => finish(false), FOREGROUND_ACK_TIMEOUT_MS)
      client.postMessage({ ...message, deadline }, [channel.port2])
    } catch {
      finish(false)
    }
  })
}

async function presentedInForeground(data, chatId, title) {
  if (!['result', 'approval', 'question'].includes(data.kind) || typeof data.event_id !== 'string' || !data.event_id) return false
  if (await mustAlwaysShowNotification()) return false
  let clients = []
  try {
    clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
  } catch {
    return false
  }
  const foreground = clients.filter((client) => client.visibilityState === 'visible' && client.focused)
  if (!foreground.length) return false
  const message = { type: 'push-foreground-event', kind: data.kind, event_id: data.event_id, chat_id: chatId, title, body: data.body || '' }
  const answers = await Promise.all(foreground.map((client) => askClientToPresent(client, message)))
  return answers.some(Boolean)
}

self.addEventListener('push', (event) => {
  let data = {}
  try {
    data = event.data ? event.data.json() : {}
  } catch {
    data = { title: 'ciaobot', body: event.data ? event.data.text() : '' }
  }
  const title = data.title || 'ciaobot'
  const chatId = data.chat_id || ''
  if (data.kind === 'server_health') {
    event.waitUntil(self.registration.showNotification(title, {
      body: data.body || '', icon: ICON, badge: BADGE,
      tag: 'ciaobot-server-health', data: { serverHealth: true },
    }))
    return
  }
  if (data.kind === 'clear') {
    event.waitUntil(Promise.all([
      closeNotifications(chatId),
      clearUnread(chatId),
      clearPendingTarget(chatId),
    ]))
    return
  }
  const options = {
    body: data.body || '',
    icon: ICON,
    badge: BADGE,
    tag: chatId || 'ciaobot',
    renotify: true,
    vibrate: [120, 60, 120],
    data: { chat_id: chatId },
    actions: [
      { action: 'open', title: 'open' },
      { action: 'dismiss', title: 'dismiss' },
    ],
  }
  event.waitUntil((async () => {
    // The page that took the event owns the unread state and syncs it back
    // (`sync-unread`), so the badge is not counted twice here; and with no
    // notification to tap there is no pending target to remember.
    if (await presentedInForeground(data, chatId, title)) return
    await Promise.all([
      self.registration.showNotification(title, options),
      incUnread(chatId),
      setPendingTarget(chatId),
    ])
  })())
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  if (event.notification.data?.serverHealth === true) {
    event.waitUntil(self.clients.openWindow('/settings/advanced'))
    return
  }
  const chatId = event.notification.data?.chat_id || ''
  if (event.action === 'dismiss') {
    event.waitUntil(clearNotificationUnread(chatId))
    return
  }
  const url = chatId ? `/chat/${encodeURIComponent(chatId)}` : '/'
  event.waitUntil((async () => {
    await clearNotificationUnread(chatId)
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
    for (const client of clients) {
      if ('focus' in client) {
        await client.focus()
        // Prefer direct navigation (Chrome/Android); fall back to postMessage.
        if ('navigate' in client) {
          try {
            await client.navigate(url)
            return
          } catch {
            // navigate may throw on some clients; fall through to postMessage
          }
        }
        if (chatId && 'postMessage' in client) {
          client.postMessage({ type: 'open-chat', chat_id: chatId })
        }
        return
      }
    }
    if (self.clients.openWindow) await self.clients.openWindow(url)
  })())
})

self.addEventListener('notificationclose', (event) => {
  if (event.notification.data?.serverHealth === true) return
  const chatId = event.notification.data?.chat_id || ''
  event.waitUntil(clearNotificationUnread(chatId))
})

// Page tells us a chat is now in focus -> clear its badge.
self.addEventListener('message', (event) => {
  const msg = event.data || {}
  if (msg.type === 'chat-focused') {
    event.waitUntil(Promise.all([
      clearUnread(msg.chat_id || ''),
      closeNotifications(msg.chat_id || ''),
      clearPendingTarget(msg.chat_id || ''),
    ]))
  } else if (msg.type === 'clear-badge') {
    // The one caller that genuinely means everything, and now the only one that
    // can say so.
    event.waitUntil(Promise.all([
      clearAllUnread(),
      closeNotifications(''),
      clearPendingTarget(),
    ]))
  } else if (msg.type === 'sync-unread') {
    // Wholesale reconciliation: page sends the authoritative unread map
    // (one entry per unread chat). Overwrites any stale push-incremented
    // counts the SW accumulated while the page was closed/suspended.
    event.waitUntil(setUnread(msg.state || {}))
  } else if (msg.type === 'get-pending-target') {
    event.waitUntil((async () => {
      const target = await getPendingTarget()
      const source = event.source
      if (target && source && 'postMessage' in source) {
        source.postMessage({ type: 'pending-target', chat_id: target })
      }
    })())
  }
})

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url)
  if (url.origin === self.location.origin && url.pathname === '/share-target' && event.request.method === 'POST') {
    event.respondWith(receiveShare(event.request))
    return
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return
  if (event.request.method !== 'GET') return
  // Only the public app shell and assets belong in CacheStorage. Never store
  // arbitrary pages or cross-origin responses from a controlled client.
  if (url.origin !== self.location.origin) return
  if (url.pathname.startsWith('/api') || url.pathname.startsWith('/ws') || url.pathname === '/frontend-build.txt') return

  // Hashed / immutable UI assets (vite outputs /assets/* with content hash,
  // plus icons) — serve cache-first so they are not re-fetched every
  // navigation. The hash in the filename makes them immutable; the versioned
  // CACHE_NAME busts them on each release.
  const isImmutableAsset =
    url.pathname.startsWith('/assets/') ||
    url.pathname.startsWith('/icons/') ||
    url.pathname.startsWith('/brand/')

  if (isImmutableAsset) {
    event.respondWith(
      caches.match(event.request).then(async (cached) => {
        if (cached) return cached
        try {
          const response = await fetch(event.request)
          if (response.ok) {
            const clone = response.clone()
            caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone))
          }
          return response
        } catch {
          return cached || Response.error()
        }
      })
    )
    return
  }

  event.respondWith(
    fetch(event.request)
      .then(async (response) => {
        // A reverse proxy answers 502/503/504 while the engine behind it is down.
        // That is a live response, not a network error, so it would otherwise be
        // shown as a raw error page; serve the cached shell like an offline launch.
        if (event.request.mode === 'navigate' && [502, 503, 504].includes(response.status)) {
          const shell = (await caches.match('/index.html')) || (await caches.match('/'))
          if (shell) return shell
        }
        if (response.ok && (url.pathname === '/' || url.pathname === '/index.html') && response.headers.get('content-type')?.includes('text/html')) {
          const clone = response.clone()
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone))
        }
        return response
      })
      .catch(async () => {
        // SPA navigations (e.g. /chat/<id>) aren't cached under their own URL
        // — only the app shell is. When the network is momentarily
        // unavailable (server restart, flaky connection), fall back to the
        // cached shell so client-side routing still loads the page, instead
        // of returning a hard network error (blank/broken chat).
        if (event.request.mode === 'navigate') {
          const shell =
            (await caches.match('/index.html')) || (await caches.match('/'))
          if (shell) return shell
        }
        const cached = await caches.match(event.request)
        return cached || Response.error()
      })
  )
})
