import { onUnmounted, watch, type WatchSource } from 'vue'
import { isHostOrigin } from '../../lib/hostOrigin'
import { hasNativeFolderPicker, pickNativeFolder } from '../../lib/nativeFolder'

export function useSetupFolderPicker(sources: WatchSource[]) {
  const available = isHostOrigin() && hasNativeFolderPicker()
  let request = 0
  const invalidate = () => { request++ }
  watch(sources, invalidate, { flush: 'sync' })
  onUnmounted(invalidate)

  // Only an unavailable bridge should open the fallback. A cancelled or
  // superseded sheet leaves the current draft and its inspection alone.
  async function pick(): Promise<string | null | undefined> {
    if (!available) return undefined
    const id = ++request
    try {
      const path = await pickNativeFolder()
      return id === request ? path : null
    } catch {
      return id === request ? undefined : null
    }
  }
  return { available, pick }
}
