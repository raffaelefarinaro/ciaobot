import { expect, test, type Locator, type Page } from '@playwright/test'
import { boot, fixtureWrites, isolate, longPress, seedInbox, settled } from '../support/app'

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, reducedMotion: 'reduce' })

// Send native touch input through Chromium so hit testing, scroll arbitration
// and any click synthesized after release all go through the actual row.
async function swipe(row: Locator, direction: 'left' | 'right', label: string) {
  await row.scrollIntoViewIfNeeded()
  await settled(row)
  const box = (await row.boundingBox())!
  const page = row.page()
  const cdp = await page.context().newCDPSession(page)
  const dx = direction === 'right' ? 120 : -120
  const point = (step: number) => ({
    x: box.x + box.width / 2 + dx * (step / 8 - 0.5),
    y: box.y + box.height / 2,
  })
  try {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point(0)] })
    for (let i = 1; i <= 8; i++) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [point(i)] })
    }
    await expect(page.locator('.swipe-hint--ready')).toHaveText(label)
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  } finally { await cdp.detach() }
}

const undo = (page: Page) => page.locator('.toast').getByRole('button', { name: 'Undo', exact: true })

// Chromium on Linux can consume the first touch after a CDP fling to stop
// momentum. Use a real pointer click after those gestures. The menu journey
// below exercises touch activation of Undo without a preceding fling.
async function undoSwipe(page: Page) {
  await undo(page).click()
  await expect(undo(page)).toBeHidden()
}

test('swiping right on a failed Home row retries the saved turn once', async ({ page }, info) => {
  await isolate(page, `retry-${info.testId}`)
  await page.addInitScript(() => {
    localStorage.setItem('ciao-setup-card-dismissed', '1')
    localStorage.setItem('ciao-theme', 'dark')
  })
  const failure = {
    title: 'Weekly report', failure_id: 'failed-week', last_error: 'Provider authentication failed.',
    replay_eligible: true, session_id: '', user_turn_count: 1,
  }
  await seedInbox(page, { chats: { 'alpha-chat-1': failure } })
  const sent: unknown[] = []
  await page.route('**/api/chats/alpha-chat-1/retry', async route => {
    sent.push(route.request().postDataJSON())
    const current = await (await page.request.get('/api/chats/alpha-chat-1')).json()
    await route.fulfill({ json: { ...current, failure_id: '', replay_eligible: false, last_error: '' } })
  })
  await boot(page, '/', '.home-chat-row')
  const row = page.locator('.home-chat-item', { hasText: failure.title })
  await expect(row).toContainText('may repeat work')
  await longPress(row)
  await expect(page.getByRole('menuitem', { name: 'Retry' })).toBeVisible()
  await page.screenshot({ path: info.outputPath('home-retry.png') })
  await page.keyboard.press('Escape')
  await swipe(row, 'right', 'Retry')
  await expect.poll(() => sent).toEqual([{ action: 'confirm_replay', failure_id: failure.failure_id }])
  await expect(page).toHaveURL(/\/$/)
})

test('Home swipes change read state and archive without opening the chat', async ({ page }, info) => {
  await isolate(page, `swipe-chat-${info.testId}`)
  const title = 'Shipping forecast'
  const now = new Date().toISOString()
  await seedInbox(page, { chats: { 'alpha-chat-1': { title, last_activity_at: now, last_read_at: now } } })
  await boot(page, '/', '.home-chat-row')
  const row = page.locator('.home-chat-item', { hasText: title })
  const unread = row.locator('.home-chat-title--unread')
  const writes = async () => (await fixtureWrites(page)).filter(w => w.path.startsWith('/api/chats/alpha-chat-1/'))
  await swipe(row, 'right', 'Mark unread')
  await expect(unread).toBeVisible()
  await expect.poll(writes).toHaveLength(1)
  await expect(page.locator('.toast')).toHaveCount(0)
  await swipe(row, 'right', 'Mark read')
  await expect(unread).toHaveCount(0)
  await expect.poll(writes).toEqual([
    { method: 'POST', path: '/api/chats/alpha-chat-1/unread' },
    { method: 'POST', path: '/api/chats/alpha-chat-1/read' },
  ])
  await expect(page.locator('.toast')).toHaveCount(0)
  await swipe(row, 'left', 'Archive')
  await expect(row).toHaveCount(0)
  await undoSwipe(page)
  await expect(row).toBeVisible()
  await expect(page).toHaveURL(/\/$/)
  expect((await writes()).some(w => w.path.endsWith('/archive'))).toBe(false)
})

