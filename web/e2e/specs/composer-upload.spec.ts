import { expect, test, type Page } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { COMPOSER, attachComposerFile, boot, isolate } from '../support/app'

/**
 * A composer upload shows a labelled wave, and Send waits for it. The wave and
 * the disabled Send are laid out and wired by the browser, so jsdom cannot
 * prove them: the upload is held open here and released by the test.
 */
const CHAT_PATH = '/chat/alpha-chat-1'
const CHAT_ID = 'alpha-chat-1'
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
)

test.beforeEach(async ({ page }, testInfo) => {
  await isolate(page, `composer-upload-${testInfo.workerIndex}`)
})

async function holdUploads(page: Page) {
  // Hold the transfer at deterministic byte counts, then let the real XHR finish.
  await page.addInitScript(() => {
    const send = XMLHttpRequest.prototype.send
    XMLHttpRequest.prototype.send = function (body) {
      if (!(body instanceof FormData)) return send.call(this, body)
      const report = (loaded: number) => this.upload.dispatchEvent(new ProgressEvent('progress', {
        lengthComputable: true, loaded, total: 100,
      }))
      report(25)
      window.addEventListener('advance-upload', () => report(60), { once: true })
      window.addEventListener('finish-upload', () => send.call(this, body), { once: true })
    }
  })
}

