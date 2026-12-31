import { expect, test } from '@playwright/test'
import { snapshot } from '../../src/test/agUiFixtures'
import { boot, COMPOSER, fixtureWrites, isolate, seedInbox } from '../support/app'

test('reply shortcuts respect typing and send the visible choice with its revision', async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await isolate(page, `reply-suggestion-${info.workerIndex}`)
  const id = 'alpha-chat-1'
  const frames: string[] = []
  page.on('websocket', socket => {
    if (new URL(socket.url()).pathname !== `/ws/chat/${id}`) return
    socket.on('framesent', ({ payload }) => {
      if (typeof payload === 'string' && payload.includes('reply_suggestion_revision')) frames.push(payload)
    })
  })
  const revision = 'b'.repeat(32)
  await seedInbox(page, { chats: { [id]: {
    title: 'Review changes', reply_suggestions: { revision, items: [
      { reply: 'Leave it.' }, { command: 'review', description: 'Review changes locally.' },
    ] },
  } } })
  await page.route(`**/api/chats/${id}/messages*`, route => route.fulfill({ json: {
    events: snapshot([
      { i: 0, role: 'user', turn_index: 0, content: 'What changed?' },
      { i: 1, role: 'assistant', phase: 'final_answer', content: 'The fix is ready to review.' },
    ]),
    total: 2, offset: 0, limit: 50, hasMore: false, nextOffset: null,
  } }))
  await boot(page, `/chat/${id}`, COMPOSER)
  const composer = page.locator(COMPOSER).first()
  const command = page.locator('.reply-choices button[aria-keyshortcuts="2"]')
  await expect(command).toBeInViewport()
  await composer.press('2')
  await expect(composer).toHaveValue('2')
  await expect(command).toBeHidden()
  await composer.fill('')
  await composer.blur()
  await expect(command).toBeInViewport()
  expect(frames).toHaveLength(0)
  await page.keyboard.press('2')
  await expect.poll(() => frames.length).toBe(1)
  expect(JSON.parse(frames[0])).toMatchObject({
    messages: [{ content: '/review' }],
    forwardedProps: { ciao: { reply_suggestion_revision: revision, reply_suggestion_index: 1 } },
  })
  await expect(command).toBeHidden()
})

// A late result can arrive on another device while the composer is focused.
// Exercise the real events socket, chat list refresh and narrow chat layout.
test('archive suggestion leaves typing alone and disappears when another device dismisses it', async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await isolate(page, `archive-suggestion-${info.workerIndex}`)
  const id = 'alpha-chat-1'
  await seedInbox(page, { chats: { [id]: { title: 'Launch email' } } })
  await page.route(`**/api/chats/${id}/messages*`, route => route.fulfill({ json: {
    events: snapshot([
      { i: 0, role: 'user', turn_index: 0, content: 'Schedule the approved email for Tuesday at 9. That’s the last thing on my list.' },
      { i: 1, role: 'assistant', phase: 'final_answer', content: 'Scheduled for Tuesday at 09:00. The launch email is ready to go.' },
    ]),
    total: 2, offset: 0, limit: 50, hasMore: false, nextOffset: null,
  } }))
  await boot(page, `/chat/${id}`, COMPOSER)
  await expect(page.getByText(/Scheduled for Tuesday at 09:00/).first()).toBeVisible()
  const composer = page.locator(COMPOSER).first()
  await composer.focus()
  const keep = page.getByRole('button', { name: 'Keep open for now', exact: true })
  await expect(keep).toHaveCount(0)
  await seedInbox(page, {
    chats: { [id]: { archive_suggested: true, archive_eligible: true, last_activity_at: new Date().toISOString() } },
    events: [{ type: 'chat_result_ready', chat_id: id, project_id: 'alpha-general', title: 'Launch email', snippet: 'Done' }],
  })
  await expect(keep).toBeInViewport()
  await expect(page.getByRole('button', { name: 'Never suggest again', exact: true })).toBeVisible()
  await expect(composer).toBeFocused()
  await expect(page.locator('.history-skeleton-stack')).toBeHidden()
  await page.screenshot({ path: info.outputPath('inline.png') })
  await keep.click({ trial: true })
  await seedInbox(page, { chats: { [id]: { archive_suggested: false, archive_eligible: false } } })
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
  await expect(keep).toHaveCount(0)
  const writes = await fixtureWrites(page)
  expect(writes.filter(w => w.path.includes('/archive'))).toEqual([])
})

test('inactive review drops a selected chat when another device resumes it', async ({ page }, info) => {
  await page.setViewportSize({ width: 1100, height: 820 })
  await isolate(page, `archive-review-${info.workerIndex}`)
  const id = 'alpha-chat-1'
  const quiet = (days: number) => {
    const last = new Date(Date.now() - days * 86_400_000).toISOString()
    return { last_activity_at: last, last_read_at: last, archive_eligible: true }
  }
  await seedInbox(page, { chats: {
    [id]: { ...quiet(33), title: 'Launch email', last_snippet: 'Scheduled for Tuesday at 09:00.' },
    'alpha-chat-2': { ...quiet(45), title: 'Train tickets', last_snippet: 'Saved the departure time to your itinerary.' },
  } })
  await boot(page, '/', 'text=Launch email')
  await page.getByRole('button', { name: 'Review 2 chats' }).click()
  const archive = page.getByRole('button', { name: 'Archive selected' })
  await expect(archive).toBeDisabled()
  const first = page.getByRole('checkbox', { name: /Launch email/ })
  await first.check()
  await expect(page.getByRole('button', { name: 'Archive 1 chat' })).toBeEnabled()
  await page.screenshot({ path: info.outputPath('review.png') })
  await seedInbox(page, {
    chats: { [id]: { ...quiet(0), archive_eligible: false } },
    events: [{ type: 'chat_result_ready', chat_id: id, project_id: 'alpha-general', title: 'Launch email', snippet: 'Updated' }],
  })
  await expect(first).toHaveCount(0)
  await expect(archive).toBeDisabled()
  const remaining = page.getByRole('checkbox', { name: /Train tickets/ })
  await expect(remaining).not.toBeChecked()

  // This time the other device's update has not yet reached our socket.
  // A conflict must retire the stale choice even after optimistic rollback.
  await remaining.check()
  const endpoint = '/api/chats/alpha-chat-2/archive'
  await page.route(`**${endpoint}`, async route => {
    await seedInbox(page, { chats: { 'alpha-chat-2': { ...quiet(0), archive_eligible: false } } })
    await route.fulfill({ status: 409, json: { error: 'Chat changed' } })
  })
  const rejected = page.waitForResponse(r => r.url().endsWith(endpoint) && r.status() === 409)
  await page.getByRole('button', { name: 'Archive 1 chat' }).click()
  const response = await rejected
  expect(response.request().postDataJSON().archive_if_unchanged).toBeTruthy()
  await expect(page.getByRole('link', { name: /Train tickets/ }).first()).toBeVisible()
  await expect(page.locator('.archive-suggestion')).toHaveCount(0)
})
