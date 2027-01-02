import { reactive, type ObjectDirective } from 'vue'

// A symbol keeps browser observations out of serialized messages. Identity,
// never a timestamp, text match or position in history, pairs a frame to a run.
export const localPaint = Symbol('localPaint')
export type PaintSample = { ms?: number }
const pending = new WeakMap<PaintSample, Set<HTMLElement>>()

export function firstTextSample(): PaintSample | undefined {
  if (typeof requestAnimationFrame !== 'function' || typeof document === 'undefined' || document.visibilityState !== 'visible') return
  const start = performance.now()
  const sample = reactive<PaintSample>({})
  const targets = new Set<HTMLElement>()
  pending.set(sample, targets)
  const abandon = () => pending.delete(sample)
  document.addEventListener('visibilitychange', abandon, { once: true })
  // Vue binds the rendered live step (or a fast final answer) before the
  // first frame. The next frame gives the browser a chance to paint it.
  requestAnimationFrame(() => {
    if (!pending.has(sample)) return
    for (const el of targets) {
      if (!el.isConnected || !el.innerText?.trim()) continue
      const box = el.getBoundingClientRect()
      const pane = el.closest('.messages')?.getBoundingClientRect()
      if (!pane || !box.width || !box.height || box.bottom <= Math.max(0, pane.top)
        || box.top >= Math.min(innerHeight, pane.bottom) || box.right <= Math.max(0, pane.left)
        || box.left >= Math.min(innerWidth, pane.right)) continue
      requestAnimationFrame(() => {
        document.removeEventListener('visibilitychange', abandon)
        if (pending.delete(sample) && document.visibilityState === 'visible') sample.ms = performance.now() - start
      })
      return
    }
    document.removeEventListener('visibilitychange', abandon)
    abandon()
  })
  return sample
}

export const vFirstText: ObjectDirective<HTMLElement, PaintSample | undefined> = {
  mounted(el, { value }) { if (value) pending.get(value)?.add(el) },
  updated(el, { value, oldValue }) {
    if (oldValue) pending.get(oldValue)?.delete(el)
    if (value) pending.get(value)?.add(el)
  },
  unmounted(el, { value }) { if (value) pending.get(value)?.delete(el) },
}
