import type { ObjectDirective } from 'vue'
import { prefersReducedMotion } from '../lib/motion'

// Only cancel our own effect: a row may also be moving under drag-sort.
const active = new WeakMap<Element, Animation>()
export function arrive(el: Element | null | undefined, from: Keyframe, duration: number) {
  if (!el?.animate) return
  active.get(el)?.cancel()
  if (prefersReducedMotion()) return
  active.set(el, el.animate([from, {}], { duration, easing: 'cubic-bezier(.16,1,.3,1)' }))
}

export function unfold(el: Element | null | undefined) {
  arrive(el, { clipPath: 'inset(0 0 100% 0)', opacity: 0.2 }, 190)
}

// Mount only on explicit disclosure, never on a data-dependent initial read.
export const vUnfold: ObjectDirective<HTMLElement, boolean | undefined> = {
  mounted(el, { value }) { if (value !== false) unfold(el) },
}

export const vStatusChange: ObjectDirective<HTMLElement, string | boolean> = {
  updated(el, { value, oldValue }) {
    if (value !== oldValue) arrive(el, { opacity: 0.35 }, 140)
  },
}

// A refresh can also remove the latest run. Only advance, never replay an
// older row or the first set of results, and ignore changes to run status.
export const vLatestRun: ObjectDirective<HTMLElement, string | undefined> = {
  updated(el, { value, oldValue }) {
    // undefined is still loading; '' is a known empty history.
    if (value && (oldValue === '' || (oldValue && Date.parse(value) > Date.parse(oldValue)))) {
      arrive(el.querySelector('[data-latest-run]'), { transform: 'translateY(8px)', opacity: 0 }, 220)
    }
  },
}

// Keep the actionable DOM and focus order current. Close the gap left by
// the removed proposal without retaining a second set of review controls.
export function reviewGap(panel: HTMLElement | null, selector: string, index: number) {
  const row = panel?.querySelectorAll(selector)[index]
  const height = row?.animate && !prefersReducedMotion() ? row.getBoundingClientRect().height : 0
  return () => {
    if (!panel || !height || panel.contains(row ?? null)) return
    const next = panel.querySelectorAll(selector)[index]
    if (next) arrive(next, { marginTop: `${height}px` }, 190)
    else arrive(panel, { paddingBottom: `${height}px` }, 190)
  }
}
