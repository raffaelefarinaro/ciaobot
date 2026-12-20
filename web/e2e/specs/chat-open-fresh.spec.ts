import { snapshot } from '../../src/test/agUiFixtures'
import { expect, test } from '@playwright/test'
import { boot, COMPOSER, isolate } from '../support/app'

// Opening a chat whose turn finished while another chat was open must not
// paint the transcript left in memory from the last visit (it ends on the
// user's message, no reply) while the fresh history is on its way. The client
// here still believes the turn runs (the events snapshot keeps listing it),
// which is the case where the live UI used to put that stale tail on screen.
for (const refreshList of [false, true]) {
  test(`reopening a finished chat ${refreshList ? 'after' : 'before'} the list refresh shows loading, then the reply`, async ({ page, browserName }, testInfo) => {
    await checkReopen(page, browserName, testInfo.workerIndex, refreshList)
  })
}

async function checkReopen(page: import('@playwright/test').Page, browserName: string, workerIndex: number, refreshList: boolean) {
  test.skip(browserName === 'webkit', 'Home with a running chat stalls headless WebKit')
  await page.setViewportSize({ width: 1280, height: 800 })
  await isolate(page, `chat-open-fresh-${workerIndex}`)
  const PROMPT = 'yes install with the new model'
  const REPLY = 'Installed, and the new model is live.'
  let finished = false
  const earlier = Array.from({ length: 6 }, (_, index) => ({
    role: index % 2 ? 'assistant' : 'user',
    content: `Conversation message ${index + 1}`,
    timestamp: '2026-11-01T12:00:00Z',
    ...(index % 2 ? {} : { turn_index: index / 2 }),
  }))
  // The engine's paginated envelope, rows carrying their absolute index.
  const page50 = (rows: object[]) => ({
    events: snapshot(rows.map((row, i) => ({ ...row, i }))), total: rows.length, offset: 0, limit: 50, hasMore: false, nextOffset: null,
  })
  await page.route('**/api/chats/alpha-chat-1/messages*', async route => {
    const rows = [...earlier, { role: 'user', content: PROMPT, timestamp: '2026-11-01T12:10:00Z', turn_index: 3 }]
    if (!finished) return route.fulfill({ json: page50(rows) })
    // A busy engine: the fresh history takes a while.
    await new Promise(resolve => setTimeout(resolve, 1500))
    await route.fulfill({ json: page50([...rows, { role: 'assistant', content: REPLY, sent_at: '2026-11-01T12:20:00Z', phase: 'final_answer' }]) })
  })
  await page.route('**/api/chats?active_only=1', async route => {
    const response = await route.fetch()
    const chats = await response.json() as Array<{ chat_id: string; last_activity_at?: string }>
    if (finished && refreshList) {
      for (const chat of chats) if (chat.chat_id === 'alpha-chat-1') chat.last_activity_at = '2026-11-01T12:20:01Z'
    }
    await route.fulfill({ response, json: chats })
  })
  await page.request.post('/__fixture__/streams', { data: { chat_ids: ['alpha-chat-1'] } })
  await boot(page, '/chat/alpha-chat-1', COMPOSER)
  const transcript = page.locator('.chat-panel .messages')
  await expect(transcript.getByText(PROMPT)).toBeVisible()

  await page.getByRole('link', { name: /alpha second conversation/ }).first().click()
  await expect(page).toHaveURL(/\/chat\/alpha-chat-2$/)

  // The turn ends. A quick switch can beat even the chat list update.
  finished = true
  if (refreshList) {
    const listed = page.waitForResponse(response => response.url().includes('/api/chats?active_only=1'))
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
    await listed
  }

  await page.getByRole('link', { name: /alpha first conversation/ }).first().click()
  await expect(page).toHaveURL(/\/chat\/alpha-chat-1$/)
  await expect(transcript.locator('.history-skeleton-stack')).toBeVisible()
  await expect(transcript.getByText(PROMPT)).toHaveCount(0)

  // The fresh page, whose newest turn ends in its reply, is the server's word
  // that the turn is over: the reply shows at once, with no Working row, while
  // the events socket still claims the chat runs.
  await expect(transcript.getByText(REPLY)).toBeVisible()
  await expect(transcript.locator('.trace-block.live')).toHaveCount(0)
  await expect(transcript.getByText(PROMPT)).toBeVisible()
  await expect(transcript.locator('.history-skeleton-stack')).toHaveCount(0)
}