test('long pressing a row opens the touch menu and Undo works without a swipe', async ({ page }, info) => {
  await isolate(page, `menu-chat-${info.testId}`)
  const title = 'Shipping forecast'
  const now = new Date().toISOString()
  await seedInbox(page, { chats: { 'alpha-chat-1': { title, last_activity_at: now, last_read_at: now } } })
  await boot(page, '/', '.home-chat-row')
  const row = page.locator('.home-chat-item', { hasText: title })
  await expect(page.getByRole('button', { name: `More actions for ${title}` })).toHaveCSS('opacity', '0')
  await longPress(row)
  await expect(page.getByRole('menuitem', { name: 'Mark unread' })).toBeVisible()
  await page.getByRole('menuitem', { name: 'Archive' }).tap()
  await expect(row).toHaveCount(0)
  await undo(page).tap()
  await expect(row).toBeVisible()
  expect((await fixtureWrites(page)).some(w => w.path.endsWith('/archive'))).toBe(false)
})

test('automation swipes pause and delete; Undo resumes and restores the routine', async ({ page }, info) => {
  await isolate(page, `swipe-schedule-${info.testId}`)
  const path = '/api/schedules/alpha-daily-brief'
  const selector = '.overview-body a[href="/schedules/alpha-daily-brief"]'
  await boot(page, '/schedules', selector)
  const row = page.locator(selector)
  await swipe(row, 'right', 'Pause')
  await expect(row.getByText('paused', { exact: true })).toBeVisible()
  await undoSwipe(page)
  await expect(row.getByText('paused', { exact: true })).toHaveCount(0)
  await swipe(row, 'left', 'Delete')
  await expect(row).toHaveCount(0)
  await undoSwipe(page)
  await expect(row).toBeVisible()
  await expect(page).toHaveURL(/\/schedules$/)
  expect((await fixtureWrites(page)).filter(w => w.path === path)).toEqual([
    { method: 'PATCH', path }, { method: 'PATCH', path },
  ])
})

test('artifact swipe offers Undo for five seconds before archiving', async ({ page }, info) => {
  await isolate(page, `swipe-artifact-${info.testId}`)
  const item = { id: 'orders', title: 'Weekly orders', saved: false, archived: false,
    updated_at: new Date().toISOString(), revision: 'v1', schedules: [], files: [] }
  const patches: unknown[] = []
  await page.route('**/api/artifacts?workspace=alpha', route => route.fulfill({ json: { artifacts: [item] } }))
  await page.route('**/api/artifacts/orders?workspace=alpha', route => {
    expect(route.request().method()).toBe('PATCH')
    patches.push(route.request().postDataJSON())
    item.archived = true
    return route.fulfill({ json: item })
  })
  await page.clock.install()
  await boot(page, '/artifacts', '.art-gallery a.list-row')
  const row = page.locator('.art-gallery a.list-row', { hasText: item.title })
  await swipe(row, 'left', 'Archive')
  await expect(row).toHaveCount(0)
  await undoSwipe(page)
  await expect(row).toBeVisible()
  await page.clock.fastForward(5_000)
  expect(patches).toEqual([])
  await swipe(row, 'left', 'Archive')
  await expect(undo(page)).toBeVisible()
  await page.clock.fastForward(3_000)
  await expect(undo(page)).toBeVisible()
  expect(patches).toEqual([])
  await page.clock.fastForward(2_000)
  await expect.poll(() => patches).toEqual([{ archived: true }])
  await expect(undo(page)).toBeHidden()
  await expect(page).toHaveURL(/\/artifacts$/)
  // Fast-forwarding the page clock does not advance Chromium's gesture clock.
  const gallery = page.locator('.art-gallery')
  await gallery.getByRole('button', { name: 'Archived', exact: true }).click()
  await expect(gallery.getByRole('button', { name: 'Show active' })).toBeVisible()
  await expect(row).toBeVisible()
})
