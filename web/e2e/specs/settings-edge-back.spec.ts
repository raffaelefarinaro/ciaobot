import { expect, test, type Page } from '@playwright/test'
import { boot, isolate } from '../support/app'

test.use({
  viewport: { width: 390, height: 720 }, isMobile: true, hasTouch: true,
  userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1',
})

async function swipeFromLeft(page: Page, browserName: string) {
  if (browserName === 'chromium') {
    const cdp = await page.context().newCDPSession(page)
    try {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 12, y: 340 }] })
      for (let x = 32; x <= 192; x += 20) {
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: 340 }] })
      }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    } finally { await cdp.detach() }
    return
  }

  // Playwright only exposes taps on WebKit. Dispatch WebKit TouchLists on
  // the hit-tested element, keeping the original target through touchend.
  await page.evaluate(() => {
    const doc = document as Document & {
      createTouch(view: Window, target: Element, id: number, px: number, py: number, sx: number, sy: number): Touch
      createTouchList(...touches: Touch[]): TouchList
    }
    const target = doc.elementFromPoint(12, 340)!
    function send(type: string, x: number) {
      const changedTouches = doc.createTouchList(doc.createTouch(window, target, 1, x, 340, x, 340))
      const touches = type === 'touchend' ? doc.createTouchList() : changedTouches
      target.dispatchEvent(new TouchEvent(type, {
        bubbles: true, cancelable: true, touches, targetTouches: touches, changedTouches,
      } as unknown as TouchEventInit))
    }
    send('touchstart', 12)
    for (let x = 32; x <= 192; x += 20) send('touchmove', x)
    send('touchend', 192)
  })
}

test('edge swipe follows Subagents Back, then opens the drawer from the restored index', async ({ page, browserName }, info) => {
  await isolate(page, `settings-edge-${info.workerIndex}`)
  await page.route('**/api/agent-assets**', route => route.fulfill({
    json: { subagents: [{ name: 'reviewer', description: 'Review code' }], commands: [], health: {} },
  }))
  await boot(page, '/settings', '.settings-nav-list.mobile')
  const index = page.locator('.settings-nav-list.mobile')
  const entry = index.getByRole('link', { name: 'Subagents', exact: true })
  await entry.evaluate(el => el.scrollIntoView({ block: 'center' }))
  const idle = await entry.evaluate(el => {
    const { color, backgroundColor } = getComputedStyle(el)
    return { color, backgroundColor }
  })
  // Force the emulated hover even on engines that clear it during navigation.
  await entry.hover()
  await expect(entry).toHaveCSS('background-color', idle.backgroundColor)
  await expect(entry).toHaveCSS('color', idle.color)
  const scrollTop = await index.evaluate(el => el.scrollTop)
  expect(scrollTop).toBeGreaterThan(0)
  await entry.tap()
  await expect(page).toHaveURL(/\/settings\/extensions#subagents$/)
  const back = page.locator('.settings-back')
  await expect(back).toBeInViewport()
  await expect(back).toHaveAccessibleName('Settings')
  await expect(page.locator('#subagents')).toContainText('reviewer')
  await page.screenshot({ path: info.outputPath('before.png') })

  await swipeFromLeft(page, browserName)
  await expect(page).toHaveURL(/\/settings$/)
  await expect(page.locator('.sidebar-backdrop')).toBeHidden()
  await expect(entry).not.toBeFocused()
  await expect(entry).toHaveCSS('outline-style', 'none')
  await expect(entry).toHaveCSS('background-color', idle.backgroundColor)
  await expect(entry).toHaveCSS('color', idle.color)
  await expect(entry).toBeInViewport()
  await expect(index).toHaveJSProperty('scrollTop', scrollTop)
  await page.screenshot({ path: info.outputPath('after.png') })

  await swipeFromLeft(page, browserName)
  await expect(page.locator('.sidebar-backdrop')).toBeVisible()
  await expect(page.locator('.sidebar')).toBeInViewport()
  await expect(page).toHaveURL(/\/settings$/)
  await page.screenshot({ path: info.outputPath('sidebar.png'), animations: 'disabled' })
})
