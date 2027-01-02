import { expect, test } from '@playwright/test'
import { COMPOSER, boot, isolate } from '../support/app'

/**
 * The sidebar never scrolls sideways. Idle project rows collapse their ⋯ and +
 * buttons to zero width; without clipping, their icon and padding spilled
 * about 10px past the row and gave the chat list a horizontal scroll.
 */
test.use({ viewport: { width: 1440, height: 900 } })

test.describe('touch tablet', () => {
  test.use({ hasTouch: true, viewport: { width: 1024, height: 768 } })
  test('project actions are visible without hover', async ({ page }) => {
    await isolate(page, 'sidebar-tablet')
    await boot(page, '/chat/alpha-chat-1', COMPOSER)
    const row = page.locator('.project-header').first()
    await expect(row.locator('.add-chat-btn')).toHaveCSS('opacity', '1')
    for (const selector of ['.add-chat-btn', '.project-actions-btn']) {
      await expect(row.locator(selector)).toBeInViewport()
      await expect(row.locator(selector)).toHaveCSS('width', '44px')
    }
  })
})

test('the sidebar chat list has nothing wider than itself, idle or hovered', async ({ page }) => {
  await isolate(page, 'sidebar-overflow')
  await boot(page, '/chat/alpha-chat-1', COMPOSER)

  const overflow = () => page.locator('.chats-scroll-area').evaluate(el => el.scrollWidth - el.clientWidth)
  expect(await overflow(), 'idle rows').toBeLessThanOrEqual(0)

  await page.locator('.project-header').first().hover()
  await expect(page.locator('.project-header').first().locator('.add-chat-btn')).toBeVisible()
  expect(await overflow(), 'a hovered project row').toBeLessThanOrEqual(0)
})
