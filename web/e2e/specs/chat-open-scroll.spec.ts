import { devices, expect, test } from '@playwright/test'
import { boot, COMPOSER, isolate } from '../support/app'

test.use({ viewport: devices['iPhone 13'].viewport, isMobile: true, hasTouch: true })

test('follows late transcript growth after switching chats until the reader scrolls up', async ({ page }, testInfo) => {
  await isolate(page, `chat-open-scroll-${testInfo.workerIndex}`)
  await page.route('**/api/chats/alpha-chat-2/messages*', route => route.fulfill({
    json: Array.from({ length: 18 }, (_, index) => ({
      role: index % 2 ? 'assistant' : 'user',
      content: `Conversation message ${index + 1}`,
      timestamp: '2026-11-01T12:00:00Z',
    })),
  }))
  await boot(page, '/chat/alpha-chat-1', COMPOSER)
  await page.getByRole('button', { name: 'Open sidebar', exact: true }).click()
  await page.getByRole('link', { name: /alpha second conversation/ }).first().click()
  await expect(page).toHaveURL(/\/chat\/alpha-chat-2$/)
  const transcript = page.locator('.chat-panel .messages')
  await expect(transcript.getByText('Conversation message 18')).toBeVisible()
  await expect(transcript.locator('.history-skeleton-stack')).toHaveCount(0)
  const distanceFromBottom = () => transcript.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)
  await expect.poll(distanceFromBottom).toBeLessThanOrEqual(4)

  // Growing an already rendered row models a late image or rich preview.
  // Finish closing the drawer before simulating independent content growth.
  await expect(page.getByRole('button', { name: 'Open sidebar', exact: true })).toBeVisible()
  await transcript.dispatchEvent('pointerdown')
  const earlierMessage = transcript.getByText('Conversation message 1', { exact: true })
  const previousHeight = await transcript.evaluate(el => el.scrollHeight)
  await earlierMessage.evaluate(el => { el.closest<HTMLElement>('[data-msg-role]')!.style.minHeight = '260px' })
  await expect.poll(() => transcript.evaluate(el => el.scrollHeight)).toBeGreaterThan(previousHeight + 100)
  await expect.poll(distanceFromBottom).toBeLessThanOrEqual(4)

  await transcript.evaluate(el => { el.scrollTop -= 200 })
  await expect(page.getByRole('button', { name: 'Scroll to bottom', exact: true })).toBeVisible()
  await transcript.getByText('Conversation message 18').evaluate(el => {
    el.closest<HTMLElement>('[data-msg-role]')!.style.minHeight = '300px'
  })
  await expect.poll(distanceFromBottom).toBeGreaterThan(100)
})
