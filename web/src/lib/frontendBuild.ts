const retryMs = 5000
const attempted = 'ciao.frontend.reload'
const cooldownMs = 60000

/** Register once per document. Keep the guard in the loaded bundle: after
 * an upgrade the server may no longer have any of this build's lazy chunks. */
export function watchFrontendBuild(safe: () => boolean, reload = () => location.reload()) {
  const current = document.querySelector<HTMLMetaElement>('meta[name="ciao-build"]')?.content
  if (!current) return // Vite dev server
  let checking = false
  let queued = false
  let stopped = false
  let pending = false
  let timer: ReturnType<typeof setTimeout> | undefined

  async function check() {
    if (stopped || document.hidden) return
    if (checking) {
      queued = true
      return
    }
    checking = true
    clearTimeout(timer)
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 10000)
    try {
      // While busy, recheck local state only. Confirm the build once more
      // when the work ends, in case the server rolled back or went offline.
      if (pending && !safe()) return
      const response = await fetch('/frontend-build.txt', {
        cache: 'no-store', redirect: 'error', signal: controller.signal,
      })
      if (!response.ok) return
      const next = await response.text()
      if (stopped || controller.signal.aborted || !/^[a-f0-9]{64}$/.test(next)) return
      pending = next !== current
      const [previous, time] = (sessionStorage.getItem(attempted) || '').split(':')
      if (!pending) {
        if (previous) sessionStorage.setItem(attempted, `:${time}`)
        return
      }
      // A stale proxy or offline navigation can return the same shell.
      // Never repeatedly reload a tab into that same build.
      if (previous === next) {
        pending = false
        return
      }
      // Also limit switches between replicas serving different releases.
      if (Date.now() - Number(time) < cooldownMs) return
      if (document.hidden || !safe()) return
      sessionStorage.setItem(attempted, `${next}:${Date.now()}`)
      stopped = true
      reload()
    } catch {
      // A restarting server or unavailable tab storage must not force a reload.
    } finally {
      checking = false
      clearTimeout(timeout)
      if (!stopped && !document.hidden && (pending || queued)) timer = setTimeout(check, queued ? 0 : retryMs)
      queued = false
    }
  }

  const events = ['pageshow', 'online', 'ciao:events-connected', 'ciao:server-ready']
  for (const name of events) window.addEventListener(name, check)
  document.addEventListener('visibilitychange', check)
  return () => {
    stopped = true
    clearTimeout(timer)
    for (const name of events) window.removeEventListener(name, check)
    document.removeEventListener('visibilitychange', check)
  }
}
