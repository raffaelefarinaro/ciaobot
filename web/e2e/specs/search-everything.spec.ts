import { expect, test, type Page } from '@playwright/test'
import { boot, COMPOSER, horizontalOverflow, isolate, TOUCH_FLOOR } from '../support/app'
import { answerSharedGraph } from '../support/memoryMap'

const dialog = (page: Page) => page.locator('.chat-search')
const field = (page: Page) => dialog(page).getByRole('combobox')
const results = (page: Page) => dialog(page).getByRole('option')
const tab = (page: Page) => dialog(page).locator('.search-scopes [aria-pressed="true"]')

test.beforeEach(async ({ page }, info) => {
  await isolate(page, `search-everything-${info.workerIndex}-${info.title}`)
  await page.route('**/api/artifacts?workspace=alpha', route => route.fulfill({ json: { artifacts: [] } }))
})

test('the shortcut and the sidebar field open the tab of the page on screen', async ({ page }) => {
  for (const [path, ready, scope] of [
    ['/', '.home-list-search', 'All'],
    ['/chat/alpha-chat-1', COMPOSER, 'All'],
    ['/settings', '.settings-main', 'Settings'],
    ['/artifacts', '.library', 'Artifacts'],
    ['/schedules', 'button[aria-label="Search automations"]', 'Automations'],
    ['/memory/map', '.mm-toolbar', 'Memory'],
    ['/project/alpha-general', '.project-tabs', 'Chats'],
  ]) {
    await test.step(path, async () => {
      await page.goto(path)
      await expect(page.locator(ready).first()).toBeAttached()
      const launcher = page.getByRole('searchbox', { name: 'Search', exact: true })
      await expect(launcher).toBeVisible()
      await page.keyboard.press('Control+k')
      await expect(tab(page)).toHaveText(scope)
      await expect(tab(page)).toBeInViewport({ ratio: 0.99 })
      await expect(field(page)).toBeFocused()
      await page.keyboard.press('Escape')
      await launcher.pressSequentially('p')
      await expect(tab(page)).toHaveText(scope)
      await expect(field(page)).toHaveValue('p')
    })
  }
})

test('a setting opens from a chat and from All, and lists its sections without a query', async ({ page }) => {
  await boot(page, '/chat/alpha-chat-1', COMPOSER)
  await page.keyboard.press('Control+k')
  await field(page).fill('font')
  const settings = dialog(page).getByRole('group', { name: 'Settings', exact: true })
  await expect(settings.getByRole('option', { name: /^Show all/ })).toBeVisible()
  await expect(settings.getByRole('option')).toHaveCount(4)
  await settings.getByRole('option', { name: /^Font size/ }).click()
  await expect(page).toHaveURL(/\/settings#appearance$/)
  await expect(page.locator('#font-size')).toHaveClass(/settings-found/)
  await expect(page.locator('#font-size button').first()).toBeFocused()

  await page.keyboard.press('Control+k')
  await expect(results(page).first()).toContainText('Appearance & language')
  await expect(results(page).filter({ hasText: 'Devices & access' })).toBeVisible()
  // On the page already open, the route does not change.
  await field(page).fill('font size')
  await expect(results(page).first()).toContainText('Font size')
  await field(page).press('ArrowDown')
  await field(page).press('Enter')
  await expect(page.locator('#font-size button').first()).toBeFocused()
})

test('a slow Settings page still takes the chosen control, unless the user has left', async ({ page }) => {
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  await page.route(/\/SettingsView-[^/]+\.js$/, async route => { await held; await route.continue() })
  await boot(page)
  await page.keyboard.press('Control+k')
  await dialog(page).getByRole('button', { name: 'Settings', exact: true }).click()
  await field(page).fill('font size')
  await results(page).first().click()
  await expect(page).toHaveURL(/\/settings#appearance$/)
  release()
  await expect(page.locator('#font-size button').first()).toBeFocused()
})

test('a project searches its own chats and archive until the filter is removed', async ({ page }) => {
  await boot(page, '/project/alpha-general', '.project-tabs')
  await page.getByRole('tab', { name: 'Chats', exact: true }).click()
  const trigger = page.getByRole('button', { name: 'Search chats and archive' })
  await trigger.click()
  const filter = dialog(page).getByRole('button', { name: /^Project: .*Remove filter/ })
  await expect(filter).toBeVisible()
  await field(page).fill('archived conversation')
  const archived = results(page).filter({ hasText: 'alpha archived conversation' })
  await expect(archived).toContainText('Archived')
  await page.keyboard.press('Escape')
  await expect(trigger).toBeFocused()

  await page.route('**/api/chats/search', route => route.fulfill({ json: {
    items: [{ chat_id: 'other', title: 'Conversation elsewhere', project_title: 'Other', archived: false, snippet: '' }],
    next_cursor: null, skipped_large_transcripts: false,
  } }))
  await page.keyboard.press('Control+k')
  await field(page).fill('conversation')
  await expect(archived).toBeVisible()
  await expect(dialog(page).getByText('Conversation elsewhere')).toHaveCount(0)
  await filter.click()
  await expect(filter).toHaveCount(0)
  await expect(field(page)).toBeFocused()
  await expect(results(page)).toHaveText(/Conversation elsewhere/)
})

test('Memory finds local and shared notes from another page and opens them in Topics', async ({ page }) => {
  await answerSharedGraph(page)
  await boot(page)
  await page.keyboard.press('Control+k')
  await dialog(page).getByRole('button', { name: 'Memory', exact: true }).click()
  await field(page).fill('team guide')
  await expect(results(page)).toContainText('Team brain · Note')
  await field(page).press('ArrowDown')
  await field(page).press('Enter')
  await expect(page).toHaveURL(/\/memory\/map$/)
  const topics = page.getByRole('region', { name: 'Topics' })
  await expect(topics.locator('.current')).toContainText('Team guide')
  await expect(topics.getByRole('searchbox')).toHaveCount(0)
  // The sidebar field filters the drawing in place, so it stays.
  await page.getByPlaceholder('Search notes, tags…').fill('zzz')
  await expect(page.getByText('No notes match these filters.')).toBeVisible()
  await page.keyboard.press('Control+k')
  await field(page).fill('launch')
  await results(page).first().click()
  await expect(topics.locator('.current')).toContainText('Launch')
  await expect(page.getByPlaceholder('Search notes, tags…')).toHaveValue('')
})

for (const locale of ['en-US', 'de-DE']) {
  test.describe(`phone in ${locale}`, () => {
    test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale })
    test('keeps every tab on one reachable row', async ({ page }, info) => {
      await boot(page, '/memory/map', '.mm-toolbar')
      await page.locator('.pane-header .header-actions button').first().tap()
      await expect(field(page)).toBeFocused()
      const buttons = await dialog(page).locator('.search-scopes button').all()
      expect(buttons).toHaveLength(7)
      await expect(tab(page)).toBeInViewport({ ratio: 0.99 })
      const row = (await buttons[0].boundingBox())!.y
      for (const button of buttons) {
        const box = (await button.boundingBox())!
        expect(box.y).toBe(row)
        expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(TOUCH_FLOOR)
        await button.tap()
        await expect(button).toHaveAttribute('aria-pressed', 'true')
        await expect(button).toBeInViewport({ ratio: 0.99 })
      }
      expect((await horizontalOverflow(page)).overflow).toBeLessThanOrEqual(0)
      await page.screenshot({ path: info.outputPath('tabs.png') })
    })
  })
}
