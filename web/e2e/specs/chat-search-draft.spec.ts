import { expect, test } from '@playwright/test'
import { boot, COMPOSER, horizontalOverflow, isolate } from '../support/app'

test('phone list searches open in context and return focus to the trigger', async ({ page }, info) => {
  await isolate(page, `list-search-${info.workerIndex}`)
  await page.setViewportSize({ width: 360, height: 800 })
  await page.route('**/api/artifacts?workspace=alpha', route => route.fulfill({ json: { artifacts: [] } }))
  for (const [path, label, scope] of [
    ['/', '.pane-header .header-actions button[aria-label="Search"]:enabled', 'All'],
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
    await page.keyboard.press('Control+k')
    await expect(dialog.getByRole('button', { pressed: true })).toHaveText(scope)
    await expect(dialog.getByRole('combobox')).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(trigger).toBeFocused()
  }
})

test('phone Home shows Search while it loads and enables it once ready', async ({ page }, info) => {
  await isolate(page, `search-boot-${info.workerIndex}`)
  await page.setViewportSize({ width: 390, height: 844 })
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  await page.route(/\/api\/workspaces(\?.*)?$/, async route => { await held; await route.continue() })
  await page.goto('/')
  const search = page.locator('.pane-header .header-actions button[aria-label="Search"]')
  await expect(page.locator('.home-boot-skeleton')).toBeVisible()
  await expect(search).toBeDisabled()
  const before = await search.boundingBox()
  release()
  await expect(search).toBeEnabled()
  expect(await search.boundingBox()).toEqual(before)
  await search.click()
  await expect(page.locator('.chat-search').getByRole('combobox')).toBeFocused()
})

test('phone search keeps the field in place across results and actions', async ({ page }, info) => {
  await isolate(page, `search-stable-${info.workerIndex}`)
  await page.setViewportSize({ width: 360, height: 800 })
  await page.route('**/api/chats/search', route => route.fulfill({
    json: { items: [], next_cursor: null, skipped_large_transcripts: false },
  }))
  await page.route('**/api/artifacts?workspace=alpha', route => route.fulfill({
    json: { artifacts: [{ id: 'weekly', title: 'Weekly sales', summary: 'Totals', schedules: [] }] },
  }))
  await boot(page)
  await page.locator('.pane-header .header-actions button[aria-label="Search"]').click()
  const dialog = page.locator('.chat-search')
  const field = dialog.getByRole('combobox')
  await expect(field).toBeFocused()
  const top = (await field.boundingBox())!.y
  await expect(dialog.getByText('Weekly sales')).toBeVisible()
  await page.screenshot({ path: info.outputPath('phone-search.png') })
  await field.fill('weekly')
  await expect(dialog.getByText('Weekly review', { exact: true }).first()).toBeVisible()
  expect((await field.boundingBox())!.y).toBe(top)
  await page.screenshot({ path: info.outputPath('phone-results.png') })
  await dialog.getByRole('button', { name: 'Actions', exact: true }).click()
  await expect(field).toHaveValue('weekly')
  await field.clear()
  await expect(dialog.getByText('New task', { exact: true })).toBeVisible()
  expect((await field.boundingBox())!.y).toBe(top)
  await page.screenshot({ path: info.outputPath('phone-actions.png') })
})

test('the same query moves from All to artifacts and opens a matching automation', async ({ page }, info) => {
  await isolate(page, `search-sections-${info.workerIndex}`)
  await page.route('**/api/chats/search', route => route.fulfill({
    json: { items: [], next_cursor: null, skipped_large_transcripts: false },
  }))
  await page.route('**/api/artifacts?workspace=alpha', route => route.fulfill({
    json: { artifacts: [{ id: 'weekly', title: 'Weekly sales', summary: 'Totals', schedules: [] }] },
  }))
  await boot(page)
  await page.getByRole('searchbox', { name: 'Search', exact: true }).click()
  const dialog = page.locator('.chat-search')
  await expect(dialog.locator('.search-scopes button')).toHaveText(['All', 'Chats', 'Artifacts', 'Automations', 'Settings', 'Memory', 'Actions'])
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
    const chunk = new URL(request.url()).pathname.match(/\/assets\/(ChatSearchDialog|quickActions)-[^/]+\.js$/)
    if (chunk) searchChunks.push(chunk[1]!)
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
  await page.getByRole('searchbox', { name: 'Search', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Search', exact: true })
  await expect(dialog).toBeVisible()
  expect(searchChunks.sort()).toEqual(['ChatSearchDialog', 'quickActions'])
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
  const opener = page.getByRole('searchbox', { name: 'Search', exact: true })
  await opener.click()
  const dialog = page.getByRole('dialog', { name: 'Search', exact: true })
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
    const opener = page.getByRole('searchbox', { name: 'Search', exact: true })
    if (!(await opener.isVisible())) await page.getByRole('button', { name: /open sidebar/i }).click()
    await opener.click()
    const dialog = page.getByRole('dialog', { name: 'Search', exact: true })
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

test('Search restores the composer and can navigate from a filtered keyboard result', async ({ page }, info) => {
  await isolate(page, `quick-actions-${info.workerIndex}`)
  await boot(page, '/chat/alpha-chat-1', COMPOSER)
  const composer = page.locator(COMPOSER)
  await composer.fill('Draft stays here')
  const dialog = page.getByRole('dialog', { name: 'Search', exact: true })
  const field = dialog.getByRole('combobox')
  await page.keyboard.press('Control+k')
  await expect(field).toBeFocused()
  await expect(dialog.getByRole('group', { name: 'Quick actions' })).toBeVisible()
  await page.keyboard.press('Control+k')
  await expect(composer).toBeFocused()
  await expect(composer).toHaveValue('Draft stays here')
  await page.keyboard.press('Control+k')
  await field.fill('settings')
  await expect(dialog.getByRole('option', { name: 'Settings', selected: true })).toBeVisible()
  await field.press('Enter')
  await expect(page).toHaveURL(/\/settings/)
  await page.keyboard.press('Control+k')
  const settingsSearch = page.getByRole('dialog', { name: 'Search settings', exact: true })
  await expect(settingsSearch.getByRole('combobox')).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(settingsSearch).toHaveCount(0)
})

test('Search finds tasks and automations and returns from inline creation', async ({ page }, info) => {
  await isolate(page, `quick-actions-steps-${info.workerIndex}`)
  await boot(page)
  await page.keyboard.press('Control+k')
  const input = page.getByRole('combobox', { name: 'Search or run an action' })
  await input.fill('Feedback Tracker')
  await expect(page.getByRole('option', { name: 'Reply to Ivo in the Feedback Tracker' })).toBeVisible()
  await input.fill('Daily project briefing')
  await expect(page.getByRole('option', { name: 'Daily project briefing' })).toBeVisible()
  await input.fill('New project')
  await input.press('Enter')
  const name = page.getByRole('textbox', { name: 'New project' })
  await expect(name).toBeFocused()
  await name.press('Backspace')
  await expect(input).toHaveValue('New project')
  await expect(input).toBeFocused()
})

test('sidebar search matches Home and the palette stays anchored while filtering', async ({ page }, info) => {
  await isolate(page, `quick-position-${info.workerIndex}`)
  await boot(page)
  const home = await page.locator('.nav-links a').first().boundingBox()
  const launcher = page.locator('.sidebar-search-item')
  await expect(page.locator('.pane-header .header-actions button[aria-label="Search"]')).toHaveCount(0)
  const box = await launcher.boundingBox()
  const hint = await page.locator('.sidebar-search kbd').boundingBox()
  expect(hint!.x).toBeGreaterThan(box!.x + box!.width / 2)
  expect(hint!.x + hint!.width).toBeLessThan(box!.x + box!.width)
  expect.soft(box?.width).toBe(home?.width)
  expect.soft(box?.height).toBe(home?.height)
  await launcher.click()
  const dialog = page.locator('.chat-search')
  const top = (await dialog.boundingBox())!.y
  const input = dialog.getByRole('combobox')
  await input.fill('show')
  await expect(dialog.getByRole('option', { name: /Show or hide sidebar/ })).toBeVisible()
  expect.soft((await dialog.boundingBox())!.y).toBe(top)
  await input.fill('alpha first conversation')
  await expect(dialog.getByRole('option', { name: /alpha first conversation/i })).toBeVisible()
  expect((await dialog.boundingBox())!.y).toBe(top)
})

test('a chat search failure leaves matching commands first and usable', async ({ page }, info) => {
  await isolate(page, `quick-offline-${info.workerIndex}`)
  await page.route('**/api/chats/search', route => route.fulfill({ status: 503, json: {} }))
  await boot(page)
  await page.getByRole('searchbox', { name: 'Search', exact: true }).fill('show')
  const dialog = page.locator('.chat-search')
  const input = dialog.getByRole('combobox')
  await expect(input).toHaveValue('show')
  const action = dialog.getByRole('option', { name: /Show or hide sidebar/ })
  const error = dialog.getByRole('status')
  await expect(error).toContainText('Search could not finish. Try again.')
  expect((await error.boundingBox())!.y).toBeGreaterThan((await action.boundingBox())!.y)
  await input.press('Enter')
  await expect(dialog).toHaveCount(0)
})

test('command prefix filters locally and Enter runs the matching command', async ({ page }, info) => {
  await isolate(page, `quick-prefix-${info.workerIndex}`)
  let searches = 0
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/api/chats/search') searches++
  })
  await boot(page)
  await page.keyboard.press('Control+k')
  const input = page.locator('#chat-search-input')
  await input.fill('>')
  await expect(page.locator('.search-scopes button[aria-pressed=true]')).toHaveText('Actions')
  await expect(page.getByRole('option', { name: 'Settings' })).toBeVisible()
  await input.fill('>show')
  await expect(page.getByRole('option', { name: /Show or hide sidebar/ })).toBeVisible()
  await input.press('Enter')
  await expect(input).toHaveCount(0)
  await expect(page.locator('.sidebar.collapsed')).toBeVisible()
  expect(searches).toBe(0)
})
