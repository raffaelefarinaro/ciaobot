import { expect, test } from '@playwright/test'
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

  release()
  await expect(page.locator('.composer-upload')).toHaveCount(0)
  await expect(page.locator('.image-preview .composer-upload-ready')).toBeVisible()
  await expect(upload.locator('.image-ref-chip')).toHaveText('Image 1')
  await expect(upload.getByRole('status')).toHaveText('Image 1: Completed')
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

test('reload during upload holds the orphaned reservation for review', async ({ page }) => {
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
