import { expect, test } from '@playwright/test'
import { boot, COMPOSER, horizontalOverflow, isolate } from '../support/app'

test('phone list searches open in context and return focus to the trigger', async ({ page }, info) => {
  await isolate(page, `list-search-${info.workerIndex}`)
  await page.setViewportSize({ width: 360, height: 800 })
  await page.route('**/api/artifacts?workspace=alpha', route => route.fulfill({ json: { artifacts: [] } }))
  for (const [path, label, scope] of [
    ['/', '.home-list-search', 'Chats'],
    ['/artifacts', '.filters button[aria-label="Search artifacts"]', 'Artifacts'],
    ['/schedules', 'button[aria-label="Search automations"]', 'Automations'],
  ]) {
    await boot(page, path, label)
    const trigger = page.locator(label).first()
    await trigger.focus()
    await trigger.press('Enter')
    const dialog = page.locator('.chat-search')
    await expect(dialog.getByRole('button', { pressed: true })).toHaveText(scope)
    await expect(dialog.getByRole('combobox')).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(trigger).toBeFocused()
  }
})

test('the same query moves from chat to artifacts and opens a matching automation', async ({ page }, info) => {
  await isolate(page, `search-sections-${info.workerIndex}`)
  await page.route('**/api/chats/search', route => route.fulfill({
    json: { items: [], next_cursor: null, skipped_large_transcripts: false },
  }))
  await page.route('**/api/artifacts?workspace=alpha', route => route.fulfill({
    json: { artifacts: [{ id: 'weekly', title: 'Weekly sales', summary: 'Totals', schedules: [] }] },
  }))
  await boot(page)
  await page.getByRole('button', { name: 'Search chats' }).click()
  const dialog = page.locator('.chat-search')
  const input = dialog.getByRole('combobox')
  await input.fill('weekly')
  await dialog.getByRole('button', { name: 'Artifacts', exact: true }).click()
  await expect(dialog.getByRole('option')).toContainText('Weekly sales')
  await dialog.getByRole('button', { name: 'Automations', exact: true }).click()
  await expect(input).toHaveValue('weekly')
  await expect(dialog.getByRole('option')).toContainText('Weekly review')
  await input.press('ArrowDown')
  await input.press('Enter')
  await expect(page).toHaveURL(/\/schedules\/alpha-weekly-review$/)
})

test('an empty chat search opens an editable unsent search draft', async ({ page }, info) => {
  await isolate(page, `chat-search-draft-${info.workerIndex}`)
  const searchChunks: string[] = []
  page.on('request', request => {
    if (/\/assets\/ChatSearchDialog-[^/]+\.js/.test(new URL(request.url()).pathname)) searchChunks.push(request.url())
  })
  const cursors: (string | undefined)[] = []
  await page.route('**/api/chats/search', route => {
    cursors.push(route.request().postDataJSON().cursor)
    return route.fulfill({
      json: { items: [], next_cursor: cursors.length === 1 ? 'second' : null, skipped_large_transcripts: false },
    })
  })
  await page.route('**/api/projects', async route => {
    const response = await route.fetch()
    const projects = await response.json()
    await route.fulfill({ json: projects.map((project: { name: string }) => project.name === 'General' ? { ...project, is_auto: true } : project) })
  })
  let created = 0
  await page.route('**/api/projects/alpha-general/chats', route => {
    created++
    return route.fulfill({ json: {
      chat_id: 'search-draft', project_id: 'alpha-general', title: 'Find saved chats',
      provider: 'claude', model: 'sonnet', mode: 'default', session_id: '', created_at: '', archived: false,
    } })
  })
  await boot(page)
  expect(searchChunks).toHaveLength(0)
  await page.getByRole('button', { name: 'Search chats' }).click()
  const dialog = page.getByRole('dialog', { name: 'Search chats' })
  await expect(dialog).toBeVisible()
  expect(searchChunks).toHaveLength(1)
  await dialog.getByRole('combobox').fill('storybook launch')
  await expect(dialog.getByText(/^No literal matches\./)).toBeVisible()
  expect(cursors).toEqual([undefined, 'second'])
  await expect(dialog.getByRole('button', { name: 'Check next batch' })).toHaveCount(0)
  await dialog.getByRole('button', { name: 'Ask Ciaobot to look' }).click()
  await expect(page).toHaveURL(/\/chat\/search-draft$/)
  await expect(page.locator(COMPOSER)).toHaveValue(/storybook launch/)
  await page.locator(COMPOSER).fill('Edited draft')
  await expect(page.locator(COMPOSER)).toHaveValue('Edited draft')
  expect(created).toBe(1)
})

