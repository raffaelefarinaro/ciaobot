import { expect, test } from '@playwright/test'
import { boot, COMPOSER, isolate, seedInbox } from '../support/app'

// WebKit can stall on the transition to Home with the fixture's no-op
// service worker registered. This journey needs only the HTTP and WS fixture.
test.use({ serviceWorkers: 'block' })

// Exercise the real chat → Home route transition on both sides of the POST.
for (const timing of ['delayed', 'immediate'] as const) {
  test(`Home acknowledges a manual archive (${timing} response)`, async ({ page }, info) => {
    // Exercise both the stacked rail below the setup card and the docked rail.
    await page.setViewportSize(timing === 'delayed' ? { width: 1280, height: 720 } : { width: 1440, height: 900 })
    await isolate(page, `home-archive-${timing}-${info.workerIndex}`)
    // Leave one conversation and no unrelated running memory passes.
    await seedInbox(page, { removeChats: [2, 3, 4, 5, 6, 7].map(n => `alpha-chat-${n}`) })
    const endpoint = '/api/chats/alpha-chat-1/archive'
    let finish!: () => void
    const pending = new Promise<void>(resolve => { finish = resolve })
    await page.route(endpoint, async route => {
      if (timing === 'delayed') await pending
      await route.fulfill({ json: { ok: true } })
    })
    const events = timing === 'delayed' && page.waitForEvent('websocket', ws => ws.url().includes('/ws/events'))
    await boot(page, '/chat/alpha-chat-1', COMPOSER)
    await page.getByRole('button', { name: 'Archive chat', exact: true }).click()
    const post = page.waitForRequest(req => req.method() === 'POST' && req.url().endsWith(endpoint))
    await page.getByRole('dialog', { name: 'Archive chat' }).getByRole('button', { name: 'Archive', exact: true }).click()
    await post
    const glance = page.getByRole('region', { name: 'At a glance' })
    const glanceToggle = glance.getByRole('button', { name: 'At a glance', exact: true })
    if (timing === 'delayed') {
      await expect(glanceToggle).toBeVisible()
      await glanceToggle.press('Enter')
    }
    const footer = glance.locator('.home-today + [role="status"]:last-child')
    if (events) {
      const frame = (await events).waitForEvent('framereceived', e => e.payload.toString().includes('chat_archived'))
      await seedInbox(page, {
        chats: { 'alpha-chat-1': { archived: true } },
        events: [{ type: 'chat_archived', chat_id: 'alpha-chat-1', project_id: 'alpha-general' }],
      })
      await frame
      await expect(footer).toHaveText('Archiving 1 chat')
      await footer.scrollIntoViewIfNeeded()
      await expect(footer).toBeInViewport()
      finish()
    }
    await expect(footer).toHaveText('1 chat archived')
    await expect(footer).toBeInViewport()
  })
}
