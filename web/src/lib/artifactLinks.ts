import { isAppRouteHref } from './appLinks'

/** Only explicit web URLs and the same exact routes accepted by chat.
 * Never resolve a relative reference against the authenticated preview API. */
export function artifactLink(value: unknown): string | null {
  if (typeof value !== 'string' || !value || value.length > 8192 ||
      /[\s\\\p{Cc}\p{Cf}]/u.test(value)) return null
  if (isAppRouteHref(value)) return value
  if (!/^https?:\/\/[^/?#@]+(?:[/?#]|$)/i.test(value)) return null
  try {
    const url = new URL(value)
    if (url.username || url.password) return null
    if (url.origin !== location.origin) return url.href
    const route = value.slice(value.indexOf('://') + 3).replace(/^[^/?#]+/, '') || '/'
    return isAppRouteHref(route) ? route : null
  } catch {
    return null
  }
}
