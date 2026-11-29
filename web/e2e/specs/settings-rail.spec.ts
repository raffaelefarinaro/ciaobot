import { expect, test, type Locator, type Page } from '@playwright/test'
import { boot, horizontalOverflow, isolate, TOUCH_FLOOR } from '../support/app'

const pages = [
  ['/settings', 'This install'],
  ['/settings/appearance', 'Current appearance'],
  ['/settings/access', 'Access'],
  ['/settings/providers', 'Provider status'],
  ['/settings/advanced', 'System status'],
  ['/settings/workspaces', 'Workspace registry'],
  ['/settings/workspace', 'Workspace tools'],
  ['/settings/skills', 'Skills'],
  ['/settings/subagents', 'Subagents'],
  ['/settings/commands', 'Commands'],
  ['/settings/mcp', 'Managed by each CLI'],
  ['/schedules/alpha-daily-brief', 'Status'],
] as const

const pane = (page: Page) => page.locator('.page-grid').filter({ has: page.locator('.settings-rail, .schedule-status-rail') })

async function expectReflow(grid: Locator, layout: 'docked' | 'stacked') {
  await expect.poll(async () => grid.evaluate(el => {
    const main = el.querySelector('.page-main')!.getBoundingClientRect()
    const rail = el.querySelector('.page-rail')!.getBoundingClientRect()
    return rail.left >= main.right ? 'docked' : rail.top >= main.bottom ? 'stacked' : 'overlap'
  })).toBe(layout)
  expect(await grid.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0)
}

test.beforeEach(async ({ page }, testInfo) => {
  await isolate(page, `settings-rail-${testInfo.workerIndex}`)
})

test('every Settings page and Schedule detail dock at desktop and reflow at 200% zoom', async ({ page }) => {
  // Resizing an already-open desktop page to half its CSS viewport exercises
  // the reflow that Chromium page zoom triggers (see browser-zoom.spec.ts).
  for (const [route, title] of pages) {
    await test.step(route, async () => {
      await page.setViewportSize({ width: 1440, height: 900 })
      await boot(page, route, '.settings-rail .docked-window, .schedule-status-rail .docked-window')
      const grid = pane(page)
      const rail = grid.locator('aside')
      await expect(rail.getByRole('region', { name: title, exact: true })).toBeVisible()
      await expectReflow(grid, 'docked')
      await expect(rail).toHaveCSS('width', '280px')
      await page.setViewportSize({ width: 720, height: 450 })
      await expectReflow(grid, 'stacked')
      await expect(rail.getByRole('region', { name: title, exact: true })).toBeVisible()
      await expect(rail.getByRole('navigation', { name: 'Sections on this page' })).toBeHidden()
      expect((await horizontalOverflow(page)).overflow).toBeLessThanOrEqual(0)
    })
  }
})

test('the table of contents is keyboard operable and follows pane width', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('ciao:sidebar-width', '500'))
  await page.setViewportSize({ width: 1540, height: 900 })
  await boot(page, '/settings', '.settings-main')
  const grid = pane(page)
  const nav = grid.getByRole('navigation', { name: 'Sections on this page' })
  await expect(nav).toBeVisible()
  const first = nav.getByRole('button').first()
  const second = nav.getByRole('button').nth(1)
  await expect(first).toHaveAttribute('aria-current', 'location')
  await expect(first.locator('.docked-row-title')).toHaveCSS('text-decoration-line', 'underline')
  await expect(second.locator('.docked-row-title')).toHaveCSS('text-decoration-line', 'none')
  await first.focus()
  await page.keyboard.press('Tab')
  await expect(second).toBeFocused()
  expect(await second.evaluate(el => el.matches(':focus-visible'))).toBe(true)
  await page.keyboard.press('Enter')
  await expect(grid.locator('.settings-main .card:focus')).toContainText(await second.innerText())

  // Only the pane crosses the breakpoint; the viewport stays desktop-sized.
  await page.setViewportSize({ width: 1280, height: 900 })
  await expectReflow(grid, 'stacked')
  await expect(nav).toBeHidden()
  await expect(grid.getByRole('region', { name: 'This install' })).toBeVisible()
})

test('a keyboard-activated provider link focuses the card after it loads', async ({ page }) => {
  let allowRead!: () => void
  const held = new Promise<void>(resolve => { allowRead = resolve })
  await page.route('**/api/settings/providers', async route => {
    await held
    await route.continue()
  })
  await boot(page, '/settings/skills', '.settings-rail-assets')
  const link = page.getByRole('link', { name: /Review provider status/ })
  await link.focus()
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL(/\/settings\/providers#chat-providers$/)
  const card = page.locator('#chat-providers')
  await expect(card).toHaveCount(0)
  allowRead()
  await expect(card).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(card.getByRole('link', { name: /How models and providers work/ })).toBeFocused()
})

test.describe('touch layout', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })

  test('keeps contextual links and the last result reachable below the main content', async ({ page }) => {
    await boot(page, '/settings/workspace', '.settings-rail')
    await expectReflow(pane(page), 'stacked')
    const rail = page.locator('.settings-rail')
    await expect(rail.getByRole('navigation', { name: 'Sections on this page' })).toBeHidden()
    const skills = rail.getByRole('region', { name: 'Workspace tools' }).getByRole('link', { name: /^Skills/ })
    await expect(skills).toBeVisible()
    const box = await skills.boundingBox()
    expect(box?.height).toBeGreaterThanOrEqual(TOUCH_FLOOR)
    expect(box?.width).toBeGreaterThanOrEqual(TOUCH_FLOOR)
    await skills.tap()
    await expect(page).toHaveURL(/\/settings\/skills$/)

    await page.route('**/api/schedules', async route => {
      const response = await route.fetch()
      const schedules = await response.json()
      await route.fulfill({ response, json: schedules.map((schedule: { schedule_id: string }) =>
        schedule.schedule_id === 'alpha-daily-brief' ? { ...schedule, last_run_chat_id: 'alpha-chat-1' } : schedule
      ) })
    })
    await boot(page, '/schedules/alpha-daily-brief', '.schedule-status-rail .docked-window')
    await expectReflow(pane(page), 'stacked')
    const result = page.getByRole('region', { name: 'Status', exact: true }).getByRole('link', { name: /Open last result/ })
    expect((await result.boundingBox())?.height).toBeGreaterThanOrEqual(TOUCH_FLOOR)
    await result.tap()
    await expect(page).toHaveURL(/\/chat\/alpha-chat-1$/)
  })
})
