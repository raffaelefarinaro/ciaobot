import { expect, test, type Page } from '@playwright/test'
import { boot, COMPOSER, isolate, TOUCH_FLOOR } from '../support/app'
import { snapshot } from '../../src/test/agUiFixtures'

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

test('a draft follows the selected paragraph while scrolling', async ({ page }, info) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await isolate(page, `scroll-comment-${info.project.name}`)
  const content = Array.from({ length: 80 }, (_, i) => `Read paragraph ${i}.`).join('\n\n')
  await page.route('**/api/chats/alpha-chat-1/messages*', route => route.fulfill({ json: snapshot([
    { role: 'user', content: 'Read the notes.', turn_index: 0 },
    { role: 'assistant', content, turn_index: 0 },
  ]) }))
  await boot(page, '/chat/alpha-chat-1', COMPOSER)
  // Start in the settled bottom viewport. Scrolling to the middle before
  // history restoration finishes can move the selection off screen.
  const transcript = page.locator('.chat-panel .messages')
  const target = page.getByText('Read paragraph 69.', { exact: true })
  await target.waitFor()
  await page.evaluate(() => document.fonts.ready.then(() => true))
  await expect(target).toBeInViewport({ ratio: 1 })
  await expect.poll(() => transcript.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThanOrEqual(4)
  await target.evaluate(el => {
    const range = document.createRange()
    range.selectNodeContents(el)
    window.getSelection()!.removeAllRanges()
    window.getSelection()!.addRange(range)
    document.dispatchEvent(new Event('selectionchange'))
  })
  await page.getByTitle('Comment on this selection', { exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Add comment', exact: true })
  const input = dialog.locator('textarea')
  await input.fill('Keep this example.')
  const mark = transcript.locator('.comment-highlight[data-comment-id="__draft__"]')
  // The native text Range and the inline mark's line box can differ by
  // a device pixel. Check adjacency before and after the real 64px scroll.
  const gapError = async () => Math.abs((await dialog.boundingBox())!.y - await mark.evaluate(el => el.getBoundingClientRect().bottom) - 2)
  await expect.poll(gapError).toBeLessThanOrEqual(2)
  const before = await mark.evaluate(el => el.getBoundingClientRect().top)
  await transcript.evaluate(el => { el.scrollTop -= 64 })
  await expect.poll(() => mark.evaluate(el => el.getBoundingClientRect().top)).toBeCloseTo(before + 64, 0)
  await expect.poll(gapError).toBeLessThanOrEqual(2)
  await expect(input).toBeFocused()
  await expect(input).toHaveValue('Keep this example.')
  await page.screenshot({ path: info.outputPath('comment-scroll.png') })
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

test('queueing a comment on a phone leaves the toolbar unselected', async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const dialog = await openComment(page, `touch-toolbar-${info.project.name}`)
  await dialog.locator('textarea').fill('Fix this too')
  await dialog.getByRole('button', { name: 'Add comment', exact: true }).tap()
  await expect(dialog).toBeHidden()
  const chat = 'alpha-chat-1'
  await page.request.post('/__fixture__/chat-frame', { data: {
    chat_id: chat, frames: [{ type: 'RUN_STARTED', threadId: chat, runId: 'running' }],
  } })
  await page.getByRole('button', { name: 'Queue message', exact: true }).tap()
  const bar = page.locator('.chat-panel .composer-bar')
  await expect(bar.locator('.is-stop')).toBeVisible()
  // WebKit can try to move focus to the parent of the activated control.
  await bar.evaluate(element => (element as HTMLElement).focus())
  await expect(bar).not.toBeFocused()
  await page.screenshot({ path: info.outputPath('touch-toolbar.png') })
})

test('a phone Markdown selection keeps Comment fully inside the file pane and opens the composer', async ({ page }, info) => {
  await page.setViewportSize({ width: 350, height: 760 })
  await isolate(page, `file-comment-${info.project.name}`)
  await page.route('**/api/chats/beta-chat-1/file-path?*', route => route.fulfill({
    json: { path: '/synthetic/beta/pinned-report.md' },
  }))
  await page.route('**/api/workspace-file?*', route => route.fulfill({
    contentType: 'text/plain', body: '# Pinned report\n\nDictation and reading replies aloud both happen on device.',
  }))
  await boot(page, '/chat/beta-chat-1', COMPOSER)
  await page.locator('.narrow-pin-btn').tap()
  const pane = page.locator('.fv-modal .fv-main')
  await expect(pane).toBeVisible()
  await pane.locator('.fv-md p').evaluate(el => window.getSelection()!.selectAllChildren(el))
  const button = pane.getByRole('button', { name: 'Comment', exact: true })
  await expect(button).toBeInViewport({ ratio: 1 })
  const area = (await pane.boundingBox())!
  const pill = (await button.boundingBox())!
  expect(pill.x).toBeGreaterThanOrEqual(area.x)
  expect(pill.y).toBeGreaterThanOrEqual(area.y)
  expect(pill.x + pill.width).toBeLessThanOrEqual(area.x + area.width)
  expect(pill.y + pill.height).toBeLessThanOrEqual(area.y + area.height)
  await button.tap()
  await expect(page.getByRole('dialog', { name: 'Add comment', exact: true }).locator('textarea')).toBeVisible()
})

test('on touch the Comment button keeps clear of the system menu around the selection', async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await isolate(page, `touch-dock-${info.project.name}`)
  const content = Array.from({ length: 60 }, (_, i) => `Read paragraph ${i}.`).join('\n\n')
  await page.route('**/api/chats/alpha-chat-1/messages*', route => route.fulfill({ json: snapshot([
    { role: 'user', content: 'Read the notes.', turn_index: 0 },
    { role: 'assistant', content, turn_index: 0 },
  ]) }))
  await boot(page, '/chat/alpha-chat-1', COMPOSER)
  await expect(page.getByText('Read paragraph 59.', { exact: true })).toBeInViewport()
  const area = (await page.locator('.chat-panel .messages').boundingBox())!
  const button = page.getByTitle('Comment on this selection', { exact: true })
  // Select a visible paragraph near the top, the middle and the bottom of the reading area.
  for (const at of [0.15, 0.5, 0.93]) {
    const box = await page.locator('.message .message-content p').evaluateAll((els, y) => {
      const el = els.reduce((a, b) =>
        Math.abs(a.getBoundingClientRect().top - y) < Math.abs(b.getBoundingClientRect().top - y) ? a : b)
      const range = document.createRange()
      range.selectNodeContents(el)
      window.getSelection()?.removeAllRanges()
      window.getSelection()?.addRange(range)
      document.dispatchEvent(new Event('selectionchange'))
      const r = range.getBoundingClientRect()
      return { top: r.top, bottom: r.bottom }
    }, area.y + area.height * at)
    await expect(button).toBeVisible()
    const pill = (await button.boundingBox())!
    expect(pill.y >= box.bottom + 80 || pill.y + pill.height <= box.top - 80).toBe(true)
    expect(pill.y).toBeGreaterThanOrEqual(area.y)
    expect(pill.y + pill.height).toBeLessThanOrEqual(area.y + area.height)
    expect(Math.abs(pill.x + pill.width / 2 - 195)).toBeLessThan(2)
    if (at === 0.5) await info.attach('dock', { body: await page.screenshot({ path: info.outputPath('dock.png') }), contentType: 'image/png' })
  }
  await button.click()
  await expect(page.getByRole('dialog', { name: 'Add comment', exact: true })).toBeVisible()
})
