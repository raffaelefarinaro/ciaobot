import type { PackageStatus } from './types'

export const UPDATE_TOAST_SEEN_KEY = 'ciao-update-toast-seen-version'
export const INSTALLED_RELEASE_KEY = 'ciao-installed-release'

const release = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/

/** Keep the highest installed release, including through a rollback. */
export function upgradedRelease(status: PackageStatus): string | null {
  const version = status.current_version
  if (!version || !release.test(version)
    || !['installer', 'bundled_app', 'uv_tool'].includes(status.mode ?? '')) return null

  const previous = localStorage.getItem(INSTALLED_RELEASE_KEY)
  if (!previous || !release.test(previous)) {
    // Before installed-version tracking, seeing this exact release offered as
    // an update is evidence this browser previously ran an older version.
    if (!previous && localStorage.getItem(UPDATE_TOAST_SEEN_KEY) === version) return version
    localStorage.setItem(INSTALLED_RELEASE_KEY, version)
    return null
  }
  const before = previous.split('.').map(Number)
  const now = version.split('.').map(Number)
  const changed = now.findIndex((part, index) => part !== before[index])
  return changed >= 0 && now[changed] > before[changed] ? version : null
}
