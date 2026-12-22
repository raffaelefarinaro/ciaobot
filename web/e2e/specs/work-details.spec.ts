import { expect, test } from '@playwright/test'
import { boot, COMPOSER, isolate, openChatDetails, TOUCH_FLOOR } from '../support/app'

for (const mobile of [false, true]) {
  test.describe(mobile ? 'Chat details drawer' : 'Chat details window', () => {
    test.use({ viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 }, hasTouch: mobile })

    test('shows readable context and supports closing and reopening', async ({ page }, testInfo) => {
      await isolate(page, `work-details-${mobile}`)
      await page.route('**/api/projects', async route => {
        const response = await route.fetch()
        const projects = await response.json()
        await route.fulfill({ response, json: projects.map((project: Record<string, unknown>) => ({
          ...project,
          context: 'Synthetic project planning. Hub doc: planning.md',
          vault_doc_path: 'alpha/memory-vault/projects/planning.md',
        })) })
      })
      await boot(page, '/chat/alpha-chat-2', COMPOSER)
      const surface = page.locator('#chat-work-rail')
      if (mobile) await openChatDetails(page)
      await expect(surface).toBeVisible()
      const info = surface.getByRole('button', { name: 'Context', exact: true })
      await expect(surface.getByText('Usage not reported yet.')).toBeVisible()
      await info.click()
      await expect(surface.getByRole('dialog', { name: 'Context' })).toBeVisible()
      const loaded = surface.locator('details.agent-context-loaded')
      await expect(loaded).not.toHaveAttribute('open')
      await loaded.locator('summary').click()
      await expect(loaded).toHaveAttribute('open')
      await expect(surface.locator('.agent-context-description')).toContainText('Synthetic')
      await expect(surface.locator('pre')).toHaveCount(0)
      await expect(surface).not.toContainText('project_context=')
      const documentLink = surface.locator('.agent-context-description a.file-link')
      await expect(documentLink).toHaveText('planning.md')
      await expect(documentLink).toHaveAttribute('data-file-path', 'alpha/memory-vault/projects/planning.md')
      await expect(surface.locator('.agent-context-doc')).toHaveCount(0)
      await documentLink.focus()
      await expect(documentLink).toBeFocused()
      const close = surface.getByRole('button', { name: 'Hide chat details' })
      await expect(close.locator('svg path')).toHaveAttribute('d', 'm6 6 12 12M18 6 6 18')
      const size = await close.boundingBox()
      if (mobile) {
        expect(size!.width).toBeGreaterThanOrEqual(TOUCH_FLOOR)
        expect(size!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR)
      }
      await page.locator('html').evaluate(el => el.classList.remove('theme-light'))
      await page.screenshot({ path: testInfo.outputPath('dark.png'), animations: 'disabled' })
      await page.locator('html').evaluate(el => el.classList.add('theme-light'))
      await page.screenshot({ path: testInfo.outputPath('light.png'), animations: 'disabled' })
      await page.keyboard.press('Escape')
      await expect(surface.getByRole('dialog')).toHaveCount(0)
      await expect(info).toBeFocused()
      await close.click()
      await expect(surface).toHaveCount(0)
      // At phone width the drawer was opened from the ⋯ menu, so ⋯ gets focus back.
      const opener = mobile
        ? page.getByRole('button', { name: /^More chat actions/ })
        : page.locator('.work-inspector-trigger')
      await expect(opener).toBeFocused()
      if (mobile) {
        await opener.press('Enter')
        await expect(page.getByRole('menuitem', { name: 'Pin to Home' })).toBeFocused()
        await page.keyboard.press('ArrowDown')
        await expect(page.getByRole('menuitem', { name: 'Chat details' })).toBeFocused()
        await page.keyboard.press('Enter')
      } else {
        await opener.press('Enter')
      }
      await expect(surface).toBeVisible()
      await expect(close).toBeFocused()
      const overflow = await surface.evaluate(el => el.scrollWidth - el.clientWidth)
      expect(overflow).toBe(0)
      await page.locator('html').evaluate(el => el.style.setProperty('--font-scale', '1.5'))
      await expect(close).toBeVisible()
      expect(await surface.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0)
    })
  })
}

test('the Context meter and Compact read an ACP turn\'s usage', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await isolate(page, `work-details-acp-usage-${testInfo.workerIndex}`)
  await boot(page, '/chat/alpha-chat-2', COMPOSER)
  // The fixture chat starts empty; its default transcript ends on a reply with ACP usage.
  await page.request.post('/__fixture__/transcript', { data: {} })
  await page.reload()
  await expect(page.locator('.startup-overlay')).toHaveCount(0)
  const surface = page.locator('#chat-work-rail')
  const meter = surface.getByRole('meter', { name: 'Context window used' })
  await expect(meter).toContainText('39% used')
  await expect(meter).toHaveAttribute('title', '78.4k of 200k tokens')
  await expect(surface.getByRole('button', { name: 'Compact' })).toBeEnabled()
  await surface.locator('section.agent-context').screenshot({ path: testInfo.outputPath('context.png') })
})
