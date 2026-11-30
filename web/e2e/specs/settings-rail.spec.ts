import { expect, test, type Locator, type Page } from '@playwright/test'
import { boot, horizontalOverflow, isolate, TOUCH_FLOOR } from '../support/app'

const pages = [
  ['/settings', 'Current engine'],
  ['/settings/appearance', 'Current appearance'],
  ['/settings/access', 'Access'],
  ['/settings/providers', 'Provider status'],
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

test('the General summary stays read-only and follows pane width', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('ciao:sidebar-width', '500'))
  await page.setViewportSize({ width: 1540, height: 900 })
  await boot(page, '/settings', '.settings-main')
  const grid = pane(page)
  const rail = grid.getByRole('complementary', { name: 'Settings summary' })
  await expect(rail.getByRole('heading', { name: 'This device' })).toBeVisible()
  await expect(rail.locator('button, a, input, select')).toHaveCount(0)
  const maintenance = grid.locator('#engine-maintenance')
  await expect(maintenance).not.toHaveAttribute('open')
  await maintenance.locator('summary').focus()
  await page.keyboard.press('Enter')
  await expect(maintenance.getByRole('heading', { name: 'This host' })).toBeVisible()
  await expect(maintenance.getByText('Log level')).toHaveCount(0)

  // Only the pane crosses the breakpoint; the viewport stays desktop-sized.
  await page.setViewportSize({ width: 1280, height: 900 })
  await expectReflow(grid, 'stacked')
  await expect(rail.getByRole('region', { name: 'Current engine' })).toBeVisible()
})

test('Keyboard shortcuts groups all bindings and changes only the displayed keys', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await boot(page, '/settings/keyboard', '#keyboard-shortcuts-title')
  const settings = page.locator('.settings-main')
  const groups = settings.locator('details')
  await expect(groups).toHaveCount(4)
  await expect(settings.locator('kbd:visible')).toHaveCount(0)
  for (const summary of await groups.locator('summary').all()) {
    await summary.focus()
    await page.keyboard.press('Enter')
  }
  await expect(settings.locator('kbd:visible')).toHaveCount(21)
  const first = settings.locator('kbd').first()
  await settings.getByLabel('Show keys for').selectOption('mac')
  await expect(first).toHaveText('⌥N')
  await settings.getByLabel('Show keys for').selectOption('pc')
  await expect(first).toHaveText('Alt+N')
  await expect(settings.getByLabel('Send a message with')).toBeVisible()
  expect((await horizontalOverflow(page)).overflow).toBeLessThanOrEqual(0)
})

test('the workspace health signal opens and focuses the shared report', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.route('**/api/workspace-health', route => route.fulfill({
    json: {
      status: 'warn',
      checks: [{ id: 'assets', status: 'warn', title: 'Asset links need repair', detail: 'One link is stale.', path: '', action: '' }],
    },
  }))
  await boot(page, '/settings', '.settings-main')
  const healthLink = page.getByRole('link', { name: '1 health issue' })
  await healthLink.focus()
  await page.keyboard.press('Enter')
  const health = page.getByRole('region', { name: 'Workspace health' })
  await expect(page).toHaveURL(/\/settings\/workspace#workspace-health$/)
  await expect(health).toBeFocused()
  await expect(health).toContainText('Asset links need repair')
})

test('Home opens an unsent troubleshooting draft only after Check errors', async ({ page }) => {
  let reportReads = 0
  let chatCreates = 0
  await page.route('**/api/runtime-issues*', route => {
    const withReport = new URL(route.request().url()).searchParams.has('report')
    if (withReport) reportReads += 1
    return route.fulfill({
      json: { workspace: 'alpha', count: 1, ...(withReport ? { draft: 'Investigate the synthetic engine error.' } : {}) },
    })
  })
  await page.route('**/api/projects/alpha-general/chats', route => {
    if (route.request().method() !== 'POST') return route.continue()
    chatCreates += 1
    expect(route.request().postDataJSON()).toEqual({ title: 'Check Ciaobot errors', mode: 'manual' })
    return route.fulfill({ json: {
      chat_id: 'engine-error-draft', project_id: 'alpha-general', title: 'Check Ciaobot errors',
      provider: 'claude', model: 'synthetic-model', mode: 'manual', session_id: '', created_at: '', archived: false,
    } })
  })
  await boot(page, '/', '.home-review-summary')
  const rail = page.locator('.home-rail')
  await expect(rail.getByText('1 engine error')).toBeVisible()
  expect(reportReads).toBe(0)
  expect(chatCreates).toBe(0)
  await expect(page).toHaveURL(/\/$/)
  await rail.getByRole('button', { name: 'Check errors' }).click()
  await expect(page).toHaveURL(/\/chat\/[^/]+$/)
  await expect(page.locator('.chat-panel textarea.chat-input')).toHaveValue('Investigate the synthetic engine error.')
  expect(reportReads).toBe(1)
  expect(chatCreates).toBe(1)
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
