import { expect, test, type Page } from '@playwright/test'
import { boot, COMPOSER, isolate, TOUCH_FLOOR } from '../support/app'

test.use({ viewport: { width: 390, height: 500 }, isMobile: true, hasTouch: true })

async function openComment(page: Page, session: string) {
  await isolate(page, session)
  await boot(page, '/chat/alpha-chat-1', COMPOSER)
  await page.request.post('/__fixture__/transcript', { data: { shape: 'task-link' } })
  await page.reload()
  await page.locator('.message .message-content').first().evaluate(el => {
    const range = document.createRange()
    range.selectNodeContents(el)
    window.getSelection()?.removeAllRanges()
    window.getSelection()?.addRange(range)
    document.dispatchEvent(new Event('selectionchange'))
  })
  await page.getByTitle('Comment on this selection', { exact: true }).click()
  return page.getByRole('dialog', { name: 'Add comment', exact: true })
}

test('typing in the middle of a chat comment keeps the caret beside the new text', async ({ page }, info) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.addInitScript(() => {
    Object.assign(window, { webkit: { messageHandlers: { ciaoVoice: { postMessage() {} } } } })
  })
  const dialog = await openComment(page, `caret-${info.project.name}`)
  const input = dialog.locator('textarea')
  await expect(dialog.getByRole('button', { name: 'Dictate', exact: true })).toBeVisible()
  await input.fill('perfect merge')
  await input.evaluate(el => (el as HTMLTextAreaElement).setSelectionRange(8, 8))
  await input.pressSequentially('please ', { delay: 45 })
  await expect(input).toHaveValue('perfect please merge', { timeout: 500 })
  expect(await input.evaluate(el => (el as HTMLTextAreaElement).selectionStart)).toBe(15)
  await input.evaluate(el => (el as HTMLTextAreaElement).setSelectionRange(8, 14))
  await input.pressSequentially('now')
  await expect(input).toHaveValue('perfect now merge')
  await input.press('Backspace')
  await expect(input).toHaveValue('perfect no merge')
  expect(await input.evaluate(el => (el as HTMLTextAreaElement).selectionStart)).toBe(10)
})

test('comment action labels fit their buttons on a phone with the keyboard open', async ({ page }, info) => {
  const dialog = await openComment(page, `comment-actions-touch-${info.project.name}`)
  await dialog.locator('textarea').fill('A note')
  for (const name of ['Cancel', 'Add comment']) {
    const button = dialog.getByRole('button', { name, exact: true })
    await expect(button).toBeInViewport()
    const size = await button.evaluate(el => ({ width: el.clientWidth, contentWidth: el.scrollWidth, height: el.getBoundingClientRect().height }))
    expect(size.width).toBeGreaterThanOrEqual(size.contentWidth)
    expect(size.height).toBeGreaterThanOrEqual(TOUCH_FLOOR)
  }
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(dialog).toBeHidden()
})
