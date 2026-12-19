import { ref, watch, type Ref } from 'vue'
import { usePreferredReducedMotion, useRafFn } from '@vueuse/core'

// Match iOS RingMark: close, hold, open, hold.
const travel = 1300
const halfCycle = travel + 350

export function useConnectingMark(active: Readonly<Ref<boolean>>) {
  const motion = usePreferredReducedMotion()
  const progress = ref(0)
  const { pause, resume } = useRafFn(({ timestamp }) => {
    const t = timestamp % (2 * halfCycle)
    progress.value = t < halfCycle
      ? Math.min(1, t / travel)
      : Math.max(0, 1 - (t - halfCycle) / travel)
  }, { immediate: false })
  watch([active, motion], ([visible, preference]) => {
    if (visible && preference !== 'reduce') resume()
    else {
      pause()
      progress.value = 0
    }
  }, { immediate: true })
  return progress
}
