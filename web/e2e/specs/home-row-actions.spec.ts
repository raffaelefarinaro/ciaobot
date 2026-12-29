import { expect, test, type Page } from '@playwright/test'
import { boot, isolate } from '../support/app'

/**
 * Home's chat rows offer Mark read/unread and Archive while hovered or focused
 * from the keyboard. Only a real layout shows that they replace the time
 * without moving the row, and only a real browser has the focus order.
 */
const ROW = '.home-chat-row'
const open = async (page: Page, id: string) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await isolate(page, `home-row-actions-${id}`)
  await boot(page, '/', '.home-chat-item')
}
const idle = (page: Page) => page.locator(`.home-tier:not(.home-tier--working) ${ROW}`)

test('hovering a row swaps the time for its actions without moving anything', async ({ page }, info) => {
  await open(page, info.testId)
  const row = idle(page).first()
  const title = row.locator('.home-chat-title')
  const before = [await row.boundingBox(), await title.boundingBox()]
  await expect(row.locator('.home-chat-actions')).toHaveCSS('opacity', '0')
  await row.locator('.home-chat-item').hover()
  await expect(row.locator('.home-chat-actions')).toHaveCSS('opacity', '1')
  await expect(row.getByRole('button', { name: /^Mark (un)?read/ })).toBeVisible()
  await expect(row.getByRole('button', { name: /^Archive/ })).toBeVisible()
  await expect(row.locator('.home-chat-time')).toBeHidden()
  expect([await row.boundingBox(), await title.boundingBox()]).toEqual(before)
  const [actions, main] = [await row.locator('.home-chat-actions').boundingBox(), await row.locator('.list-row-main').boundingBox()]
  expect(actions!.x).toBeGreaterThanOrEqual(main!.x + main!.width)
  await page.screenshot({ path: info.outputPath('hover.png') })
})

test('arrows select a row, Tab reaches its actions and arrows go on from there', async ({ page }, info) => {
  await open(page, info.testId)
  const rows = page.locator('.home-chat-item:not([disabled])')
  await rows.first().focus()
  await page.keyboard.press('ArrowDown')
  await expect(rows.nth(1)).toBeFocused()
  await expect(page.locator(ROW).nth(1).locator('.home-chat-actions')).toHaveCSS('opacity', '1')
  await page.screenshot({ path: info.outputPath('keyboard.png') })
  await page.keyboard.press('Tab')
  await expect(page.locator(ROW).nth(1).locator('.home-chat-action').first()).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(rows.nth(2)).toBeFocused()
})

test('keyboard archive moves focus to the next chat and offers Undo', async ({ page }, info) => {
  await open(page, info.testId)
  await page.route('**/api/chats/*/archive', route => route.fulfill({ json: { ok: true } }))
  const count = await idle(page).count()
  expect(count).toBeGreaterThan(1)
  const target = idle(page).first()
  const title = await target.locator('.home-chat-title').innerText()
  const next = await idle(page).nth(1).locator('.home-chat-title').innerText()
  await target.locator('.home-chat-item').focus()
  await page.keyboard.press('Tab')
  await page.keyboard.press('Tab')
  await page.keyboard.press('Enter')
  const undo = page.locator('.toast').getByRole('button', { name: 'Undo' })
  await expect(undo).toBeVisible()
  await expect(page.getByRole('dialog', { name: 'Archive chat' })).toHaveCount(0)
  await expect(page.locator('.home-chat-title', { hasText: title })).toHaveCount(0)
  await expect(page.locator(`${ROW}:has(:focus) .home-chat-title`)).toHaveText(next)
  await undo.press('Enter')
  await expect(idle(page)).toHaveCount(count)
  await expect(page.locator('.home-chat-title', { hasText: title })).toBeVisible()
})
