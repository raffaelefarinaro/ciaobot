import { expect, test, type Locator, type Page } from '@playwright/test'
import { BOOTED, COMPOSER, boot, isolate } from '../support/app'

// The model chip reads "<provider> · <model>" and keeps its box when its
// picker opens; the picker opens at its designed width (520px, or the room
// there is), whatever the chip's own width.

async function box(locator: Locator) {
  const rect = (await locator.boundingBox())!
  return { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) }
}

async function checkChip(page: Page, chip: Locator) {
  await expect(chip).toContainText('Claude Code ·')
  await expect(chip).not.toContainText(/default/i)
  // The catalog read on mount has landed when the model part is named.
  await expect(chip).toContainText('Synthetic Model')
  // The model part is on screen, not only in the DOM, at every width; a phone
  // shows the model alone (the provider is in the name), never "Provider ·".
  const modelPart = chip.locator('.composer-chip-label').first()
  await expect(modelPart).toBeVisible()
  await expect(modelPart).toHaveText('Synthetic Model')
  // A long name may ellipsise on a phone, but at least ~8 characters show.
  expect((await modelPart.boundingBox())!.width).toBeGreaterThanOrEqual(48)
  const sep = chip.locator('.home-intake-chip-sep, .composer-chip-sep').first()
  const provider = chip.locator('.home-intake-chip-provider, .composer-chip-provider').first()
  expect(await sep.isVisible()).toBe(await provider.isVisible())
  expect(await provider.isVisible()).toBe((page.viewportSize()!.width) > 520)
  const closed = await box(chip)
  await chip.click()
  const popover = page.locator('.model-selector__popover')
  await expect(popover).toBeVisible()
  expect(await box(chip)).toEqual(closed)
  const width = await popover.evaluate(el => el.getBoundingClientRect().width)
  const room = await page.evaluate(() => window.innerWidth - 24)
  expect(width).toBeGreaterThanOrEqual(Math.min(520, room) - 1)
  const rect = (await popover.boundingBox())!
  expect(rect.y + rect.height).toBeLessThanOrEqual(page.viewportSize()!.height)
  await expect(popover.locator('.model-selector__item.ms-item--active')).toContainText('Synthetic Model')
  await expect(popover).not.toContainText(/\bdefault\b/i)
  await page.keyboard.press('Escape')
  await expect(popover).toHaveCount(0)
  expect(await box(chip)).toEqual(closed)
}

for (const viewport of [{ width: 1280, height: 800 }, { width: 1280, height: 900 }, { width: 390, height: 844 }]) {
  test.describe(`model chip at ${viewport.width}x${viewport.height}`, () => {
    test.use({ viewport, ...(viewport.width < 500 ? { isMobile: true, hasTouch: true } : {}) })

    test.beforeEach(async ({ page }, testInfo) => {
      await isolate(page, `model-chip-${viewport.width}-${viewport.height}-${testInfo.workerIndex}`)
    })

    test('on Home, and again after a workspace switch', async ({ page }) => {
      await boot(page, '/', BOOTED)
      const chip = page.locator('.home-intake-model-trigger')
      await checkChip(page, chip)
      // A switch drops the catalog; the chip reads the new workspace's
      // default without the picker being opened.
      // The switcher is in the drawer on a phone, so read the active workspace
      // from where the app keeps it.
      const active = () => page.evaluate(() => localStorage.getItem('ciao-active-workspace'))
      const start = await active()
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
      await page.keyboard.press(start === 'beta' ? '1' : '2')
      await expect.poll(active).not.toBe(start)
      await expect(chip).toContainText('Synthetic Model')
      // The workspaces' project chips differ (one project is linked, so it
      // carries the code mark), so the chip is compared only with itself in
      // this workspace: picker closed, then open, then closed.
      await checkChip(page, chip)
    })

    test('in the chat composer', async ({ page }) => {
      await boot(page, '/chat/alpha-chat-1', COMPOSER)
      await checkChip(page, page.locator('.model-picker-wrap.composer-model .composer-chip'))
    })
  })
}

// A chip with no model name yet but a thinking level reads
// "<provider> · think:high" even on a phone, so its separator shows there. The
// separator's negative margin cancels the chip's gap, which tightens on a
// phone; sized for the wider gap it would run into the provider and label.
test.describe('model chip separator at 320px', () => {
  test.use({ viewport: { width: 320, height: 740 }, isMobile: true, hasTouch: true })

  test('sits between the provider and the thinking label without overlapping them', async ({ page }) => {
    await isolate(page, 'model-chip-separator-320')
    await page.route('**/api/models**', route => route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"unavailable"}' }))
    // The chat names no model and the catalog is unreadable, so the chip has
    // no model name; it keeps a thinking level.
    const unnamed = (c: Record<string, unknown>) => c.chat_id === 'alpha-chat-1' ? { ...c, model: '', thinking_level: 'high' } : c
    await page.route(/\/api\/chats(\/alpha-chat-1)?(\?[^/]*)?$/, async (route) => {
      if (route.request().method() !== 'GET') return route.fallback()
      const response = await route.fetch()
      const body = await response.json() as Record<string, unknown> | Array<Record<string, unknown>>
      await route.fulfill({ response, json: Array.isArray(body) ? body.map(unnamed) : unnamed(body) })
    })
    await boot(page, '/chat/alpha-chat-1', COMPOSER)
    const chip = page.locator('.model-picker-wrap.composer-model .composer-chip')
    await expect(chip).toContainText('think:high')
    const sep = chip.locator('.composer-chip-sep')
    await expect(sep).toBeVisible()
    const gaps = await sep.evaluate((el) => {
      const r = el.getBoundingClientRect()
      const prev = el.previousElementSibling!.getBoundingClientRect()
      const next = el.nextElementSibling!.getBoundingClientRect()
      return { before: r.left - prev.right, after: next.left - r.right }
    })
    expect(gaps.before).toBeGreaterThanOrEqual(-0.5)
    expect(gaps.after).toBeGreaterThanOrEqual(-0.5)
  })
})
