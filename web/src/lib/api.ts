import { t } from '../i18n'
import { isQuickEntryPage, QUICK_SIGN_IN_REQUIRED_EVENT } from './quickPanelBridge'

/** The JSON body an error response may carry. Every field is best-effort. */

interface ApiErrorBody {
  error?: string
  steps?: Array<{ step?: string; ok?: boolean; output?: string }>
  [key: string]: unknown
}

class ApiError extends Error {
  status?: number
  payload?: unknown

  constructor(message: string, opts?: { status?: number; payload?: unknown }) {
    super(message)
    this.name = 'ApiError'
    this.status = opts?.status
    this.payload = opts?.payload
  }
}

function onLoginPage(): boolean {
  return window.location.pathname === '/login' || window.location.pathname.startsWith('/login/')
}

function toLogin(): void {
  // The quick entry page lives in Ciaobot for Mac's New Chat panel: it shows
  // its own sign-in state instead of turning the panel into the login page.
  if (isQuickEntryPage()) {
    window.dispatchEvent(new Event(QUICK_SIGN_IN_REQUIRED_EVENT))
    return
  }
  window.location.assign('/login')
}

// Paths handed to the api wrapper are built from server state (chat ids, file
// names). Every request resolves against the page origin and refuses anything
// that would land on another host or scheme, so a crafted value can never
// turn a same-origin API call into a cross-origin one.

async function requestForm<T>(method: string, path: string, form: FormData): Promise<T> {
  const target = new URL(path, window.location.origin)
  if (!/^https?:$/.test(target.protocol) || target.origin !== window.location.origin) {
    throw new ApiError(`Blocked non-same-origin API path: ${path}`)
  }
  const headers: Record<string, string> = {}
  const opts: RequestInit = {
    method,
    credentials: 'same-origin',
    redirect: 'manual',
    headers,
    body: form,
  }
  const res = await fetch(`${target.pathname}${target.search}${target.hash}`, opts)
  if (res.status === 401) {
    const isAuthProbe = path === '/api/auth/check' || path === '/api/auth'
    if (!onLoginPage() && !isAuthProbe) {
      toLogin()
    }
    const payload = await res.json().catch(() => ({}))
    throw new ApiError(
      (payload as { error?: string })?.error || 'unauthorized',
      { status: 401, payload },
    )
  }
  const contentType = (res.headers.get('content-type') || '').toLowerCase()
  const raw = await res.text()
  const looksLikeHtml = raw.trimStart().startsWith('<!') || raw.trimStart().startsWith('<html')
  const looksLikeJson = contentType.includes('application/json') || raw.trimStart().startsWith('{') || raw.trimStart().startsWith('[')
  if (!res.ok) {
    let err: ApiErrorBody = {}
    if (looksLikeJson) {
      try {
        const parsed: unknown = JSON.parse(raw)
        if (parsed && typeof parsed === 'object') err = parsed as ApiErrorBody
      } catch { err = {} }
    }
    if (looksLikeHtml || (res.status === 404 && !err.error)) {
      throw new ApiError(
        t('API route {path} is not available on the running server yet. Use Settings → Deploy, then restart Ciaobot.').replace('{path}', () => path),
        { status: res.status, payload: err },
      )
    }
    const stepDetail = Array.isArray(err.steps)
      ? err.steps.filter((step) => step && !step.ok).map((step) =>
          step.output ? `${step.step}: ${step.output}` : step.step).join('; ')
      : ''
    const bodyDetail = !looksLikeJson ? raw.trim().slice(0, 200) : ''
    const msg = err.error || stepDetail || bodyDetail || res.statusText || `HTTP ${res.status}`
    throw new ApiError(msg, { status: res.status, payload: err })
  }
  if (looksLikeHtml || !looksLikeJson) {
    throw new ApiError(
      t('API route {path} is not available on the running server yet. Use Settings → Deploy, then restart Ciaobot.').replace('{path}', () => path),
      { status: res.status },
    )
  }
  try {
    return JSON.parse(raw) as T
  } catch {
    throw new ApiError(t('Invalid JSON from {path}').replace('{path}', () => path), { status: res.status })
  }
}

let keepalive = false

/** Requests started synchronously inside `run` finish even if the page closes.
 *  Only for small bodies: browsers refuse a keepalive request over 64 KB. */
export function withKeepalive<T>(run: () => T): T {
  keepalive = true
  try {
    return run()
  } finally {
    keepalive = false
  }
}

