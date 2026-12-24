import { readFileSync } from 'node:fs'
import { expect, test, type Page } from '@playwright/test'
import { COMPOSER, boot, isolate } from '../support/app'

/**
 * On a phone the chat's shared pin is a chip under the header; tapping it opens
 * the pinned file in the viewer. Every kind `file_surface` can pin must
 * open there: the tile on a wide pane renders images itself, so an image pin
 * that took the text path showed "Unsupported file type." instead.
 *
 * The fixture's only pinned chat is beta-chat-1; the spec moves its pin to the
 * file under test on both the events snapshot and the chat rows, and answers
 * the file routes the way the engine does (`/api/workspace-file` is text only
 * and refuses an image with 415).
 */
test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })

const CHAT = 'beta-chat-1'
// A real PNG from the app's own icons, so the rendered image has a real size.
const PNG = readFileSync(new URL('../../public/icons/icon-512.png', import.meta.url))
const IMAGE_RE = /\.(png|jpe?g|gif|webp|svg|avif|bmp|ico)$/i

async function pinTo(page: Page, pin: string): Promise<void> {
  await page.routeWebSocket(/\/ws\/events/, ws => {
    const server = ws.connectToServer()
    server.onMessage(message => {
      const frame = typeof message === 'string' ? JSON.parse(message) : null
      if (frame?.type === 'snapshot' && frame.chat_pins?.[CHAT]) {
        frame.chat_pins[CHAT] = { path: pin, dismissed_paths: [], revision: 5 }
        ws.send(JSON.stringify(frame))
        return
      }
      ws.send(message)
    })
    ws.onMessage(message => server.send(message))
  })
  await page.route(/\/api\/chats(\/beta-chat-1)?(\?.*)?$/, async route => {
    if (route.request().method() !== 'GET') return route.fallback()
    const response = await route.fetch()
    const data = await response.json() as Record<string, unknown> | Array<Record<string, unknown>>
    const fix = (c: Record<string, unknown>) => c.chat_id === CHAT ? { ...c, pinned_file_path: pin, pin_revision: 5 } : c
    await route.fulfill({ response, json: Array.isArray(data) ? data.map(fix) : fix(data) })
  })
  await page.route(`**/api/chats/${CHAT}/file-path?*`, route => route.fulfill({
    json: { path: new URL(route.request().url()).searchParams.get('path') || pin },
  }))
  await page.route('**/api/workspace-file?*', route => IMAGE_RE.test(new URL(route.request().url()).searchParams.get('path') || '')
    ? route.fulfill({ status: 415, json: { error: 'unsupported type' } })
    : route.fulfill({ body: '# Pinned report\n\nThe body.', contentType: 'text/plain' }))
  await page.route('**/api/workspace-image?*', route => route.fulfill({ body: PNG, contentType: 'image/png' }))
  await page.route('**/api/workspace-html?*', route => route.fulfill({
    body: '<!doctype html><title>Art</title><h1>Pinned artifact</h1>', contentType: 'text/html',
  }))
}

for (const width of [390, 1440]) {
  test(`create artifact keeps the chat, draft and managed preview at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 844 })
    await isolate(page, `import-${width}-${info.workerIndex}`)
    const source = '/synthetic/beta/weekly.html'
    const path = '/synthetic/beta/Artifacts/active/orders/index.html'
    const title = 'Weekly orders'
    const item = { id: 'orders', title, origin_chat_id: CHAT, revision: 'v1', chat_id: '' }
    await pinTo(page, source)
    await page.route('**/api/artifacts', route => {
      expect(route.request().postDataJSON()).toMatchObject({ origin_chat_id: CHAT, title, path: source })
      return route.fulfill({ json: item })
    })
    await page.route('**/api/artifacts/orders/chat?*', route => route.fulfill({ json: { chat_id: CHAT, path } }))
    await page.route('**/api/artifacts/orders?*', route => route.fulfill({ json: item }))
    await page.route(`**/api/chats/${CHAT}`, route => {
      if (route.request().method() !== 'PATCH' || !route.request().postDataJSON().pin) return route.fallback()
      expect(route.request().postDataJSON().pin).toEqual({ path, expected_revision: 5 })
      return route.fulfill({ json: { chat_id: CHAT, pinned_file_path: path, pin_revision: 6, dismissed_pin_paths: [] } })
    })
    await boot(page, `/chat/${CHAT}`, COMPOSER)
    await page.locator(COMPOSER).fill('Keep this draft')
    const start = page.url()
    const phone = width < 700
    if (phone) await page.locator('.narrow-pin-btn').tap()
    const viewer = page.locator(phone ? '.fv-modal' : '.pinned-file-panel')
    await viewer.getByRole('button', { name: 'Create artifact' }).click()
    await page.locator('#prompt-dialog-input').fill(title)
    await page.locator('#prompt-dialog-input').press('Enter')
    await expect(viewer.getByRole('button', { name: 'Manage' })).toBeVisible()
    await expect(viewer).toContainText(title)
    await expect(viewer).not.toContainText('index.html')
    await expect(page).toHaveURL(start)
    await viewer.screenshot({ path: info.outputPath('managed.png') })
    if (phone) {
      await viewer.getByRole('button', { name: 'Close', exact: true }).tap()
      await expect(page.locator('.narrow-pin-btn')).toContainText(title)
      await page.locator('.narrow-pin-btn').tap()
      await expect(viewer.getByRole('button', { name: 'Manage' })).toBeVisible()
    }
    await expect(page.locator(COMPOSER)).toHaveValue('Keep this draft')
  })
}

for (const width of [390, 1440]) {
  test(`an artifact in Chat details opens in the chat at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 844 })
    await isolate(page, `rail-artifact-${width}-${info.workerIndex}`)
    await pinTo(page, '/synthetic/beta/report.md')
    const path = 'Artifacts/active/orders/index.html'
    await page.route('**/api/artifacts?*', route => route.fulfill({ json: { artifacts: [
      { id: 'orders', title: 'Weekly orders', folder: 'Artifacts/active/orders', origin_chat_id: CHAT, revision: 'v1', chat_id: '', schedules: [] },
    ] } }))
    await page.route('**/api/artifacts/orders?*', route => route.fulfill({ json: { id: 'orders', title: 'Weekly orders', origin_chat_id: CHAT, revision: 'v1', chat_id: '' } }))
    await page.route(`**/api/chats/${CHAT}`, route => {
      if (route.request().method() !== 'PATCH' || !route.request().postDataJSON().pin) return route.fallback()
      expect(route.request().postDataJSON().pin.path).toBe(path)
      return route.fulfill({ json: { chat_id: CHAT, pinned_file_path: path, pin_revision: 6, dismissed_pin_paths: [] } })
    })
    await boot(page, `/chat/${CHAT}`, COMPOSER)
    const start = page.url()
    if (width < 700) {
      await page.getByRole('button', { name: /^More chat actions/ }).click()
      await page.getByRole('menuitem', { name: 'Chat details' }).click()
    } else await page.locator('.work-inspector-trigger').click()
    const row = page.locator('.chat-rail-file')
    await expect(row.locator('.badge')).toHaveText('Artifact')
    await row.scrollIntoViewIfNeeded()
    await page.screenshot({ path: info.outputPath('rail.png') })
    await row.click()
    const viewer = page.locator(width < 700 ? '.fv-modal' : '.pinned-file-panel')
    await expect(viewer).toContainText('Weekly orders')
    await expect(viewer.locator('iframe')).toBeVisible()
    await expect(page).toHaveURL(start)
    await page.screenshot({ path: info.outputPath('opened.png') })
  })
}

