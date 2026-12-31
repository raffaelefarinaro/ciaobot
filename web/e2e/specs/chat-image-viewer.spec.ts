import { snapshot } from '../../src/test/agUiFixtures'
import { readFileSync } from 'node:fs'
import { expect, test } from '@playwright/test'
import { COMPOSER, attachComposerFile, boot, isolate, settled } from '../support/app'

test('sent files align with images and wrap inside the message on phones', async ({ page }, info) => {
  await isolate(page, `attachments-${info.testId}`)
  await page.addInitScript(() => localStorage.setItem('ciao-theme', 'dark'))
  const name = 'ScreenRecording_12-31-2026 19-19-30.mov'
  await page.route('**/api/chats/alpha-chat-1/messages*', route => route.fulfill({ json: snapshot([
    { role: 'user', content: `Compare these files.\n\nAttached files:\n- brief.pdf: \`/v/brief.pdf\`\n- ${name}: \`/v/${name}\``,
      images: ['upload-sample.png'], turn_index: 0 },
  ]) }))
  await page.route('**/api/images/upload-sample.png', route => route.fulfill({
    body: readFileSync(new URL('../../public/icons/icon-192.png', import.meta.url)), contentType: 'image/png',
  }))
  await boot(page, '/chat/alpha-chat-1', COMPOSER)
  const row = page.locator('.message-attachments')
  await expect(row.locator('.message-file-name').last()).toHaveText(name)
  for (const width of [1280, 360]) {
    await page.setViewportSize({ width, height: 844 })
    await settled(row)
    const [image, file, recording] = await row.locator(':scope > *').evaluateAll(nodes =>
      nodes.map(node => node.getBoundingClientRect().toJSON()))
    expect(file.top).toBe(image.top)
    expect(file.height).toBe(image.height)
    const body = await page.locator('.message.user .message-body').boundingBox()
    expect(image.left).toBe(body!.x)
    expect(recording.right).toBeLessThanOrEqual(body!.x + body!.width)
    if (width === 360) {
      expect(recording.top).toBeGreaterThan(image.top)
      expect(recording.left).toBe(image.left)
      await expect(row.locator('.message-file-name').last().locator('span:last-child')).toHaveText('.mov')
    }
  }
})

for (const source of ['sent', 'composer']) {
  test(`image viewer travels between the ${source} chip and dialog`, async ({ page }, info) => {
    await isolate(page, `image-motion-${info.testId}`)
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    if (source === 'composer') await page.setViewportSize({ width: 390, height: 844 })
    const png = readFileSync(new URL('../../public/icons/icon-192.png', import.meta.url))
    await page.route('**/api/chats/alpha-chat-1/messages*', route => route.fulfill({ json: snapshot([
      { role: 'user', content: 'Screenshot', images: ['upload-sample.png'], turn_index: 0 },
    ]) }))
    await page.route('**/api/images/upload-sample.png', route => route.fulfill({ body: png, contentType: 'image/png' }))
    await page.route('**/api/chats/alpha-chat-1/images', route => route.fulfill({ json: [{ ref: 'upload-sample.png' }] }))
    await boot(page, '/chat/alpha-chat-1', COMPOSER)
    if (source === 'composer') {
      await attachComposerFile(page, { name: 'icon.png', mimeType: 'image/png', buffer: png })
      await expect(page.locator('.image-preview img')).toHaveAttribute('src', '/api/images/upload-sample.png')
    }
    const chip = page.locator(source === 'sent' ? '.message-image-link' : '.image-preview')
    const trigger = source === 'sent' ? chip : chip.locator('.image-ref-chip')
    // Sample both ends synchronously so a busy runner cannot miss a short animation.
    const trips = await chip.evaluateHandle(origin => {
      const samples: { direction: PlaybackDirection; distance: number; growth: number }[] = []
      const animate = Element.prototype.animate
      Element.prototype.animate = function (frames, options) {
        const animation = animate.call(this, frames, options)
        if (this.matches('.fv-modal') && animation.effect?.getTiming().duration === 310) {
          const direction = animation.effect.getTiming().direction!
          const chipBox = origin.getBoundingClientRect()
          animation.currentTime = direction === 'reverse' ? 309.99 : 0
          const small = this.getBoundingClientRect()
          animation.currentTime = direction === 'reverse' ? 0 : 309.99
          const large = this.getBoundingClientRect()
          animation.currentTime = 0
          samples.push({ direction, growth: large.width / small.width,
            distance: Math.hypot((small.left + small.right - chipBox.left - chipBox.right) / 2,
              (small.top + small.bottom - chipBox.top - chipBox.bottom) / 2) })
        }
        return animation
      }
      return samples
    })
    const dialog = page.locator('.fv-modal')
    await trigger.click()
    await expect(dialog.locator('.fv-img')).toBeVisible()
    await settled(dialog)
    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)
    await expect(trigger).toBeFocused()
    const samples = await trips.jsonValue()
    expect(samples.map(s => s.direction)).toEqual(['normal', 'reverse'])
    for (const sample of samples) {
      expect(sample.distance).toBeLessThan(2)
      expect(sample.growth).toBeGreaterThan(1.5)
    }
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await trigger.click()
    await expect(dialog).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)
    expect(await trips.jsonValue()).toHaveLength(2)
  })
}

