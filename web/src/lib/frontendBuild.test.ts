// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { watchFrontendBuild } from './frontendBuild'

const old = 'a'.repeat(64)
const fresh = 'b'.repeat(64)
const reload = vi.fn()
const safe = vi.fn(() => true)
const request = vi.fn(async () => new Response(fresh))
const signal = (name = 'ciao:events-connected') => window.dispatchEvent(new Event(name))
let stop: (() => void) | undefined

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('fetch', request)
  document.head.innerHTML = `<meta name="ciao-build" content="${old}">`
  stop = watchFrontendBuild(safe, reload)
})
afterEach(() => {
  stop?.()
  document.head.innerHTML = ''
  sessionStorage.clear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.clearAllMocks()
  vi.useRealTimers()
})

it.each(['online', 'pageshow', 'ciao:events-connected', 'ciao:server-ready'])('refreshes once on %s even for an unchanged app version', async event => {
  signal(event)
  signal(event)
  await vi.advanceTimersByTimeAsync(0)
  expect(request).toHaveBeenCalledExactlyOnceWith('/frontend-build.txt', expect.objectContaining({ cache: 'no-store' }))
  expect(reload).toHaveBeenCalledOnce()
  // Simulate a proxy giving the client the old HTML after reload.
  stop?.()
  stop = watchFrontendBuild(safe, reload)
  signal()
  await vi.advanceTimersByTimeAsync(15000)
  expect(reload).toHaveBeenCalledOnce()
})

it('waits for foreground and checks safety again after the network response', async () => {
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  signal()
  expect(request).not.toHaveBeenCalled()
  hidden.mockReturnValue(false)
  document.dispatchEvent(new Event('visibilitychange'))
  safe.mockReturnValue(false)
  await vi.advanceTimersByTimeAsync(10000)
  expect(request).toHaveBeenCalledOnce()
  expect(reload).not.toHaveBeenCalled()
  safe.mockReturnValue(true)
  await vi.advanceTimersByTimeAsync(5000)
  expect(request).toHaveBeenCalledTimes(2)
  expect(reload).toHaveBeenCalledOnce()
})

it('leaves the current page intact on rollback, unchanged builds, proxy errors and connection loss', async () => {
  safe.mockReturnValueOnce(false)
  request.mockResolvedValueOnce(new Response(fresh)).mockResolvedValueOnce(new Response(old))
    .mockResolvedValueOnce(new Response(fresh, { status: 503 }))
    .mockResolvedValueOnce(new Response('<html>Sign in</html>'))
    .mockRejectedValueOnce(new Error('offline'))
  signal()
  await vi.advanceTimersByTimeAsync(5000)
  for (let i = 0; i < 3; i++) {
    signal()
    await vi.advanceTimersByTimeAsync(0)
  }
  expect(request).toHaveBeenCalledTimes(5)
  expect(reload).not.toHaveBeenCalled()
})

it('ignores a delayed response after the monitor stops', async () => {
  signal()
  stop?.()
  await vi.advanceTimersByTimeAsync(5000)
  expect(reload).not.toHaveBeenCalled()
})

it('coalesces recovery signals during a stale check into one new probe', async () => {
  request.mockResolvedValueOnce(new Response(old))
  signal()
  signal('online')
  signal('ciao:server-ready')
  await vi.advanceTimersByTimeAsync(10)
  expect(request).toHaveBeenCalledTimes(2)
  expect(reload).toHaveBeenCalledOnce()
})

it('limits alternating builds even after a matching response on the new page', async () => {
  signal()
  await vi.advanceTimersByTimeAsync(0)
  stop?.()
  document.head.innerHTML = `<meta name="ciao-build" content="${fresh}">`
  stop = watchFrontendBuild(safe, reload)
  signal()
  await vi.advanceTimersByTimeAsync(0)
  request.mockResolvedValueOnce(new Response(old))
  signal()
  await vi.advanceTimersByTimeAsync(0)
  expect(reload).toHaveBeenCalledOnce()
})
