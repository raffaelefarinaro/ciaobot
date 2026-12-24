import { expect, test } from '@playwright/test'
import { boot, isolate } from '../support/app'

/**
 * One row language across the app's lists: the Settings and Memory section
 * lists are sidebar rows like a chat's (the fill alone marks the open one),
 * the sidebar's lists load in that row's shape, Home's chats and the
 * Automations pages share one page-row component and one arrow-key roaming,
 * and Usage loads in the shared skeleton.
 */

test.describe('unified rows, desktop', () => {
  test.use({ viewport: { width: 1280, height: 800 } })

  test.beforeEach(async ({ page }, testInfo) => {
    await isolate(page, `unified-rows-${testInfo.workerIndex}-${testInfo.title.length}`)
  })

  test('Settings and Memory share row height, radius and selection weight', async ({ page }) => {
    await boot(page, '/settings/providers', '.settings-nav-list')
    const active = page.locator('.settings-nav-list .settings-nav-item[aria-current="page"]')
    await expect(active).toHaveCount(1)
    await expect(active).toHaveText('Providers')
    const idle = page.locator('.settings-nav-list .settings-nav-item:not([aria-current])').first()
    const weight = (el: Element) => getComputedStyle(el.querySelector('.sidebar-row-title') ?? el).fontWeight
    expect(await active.evaluate(weight)).toBe(await idle.evaluate(weight))
    expect(await active.evaluate(el => getComputedStyle(el).backgroundColor))
      .not.toBe(await idle.evaluate(el => getComputedStyle(el).backgroundColor))
    const rhythm = (el: Element) => ({
      radius: getComputedStyle(el).borderRadius,
      height: el.getBoundingClientRect().height,
    })
    const settings = await active.evaluate(rhythm)

    await page.goto('/memory/map')
    const current = page.locator('.memory-nav-list .sidebar-row[aria-current="page"]')
    await expect(current).toContainText('Map')
    expect(settings).toEqual(await current.evaluate(rhythm))
    expect(await current.evaluate(weight)).toBe('400')
  })

  test('Next up loads as sidebar rows', async ({ page }) => {
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    await page.route('**/api/schedules**', async route => { await held; await route.continue() })
    await page.goto('/schedules')
    const skeleton = page.locator('.schedules-list .sidebar-skeleton[role="status"]')
    await expect(skeleton).toHaveText('Loading automations…')
    await expect(skeleton.locator('.sidebar-row--placeholder')).toHaveCount(3)
    // The placeholder is the row's box: same height as the rows that replace it.
    expect((await skeleton.locator('.sidebar-row--placeholder').first().boundingBox())!.height).toBe(36)
    release()
    await expect(page.locator('.schedules-list .automations-next-item')).toHaveCount(3)
    await expect(skeleton).toHaveCount(0)
  })

  test('Home and the Schedules page share one row, and arrows roam both', async ({ page }) => {
    await boot(page, '/')
    const home = page.locator('.home-chat-item:not(.home-chat-item--insight)').first()
    await expect(home).toHaveClass(/list-row/)
    const homeBox = (await home.boundingBox())!

    await page.goto('/schedules')
    const rows = page.locator('.overview-body a.ov-item')
    await expect(rows).toHaveCount(3)
    await expect(rows.first()).toHaveClass(/list-row/)
    // The first row also draws the rule above it, so compare the second.
    expect((await rows.nth(1).boundingBox())!.height).toBe(homeBox.height)
    const end = (el: Element) => getComputedStyle(el.querySelector('.list-row-when')!).fontFamily
    expect(await rows.first().evaluate(end)).toBe(await page.locator('.schedules-list .sidebar-row-meta').first().evaluate(el => getComputedStyle(el).fontFamily))

    // Arrows from the page body roam the sidebar list first, as before; with
    // focus on a page row they move along the page.
    await rows.nth(0).focus()
    await page.keyboard.press('ArrowDown')
    await expect(rows.nth(1)).toBeFocused()
    await page.keyboard.press('ArrowRight')
    await expect(rows.nth(2)).toBeFocused()
    await page.keyboard.press('ArrowDown')
    await expect(rows.nth(2)).toBeFocused()
    await page.keyboard.press('ArrowUp')
    await expect(rows.nth(1)).toBeFocused()
  })

  test('Usage draws the shared skeleton on its first load', async ({ page }) => {
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    await page.route('**/api/stats**', async route => { await held; await route.continue() })
    await page.goto('/stats')
    await expect(page.locator('.usage-view .skeleton[role="status"]')).toHaveAttribute('aria-label', 'Loading usage')
    // The placeholder is the page's own grid and panels, not a grid of dashes
    // or three generic cards.
    await expect(page.locator('.usage-view .skeleton .usage-kpi')).toHaveCount(7)
    await expect(page.locator('.usage-kpi-value')).toHaveCount(0)
    release()
    await expect(page.locator('.usage-kpi-value')).toHaveCount(7)
    await expect(page.locator('.usage-view .skeleton')).toHaveCount(0)
  })
})

test.describe('Settings touch rows', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
  test('keeps the index tappable', async ({ page }, testInfo) => {
    await isolate(page, `settings-touch-rows-${testInfo.workerIndex}`)
    await boot(page, '/settings', '.settings-nav-list.mobile')
    const rows = page.locator('.settings-nav-list.mobile .settings-nav-item')
    await expect(rows.first()).toBeVisible()
    expect(await rows.evaluateAll(items => Math.min(...items.map(item => item.getBoundingClientRect().height)))).toBeGreaterThanOrEqual(44)
  })
})
