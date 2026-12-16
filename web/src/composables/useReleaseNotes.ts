import { watch } from 'vue'
import { useDocumentVisibility } from '@vueuse/core'
import { INSTALLED_RELEASE_KEY } from '../lib/releaseKeys'
import type { PackageStatus } from '../lib/types'

/** Only mounted in the authenticated shell, never in setup, login or Quick Entry. */
export function useReleaseNotes(status: () => PackageStatus | null) {
  const visibility = useDocumentVisibility()
  watch(() => visibility.value === 'visible' ? status() : null, async (current, _, onCleanup) => {
    const version = current?.current_version
    if (!version || !['installer', 'bundled_app', 'uv_tool'].includes(current.mode ?? '')) return
    let cancelled = false
    onCleanup(() => { cancelled = true })
    try {
      if (localStorage.getItem(INSTALLED_RELEASE_KEY) === version) return
      const { offerRelease } = await import('../lib/releaseNotes')
      if (!cancelled) await offerRelease(version, () => cancelled)
    } catch {
      // A failed setup read or unavailable browser storage must never block startup.
    }
  }, { immediate: true, flush: 'post' })
}
