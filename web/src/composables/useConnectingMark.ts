import { ref, watch, type Ref } from 'vue'

// Match iOS RingMark: close, hold, open, hold.
const travel = 1300
const halfCycle = travel + 350

export function useConnectingMark(active: Readonly<Ref<boolean>>) {
  const progress = ref(0)
  watch(active, (visible, _, cleanup) => {
    if (!visible || !window.matchMedia) return
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)')
    let frame = 0
    function tick(timestamp: number) {
      const t = timestamp % (2 * halfCycle)
      progress.value = t < halfCycle
        ? Math.min(1, t / travel)
        : Math.max(0, 1 - (t - halfCycle) / travel)
      frame = requestAnimationFrame(tick)
    }
    function sync() {
      cancelAnimationFrame(frame)
      progress.value = 0
      if (!motion.matches) frame = requestAnimationFrame(tick)
    }
    sync()
    motion.addEventListener('change', sync)
    cleanup(() => {
      cancelAnimationFrame(frame)
      motion.removeEventListener('change', sync)
    })
  }, { immediate: true })
  return progress
}
