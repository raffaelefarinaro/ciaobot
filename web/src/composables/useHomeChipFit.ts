import { onBeforeUnmount, onMounted, watch, type Ref } from 'vue'

/**
 * How Home's project and model chips share a phone's composer bar, widest
 * first. The model's name is whole or replaced by its logo, so the project
 * takes the spare width; `HomeIntake.vue` styles each step by `data-chip-fit`.
 *
 * - `full`: both names, with the folder, logo and arrows
 * - `logo`: the model is its logo alone, and both arrows go
 * - `logo name`: the folder goes too, and only now may the project's name ellipsise
 * - `text`: the model has no logo to stand for it, so both labels shrink
 */
type ChipFit = 'full' | 'logo' | 'logo name' | 'text'

/** The width below which the shared composer styles tighten their chips. */
const PHONE = '(max-width: 520px)'

function overflows(bar: HTMLElement): boolean {
  const last = [...bar.children].map(child => child.getBoundingClientRect()).filter(box => box.width > 0).at(-1)
  if (!last) return false
  const style = getComputedStyle(bar)
  return last.right > bar.getBoundingClientRect().right - (parseFloat(style.paddingRight) || 0) + 0.5
}

export function fitHomeChips(bar: HTMLElement, modelNamed: boolean): void {
  if (!window.matchMedia?.(PHONE).matches) {
    delete bar.dataset.chipFit
    return
  }
  const logo = !!bar.querySelector('.composer-provider-mark')
  // Until the model has a name its logo stands alone, so the chip does not
  // swap a provider name for a model name while the catalogue loads.
  const steps: ChipFit[] = !logo ? ['full', 'text'] : modelNamed ? ['full', 'logo', 'logo name'] : ['logo', 'logo name']
  bar.dataset.chipMeasure = ''
  for (const step of steps) {
    bar.dataset.chipFit = step
    if (!overflows(bar)) break
  }
  delete bar.dataset.chipMeasure
}

/**
 * Keep the chips fitted. Every trigger runs before the next paint: a change of
 * names after Vue's flush, buttons appearing or leaving, and a new bar width
 * or text size (the project's label resizes with the font).
 */
export function useHomeChipFit(bar: Ref<HTMLElement | undefined>, project: Ref<string>, model: Ref<string>, provider: Ref<string>): void {
  const fit = () => { if (bar.value) fitHomeChips(bar.value, !!model.value) }
  watch([project, model, provider], fit, { flush: 'post' })
  const controls = new MutationObserver(fit)
  const sizes = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(fit)
  onMounted(() => {
    fit()
    if (!bar.value) return
    controls.observe(bar.value, { childList: true })
    sizes?.observe(bar.value)
    const label = bar.value.querySelector('.home-intake-project .composer-chip-label')
    if (label) sizes?.observe(label)
  })
  onBeforeUnmount(() => {
    controls.disconnect()
    sizes?.disconnect()
  })
}
