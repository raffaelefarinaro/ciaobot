import { expect, test, type Page } from '@playwright/test'
import { attachComposerFile, horizontalOverflow, isolate, spillingComposerChips } from '../support/app'

/**
 * The quick entry page (`/quick`) that Ciaobot for Mac's New Chat panel hosts:
 * Home's composer alone at the panel's size. The native bridge is a recorder
 * installed before the page loads, so every message the page posts is read
 * back here. Real layout (the panel's height, the model sheet inside the grown
 * panel) and the shared localStorage are what jsdom cannot prove.
 */
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
)

type Message = { type: string; state?: string; height?: number; chatId?: string; voice?: boolean }

test.use({ viewport: { width: 680, height: 160 } })

async function openQuick(page: Page, id: string, prompt: { status?: number; body?: unknown } = {}, voice = false) {
  await isolate(page, id)
  // `voice` adds a recorder for the native voice bridge, which is all the
  // page checks to show Dictate and Start voice mode.
  await page.addInitScript((withVoice) => {
    const w = window as unknown as { __quick: unknown[]; __voice: unknown[]; webkit: unknown }
    w.__quick = []
    w.__voice = []
    Object.assign(w, withVoice ? { ciaoManualVoice: true } : {})
    w.webkit = { messageHandlers: {
      ciaobotQuickPanel: { postMessage: (m: unknown) => w.__quick.push(m) },
      ...(withVoice ? { ciaoVoice: { postMessage: (m: unknown) => w.__voice.push(m) } } : {}),
    } }
  }, voice)
  const bodies: unknown[] = []
  await page.route('**/api/projects/*/chats', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    const projectId = decodeURIComponent(new URL(route.request().url()).pathname.split('/')[3])
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        chat_id: 'quick-chat-1', project_id: projectId, title: 'New Chat', archived: false,
        created_at: '2026-01-01T00:00:00Z', session_id: '',
      }),
    })
  })
  await page.route('**/api/chats/*/prompt', async (route) => {
    bodies.push(route.request().postDataJSON())
    await route.fulfill({
      status: prompt.status ?? 200,
      contentType: 'application/json',
      body: JSON.stringify(prompt.body ?? { ok: true, chat_id: 'quick-chat-1' }),
    })
  })
  return { bodies }
}

const quickMessages = (page: Page) => page.evaluate(() => (window as unknown as { __quick: Message[] }).__quick)
const prompt = (page: Page) => page.locator('#home-intake-prompt')
const send = (page: Page) => page.getByRole('button', { name: 'Send', exact: true })

test('renders only the wordmark header and the composer and posts hello and its height', async ({ page }) => {
  await openQuick(page, 'quick-entry-1')
  await page.goto('/quick')
  await expect(page.locator('.quick-entry-header').getByRole('img', { name: 'Ciaobot' })).toBeVisible()
  await expect(prompt(page)).toBeVisible()
  await expect(prompt(page)).toBeFocused()
  await expect(page.locator('.chat-layout')).toHaveCount(0)
  await expect.poll(async () => (await quickMessages(page)).filter(m => m.type === 'hello').map(m => m.state))
    .toEqual(['checking', 'ready'])
  await expect.poll(async () => {
    const height = (await quickMessages(page)).filter(m => m.type === 'resize').at(-1)?.height ?? 0
    return height >= 60 && height <= 300
  }).toBe(true)
  await expect.poll(async () => (await horizontalOverflow(page)).overflow).toBeLessThanOrEqual(0)
})

// The panel floats over other apps, so a small wordmark header names it. At
// every width the header, the text field, Send and the page width hold, and
// both chips keep their content (dropdown arrow included) inside their border.

for (const theme of ['light', 'dark'] as const) {
  for (const width of [680, 360, 320]) {
    test(`heads the panel with the Ciaobot wordmark at ${width}px in the ${theme} theme`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: 240 })
      await page.addInitScript(t => localStorage.setItem('ciao-theme', t), theme)
      await openQuick(page, `quick-entry-header-${theme}-${width}`)
      await page.goto('/quick')
      await attachComposerFile(page, { name: 'launch-brief.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4') })
      await prompt(page).fill('Draft the launch note for Friday')
      const header = page.locator('.quick-entry-header')
      const logo = header.getByRole('img', { name: 'Ciaobot' })
      await expect(logo).toBeVisible()
      await expect(logo).toHaveJSProperty('complete', true)
      expect(await logo.evaluate(img => (img as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
      expect(await logo.getAttribute('src')).toContain(theme === 'light' ? 'ciaobot-wordmark.png' : 'ciaobot-wordmark-light.png')
      // One accessible name, no focus stop.
      expect(await header.locator('a, button, [tabindex]').count()).toBe(0)
      const logoBox = (await logo.boundingBox())!
      const composerBox = (await page.locator('.composer-surface').boundingBox())!
      const entryBox = (await page.locator('.quick-entry').boundingBox())!
      expect(logoBox.height).toBeLessThanOrEqual(16)
      expect(logoBox.y + logoBox.height).toBeLessThanOrEqual(composerBox.y)
      expect(Math.abs((logoBox.x + logoBox.width / 2) - (entryBox.x + entryBox.width / 2))).toBeLessThanOrEqual(1)
      expect(await spillingComposerChips(page)).toEqual([])
      expect((await prompt(page).boundingBox())!.width).toBeGreaterThan(width / 2)
      await expect(send(page)).toBeInViewport({ ratio: 1 })
      await expect.poll(async () => (await horizontalOverflow(page)).overflow).toBeLessThanOrEqual(0)
      await page.screenshot({ path: testInfo.outputPath(`quick-header-${theme}-${width}.png`) })
    })
  }
}

