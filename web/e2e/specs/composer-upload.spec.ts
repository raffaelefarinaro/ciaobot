import { expect, test } from '@playwright/test'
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

  await page.locator(COMPOSER).fill('hi')
  await expect(page.locator('.send-btn')).toBeDisabled()

  release()
  await expect(page.locator('.composer-upload')).toHaveCount(0)
  await expect(page.locator('.image-preview .composer-upload-ready')).toBeVisible()
  await expect(upload.locator('.image-ref-chip')).toHaveText('Image 1')
  await expect(upload.getByRole('status')).toHaveText('Image 1: Completed')
  await expect(page.locator(COMPOSER)).toHaveValue(/hi \[Image 1\]/)
  await expect(page.locator('.send-btn')).toBeEnabled()
})
