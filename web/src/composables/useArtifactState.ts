import { watch, type Ref } from 'vue'

const PREFIX = 'ciao:artifact-state:v1:'
const MAX_ENTRIES = 32
const MAX_BYTES = 8192
const TTL = 7 * 24 * 60 * 60 * 1000
const DIGEST = /^[a-f0-9]{64}$/
const unsafeKey = /^(?:proto|prototype|constructor|auth|session|pin|pwd|otp|pass)$|pass(?:word|phrase|wd|code)|secret|token|credential|apikey|privatekey|authorization|cookie|sessionid|accesskey/i
const sensitive = /(?:bearer|basic)\s+\S+|-----BEGIN [\w ]*PRIVATE KEY|(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA)[\w-]{8,}|eyJ[\w-]+\.[\w-]+\.[\w-]+|(?:password|token|api[_-]?key|secret)\s*[:=]|:\/\/[^/\s]+:[^/\s]+@/i

// Structured clone permits cycles, shared subtrees, sparse arrays and binary
// objects. Bound the walk before encoding, including on reads from storage.
function valid(value: unknown): boolean {
  const seen = new Set<object>()
  let budget = MAX_BYTES
  function visit(item: unknown, depth: number): boolean {
    if (--budget < 0 || depth > 12) return false
    if (typeof item === 'string') return (budget -= item.length) >= 0 && !sensitive.test(item)
    if (item === null || typeof item === 'boolean' || Number.isFinite(item)) return true
    if (typeof item !== 'object' || seen.has(item)) return false
    seen.add(item)
    if (Array.isArray(item)) {
      if (item.length > budget || Object.keys(item).length !== item.length) return false
      for (const child of item) if (!visit(child, depth + 1)) return false
      return true
    }
    if (Object.getPrototypeOf(item) !== Object.prototype) return false
    for (const key in item) {
      if ((budget -= key.length) < 0 || unsafeKey.test(key.replace(/[^a-z0-9]/gi, '')) ||
          sensitive.test(key) || !visit((item as Record<string, unknown>)[key], depth + 1)) return false
    }
    return true
  }
  return visit(value, 0) && new TextEncoder().encode(JSON.stringify(value)).length <= MAX_BYTES
}

async function hash(text: string) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('')
}

async function verify(url: string, template: string, signal: AbortSignal) {
  const response = await fetch(url, { mode: 'same-origin', cache: 'no-store', redirect: 'error', signal })
  if (!response.ok || response.redirected || response.url !== url ||
      !/^text\/html\b/i.test(response.headers.get('Content-Type') ?? '')) return false
  const managed = response.headers.get('X-Artifact-Template')
  if (managed !== null) {
    await response.body?.cancel()
    return managed === template
  }
  // Preserve a leading BOM. Never parse the fetched page into the host DOM.
  const html = new TextDecoder('utf-8', { ignoreBOM: true }).decode(await response.arrayBuffer())
  const marker = '<script data-ciao-artifact-bridge'
  const tag = `${marker} data-state-template="${template}">`
  return html.includes(tag) && await hash(html.replace(tag, marker + '>')) === template
}

// One slot per scope. Invalidate on template change, even if later reverted.
function storage(key: string, template: string, save?: unknown): unknown {
  try {
    if (save === null) {
      localStorage.removeItem(key)
      return null
    }
    const now = Date.now()
    const entries: [string, number][] = []
    // Sweep on open and insertion, not on every slider movement.
    const existing = save !== undefined && localStorage.getItem(key) !== null
    let restored: unknown = null
    for (let i = existing ? -1 : localStorage.length - 1; i >= 0; i--) {
      const name = localStorage.key(i)
      if (!name?.startsWith(PREFIX)) continue
      const raw = localStorage.getItem(name)
      try {
        const entry = raw && raw.length <= MAX_BYTES + 256 && JSON.parse(raw)
        if (entry && Number.isSafeInteger(entry.time) && entry.time <= now && now - entry.time < TTL &&
            typeof entry.template === 'string' && DIGEST.test(entry.template) &&
            (name !== key || entry.template === template) && valid(entry.value)) {
          if (name === key) restored = entry.value
          else entries.push([name, entry.time])
          continue
        }
      } catch { /* Discard corrupt entries. */ }
      localStorage.removeItem(name)
    }
    if (save === undefined) return restored
    entries.sort((a, b) => b[1] - a[1])
    for (const [name] of entries.slice(MAX_ENTRIES - 1)) localStorage.removeItem(name)
    localStorage.setItem(key, JSON.stringify({ time: now, template, value: save }))
  } catch { /* Storage may be disabled or full. */ }
  return null
}

/** Mount before load. Key the iframe by workspace/chat/path and preview URL.
 * A WindowProxy survives navigation, so never reissue a port on a second load. */
export function useArtifactState(frame: Ref<HTMLIFrameElement | undefined>, scope: () => string | undefined) {
  watch(frame, (el, _, cleanup) => {
    const id = scope()
    if (!el || !id || !el.src || typeof MessageChannel === 'undefined') return
    const url = new URL(el.src)
    url.hash = ''
    if (url.origin !== location.origin || url.username || url.password ||
        !(url.pathname === '/api/workspace-html' || /^\/api\/artifacts\/[^/]+\/preview$/.test(url.pathname)) ||
        url.searchParams.has('thumbnail')) return
    const controller = new AbortController()
    let port: MessagePort | undefined
    function close() {
      controller.abort()
      port?.close()
    }
    const current = () => {
      return !controller.signal.aborted && frame.value === el && scope() === id &&
        el.src.split('#')[0] === url.href && !el.hasAttribute('srcdoc')
    }
    const load = () => {
      if (port || !current()) return close()
      const channel = new MessageChannel()
      port = channel.port1
      port.onmessage = async ({ data }) => {
        channel.port1.onmessage = null
        if (!current() || data?.type !== 'open' || data.url !== url.href ||
            typeof data.template !== 'string' || !DIGEST.test(data.template)) return close()
        const template = data.template
        try {
          if (!await verify(url.href, template, controller.signal)) return close()
          const key = PREFIX + await hash(id)
          if (!current()) return close()
          channel.port1.onmessage = ({ data }) => {
            if (current() && data?.type === 'save' && valid(data.value)) storage(key, template, data.value)
          }
          channel.port1.postMessage({ type: 'restore', value: storage(key, template) })
        } catch { close() }
      }
      // Only the empty bootstrap crosses the opaque-origin window boundary.
      el.contentWindow?.postMessage({ type: 'ciao:state-port' }, '*', [channel.port2])
    }
    const stop = watch(scope, close, { flush: 'sync' })
    el.addEventListener('load', load)
    cleanup(() => {
      stop()
      close()
      el.removeEventListener('load', load)
    })
  }, { immediate: true, flush: 'post' })
}
