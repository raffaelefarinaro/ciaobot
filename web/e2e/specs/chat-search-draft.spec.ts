import { expect, test } from '@playwright/test'
import { boot, COMPOSER, horizontalOverflow, isolate } from '../support/app'

test('an empty chat search opens an editable unsent search draft', async ({ page }, info) => {
  await isolate(page, `chat-search-draft-${info.workerIndex}`)
  await page.route('**/api/chats/search', route => route.fulfill({
    json: { items: [], next_cursor: null, skipped_large_transcripts: false },
  }))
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
  await page.getByRole('button', { name: 'Search chats' }).click()
  const dialog = page.getByRole('dialog', { name: 'Search chats' })
  await dialog.getByRole('combobox').fill('storybook launch')
  await expect(dialog.getByText('No matching chats.')).toBeVisible()
  await dialog.getByRole('button', { name: 'Ask Ciaobot to look' }).click()
  await expect(page).toHaveURL(/\/chat\/search-draft$/)
  await expect(page.locator(COMPOSER)).toHaveValue(/storybook launch/)
  await page.locator(COMPOSER).fill('Edited draft')
  await expect(page.locator(COMPOSER)).toHaveValue('Edited draft')
  expect(created).toBe(1)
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
    const close = dialog.getByRole('button', { name: 'Close' })
    const box = await close.boundingBox()
    expect(box!.width).toBeGreaterThanOrEqual(44)
    expect(box!.height).toBeGreaterThanOrEqual(44)
    expect((await horizontalOverflow(page)).overflow).toBeLessThanOrEqual(0)
    await page.keyboard.press('Escape')
    await expect(opener).toBeFocused()
  })
}