async function request<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  // The barrier sits here, next to the sink: resolve the caller's path against this page's origin and refuse anything
  // that would land on another host or scheme before a request can exist.
  const target = new URL(path, window.location.origin)
  if (!/^https?:$/.test(target.protocol) || target.origin !== window.location.origin) {
    throw new ApiError(`Blocked non-same-origin API path: ${path}`)
  }
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  const opts: RequestInit = {
    method,
    headers,
    credentials: 'same-origin',
    redirect: 'manual',
    // API JSON carries no Cache-Control header. Never let the browser answer
    // from its HTTP cache: a resumed PWA would render history from before the
    // reply it was just notified about.
    cache: 'no-store',
    keepalive,
    signal,
  }
  if (body !== undefined) {
    opts.body = JSON.stringify(body)
  }
  const res = await fetch(`${target.pathname}${target.search}${target.hash}`, opts)
  if (res.status === 401) {
    // Never hard-reload while already on /login: that turns a 401 into a
    // refresh loop instead of the login form the user can act on.
    // The auth store owns the signed-out redirect even if the session expired.
    const handlesAuth = path === '/api/auth/check' || path === '/api/auth' || path === '/api/auth/logout'
    if (!onLoginPage() && !handlesAuth) {
      toLogin()
    }
    const payload = await res.json().catch(() => ({}))
    throw new ApiError(
      (payload as { error?: string })?.error || 'unauthorized',
      { status: 401, payload },
    )
  }
  const contentType = (res.headers.get('content-type') || '').toLowerCase()
  const raw = await res.text()
  const looksLikeHtml = raw.trimStart().startsWith('<!') || raw.trimStart().startsWith('<html')
  const looksLikeJson = contentType.includes('application/json') || raw.trimStart().startsWith('{') || raw.trimStart().startsWith('[')
  if (!res.ok) {
    // The error body is whatever the server sent, so it is read through a
    // narrow shape rather than trusted: `error` for the message and `steps`
    // for the deploy/preflight routes that report per-step failures.
    let err: ApiErrorBody = {}
    if (looksLikeJson) {
      try {
        const parsed: unknown = JSON.parse(raw)
        if (parsed && typeof parsed === 'object') err = parsed as ApiErrorBody
      } catch { err = {} }
    }
    // A server running older code answers an unknown route with the SPA shell
    // (HTML), or a 404 with no JSON error to explain itself. Only those warrant
    // the redeploy hint: a real `404 {"error": "not found"}` has a reason worth
    // showing, and a plain-text 500 or a proxy 502/503 is a live failure — hide
    // either behind "redeploy" and the user goes and redeploys a healthy build.
    if (looksLikeHtml || (res.status === 404 && !err.error)) {
      throw new ApiError(
        t('API route {path} is not available on the running server yet. Use Settings → Deploy, then restart Ciaobot.').replace('{path}', () => path),
        { status: res.status, payload: err },
      )
    }
    const stepDetail = Array.isArray(err.steps)
      ? err.steps.filter((step) => step && !step.ok).map((step) =>
          step.output ? `${step.step}: ${step.output}` : step.step).join('; ')
      : ''
    const bodyDetail = !looksLikeJson ? raw.trim().slice(0, 200) : ''
    const msg = err.error || stepDetail || bodyDetail || res.statusText || `HTTP ${res.status}`
    throw new ApiError(msg, { status: res.status, payload: err })
  }
  if (looksLikeHtml || !looksLikeJson) {
    throw new ApiError(
      t('API route {path} is not available on the running server yet. Use Settings → Deploy, then restart Ciaobot.').replace('{path}', () => path),
      { status: res.status },
    )
  }
  try {
    return JSON.parse(raw) as T
  } catch {
    throw new ApiError(t('Invalid JSON from {path}').replace('{path}', () => path), { status: res.status })
  }
}

export const api = {
  get: <T>(path: string, signal?: AbortSignal) => request<T>('GET', path, undefined, signal),
  post: <T>(path: string, body?: unknown) => request<T>('POST', path, body),
  patch: <T>(path: string, body?: unknown) => request<T>('PATCH', path, body),
  // A body is optional because most DELETEs carry none, but `/api/tasks/{id}`
  // refuses a delete that does not present the `expected_revision` it read in the
  // request body — a route that cannot be called without one needs the client to
  // be able to send one.
  del: <T>(path: string, body?: unknown) => request<T>('DELETE', path, body),
  postForm: <T>(path: string, form: FormData) => requestForm<T>('POST', path, form),
}
