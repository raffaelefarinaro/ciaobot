import { expect, test, type Locator, type Page } from '@playwright/test'
import { boot, COMPOSER, fixtureWrites, isolate, seedInbox } from '../support/app'

// Only a real navigation shows whether a request started in `pagehide` leaves.
// WebKit does not route requests made under the fixture's service worker.
test.use({ serviceWorkers: 'block' })

const title = 'Shipping forecast'

const writes = async (page: Page) => (await fixtureWrites(page))
  .filter(w => w.path.endsWith('/archive') || /^\/api\/(schedules|artifacts)\//.test(w.path))

// Shorter than the Undo window, so the toast's own timer cannot pass a test.
const BEFORE_TIMER = { timeout: 3_000 }

async function choose(row: Locator, item: string) {
  await row.hover()
  await row.locator('.item-menu-trigger').click()
  await row.page().getByRole('menuitem', { name: item, exact: true }).click()
}

for (const width of [390, 1280]) {
  test(`reloading inside the Undo window keeps a chat archived (${width}px)`, async ({ page }, info) => {
    await isolate(page, `undo-reload-${info.testId}`)
    await page.setViewportSize({ width, height: 844 })
    const now = new Date().toISOString()
    await seedInbox(page, { chats: {
      'alpha-chat-1': { title, last_activity_at: now, last_read_at: now },
      'alpha-chat-2': { last_activity_at: now, last_read_at: now },
    } })
    await boot(page, '/chat/alpha-chat-1', COMPOSER)
    await page.getByRole('button', { name: 'Archive chat', exact: true }).click()
    await expect(page.locator('.toast').getByRole('button', { name: 'Undo' })).toBeVisible()
    expect(await writes(page)).toEqual([])
    await page.reload()
    await expect.poll(() => writes(page)).toEqual([{ method: 'POST', path: '/api/chats/alpha-chat-1/archive' }])
    await boot(page, '/', '.home-chat-row')
    await expect(page.locator('.home-chat-row', { hasText: title })).toHaveCount(0)
  })
}

test('closing the page inside the Undo window still deletes an automation', async ({ page, context }, info) => {
  await isolate(page, `undo-close-schedule-${info.testId}`)
  const probe = await context.newPage()
  const schedule = page.locator('.swipe-row', { has: page.locator('a[href="/schedules/alpha-daily-brief"]') })
  await boot(page, '/schedules', '.overview-body a[href="/schedules/alpha-daily-brief"]')
  await choose(schedule, 'Delete')
  await expect(schedule).toHaveCount(0)
  expect(await writes(probe)).toEqual([])
  await page.close({ runBeforeUnload: true })
  await expect.poll(() => writes(probe), BEFORE_TIMER).toEqual([{ method: 'DELETE', path: '/api/schedules/alpha-daily-brief' }])
})

test('closing the page inside the Undo window still archives an artifact', async ({ page, context }, info) => {
  await isolate(page, `undo-close-artifact-${info.testId}`)
  const probe = await context.newPage()
  await page.route('**/api/artifacts?workspace=alpha', route => route.fulfill({ json: { artifacts: [{
    id: 'orders', title: 'Weekly orders', saved: false, archived: false,
    updated_at: new Date().toISOString(), revision: 'v1', schedules: [], files: [],
  }] } }))
  await boot(page, '/artifacts', '.art-gallery a.list-row')
  const artifact = page.locator('.swipe-row', { hasText: 'Weekly orders' })
  await choose(artifact, 'Archive')
  await expect(artifact).toHaveCount(0)
  expect(await writes(probe)).toEqual([])
  await page.close({ runBeforeUnload: true })
  await expect.poll(() => writes(probe), BEFORE_TIMER).toEqual([{ method: 'PATCH', path: '/api/artifacts/orders' }])
})