for (const path of ['/', '/quick']) {
  test(`file fill advances from the left on ${path}`, async ({ page }, testInfo) => {
    await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' })
    await holdUploads(page)
    await boot(page, path, '#home-intake-prompt')
    await attachComposerFile(page, { name: 'project-notes.txt', mimeType: 'text/plain', buffer: Buffer.from('Notes') })
    const water = page.locator('.file-chip .upload-water')
    await expect(water).toHaveCSS('clip-path', /^inset\(0px 75% 0px 0px/)
    await page.evaluate(() => window.dispatchEvent(new Event('advance-upload')))
    await expect(water).toHaveCSS('clip-path', /^inset\(0px 40% 0px 0px/)
    await page.screenshot({ path: testInfo.outputPath('file-mid.png') })
    await page.getByRole('button', { name: 'Remove project-notes.txt' }).press('Enter')
    await expect(water).toHaveCount(0)
  })
}

test('phone image fill advances from the left without moving either selection', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' })
  const icon = readFileSync(new URL('../../public/icons/icon-192.png', import.meta.url))
  await holdUploads(page)
  let index = 0
  await page.route(`**/api/chats/${CHAT_ID}/images`, route => route.fulfill({ json: [{ ref: `phone-${++index}` }] }))
  await page.route('**/api/images/phone-*', route => route.fulfill({ contentType: 'image/png', body: icon }))
  await boot(page, CHAT_PATH, COMPOSER)
  await expect(page.locator('.history-skeleton-stack')).toHaveCount(0)
  for (const name of ['first.png', 'second.png']) {
    await attachComposerFile(page, { name, mimeType: 'image/png', buffer: icon })
  }
  const chips = page.locator('.pending-attachments .image-preview')
  await expect(chips.locator('.composer-upload-pct')).toHaveText(['25%', '25%'])
  const water = chips.first().locator('.upload-water')
  await expect(water).toHaveCSS('clip-path', /^inset\(0px 75% 0px 0px/)
  const before = await chips.elementHandles()
  const removed = await page.locator('.pending-attachments').evaluateHandle(tray => {
    const nodes: Node[] = []
    const observer = new MutationObserver(records => {
      for (const record of records) nodes.push(...record.removedNodes)
    })
    observer.observe(tray, { childList: true })
    return nodes
  })
  const boxes = await Promise.all(before.map(el => el.boundingBox()))
  await page.evaluate(() => window.dispatchEvent(new Event('advance-upload')))
  await expect(chips.locator('.composer-upload-pct')).toHaveText(['60%', '60%'])
  await expect(water).toHaveCSS('clip-path', /^inset\(0px 40% 0px 0px/)
  await page.screenshot({ path: testInfo.outputPath('phone-mid.png') })
  await page.evaluate(() => window.dispatchEvent(new Event('finish-upload')))
  await expect(chips.locator('.composer-upload-ready')).toHaveCount(2)
  await expect(chips.locator('.image-ref-chip')).toHaveText(['Image 1', 'Image 2'])
  expect(await removed.evaluate(nodes => nodes.some(node => node instanceof Element))).toBe(false)
  for (const [i, original] of before.entries()) {
    expect(await chips.nth(i).evaluate((el, old) => old === el, original)).toBe(true)
    expect(await original.boundingBox()).toEqual(boxes[i])
  }
  await page.screenshot({ path: testInfo.outputPath('phone-ready.png') })
})

test('Home keeps its image and remove control while waiting for confirmation', async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.addInitScript(() => {
    localStorage.setItem('ciao-setup-card-dismissed', '1')
    localStorage.setItem('ciao-theme', 'dark')
  })
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  await page.route('**/api/chats/*/images', async route => {
    await held
    await route.fulfill({ json: [{ ref: 'home.png' }] })
  })
  await boot(page, '/', '#home-intake-prompt')
  await attachComposerFile(page, { name: 'home.png', mimeType: 'image/png', buffer: PNG_1X1 })
  const chip = page.locator('.home-intake-attachment.image-preview')
  await expect(chip.getByRole('progressbar')).toBeVisible()
  const original = await chip.elementHandle()
  const remove = chip.getByRole('button', { name: 'Remove image 1' })
  await remove.focus()
  const box = await chip.boundingBox()
  release()
  await expect(chip.getByRole('status')).toHaveText('Image 1: Completed')
  expect(await chip.evaluate((el, old) => el === old, original)).toBe(true)
  expect(await chip.boundingBox()).toEqual(box)
  await expect(remove).toBeFocused()
  const prompt = page.locator('#home-intake-prompt')
  await prompt.fill('[Image 1] check and fix')
  await expect(page.locator('.empty-chat-suggestion')).toHaveCount(0)
  await expect(page.locator('.home-chat-title').filter({ hasText: /^New Chat$/ })).toHaveCount(0)
  await page.screenshot({ path: info.outputPath('home-upload.png') })
  await remove.press('Enter')
  await expect(chip).toHaveCount(0)
})

test('an image upload shows waves and holds Send until it lands', async ({ page }) => {
  let release!: () => void
  const released = new Promise<void>((resolve) => { release = resolve })
  await page.route(`**/api/chats/${CHAT_ID}/images`, async (route) => {
    await released
    await route.fulfill({ status: 200, contentType: 'application/json', body: '[{"ref":"img_e2e"}]' })
  })
  await page.route('**/api/images/img_e2e', route => route.fulfill({
    status: 200, contentType: 'image/png', body: PNG_1X1,
  }))
  await boot(page, CHAT_PATH, COMPOSER)

  await attachComposerFile(page, {
    name: 'shot.png', mimeType: 'image/png', buffer: PNG_1X1,
  })

  const upload = page.locator('.pending-attachments .comment-chip')
  await expect(upload).toHaveCount(1)
  await expect(upload.getByRole('progressbar')).toBeVisible()
  await expect(upload).toBeVisible()
  await expect(upload.locator('.image-ref-chip')).toHaveText('Image 1')
  await expect(upload.locator('img')).toHaveAttribute('src', /^blob:/)
  await expect(upload.getByRole('status')).toHaveText(/Loading Image 1…|Processing Image 1…/)
  const waves = upload.locator('.upload-water svg')
  await expect(waves).toHaveCount(2)
  await expect(waves.first()).not.toHaveCSS('animation-name', 'none')
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await expect(waves.first()).toHaveCSS('animation-name', 'none')
  await expect(upload.locator('.composer-upload-ready')).toHaveCount(0)

  await expect(page.locator(COMPOSER)).toHaveValue('[Image 1] ')
  await page.locator(COMPOSER).fill('hi')
  await expect(page.locator('.send-btn')).toBeDisabled()
  const pendingWidth = await upload.evaluate(el => el.getBoundingClientRect().width)
  const original = await upload.elementHandle()
  const thumb = await upload.locator('img').elementHandle()
  await upload.locator('.image-ref-chip').focus()

  release()
  await expect(page.locator('.composer-upload')).toHaveCount(0)
  await expect(page.locator('.image-preview .composer-upload-ready')).toBeVisible()
  await expect(upload.locator('.image-ref-chip')).toHaveText('Image 1')
  await expect(upload.getByRole('status')).toHaveText('Image 1: Completed')
  expect(await upload.evaluate((el, before) => el === before, original)).toBe(true)
  expect(await upload.locator('img').evaluate((el, before) => el === before, thumb)).toBe(true)
  await expect(upload.locator('.image-ref-chip')).toBeFocused()
  expect(await upload.evaluate(el => el.getBoundingClientRect().width)).toBeCloseTo(pendingWidth, 0)
  await expect(page.locator(COMPOSER)).toHaveValue('hi')
  await expect(page.locator('.send-btn')).toBeEnabled()
})

test('the open preview and later selection survive confirmation at the original insertion point', async ({ page }, testInfo) => {
  const icon = readFileSync(new URL('../../public/icons/icon-192.png', import.meta.url))
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  await page.route(`**/api/chats/${CHAT_ID}/images`, async route => {
    await pending
    await route.fulfill({ json: [{ ref: 'confirmed.png' }] })
  })
  await page.route('**/api/images/confirmed.png', route => route.fulfill({ contentType: 'image/png', body: icon }))
  await boot(page, CHAT_PATH, COMPOSER)
  await expect(page.locator('.history-skeleton-stack')).toHaveCount(0)
  const editor = page.locator(COMPOSER)
  await editor.fill('Compare here')
  await editor.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(8, 8))
  await attachComposerFile(page, { name: 'icon.png', mimeType: 'image/png', buffer: icon })
  await expect(page.getByRole('progressbar')).toBeVisible()
  await expect(editor).toHaveValue('Compare [Image 1] here')
  await editor.fill('Compare [Image 1] here please')
  await editor.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(18, 22, 'backward'))
  await page.screenshot({ path: testInfo.outputPath('chat-pending.png') })
  const thumbnail = await page.locator('.image-preview img').getAttribute('src')
  await page.getByRole('button', { name: 'Open image 1' }).click()
  const preview = page.locator('.fv-img')
  await expect(preview).toBeVisible()
  const src = await preview.getAttribute('src')
  expect(src).toMatch(/^blob:/)
  expect(src).not.toBe(thumbnail)
  release()
  await expect(page.locator('.image-preview img')).toHaveAttribute('src', '/api/images/confirmed.png')
  await expect(preview).toHaveAttribute('src', src!)
  await expect(preview).toBeVisible()
  await expect(editor).toHaveValue('Compare [Image 1] here please')
  expect(await editor.evaluate((el: HTMLTextAreaElement) => [el.selectionStart, el.selectionEnd, el.selectionDirection])).toEqual([18, 22, 'backward'])
  const readable = (url: string) => page.evaluate(url => fetch(url).then(r => r.ok, () => false), url)
  expect(await readable(thumbnail!)).toBe(false)
  expect(await readable(src!)).toBe(true)
  await page.screenshot({ path: testInfo.outputPath('chat-confirmed-preview.png') })
  await page.keyboard.press('Escape')
  await expect(preview).toHaveCount(0)
  expect(await readable(src!)).toBe(false)
  await page.screenshot({ path: testInfo.outputPath('chat-confirmed.png') })
})

