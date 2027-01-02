import { expect, test } from '@playwright/test'
import { boot, COMPOSER, isolate } from '../support/app'

for (const reducedMotion of ['no-preference', 'reduce'] as const) {
  test(`overlay feedback respects motion and keyboard focus (${reducedMotion})`, async ({ page }, info) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.emulateMedia({ reducedMotion })
    await isolate(page, `overlay-motion-${info.testId}`)
    await boot(page, '/chat/alpha-chat-1', COMPOSER)
    const draft = page.locator(COMPOSER)
    await draft.fill('Keep my draft')
    const events = await page.evaluateHandle(() => {
      const names: string[] = []
      document.addEventListener('animationstart', event => names.push(event.animationName))
      return names
    })
    const more = page.locator('.chat-more-btn')
    await more.press('Enter')
    await page.getByRole('menuitem', { name: 'Delete', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Delete chat' })
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused()
    await expect(page.getByRole('menu')).toHaveCount(0)
    await page.screenshot({ path: info.outputPath('confirmation.png') })
    await page.keyboard.press('Escape')
    await expect(page.locator('.confirm-backdrop')).toHaveCount(0)
    await expect(draft).toHaveValue('Keep my draft')
    const observed = await events.jsonValue()
    for (const name of ['menu-open', 'dialog-open', 'dim-out', 'dialog-close']) {
      expect(observed.includes(name), `${name}: ${observed}`).toBe(reducedMotion === 'no-preference')
    }

    await page.setViewportSize({ width: 1280, height: 800 })
    const search = page.getByRole('searchbox', { name: 'Search', exact: true })
    await search.click()
    const input = page.locator('#chat-search-input')
    await expect(input).toBeFocused()
    await input.fill('alpha')
    await expect(page.locator('.chat-search')).toHaveCSS('animation-name', reducedMotion === 'reduce' ? 'none' : 'dim-in')
    await page.keyboard.press('Escape')
    await expect(input).toHaveCount(0)
    await expect(search).toBeFocused()
    await expect(draft).toHaveValue('Keep my draft')
  })
}
