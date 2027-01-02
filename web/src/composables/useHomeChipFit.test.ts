// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fitHomeChips } from './useHomeChipFit'

// jsdom has no layout: `fits` says which step leaves the last control inside
// the bar. Real widths are covered by e2e/specs/home-composer-chips.spec.ts.
function bar(fits: string[], logo = true): HTMLElement {
  const el = document.createElement('div')
  el.innerHTML = `${logo ? '<svg class="composer-provider-mark"></svg>' : ''}<button></button>`
  el.getBoundingClientRect = () => ({ right: 300, width: 300 }) as DOMRect
  el.lastElementChild!.getBoundingClientRect = () =>
    ({ right: fits.includes(el.dataset.chipFit ?? '') ? 300 : 340, width: 44 }) as DOMRect
  return el
}
const phone = (matches: boolean) => vi.stubGlobal('matchMedia', () => ({ matches }))

describe('fitHomeChips', () => {
  afterEach(() => vi.unstubAllGlobals())

  it.each([
    ['both names fit', ['full', 'logo', 'logo name'], true, true, 'full'],
    ['only the logo fits', ['logo', 'logo name'], true, true, 'logo'],
    ['the folder has to go', ['logo name'], true, true, 'logo name'],
    ['nothing fits', [], true, true, 'logo name'],
    ['the model is not named yet', ['full', 'logo'], false, true, 'logo'],
    ['the model has no logo', [], true, false, 'text'],
  ])('when %s', (_case, fits, named, logo, expected) => {
    phone(true)
    const el = bar(fits, logo)
    fitHomeChips(el, named)
    expect(el.dataset.chipFit).toBe(expected)
    expect(el.dataset.chipMeasure).toBeUndefined()
  })

  it('leaves wider windows to the shared styles', () => {
    phone(true)
    const el = bar([])
    fitHomeChips(el, true)
    phone(false)
    fitHomeChips(el, true)
    expect(el.dataset.chipFit).toBeUndefined()
  })
})
