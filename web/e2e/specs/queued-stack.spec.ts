import { toolCall } from '../../src/test/agUiFixtures'
import { expect, test } from '@playwright/test'
import { boot, COMPOSER, isolate, quiesce, TOUCH_FLOOR } from '../support/app'

const CHAT_ID = 'alpha-chat-1'
const LONG = 'As we queue a lot of messages, keep a page open with the questions to answer and the things to approve, and remove them as we go so we do not miss decisions. '.repeat(3) + 'End of message.'
const QUEUE = [
  { id: 'q1', text: LONG, waiting: true, held: true },
  { id: 'q2', text: 'Yes, include it.', waiting: true, held: true },
  { id: 'q3', text: LONG, waiting: true, held: true },
  { id: 'q4', text: 'Please coordinate both merges from this chat.' },
  { id: 'q5', text: 'Merge the other one too.' },
  { id: 'q6', text: LONG },
]

for (const { width, height } of [{ width: 390, height: 844 }, { width: 1280, height: 800 }]) {
  test.describe(`long queue at ${width}px`, () => {
    const phone = width < 500
    test.use({ viewport: { width, height }, isMobile: phone, hasTouch: phone })

    test('a reply keeps two queued messages compact without manual send buttons', async ({ page }, info) => {
      await isolate(page, `queued-pair-${width}-${info.workerIndex}`)
      await boot(page, `/chat/${CHAT_ID}`, COMPOSER)
      const queue = ['Check the payments', 'Compare the totals'].map(text => ({ id: text, text }))
      await page.request.post('/__fixture__/chat-frame', { data: {
        chat_id: CHAT_ID,
        frames: [...toolCall('shell', 'sleep 300', 't1'), { type: 'CUSTOM', name: 'ciao.queue_state', value: { queue } }],
      } })
      await expect(page.locator('.queued-toggle')).toHaveText('2 queued')
      await expect(page.locator('.queued-state')).toHaveText('Sends after this reply')
      await expect(page.locator('.queued-send-all, .queued-send-now')).toHaveCount(0)
      await quiesce(page)
      await page.screenshot({ path: info.outputPath('two-streaming.png') })
    })

    test('an idle queue folds with its Send all now action, in dark', async ({ page }, info) => {
      await isolate(page, `queued-stack-idle-${width}-${info.workerIndex}`)
      await page.emulateMedia({ colorScheme: 'dark' })
      await boot(page, `/chat/${CHAT_ID}`, COMPOSER)
      await page.request.post('/__fixture__/chat-frame', { data: {
        chat_id: CHAT_ID,
        frames: [{ type: 'CUSTOM', name: 'ciao.queue_state', value: { queue: QUEUE.map(q => ({ ...q, waiting: true })) } }],
      } })
      await expect(page.locator('.queued-chip')).toHaveCount(1)
      await expect(page.locator('.queued-toggle')).toHaveText('6 queued')
      await expect(page.getByRole('button', { name: 'Send all now' })).toBeVisible()
      await quiesce(page)
      await page.screenshot({ path: info.outputPath('idle.png') })
    })

    test('leaves the transcript visible, folded and expanded', async ({ page }, info) => {
      await isolate(page, `queued-stack-${width}-${info.workerIndex}`)
      await boot(page, `/chat/${CHAT_ID}`, COMPOSER)
      await page.request.post('/__fixture__/chat-frame', { data: {
        chat_id: CHAT_ID,
        frames: [...toolCall('shell', 'sleep 300', 't1'), { type: 'CUSTOM', name: 'ciao.queue_state', value: { queue: QUEUE } }],
      } })
      const rows = page.locator('.queued-chip')
      const strip = page.locator('.queued-toggle')
      await expect(rows).toHaveCount(1)
      await expect(strip).toContainText('6 queued')
      await expect(strip).toContainText('2 waiting for you')
      await expect(page.locator(COMPOSER)).toHaveAttribute('placeholder', 'Reply and queue')
      await quiesce(page)
      await page.screenshot({ path: info.outputPath('folded.png') })

      const more = rows.first().getByRole('button', { name: 'Show more' })
      expect((await more.boundingBox())!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR)
      await more.click()
      await expect(rows.first().getByRole('button', { name: 'Show less' })).toBeVisible()
      const text = rows.first().locator('.queued-text')
      expect(await text.evaluate(el => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1)
      // The menu stays beside the opened text, not on an empty row under it.
      const textBox = (await text.boundingBox())!
      const menuBox = (await rows.first().locator('.queued-actions').boundingBox())!
      expect(menuBox.y).toBeLessThan(textBox.y + textBox.height)
      await page.screenshot({ path: info.outputPath('full-text.png') })
      await rows.first().getByRole('button', { name: 'Show less' }).click()

      await strip.click()
      await expect(rows).toHaveCount(6)
      await expect(rows.nth(1).getByRole('button', { name: 'Show more' })).toHaveCount(0)
      const list = page.locator('.queued-list')
      expect((await list.boundingBox())!.height).toBeLessThanOrEqual(height * 0.4 + 1)
      expect(await list.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true)
      await page.screenshot({ path: info.outputPath('expanded.png') })
      await rows.last().scrollIntoViewIfNeeded()
      await expect(rows.last()).toBeInViewport()
      await strip.click()
      await expect(rows).toHaveCount(1)
    })
  })
}

test('offers Show more only for text over three lines, at the current width', async ({ page }, info) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await isolate(page, `queued-stack-short-${info.workerIndex}`)
  await boot(page, `/chat/${CHAT_ID}`, COMPOSER)
  const text = 'I expected the suggestion to delete the empty chats, one of the things we added, but there is none here.\nDid you also check that the notes were moved correctly, or do we need to start that ourselves somehow today?'
  await page.request.post('/__fixture__/chat-frame', { data: {
    chat_id: CHAT_ID,
    frames: [...toolCall('shell', 'sleep 300', 't1'), { type: 'CUSTOM', name: 'ciao.queue_state', value: { queue: [{ id: 'q1', text }] } }],
  } })
  const row = page.locator('.queued-chip')
  await expect(row).toBeVisible()
  await quiesce(page)
  await page.screenshot({ path: info.outputPath('three-lines.png') })
  await expect(row.locator('.queued-expand')).toHaveCount(0)
  const shown = await row.locator('.queued-text').evaluate(el => ({
    lines: Math.round(el.clientHeight / parseFloat(getComputedStyle(el).lineHeight)),
    hidden: el.scrollHeight - el.clientHeight,
  }))
  expect(shown.lines).toBe(3)
  expect(shown.hidden).toBeLessThanOrEqual(1)

  await page.setViewportSize({ width: 390, height: 844 })
  await row.getByRole('button', { name: 'Show more' }).click()
  await expect(row.getByRole('button', { name: 'Show less' })).toBeVisible()
})
