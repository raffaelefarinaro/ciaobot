import { expect, test, type Locator, type Page } from '@playwright/test'
import { BOOTED, COMPOSER, boot, isolate } from '../support/app'

// The model chip shows a provider mark and model and keeps its box when its
// picker opens; the picker opens at its designed width (520px, or the room
// there is), whatever the chip's own width.

async function box(locator: Locator) {
  const rect = (await locator.boundingBox())!
  return { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) }
}

async function checkChip(page: Page, chip: Locator) {
  await expect(chip).toHaveAccessibleName(/Claude Code · Synthetic Model/)
  await expect(chip).not.toContainText(/default/i)
  // The catalog read on mount has landed when the model part is named.
  await expect(chip).toContainText('Synthetic Model')
  const modelPart = chip.locator('.composer-chip-label').first()
  await expect(modelPart).toHaveText('Synthetic Model')
  // On a phone, Home shows the whole name or the logo alone
  // (home-composer-chips.spec.ts). Elsewhere a long name may ellipsise, but at
  // least ~8 characters show.
  const logoAlone = await chip.evaluate(el => !!el.closest('[data-chip-fit~="logo"]'))
  if (logoAlone) await expect(modelPart).toBeHidden()
  else expect((await modelPart.boundingBox())!.width).toBeGreaterThanOrEqual(48)
  await expect(chip.locator('.composer-provider-mark[data-provider="claude"] use')).toBeVisible()
  await expect(chip).toHaveText('Synthetic Model')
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
      const chip = page.locator('.model-picker-summary')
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

test.describe('unnamed model at 320px', () => {
  test.use({ viewport: { width: 320, height: 740 }, isMobile: true, hasTouch: true })

  test('keeps the provider and thinking label separate', async ({ page }) => {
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
    const provider = chip.locator('.composer-chip-provider')
    await expect(provider).toBeVisible()
    const label = await box(chip.locator('.composer-chip-label'))
    const name = await box(provider)
    expect(label.x).toBeGreaterThanOrEqual(name.x + name.width)
  })
})
