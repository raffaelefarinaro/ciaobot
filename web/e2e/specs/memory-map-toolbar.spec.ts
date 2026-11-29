import { expect, test, type Page } from '@playwright/test'
import { boot, isolate, quiesce, TOUCH_FLOOR } from '../support/app'

const toolbar = '.mm-toolbar'

async function expectAlignedControls(page: Page, { coarse, narrow }: { coarse: boolean; narrow: boolean }) {
  await quiesce(page)
  const geometry = await page.locator(toolbar).evaluate(element => {
    const box = (control: Element) => {
      const { top, width, height } = control.getBoundingClientRect()
      return { top, width, height }
    }
    const switcher = element.querySelector('[role="group"]')!
    return {
      coarse: matchMedia('(pointer: coarse)').matches,
      narrow: matchMedia('(max-width: 700px)').matches,
      track: box(switcher),
      filter: box(element.querySelector('select')!),
      buttons: [...switcher.querySelectorAll('button')].map(box),
    }
  })
  expect(geometry.coarse, 'pointer profile').toBe(coarse)
  expect(geometry.narrow, 'viewport profile').toBe(narrow)
  expect(geometry.filter.height, 'native select height matches the switch track').toBeCloseTo(geometry.track.height, 0)
  expect(geometry.filter.top, 'native select lines up with the switch track').toBeCloseTo(geometry.track.top, 0)
  if (coarse || narrow) {
    expect(geometry.buttons).toHaveLength(2)
    for (const control of [...geometry.buttons, geometry.filter]) {
      expect(control.width).toBeGreaterThanOrEqual(TOUCH_FLOOR)
      expect(control.height).toBeGreaterThanOrEqual(TOUCH_FLOOR)
    }
  }
}

test.beforeEach(async ({ page }, testInfo) => {
  await isolate(page, `map-toolbar-${testInfo.workerIndex}`)
})

test('the Map toolbar aligns native controls on desktop and after zoom reflow', async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 900 })
  await boot(page, '/memory/map', toolbar)
  await expectAlignedControls(page, { coarse: false, narrow: false })

  // As in browser-zoom.spec.ts, 200% page zoom halves the CSS viewport.
  await page.setViewportSize({ width: 600, height: 450 })
  await expectAlignedControls(page, { coarse: false, narrow: true })
})

test.describe('coarse pointer', () => {
  // Stay outside the narrow viewport rule to exercise the pointer alone.
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 1024, height: 768 } })

  test('the Map toolbar aligns native controls and preserves touch targets', async ({ page }) => {
    await boot(page, '/memory/map', toolbar)
    await expectAlignedControls(page, { coarse: true, narrow: false })
  })
})
