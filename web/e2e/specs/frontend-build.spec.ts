import { readFileSync } from 'node:fs'
import { expect, test, type Page } from '@playwright/test'
import { boot, COMPOSER, isolate } from '../support/app'

const home = '#home-intake-prompt'
const marker = '/frontend-build.txt'

async function openPage(page: Page, id: string, chat = false) {
  const target = chat ? COMPOSER : home
  await isolate(page, id)
  const current = readFileSync(new URL('../../../ciao/web/static/frontend-build.txt', import.meta.url), 'utf8')
  expect(current).toMatch(/^[a-f0-9]{64}$/)
  let build = current
  let checks = 0
  const updates = new WeakSet()
  page.on('requestfinished', request => {
    if (updates.has(request)) checks++
  })
  const documents: string[] = []
  page.on('request', request => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) documents.push(request.url())
  })
  await page.route(marker, async route => {
    expect(route.request().method()).toBe('GET')
    if (build !== current) updates.add(route.request())
    await route.fulfill({ contentType: 'text/plain', body: build })
  })
  await boot(page, chat ? '/chat/alpha-chat-1' : '/?source=refresh', target)
  if (chat) await expect(page.locator('.messages')).toHaveAttribute('aria-busy', 'false')
  const meta = page.locator('meta[name="ciao-build"]')
  await expect(meta).toHaveAttribute('content', current)
  expect(await page.evaluate(() => document.visibilityState)).toBe('visible')
  const url = page.url()
  let reloaded = false
  page.once('load', () => { reloaded = true })

  return {
    async publish(event: 'visibilitychange' | 'ciao:events-connected') {
      build = current === 'a'.repeat(64) ? 'b'.repeat(64) : 'a'.repeat(64)
      // A startup check may still be in flight when Home first appears.
      await expect.poll(async () => {
        if (!checks) await page.evaluate(name => {
          const target = name === 'visibilitychange' ? document : window
          target.dispatchEvent(new Event(name))
        }, event)
        return checks
      }).toBeGreaterThan(0)
    },
    async clearDraft() {
      expect(documents).toEqual([url])
      const before = checks
      await page.locator(home).fill('')
      await page.locator(home).blur()
      // The pending update should revalidate automatically on the next retry.
      await expect.poll(() => checks, { timeout: 12_000 }).toBeGreaterThan(before)
    },
    async expectStable(event: string) {
      const before = checks
      await expect.poll(async () => {
        await page.evaluate(name => window.dispatchEvent(new Event(name)), event)
        return checks - before
      }).toBeGreaterThanOrEqual(2)
      await expect(page.locator(target)).toBeVisible()
      expect(documents).toEqual([url, url])
    },
    async expectReload() {
      await expect.poll(() => reloaded, { timeout: 12_000 }).toBe(true)
      expect(documents).toHaveLength(2)
      await expect(page.locator(target)).toBeVisible()
      await expect(page).toHaveURL(url)
      expect(await page.evaluate(() =>
        (performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming).type,
      )).toBe('reload')
      // Only the marker changed. The fixture still serves the original HTML.
      await expect(meta).toHaveAttribute('content', current)
    },
  }
}

for (const mobile of [false, true]) {
  test.describe(`frontend update on ${mobile ? 'phone' : 'desktop'}`, () => {
    test.use({
      serviceWorkers: 'block',
      viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 800 },
      isMobile: mobile, hasTouch: mobile,
    })

    test('visible idle Home reloads once even when the shell stays stale', async ({ page }, info) => {
      const app = await openPage(page, info.testId)
      await app.publish('visibilitychange')
      await app.expectReload()
      await app.expectStable('online')
    })

    test('an idle chat reopens at its original URL', async ({ page }, info) => {
      const app = await openPage(page, info.testId, true)
      await app.publish('ciao:events-connected')
      await app.expectReload()
    })

    test('an unfocused Home draft defers the update until cleared', async ({ page }, info) => {
      const app = await openPage(page, info.testId)
      const prompt = page.locator(home)
      await prompt.fill('Keep this unsent draft')
      await prompt.blur()
      await app.publish('ciao:events-connected')
      await expect(prompt).toHaveValue('Keep this unsent draft')
      await app.clearDraft()
      await app.expectReload()
      await app.expectStable('pageshow')
    })
  })
}
