import { watch, type Ref } from 'vue'
import type { useFileViewerStore } from '../stores/fileViewer'

const duration = 310
const easing = 'cubic-bezier(.2,.8,.2,1)'

// Move the real dialog so a cold image, a local blob and a cached image all
// share one transition. Reka keeps focus and the modal barrier throughout.
export function useImageChipMotion(
  store: ReturnType<typeof useFileViewerStore>,
  modal: Ref<HTMLElement | undefined>,
) {
  let active: Animation[] = []

  function cancel() {
    for (const animation of active) animation.cancel()
    active = []
  }

  function play(closing: boolean) {
    const panel = modal.value
    const backdrop = panel?.closest<HTMLElement>('.fv-backdrop')
    const chip = store.imageChip
    if (!chip?.isConnected || !panel?.isConnected || !backdrop?.animate || !panel.animate
      || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return
    const from = chip.getBoundingClientRect()
    if (!from.width || !from.height || from.bottom <= 0 || from.right <= 0
      || from.left >= window.innerWidth || from.top >= window.innerHeight) return
    // A chip can still be in the viewport while its scroll box clips it.
    for (let parent = chip.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
      const style = getComputedStyle(parent)
      if (style.overflowX === 'visible' && style.overflowY === 'visible') continue
      const clip = parent.getBoundingClientRect()
      if (style.overflowY !== 'visible' && (from.top < clip.top - 1 || from.bottom > clip.bottom + 1)) return
      if (style.overflowX !== 'visible' && (from.left < clip.left - 1 || from.right > clip.right + 1)) return
    }

    if (closing && active[0]?.playState === 'running') {
      for (const animation of active) animation.reverse()
    } else {
      cancel()
      const to = panel.getBoundingClientRect()
      if (!to.width || !to.height) return
      const x = from.left + from.width / 2 - to.left - to.width / 2
      const y = from.top + from.height / 2 - to.top - to.height / 2
      // Crop to the pill instead of stretching the photograph to its aspect ratio.
      const scale = Math.max(from.width / to.width, from.height / to.height)
      const insetX = (to.width - from.width / scale) / 2
      const insetY = (to.height - from.height / scale) / 2
      const options: KeyframeAnimationOptions = {
        duration, easing, direction: closing ? 'reverse' : 'normal',
        fill: closing ? 'both' : 'backwards',
      }
      active = [
        panel.animate([
          { transform: `translate(${x}px, ${y}px) scale(${scale})`, clipPath: `inset(${insetY}px ${insetX}px round ${from.height / scale / 2}px)` },
          { transform: 'none', clipPath: 'inset(-64px round 0px)' },
        ], options),
        backdrop.animate([{ opacity: 0 }, { opacity: 1 }], options),
      ]
    }
    return Promise.allSettled(active.map(animation => animation.finished))
  }

  // Also runs when the lazy viewer mounts after the first chip click.
  watch([modal, () => store.loadToken, () => store.imageChip], (_, __, onCleanup) => {
    onCleanup(cancel)
    void play(false)
  }, { flush: 'post' })

  return () => play(true)
}