test('reload during upload holds the orphaned reservation for review', async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 844 })
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  await page.route(`**/api/chats/${CHAT_ID}/images`, async route => {
    await pending
    await route.abort()
  })
  await boot(page, CHAT_PATH, COMPOSER)
  const editor = page.locator(COMPOSER)
  await editor.fill('Check')
  await attachComposerFile(page, { name: 'pending.png', mimeType: 'image/png', buffer: PNG_1X1 })
  await expect(page.getByRole('progressbar')).toBeVisible()
  await expect(editor).toHaveValue('Check [Image 1] ')
  await expect(page.locator('.image-review')).toHaveCount(0)
  await page.reload()
  release()
  await expect(editor).toHaveValue('Check [Image 1] ')
  await expect(page.locator('.image-preview')).toHaveCount(0)
  await expect(page.locator('.image-review')).toBeVisible()
  const review = page.locator('.image-review')
  const confirm = await review.locator('button').boundingBox()
  expect(confirm!.height).toBeGreaterThanOrEqual(44)
  expect(await review.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0)
  const text = await review.locator('span').boundingBox()
  expect(text!.x + text!.width <= confirm!.x || text!.y + text!.height <= confirm!.y).toBe(true)
  await page.screenshot({ path: info.outputPath('image-review.png') })
  await expect(page.locator('.send-btn')).toBeDisabled()
  await editor.press('Control+Enter')
  await expect(editor).toHaveValue('Check [Image 1] ')
  await editor.fill('Check')
  await page.locator('.image-review button').click()
  await page.reload()
  await expect(editor).toHaveValue('Check')
  await expect(page.locator('.send-btn')).toBeEnabled()
})

