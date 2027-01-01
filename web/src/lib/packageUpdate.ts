import type { PackageStatus } from './types'

/** Whether this Settings page can install the newer version itself. */
export function packageUpdatable(status: PackageStatus | null): boolean {
  if (!status?.update_available) return false
  const linux = status.linux_update
  if (linux) return !!status.latest_version && !status.error && !['staging', 'waiting', 'restarting'].includes(linux.phase ?? '')
  return !['bundled_app', 'installer'].includes(status.mode ?? '')
}