async function tapChip(page: Page, pin: string, session: string) {
  await isolate(page, session)
  await pinTo(page, pin)
  await boot(page, `/chat/${CHAT}`, COMPOSER)
  const chip = page.locator('.narrow-pin-btn')
  await expect(chip).toBeVisible()
  await expect(chip).toContainText(pin.split('/').pop()!)
  await chip.tap()
  const viewer = page.locator('.fv-modal')
  await expect(viewer).toBeVisible()
  await expect(viewer.locator('.fv-error')).toHaveCount(0)
  return viewer
}

test('an image pin opens as an image from the phone chip', async ({ page }, testInfo) => {
  const pin = '/synthetic/beta/code-mode-auto-chat-details-v2.png'
  const viewer = await tapChip(page, pin, `phone-pin-png-${testInfo.workerIndex}`)
  const img = viewer.locator('.fv-img')
  await expect(img).toBeVisible()
  await expect(img).toHaveAttribute('src', new RegExp(`^/api/workspace-image\\?path=${encodeURIComponent(pin)}`))
  await expect.poll(() => img.evaluate(el => (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
})

test('a markdown pin opens rendered from the phone chip', async ({ page }, testInfo) => {
  const viewer = await tapChip(page, '/synthetic/beta/pinned-report.md', `phone-pin-md-${testInfo.workerIndex}`)
  await expect(viewer.locator('.fv-md h1')).toHaveText('Pinned report')
})

test('an HTML artifact pin closes and reopens without changing the pin or chat draft', async ({ page }, testInfo) => {
  const pin = '/synthetic/beta/receiving-app-map.html'
  await isolate(page, `phone-pin-html-${testInfo.workerIndex}`)
  await pinTo(page, pin)
  const writes: string[] = []
  page.on('request', request => {
    if (request.method() === 'PATCH' && new URL(request.url()).pathname === `/api/chats/${CHAT}`
      && Object.hasOwn(request.postDataJSON() ?? {}, 'pin')) writes.push(request.url())
  })
  await boot(page, `/chat/${CHAT}`, COMPOSER)
  const composer = page.locator(COMPOSER)
  await composer.fill('Unsent chat draft')
  const chip = page.locator('.narrow-pin-btn')
  await chip.tap()
  const viewer = page.locator('.fv-modal')
  await expect(viewer).toBeVisible()
  await expect(page.frameLocator('.fv-modal .hav-frame').locator('h1')).toHaveText('Pinned artifact')
  await viewer.getByRole('button', { name: 'Close', exact: true }).tap()
  await expect(viewer).toBeHidden()
  await expect(composer).toHaveValue('Unsent chat draft')
  await expect(chip).toBeVisible()
  await expect(chip).toHaveAttribute('title', pin)
  expect(writes).toEqual([])
  await chip.tap()
  await expect(viewer.locator('.hav-frame')).toBeVisible()
  await expect(page.frameLocator('.fv-modal .hav-frame').locator('h1')).toHaveText('Pinned artifact')
  expect(writes).toEqual([])
})