test('a completed upload reloads with its image and no pending review', async ({ page }) => {
  await page.route(`**/api/chats/${CHAT_ID}/images`, route => route.fulfill({ json: [{ ref: 'done.png' }] }))
  await page.route('**/api/images/done.png', route => route.fulfill({ contentType: 'image/png', body: PNG_1X1 }))
  await boot(page, CHAT_PATH, COMPOSER)
  await attachComposerFile(page, { name: 'done.png', mimeType: 'image/png', buffer: PNG_1X1 })
  await expect(page.locator('.composer-upload-ready')).toBeVisible()
  await page.reload()
  await expect(page.locator(COMPOSER)).toHaveValue('[Image 1] ')
  await expect(page.locator('.composer-upload-ready')).toBeVisible()
  await expect(page.locator('.image-review')).toHaveCount(0)
  await expect(page.locator('.send-btn')).toBeEnabled()
})

test('an ambiguous legacy Finder result blocks Chat until review and a separate Send', async ({ page }) => {
  await page.route('**/api/desktop-drop', route => route.fulfill({ json: { image_refs: ['b.png'] } }))
  await page.route('**/api/images/b.png', route => route.fulfill({ contentType: 'image/png', body: PNG_1X1 }))
  await boot(page, CHAT_PATH, COMPOSER)
  const editor = page.locator(COMPOSER)
  const text = 'Compare [Image 1] with [Image 2]'
  await editor.fill(text)
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('ciao:native-file-drop', {
    detail: { grantId: 'legacy', names: ['same.heic', 'same.heic'] },
  })))
  await expect(page.locator('.image-review')).toBeVisible()
  await page.reload()
  await expect(editor).toHaveValue(text)
  await expect(page.locator('.image-preview')).toHaveCount(1)
  await expect(page.locator('.image-review')).toBeVisible()
  await expect(page.locator('.send-btn')).toBeDisabled()
  await editor.press('Control+Enter')
  await expect(editor).toHaveValue(text)
  await editor.fill('Review [Image 1]')
  await page.locator('.image-review button').click()
  await page.reload()
  await expect(page.locator('.image-review')).toHaveCount(0)
  await expect(page.locator('.send-btn')).toBeEnabled()
  await expect(editor).toHaveValue('Review [Image 1]')
})

for (const [path, width] of [['/', 390], ['/quick', 680]] as const) {
  test(`Finder drop cancellation covers the whole selection on ${path}`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 280 })
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    await page.route('**/api/desktop-drop', async route => {
      await pending
      await route.fulfill({ json: { image_refs: ['a', 'b'], image_source_indices: [0, 2] } })
    })
    await boot(page, path, '#home-intake-prompt')
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('ciao:native-file-drop', {
      detail: { grantId: 'sample', names: ['same.heic', 'brief.pdf', 'same.heic'] },
    })))
    const group = page.locator('.finder-drop')
    await expect(group.getByRole('progressbar')).toHaveCount(3)
    await expect(group.locator('.composer-upload')).toHaveCount(3)
    for (const progress of await group.locator('.composer-upload').all()) {
      await expect(progress).toHaveCSS('margin-right', '0px')
    }
    await expect(group.getByRole('button')).toHaveCount(1)
    const cancel = group.getByRole('button', { name: 'Remove Finder drop: Image 1, Image 2, brief.pdf' })
    await cancel.focus()
    const tray = page.locator('.pending-attachments')
    expect(await tray.evaluate(el => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1)
    await page.screenshot({ path: testInfo.outputPath(`finder-${width}.png`) })
    await cancel.press('Enter')
    release()
    await expect(page.locator('.pending-attachments')).toHaveCount(0)
  })
}