test('saving without navigation restores focus and reopens a clean search', async ({ page }, info) => {
  await isolate(page, `chat-search-stay-${info.workerIndex}`)
  await page.route('**/api/chats/search', route => route.fulfill({
    json: { items: [], next_cursor: null, skipped_large_transcripts: false },
  }))
  await page.route('**/api/projects', async route => {
    const response = await route.fetch()
    const projects = await response.json()
    await route.fulfill({ json: projects.map((project: { name: string }) => project.name === 'General' ? { ...project, is_auto: true } : project) })
  })
  await page.route('**/api/projects/alpha-general/chats', route => route.fulfill({ json: {
    chat_id: 'search-draft', project_id: 'alpha-general', title: 'Find saved chats',
    provider: 'claude', model: 'sonnet', mode: 'default', session_id: '', created_at: '', archived: false,
  } }))
  await boot(page)
  await page.locator('#home-intake-prompt').fill('Keep my Home draft')
  const opener = page.getByRole('button', { name: 'Search chats' })
  await opener.click()
  const dialog = page.getByRole('dialog', { name: 'Search chats' })
  await dialog.getByRole('combobox').fill('old query')
  await dialog.getByRole('button', { name: 'Ask Ciaobot to look' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(opener).toBeFocused()
  await expect(page.locator('#home-intake-prompt')).toHaveValue('Keep my Home draft')
  await opener.click()
  await expect(dialog.getByRole('combobox')).toHaveValue('')
})

for (const width of [390, 195]) {
  test(`search dialog remains reachable at ${width}px`, async ({ page }, info) => {
    await isolate(page, `chat-search-layout-${width}-${info.workerIndex}`)
    await page.setViewportSize({ width, height: 844 })
    await page.route('**/api/chats/search', route => route.fulfill({
      json: { items: [], next_cursor: null, skipped_large_transcripts: false },
    }))
    await boot(page)
    const opener = page.getByRole('button', { name: 'Search chats' })
    if (!(await opener.isVisible())) await page.getByRole('button', { name: /open sidebar/i }).click()
    await opener.click()
    const dialog = page.getByRole('dialog', { name: 'Search chats' })
    await dialog.getByRole('combobox').fill('launch')
    const ask = dialog.getByRole('button', { name: 'Ask Ciaobot to look' })
    await expect(ask).toBeVisible()
    await page.evaluate(() => {
      Object.defineProperty(visualViewport, 'height', { configurable: true, value: 480 })
      visualViewport!.dispatchEvent(new Event('resize'))
    })
    await expect(page.locator('html')).toHaveClass(/keyboard-open/)
    const bounds = await dialog.boundingBox()
    expect(Math.abs(bounds!.y + bounds!.height / 2 - 240)).toBeLessThan(2)
    await page.screenshot({ path: info.outputPath('search-keyboard.png') })
    const close = dialog.getByRole('button', { name: 'Close' })
    const clear = dialog.getByRole('button', { name: 'Clear search' })
    for (const control of [close, clear, ...await dialog.locator('.search-scopes button').all()]) {
      const box = await control.boundingBox()
      expect(box!.width).toBeGreaterThanOrEqual(44)
      expect(box!.height).toBeGreaterThanOrEqual(44)
    }
    expect((await horizontalOverflow(page)).overflow).toBeLessThanOrEqual(0)
    await clear.click()
    await expect(dialog.getByRole('combobox')).toBeFocused()
    await expect(dialog.getByRole('combobox')).toHaveValue('')
    await page.keyboard.press('Escape')
    await expect(opener).toBeFocused()
  })
}
