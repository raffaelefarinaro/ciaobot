import { snapshot, toolCall } from '../../src/test/agUiFixtures'
import { expect, test, type Page } from '@playwright/test'
import { COMPOSER, boot, horizontalOverflow, isolate, settled, TOUCH_FLOOR } from '../support/app'

// Real layout is essential here: jsdom cannot establish a single visual line,
// slide motion, a 44px touch target, or overflow at phone width / browser zoom.
async function speak(page: Page, frames: unknown[]) {
  const status = await page.evaluate(async (frames) => {
    const response = await fetch('/__fixture__/chat-frame', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: 'alpha-chat-1', frames }),
    })
    return response.status
  }, frames)
  expect(status).toBe(200)
}

for (const reduced of [false, true]) {
  test(`Working folds into Activity at the tail (reduced motion: ${reduced})`, async ({ page }, info) => {
    await isolate(page, `working-fold-${info.testId}`)
    await page.emulateMedia({ reducedMotion: reduced ? 'reduce' : 'no-preference' })
    const chat_id = 'alpha-chat-1'
    const history = snapshot(Array.from({ length: 40 }, (_, i) => ({
      role: i % 2 ? 'assistant' : 'user', content: `Earlier message ${i}`,
    })))
    // Keep the provisional disclosure mounted through the full animation.
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    let finishing = false
    await page.route(`**/api/chats/${chat_id}/messages*`, async route => {
      if (finishing) await held
      await route.fulfill({ json: history })
    })
    await boot(page, `/chat/${chat_id}`, COMPOSER)
    const transcript = page.locator('.chat-panel .messages')
    await expect(transcript.getByText('Earlier message 39')).toBeInViewport()
    await page.request.post('/__fixture__/streams', { data: { chat_ids: [chat_id] } })
    await speak(page, [
      { type: 'RUN_STARTED', threadId: chat_id, runId: 'fold' },
      { type: 'CUSTOM', name: 'ciao.user_echo', value: { text: 'Check it.', turn_index: 20 } },
      ...toolCall('Read', '/fixture/check.md', 'r'),
      { type: 'TOOL_CALL_RESULT', messageId: 'r', toolCallId: 'r', content: '', ciao: { tool_name: 'Read' } },
    ])
    await expect(transcript.locator('.trace-block.live')).toBeInViewport()
    await transcript.evaluate(el => {
      el.addEventListener('animationstart', event => {
        const target = event.target as HTMLElement
        if (target.matches('.working-fold')) el.setAttribute('data-fold-duration', getComputedStyle(target).animationDuration)
      })
    })
    finishing = true
    try {
      await speak(page, [{ type: 'RUN_FINISHED', threadId: chat_id, runId: 'fold', result: { text: 'Checked.' } }])
      await page.request.post('/__fixture__/streams', { data: { chat_ids: [] } })
      await expect(transcript.locator('.message.assistant').last()).toContainText('Checked.')
      await expect(transcript.locator('.trace-block:not(.live) .trace-summary')).toBeInViewport()
      if (!reduced) await expect(transcript).toHaveAttribute('data-fold-duration', '0.26s')
      await expect(transcript.locator('.working-fold')).toHaveCount(0)
      if (reduced) expect(await transcript.getAttribute('data-fold-duration')).toBeNull()
      await expect.poll(() => transcript.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThanOrEqual(4)
    } finally {
      release()
    }
  })
}

for (const phone of [false, true]) {
  test(`live Working stays one line and expands with the keyboard (${phone ? 'phone' : 'desktop'})`, async ({ page }, info) => {
    await page.setViewportSize(phone ? { width: 390, height: 844 } : { width: 1280, height: 900 })
    if (phone) {
      const cdp = await page.context().newCDPSession(page)
      await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 })
    }
    await isolate(page, `working-row-${info.workerIndex}-${phone}`)
    await boot(page, '/chat/alpha-chat-1', COMPOSER)
    await speak(page, [
      ...toolCall('Read', '/fixture/first.md', 'read-1'),
      ...toolCall('Skill', '', 'skill-1'),
      ...toolCall('Skill', 'docs', 'skill-1'),
      ...toolCall('Skill', 'pdf', 'skill-2'),
      ...toolCall('Read', '/fixture/second.md', 'read-2'),
    ])
    const row = page.locator('.trace-block.live .trace-summary')
    await expect(row).toBeVisible()
    await expect(row).toHaveAttribute('aria-expanded', 'false')
    await expect(row).toContainText('second.md')
    await expect(row.locator('.live-step-enter-active, .live-step-leave-active')).toHaveCount(0)
    await expect(page.locator('.trace-block.live .trace-body')).toHaveCount(0)
    const box = await row.boundingBox()
    expect(box!.height).toBeLessThanOrEqual(phone ? 48 : 40)
    if (phone) expect(box!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR)
    expect((await horizontalOverflow(page)).overflow).toBeLessThanOrEqual(1)
    await page.screenshot({ path: info.outputPath('working-collapsed.png') })

    await row.focus()
    await page.keyboard.press('Enter')
    await expect(row).toHaveAttribute('aria-expanded', 'true')
    await expect(page.locator('.trace-block.live .trace-body')).toContainText('first.md')
    await expect(page.locator('.trace-block.live .trace-body')).toContainText('second.md')
    const skillRows = page.locator('.trace-block.live .trace-body').getByText(/^⚡ Skill/)
    await expect(skillRows).toHaveText(['⚡ Skill docs', '⚡ Skill pdf'])
    await settled(row)
    await page.screenshot({ path: info.outputPath('working-expanded.png') })
    await page.keyboard.press('Space')
    await expect(row).toHaveAttribute('aria-expanded', 'false')

    // Observe actual browser motion, rather than merely finding CSS class names.
    await row.evaluate((element) => {
      const preview = element.querySelector('.live-preview')!
      preview.setAttribute('data-saw-motion', 'false')
      const observer = new MutationObserver(() => {
        const moving = Array.from(preview.querySelectorAll('span')).some(span => {
          const transform = getComputedStyle(span).transform
          return transform !== 'none' && transform !== 'matrix(1, 0, 0, 1, 0, 0)'
        })
        if (moving) {
          preview.setAttribute('data-saw-motion', 'true')
          observer.disconnect()
        }
      })
      observer.observe(preview, { subtree: true, attributes: true, childList: true })
    })
    await speak(page, [...toolCall('Read', '/fixture/third.md', 'read-3')])
    await expect(row.locator('.live-preview')).toHaveAttribute('data-saw-motion', 'true')
    await expect(row).toContainText('third.md')
    await expect(row.locator('.live-step-enter-active, .live-step-leave-active')).toHaveCount(0)

    await page.emulateMedia({ reducedMotion: 'reduce' })
    await speak(page, [...toolCall('Grep', 'a-very-long-search-description-'.repeat(20), 'search-3')])
    await expect(row).toContainText('Searching')
    await page.evaluate(() => { document.documentElement.style.zoom = '2' })
    await expect(row).toHaveAttribute('aria-expanded', 'false')
    expect((await horizontalOverflow(page)).overflow).toBeLessThanOrEqual(1)
    await row.focus()
    await page.keyboard.press('Enter')
    await expect(page.locator('.trace-block.live .trace-body')).toContainText('first.md')
  })
}
