import { expect, test } from '@playwright/test'
import { boot, COMPOSER, isolate, openChatDetails, quiesce, TOUCH_FLOOR } from '../support/app'

test.use({ isMobile: true, hasTouch: true })

const PATCH = 'diff --git a/src/app.ts b/src/app.ts\nindex 1111111..2222222 100644\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1,2 +1,2 @@\n keep\n-old\n+new\n'

test('repository changes open in their own window on a phone and at 200% zoom', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await isolate(page, 'worktree-changes-controls')
  await page.route('**/api/chats/*/worktree-changes', route => route.fulfill({
    json: { state: 'ready', source: 'worktree', staged: '', unstaged: PATCH, untracked: [], truncated: false },
  }))
  await boot(page, '/chat/alpha-chat-1', COMPOSER)
  await openChatDetails(page)
  const section = page.locator('.chat-repo-section')
  await expect(section).toBeVisible()
  const view = section.getByRole('button', { name: 'View changes' })
  await view.click()
  const dialog = page.getByRole('dialog', { name: /^Changes/ })
  await expect(dialog.locator('.rcd-row--add')).toHaveText('+added: new')
  // The patch stays out of Chat details.
  await expect(section.locator('.rcd-diff')).toHaveCount(0)
  const refresh = dialog.getByRole('button', { name: 'Refresh' })
  const close = dialog.getByRole('button', { name: 'Close' })

  for (const width of [390, 195]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 422 })
    await quiesce(page)
    const refreshBox = await refresh.boundingBox()
    const closeBox = await close.boundingBox()
    expect(refreshBox).not.toBeNull()
    expect(closeBox).not.toBeNull()
    expect(refreshBox!.x + refreshBox!.width, `Refresh overlaps Close at ${width}px`).toBeLessThanOrEqual(closeBox!.x)
    expect(closeBox!.x + closeBox!.width, `Close stays on screen at ${width}px`).toBeLessThanOrEqual(width)
    expect(closeBox!.height, 'Close keeps a usable touch target').toBeGreaterThanOrEqual(TOUCH_FLOOR)
  }

  await close.click()
  await expect(dialog).toHaveCount(0)
  await expect(view).toBeFocused()
})
