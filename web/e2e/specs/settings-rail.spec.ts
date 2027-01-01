import { expect, test, type Locator, type Page } from '@playwright/test'
import { boot, horizontalOverflow, isolate, searchSettings, TOUCH_FLOOR } from '../support/app'

const pages = [
  ['/schedules/alpha-daily-brief', 'Status'],
] as const

const pane = (page: Page) => page.locator('.page-grid').filter({ has: page.locator('.schedule-status-rail') })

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

test('remote Mac keeps global and shared bindings separate and opens the local preferences', async ({ page }, info) => {
  await page.setViewportSize({ width: 1440, height: 960 })
  await page.addInitScript(() => {
    const snapshot = {
      v: 1, notifications: null, startAtSignIn: { enabled: true, retry: null, detail: '' },
      keepAwake: true, showInMenuBar: true, hideDockIcon: false,
      widgetWorkspace: { choices: ['Personal', 'Work'], selected: null },
      updates: { available: true, automatic: true, canCheck: true, reason: '' },
      newChatShortcut: {
        selected: 'option-command-k', available: true,
        choices: [{ id: 'option-command-k', title: '⌥⌘K' }, { id: 'option-command-j', title: '⌥⌘J' }, { id: 'off', title: 'Off' }],
      },
    }
    Object.assign(window, {
      __CIAOBOT_DESKTOP__: true,
      ciaobotNative: { serverLabel: async () => 'Office Mac mini' },
      webkit: { messageHandlers: { ciaobotAppSettings: {
        postMessage: async ({ op, id }: { op: string; id: string }) => {
          if (op === 'setNewChatShortcut') snapshot.newChatShortcut.selected = id
          return structuredClone(snapshot)
        },
      } } },
    })
  })
  await boot(page, '/settings#settings-keyboard-shortcuts', '#mac-global-shortcut')
  const local = page.getByRole('group', { name: 'New chat from anywhere' })
  await expect(local).toBeVisible()
  await local.getByText('⌥⌘J').click()
  await expect(local.getByText('⌥⌘J')).toHaveAttribute('aria-pressed', 'true')
  await page.screenshot({ path: info.outputPath('remote-mac-shortcuts.png') })
  const found = await searchSettings(page, 'new chat')
  await expect(found).toHaveCount(2)
  await found.filter({ hasText: /^New chat\s*Preferences/ }).click()
  await expect(page.locator('#shortcut-newChat button').first()).toBeFocused()
  await expect(page.locator('#shortcut-newChat')).toHaveClass(/settings-found/)
  await page.screenshot({ path: info.outputPath('remote-mac-search.png') })
  await page.evaluate(() => window.dispatchEvent(new Event('ciaobot-open-mac-settings')))
  await expect(page.locator('.settings-heading h1')).toHaveText('This Mac')
  await expect(page.locator('#mac-global-shortcut, #restart-host')).toHaveCount(0)
  await expect(page.locator('.widget-row')).toBeVisible()
  await page.screenshot({ path: info.outputPath('remote-mac-device.png') })
  await page.getByRole('link', { name: 'Updates', exact: true }).click()
  await expect(page.locator('#updates')).toContainText('Connected server · Office Mac mini')
  await expect(page.locator('.mac-updates')).toContainText('Ciaobot for Mac')
  await page.screenshot({ path: info.outputPath('remote-mac-updates.png') })
  await (await searchSettings(page, 'source checkout')).filter({ hasText: /Source checkout.*System.*Server/ }).click()
  await expect(page.locator('.checkout-field input')).toBeFocused()
  await expect(page.locator('#settings-this-mac')).toHaveCount(0)
})