/**
 * A message attachment is a served `/api/images/<ref>`, not a workspace path.
 * Tapping it must open the in-app viewer over the chat, not navigate the whole
 * PWA to the raw image (an installed PWA replaces the transcript, and Back
 * returns to a reloaded chat).
 */
test('a message image opens in the file viewer', async ({ page }, testInfo) => {
  await isolate(page, `chat-image-${testInfo.workerIndex}`)
  await boot(page, '/chat/alpha-chat-1', COMPOSER)
  // The fixture chat starts empty; the image message needs the transcript.
  await page.request.post('/__fixture__/transcript', { data: {} })
  await page.reload()
  await expect(page.locator('.startup-overlay')).toHaveCount(0)

  const link = page.locator('.message-image-link')
  await expect(link).toBeVisible()
  await expect(link.locator('.message-image')).toHaveAttribute('src', '/api/images/upload-sample.png')
  await expect(link).toHaveText('Image 1')

  const url = page.url()
  await link.click()

  const viewer = page.locator('.fv-modal')
  await expect(viewer).toBeVisible()
  expect(page.url()).toBe(url)
  await expect(viewer.locator('.fv-title')).toHaveText('upload-sample.png')
  await expect(viewer.locator('.fv-img')).toHaveAttribute('src', '/api/images/upload-sample.png')

  await page.keyboard.press('Escape')
  await expect(viewer).toHaveCount(0)
  await expect(link).toBeFocused()
  expect(page.url()).toBe(url)
})

for (const width of [390, 1440]) {
test(`assistant images load only in the file viewer at ${width}px`, async ({ page }, testInfo) => {
  await page.setViewportSize({ width, height: 844 })
  await isolate(page, `chat-embedded-image-${width}-${testInfo.workerIndex}`)
  const shot = 'memory-vault/projects/active/ciao-improvements/code-mode-auto-chat-details-v2.png'
  const png = readFileSync(new URL('../../public/icons/icon-192.png', import.meta.url))
  await page.route('**/api/chats/alpha-chat-1/messages*', route => route.fulfill({ json: snapshot([
    { role: 'user', content: 'Show the screenshot', turn_index: 0 },
    { role: 'assistant', content: `Here it is:\n\n![Chat details after the change](${shot})`, turn_index: 0 },
  ]) }))
  const imageRequests: string[] = []
  const resolved = `/synthetic/alpha/${shot}`
  await page.route('**/api/chats/alpha-chat-1/file-path?*', route => {
    expect(new URL(route.request().url()).searchParams.get('path')).toBe(shot)
    return route.fulfill({ json: { path: resolved } })
  })
  await page.route('**/api/chats/alpha-chat-1', route => {
    if (route.request().method() !== 'PATCH') return route.fallback()
    return route.fulfill({ json: { chat_id: 'alpha-chat-1', pinned_file_path: resolved, pin_revision: 1, dismissed_pin_paths: [] } })
  })
  await page.route('**/api/workspace-image?*', route => {
    imageRequests.push(route.request().url())
    return route.fulfill({ body: png, contentType: 'image/png' })
  })

  await boot(page, '/chat/alpha-chat-1', COMPOSER)
  const reply = page.locator('.message.assistant .message-content')
  const link = reply.getByRole('link', { name: 'Chat details after the change' })
  await expect(link).toBeVisible()
  await expect(reply.locator('img')).toHaveCount(0)
  expect(imageRequests).toHaveLength(0)
  await link.click()
  const img = page.locator(width === 390 ? '.fv-modal .fv-img' : '.pinned-file-panel img')
  await expect(img).toBeVisible()
  await expect.poll(() => img.evaluate(el => (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
  const url = new URL(imageRequests[0])
  expect(url.searchParams.get('path')).toBe(resolved)
  await expect(reply.locator('img')).toHaveCount(0)
  await page.screenshot({ path: testInfo.outputPath(`viewer-${width}.png`) })
})
}
