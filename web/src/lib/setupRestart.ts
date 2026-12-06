/** Safe destination after setup finishes on a different engine port. */

export type SetupPortDestination =
  | { kind: 'unchanged' }
  | { kind: 'unknown'; selectedPort: number | null }
  | { kind: 'desktop'; port: number }
  | { kind: 'loopback'; port: number; href: string }
  | { kind: 'mediated'; port: number; origin: string }

export interface SetupPortDestinationInput {
  /** The Ciaobot for Mac window owns its engine and reconnects by itself. */
  desktop: boolean
  /** `window.location.origin`, used only to classify how this page is served. */
  origin: string
  /** The engine's current HTTP port, from `/api/setup-status`. */
  enginePort: number | null | undefined
  /** The port chosen in the wizard. */
  selectedPort: number
}

/** A setup port is a whole TCP port number, never a string or a sentinel. */
export function isValidSetupPort(value: unknown): value is number {
  return typeof value === 'number'
    && Number.isInteger(value)
    && value >= 1
    && value <= 65535
}

function originUrl(origin: string): URL | null {
  try {
    const url = new URL(origin)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    return url
  } catch {
    return null
  }
}

function effectivePort(url: URL): number {
  if (url.port) return Number(url.port)
  return url.protocol === 'https:' ? 443 : 80
}

function isLoopbackHostname(hostname: string): boolean {
  const bare = hostname.replace(/^\[|\]$/g, '').toLowerCase()
  return bare === 'localhost' || bare === '127.0.0.1' || bare === '::1'
}

/**
 * What the restart screen may offer when setup changed the engine port.
 *
 * A direct loopback page gets a link to the same loopback host on the chosen
 * port. Anything else is mediated: a proxy, SSH tunnel, remote host or the Mac
 * app's private listener can answer on an origin the engine does not own, so
 * inventing `host:newPort` there would be wrong (and sometimes an open
 * redirect). Those cases get an explanation and, at most, a same-origin reload.
 *
 * An omitted or malformed engine port is `unknown`, never `unchanged`: the page
 * must not pretend the old origin can still be polled.
 */
export function setupPortDestination(input: SetupPortDestinationInput): SetupPortDestination {
  const { desktop, origin, enginePort, selectedPort } = input
  if (!isValidSetupPort(selectedPort)) return { kind: 'unknown', selectedPort: null }
  if (!isValidSetupPort(enginePort)) return { kind: 'unknown', selectedPort }
  if (selectedPort === enginePort) return { kind: 'unchanged' }
  if (desktop) return { kind: 'desktop', port: selectedPort }

  const url = originUrl(origin)
  if (!url || !isLoopbackHostname(url.hostname) || effectivePort(url) !== enginePort) {
    return { kind: 'mediated', port: selectedPort, origin: url?.origin ?? origin }
  }

  const target = new URL(url.origin)
  target.port = String(selectedPort)
  target.pathname = '/login'
  target.search = ''
  target.hash = ''
  return { kind: 'loopback', port: selectedPort, href: target.href }
}