// With the native voice bridge (the panel in Ciaobot for Mac), the bar gains
// the chat composer's Dictate and, on an empty composer, Start voice mode in
// place of Send. With and without a draft, every bar control stays in view and
// the chips keep their content inside their border.
for (const width of [680, 360, 320]) {
  test(`fits Dictate and Start voice mode beside the chips at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 240 })
    await openQuick(page, `quick-entry-voice-${width}`, {}, true)
    await page.goto('/quick')
    await expect(prompt(page)).toBeVisible()
    const bar = page.locator('.composer-bar')
    for (const draft of ['', 'Draft the launch note for Friday']) {
      await prompt(page).fill(draft)
      await expect(bar.getByRole('button', { name: 'Dictate' })).toBeVisible()
      await expect(bar.getByRole('button', { name: 'Start voice mode' })).toHaveCount(draft ? 0 : 1)
      await expect(send(page)).toHaveCount(draft ? 1 : 0)
      expect(await spillingComposerChips(page)).toEqual([])
      for (const control of await bar.locator('button:visible').all()) {
        await expect(control).toBeInViewport({ ratio: 1 })
      }
      expect((await prompt(page).boundingBox())!.width).toBeGreaterThan(width / 2)
      await expect.poll(async () => (await horizontalOverflow(page)).overflow).toBeLessThanOrEqual(0)
      await page.screenshot({ path: testInfo.outputPath(`quick-voice-${width}-${draft ? 'draft' : 'empty'}.png`) })
    }
  })
}

test('Start voice mode creates the chat without a message and hands it to the main window', async ({ page }) => {
  const { bodies } = await openQuick(page, 'quick-entry-voice-start', {}, true)
  await page.goto('/quick')
  await page.getByRole('button', { name: 'Start voice mode' }).click()
  await expect.poll(async () => (await quickMessages(page)).find(m => m.type === 'created'))
    .toEqual({ type: 'created', chatId: 'quick-chat-1', voice: true })
  expect((await quickMessages(page)).map(m => m.type)).toContain('sending')
  expect(bodies).toEqual([])
  // The panel never listens: the main window owns the conversation.
  expect(await page.evaluate(() => (window as unknown as { __voice: unknown[] }).__voice)).toEqual([])
  expect(page.url()).toMatch(/\/quick$/)
})

test('keeps Send disabled until there is text', async ({ page }) => {
  await openQuick(page, 'quick-entry-2')
  await page.goto('/quick')
  await expect(send(page)).toBeDisabled()
  await prompt(page).fill('Draft the launch note')
  await expect(send(page)).toBeEnabled()
})

test('sends the first message over HTTP and reports the new chat without leaving /quick', async ({ page }) => {
  const { bodies } = await openQuick(page, 'quick-entry-3')
  await page.goto('/quick')
  await prompt(page).fill('Draft the launch note')
  await send(page).click()
  await expect.poll(async () => (await quickMessages(page)).some(m => m.type === 'created')).toBe(true)
  expect(bodies).toEqual([{ prompt: 'Draft the launch note' }])
  const types = (await quickMessages(page)).map(m => m.type)
  expect(types.indexOf('sending')).toBeGreaterThan(-1)
  expect(types.indexOf('sending')).toBeLessThan(types.indexOf('created'))
  expect((await quickMessages(page)).find(m => m.type === 'created')).toEqual({ type: 'created', chatId: 'quick-chat-1' })
  expect(page.url()).toMatch(/\/quick$/)
  await expect(prompt(page)).toHaveValue('')
})

test('keeps the text and shows an inline error when the engine refuses', async ({ page }) => {
  await openQuick(page, 'quick-entry-4', { status: 409, body: { error: 'busy' } })
  await page.goto('/quick')
  await prompt(page).fill('Draft the launch note')
  await send(page).click()
  const alert = page.getByRole('alert').filter({ hasText: 'Message not sent' })
  await expect(alert).toBeVisible()
  await expect(alert).toBeInViewport()
  await expect.poll(async () => (await quickMessages(page)).map(m => m.type)).toContain('sendFailed')
  expect((await quickMessages(page)).map(m => m.type)).not.toContain('created')
  await expect(prompt(page)).toHaveValue('Draft the launch note')
})

test('opens the model sheet inside the grown panel', async ({ page }) => {
  await openQuick(page, 'quick-entry-5')
  await page.goto('/quick')
  await expect(prompt(page)).toBeVisible()
  await page.getByRole('button', { name: /^Model for the new chat/ }).click()
  await expect.poll(async () => (await quickMessages(page)).some(m => m.type === 'resize' && m.height === 460)).toBe(true)
  await page.setViewportSize({ width: 680, height: 460 })
  const popover = page.locator('.model-selector__popover')
  await expect(popover).toBeVisible()
  await expect.poll(async () => {
    const box = await popover.boundingBox()
    return !!box && box.y >= 0 && box.x >= 0 && box.y + box.height <= 460 && box.x + box.width <= 680
  }).toBe(true)
})

test('Escape closes the model sheet first, then the bar', async ({ page }) => {
  await openQuick(page, 'quick-entry-6')
  await page.goto('/quick')
  await expect(prompt(page)).toBeVisible()
  await page.getByRole('button', { name: /^Model for the new chat/ }).click()
  const popover = page.locator('.model-selector__popover')
  await expect(popover).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(popover).toHaveCount(0)
  expect((await quickMessages(page)).map(m => m.type)).not.toContain('close')
  await page.keyboard.press('Escape')
  await expect.poll(async () => (await quickMessages(page)).at(-1)).toEqual({ type: 'close' })
})

test('leaves the main window\'s saved state alone', async ({ page }) => {
  const seeded: Record<string, string> = {
    'ciao-active-chat': 'alpha-chat-1',
    'ciao-pending-images': JSON.stringify({ 'alpha-chat-1': ['img-main'] }),
    'ciao-file-comments': JSON.stringify({ 'notes.md': [{ id: 'fc1', file_path: 'notes.md', line: 1, text: 'keep me' }] }),
    'ciao-workspace-color': 'teal',
  }
  const { bodies } = await openQuick(page, 'quick-entry-7')
  await page.addInitScript((values) => {
    for (const [key, value] of Object.entries(values)) localStorage.setItem(key, value)
    // Record every ciao-* write from here on, the App.vue colour watch included.
    const w = window as unknown as { __writes: string[] }
    w.__writes = []
    const setItem = Storage.prototype.setItem
    Storage.prototype.setItem = function (key: string, value: string) {
      if (key.startsWith('ciao-')) w.__writes.push(key)
      return setItem.call(this, key, value)
    }
  }, seeded)
  let uploads = 0
  await page.route('**/api/chats/*/images', route => {
    uploads++
    return route.fulfill({
      status: 200, contentType: 'application/json', body: JSON.stringify([{ ref: 'img-quick-1', filename: 'shot.png' }]),
    })
  })
  await page.goto('/quick')
  await expect(prompt(page)).toBeVisible()
  await expect.poll(async () => (await quickMessages(page)).some(m => m.type === 'hello' && m.state === 'ready')).toBe(true)
  expect(await page.evaluate(() => (window as unknown as { __writes: string[] }).__writes)).toEqual([])

  // Through the visible Attach button and the browser's file chooser.
  await attachComposerFile(page, { name: 'shot.png', mimeType: 'image/png', buffer: PNG_1X1 })
  await expect(page.locator('.image-preview')).toHaveCount(1)
  await expect(prompt(page)).toHaveValue('[Image 1] ')
  await expect.poll(() => uploads).toBe(1)
  expect(bodies).toHaveLength(0)
  await prompt(page).fill('Look at this')
  await send(page).click()
  await expect.poll(async () => (await quickMessages(page)).some(m => m.type === 'created')).toBe(true)
  expect(bodies).toEqual([{ prompt: 'Look at this', images: ['img-quick-1'] }])
  expect(uploads).toBe(1)

  const stored = await page.evaluate(() => {
    const out: Record<string, string> = {}
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)!
      if (key.startsWith('ciao-')) out[key] = localStorage.getItem(key)!
    }
    return out
  })
  expect(stored).toEqual(seeded)
  expect(await page.evaluate(() => (window as unknown as { __writes: string[] }).__writes)).toEqual([])
})
