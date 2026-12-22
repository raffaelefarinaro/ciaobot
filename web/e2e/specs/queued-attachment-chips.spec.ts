import { expect, test } from '@playwright/test'
import { boot, COMPOSER, isolate } from '../support/app'

const CHAT_ID = 'alpha-chat-1'
const FILE_COMMENT = [
  '<user-comment-reference>',
  '<reference-source>notes/plan.md (line 3)</reference-source>',
  '<quoted-text>ship on Friday</quoted-text>',
  '<user-comment>check the date</user-comment>',
  '</user-comment-reference>',
].join('\n')
const CHAT_COMMENT = [
  '<user-comment-reference>',
  '<reference-source>assistant message, paragraph 1</reference-source>',
  '<quoted-text>the answer is 4</quoted-text>',
  '<user-comment>is that right?</user-comment>',
  '</user-comment-reference>',
].join('\n')
const QUEUED_TEXT = `${FILE_COMMENT}\n${CHAT_COMMENT}\n\n[Image 1] Compare these\n\nAttached files:\n- brief.pdf: \`ciao-drop:drop_${'a'.repeat(32)}\``

test.use({ viewport: { width: 1100, height: 800 } })

test('queued messages draw the composer attachment chips instead of square thumbnails or raw markup', async ({ page }, info) => {
  await isolate(page, `queued-chips-${info.workerIndex}`)
  await page.routeWebSocket(`**/ws/chat/${CHAT_ID}`, socket => {
    socket.send(JSON.stringify({ type: 'CUSTOM', name: 'ciao.queue_state', value: { queue: [
      { id: 'q1', text: QUEUED_TEXT, images: ['upload-sample.png'], waiting: true },
    ] } }))
  })
  await boot(page, `/chat/${CHAT_ID}`, COMPOSER)

  const chip = page.locator('.queued-chip')
  await expect(chip).toBeVisible()
  await expect(chip.locator('.queued-image-thumb')).toHaveCount(0)

  const image = chip.locator('.image-preview')
  await expect(image).toHaveCount(1)
  await expect(image.locator('.image-preview-thumb')).toHaveAttribute('src', '/api/images/upload-sample.png')
  await expect(image.locator('.comment-chip-note')).toHaveText('Image 1')
  await expect(image.getByRole('button', { name: 'Open image 1' })).toBeVisible()
  await expect(image.locator('.comment-chip-remove')).toHaveCount(0)

  const comments = chip.locator('.comment-chip:not(.image-preview):not(.file-chip)')
  await expect(comments).toHaveCount(2)
  await expect(comments.nth(0).locator('.comment-chip-file')).toHaveText('notes/plan.md (line 3)')
  await expect(comments.nth(0).locator('.comment-chip-note')).toHaveText('check the date')
  await expect(comments.nth(1).locator('.comment-chip-quote')).toHaveText('"the answer is 4"')
  await expect(comments.nth(1).locator('.comment-chip-note')).toHaveText('is that right?')
  await expect(chip.locator('.file-chip')).toContainText('brief.pdf')

  await expect(chip.locator('.queued-text')).toHaveText('[Image 1] Compare these')
  await expect(chip).not.toContainText('<user-comment-reference>')
  await expect(chip).not.toContainText('Attached files:')
  await page.screenshot({ path: info.outputPath('queued-attachment-chips.png') })
})
