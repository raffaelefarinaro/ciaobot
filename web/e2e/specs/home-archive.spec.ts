import { expect, test } from '@playwright/test'
import { boot, COMPOSER, isolate, seedInbox } from '../support/app'

// WebKit can stall on the transition to Home with the fixture's no-op
// service worker registered. This journey needs only the HTTP and WS fixture.
test.use({ serviceWorkers: 'block' })

for (const reducedMotion of ['no-preference', 'reduce'] as const) {
  test(`sidebar archive closes the row gap (${reducedMotion})`, async ({ page }, info) => {
    await isolate(page, `sidebar-archive-${info.testId}`)
    await page.setViewportSize({ width: 1280, height: 844 })
    await page.emulateMedia({ reducedMotion })
    await seedInbox(page, { chats: {
      'alpha-chat-1': { last_activity_at: '2026-01-02T10:00:00Z' },
      'alpha-chat-2': { project_id: 'alpha-general', last_activity_at: '2026-01-02T09:00:00Z' },
    } })
    await page.route('/api/chats/alpha-chat-1/archive', route => route.fulfill({ json: { ok: true } }))
    await boot(page, '/chat/alpha-chat-1', COMPOSER)
    const row = page.locator('.chat-list [data-chat-id="alpha-chat-1"]')
    const next = page.locator('.chat-list [data-chat-id="alpha-chat-2"]')
    await expect(row).toBeVisible()
    await expect(next).toBeVisible()
    const before = await next.evaluate(el => el.getBoundingClientRect().top)
    const observed = await row.evaluateHandle(el => {
      const frames: number[] = []
      const observer = new MutationObserver(() => {
        const animation = el.getAnimations().find(a => a.effect?.getTiming().duration === 210)
        if (!animation || frames.length) return
        animation.currentTime = 0
        frames.push(el.getBoundingClientRect().height)
        animation.currentTime = 95
        frames.push(el.getBoundingClientRect().height)
        observer.disconnect()
      })
      observer.observe(el, { attributes: true })
      return frames
    })
    await page.getByRole('button', { name: 'Archive chat', exact: true }).click()
    await expect(page.locator('.toast').getByRole('button', { name: 'Undo' })).toBeVisible()
    await expect(row).toHaveCount(0)
    await expect(next).toBeVisible()
    const frames = await observed.jsonValue()
    expect(frames).toHaveLength(reducedMotion === 'reduce' ? 0 : 2)
    if (frames.length) {
      expect(frames[1]).toBeGreaterThan(0)
      expect(frames[1]).toBeLessThan(frames[0])
    }
    expect(await next.evaluate(el => el.getBoundingClientRect().top)).toBeLessThan(before)
  })
}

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
    await page.locator('.toast').filter({ hasText: 'Undo' }).getByRole('button', { name: 'Dismiss' }).click()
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

test('the Undo toast stays one row tall with full touch targets on a phone', async ({ page }, info) => {
  await isolate(page, `undo-toast-${info.testId}`)
  await page.setViewportSize({ width: 320, height: 700 })
  await seedInbox(page, { chats: { 'alpha-chat-1': { title: 'A long chat title that cannot fit on a phone in one line' } } })
  await boot(page, '/chat/alpha-chat-1', COMPOSER)
  const archive = page.getByRole('button', { name: 'Archive chat', exact: true })
  const tapped = (await archive.boundingBox())!
  await archive.click()
  const toast = page.locator('.toast')
  // A repeated tap on Archive must not reach the toast.
  expect((await toast.boundingBox())!.y).toBeGreaterThanOrEqual(tapped.y + tapped.height)
  const text = (await toast.locator('.toast-body').boundingBox())!
  const undo = (await toast.getByRole('button', { name: 'Undo' }).boundingBox())!
  const close = (await toast.getByRole('button', { name: 'Dismiss' }).boundingBox())!
  // Layout can land a hair under a whole pixel.
  for (const box of [undo, close]) {
    expect(box.width).toBeGreaterThan(43.9)
    expect(box.height).toBeGreaterThan(43.9)
  }
  expect(text.x + text.width).toBeLessThanOrEqual(undo.x)
  expect(undo.x + undo.width).toBeLessThanOrEqual(close.x)
  expect((await toast.boundingBox())!.height).toBeLessThan(110)
  await page.screenshot({ path: info.outputPath('undo-toast.png') })
})