test('search opens the correct workspace asset without starting an edit', async ({ page }) => {
  await page.route('**/api/admin/skills?*', route => route.fulfill({ json: {
    skills: [{ name: 'monthly-summary', label: 'custom', content: 'Read the previous month.' }],
  } }))
  // From Home, where no Settings page has read the workspace's assets.
  await boot(page)
  await (await searchSettings(page, 'monthly-summary')).filter({ hasText: /monthly-summary.*Skills/ }).click()
  await expect(page).toHaveURL(/\/settings\/extensions#skills$/)
  await expect(page.locator('.skill-row.expanded')).toBeFocused()
  await expect(page.locator('.skill-row.expanded')).toContainText('Read the previous month.')
})

test('search expands Developer for a checkout action without executing it', async ({ page }) => {
  await page.route('**/api/local/status', route => route.fulfill({
    json: { restart_only: false, git_repo: true, dirty: false, branch: 'main' },
  }))
  await boot(page, '/settings', '.settings-main')
  await (await searchSettings(page, 'sync with remote')).filter({ hasText: /Sync with Remote.*Server/ }).click()
  await expect(page.locator('.developer-toggle')).toHaveAttribute('aria-expanded', 'true')
  await expect(page.locator('#program-sync')).toBeFocused()
  await expect(page.getByRole('dialog')).toHaveCount(0)
})

test('desktop shows one copy of the resources and groups language with appearance', async ({ page }, info) => {
  await page.setViewportSize({ width: 1440, height: 960 })
  await boot(page, '/settings#interface-language', '#interface-language')
  await expect(page.locator('#appearance')).toBeVisible()
  await page.screenshot({ path: info.outputPath('desktop-appearance.png') })
  await page.getByRole('link', { name: 'About Ciaobot', exact: true }).click()
  for (const path of ['features.html', 'companions.html', '/releases']) {
    await expect(page.locator(`a[href$="${path}"]`)).toHaveCount(1)
  }
  await (await searchSettings(page, 'workspace 7')).filter({ hasText: /Switch to workspace 7/ }).click()
  await expect(page.locator('#shortcut-workspace7 button').first()).toBeFocused()
  await expect(page.locator('#shortcut-workspace7')).toHaveClass(/settings-found/)
})

test('Schedule detail docks at desktop and reflow at 200% zoom', async ({ page }) => {
  // Resizing an already-open desktop page to half its CSS viewport exercises
  // the reflow that Chromium page zoom triggers (see browser-zoom.spec.ts).
  for (const [route, title] of pages) {
    await test.step(route, async () => {
      await page.setViewportSize({ width: 1440, height: 900 })
      await boot(page, route, '.schedule-status-rail .docked-window')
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

test('search finds a control and keyboard activation opens just its section', async ({ page }) => {
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  await page.route('**/api/auth/settings', async route => {
    await held
    await route.fulfill({ json: { on_host: false, password_configured: true } })
  })
  await page.setViewportSize({ width: 1440, height: 900 })
  await boot(page, '/settings', '.settings-main')
  await expect(page.locator('h1')).toHaveText('Appearance & language')
  await expect(page.locator('.settings-rail')).toHaveCount(0)
  const launcher = page.getByRole('searchbox', { name: 'Search', exact: true })
  await launcher.fill('password')
  const dialog = page.locator('.chat-search')
  await expect(dialog.getByRole('button', { pressed: true })).toHaveText('Settings')
  await expect(dialog.getByRole('option').first()).toContainText('Password')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await expect(page.locator('#password')).toBeVisible()
  await expect(page.locator('.settings-heading h1')).toBeFocused()
  release()
  await expect(page.locator('#auth-current-password')).toBeFocused()
  await expect(page.locator('#auth-current-password')).toBeInViewport()
  await expect(page.locator('#appearance')).toHaveCount(0)
  await page.setViewportSize({ width: 720, height: 450 })
  await expect(page.locator('.settings-back')).toBeVisible()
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
  const healthLink = page.getByRole('link', { name: /1 health issue/ })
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
    expect(route.request().postDataJSON()).toEqual({ title: 'Check Ciaobot errors', mode: 'normal' })
    return route.fulfill({ json: {
      chat_id: 'engine-error-draft', project_id: 'alpha-general', title: 'Check Ciaobot errors',
      provider: 'claude', model: 'synthetic-model', mode: 'normal', session_id: '', created_at: '', archived: false,
    } })
  })
  await boot(page, '/', '.home-review-summary')
  const rail = page.locator('.home-review-summary')
  const glanceToggle = page.getByRole('button', { name: 'At a glance', exact: true })
  if (await glanceToggle.isVisible()) await glanceToggle.press('Enter')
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
  await boot(page, '/settings/extensions', '#skills')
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
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1' })

  test('searches Settings from both phone layers and keeps the schedule result reachable', async ({ page }, info) => {
    await boot(page, '/settings', '.settings-nav-list.mobile')
    await expect(page.getByRole('link', { name: /Keyboard shortcuts|This Mac/ })).toHaveCount(0)
    await page.screenshot({ path: info.outputPath('phone-index.png') })
    const search = page.getByRole('button', { name: 'Search settings' })
    await search.tap()
    const dialog = page.locator('.chat-search')
    await expect(dialog.getByRole('button', { pressed: true })).toHaveText('Settings')
    await dialog.getByRole('combobox').fill('font')
    const entry = dialog.getByRole('option', { name: /Font size.*Appearance/ })
    expect((await entry.boundingBox())?.height).toBeGreaterThanOrEqual(TOUCH_FLOOR)
    await entry.tap()
    await expect(page.locator('#font-size')).toHaveClass(/settings-found/)
    expect((await search.boundingBox())?.height).toBeGreaterThanOrEqual(TOUCH_FLOOR)
    await page.screenshot({ path: info.outputPath('phone-appearance.png') })
    await page.locator('.settings-back').tap()
    await expect(page.getByRole('link', { name: 'Appearance & language', exact: true })).toBeFocused()
    expect(await page.evaluate(() => history.state.back)).not.toBe('/settings')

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
