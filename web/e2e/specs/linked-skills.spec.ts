import { expect, test, type Page } from '@playwright/test'
import { boot, COMPOSER, horizontalOverflow, isolate, TOUCH_FLOOR } from '../support/app'

const draft = 'Please check this, then /ciao-'
const names = ['ciao-capabilities', 'ciao-dev-install', 'ciao-release', 'ciao-release-ios', 'ciao-release-notes', 'ciao-upkeep']

test.beforeEach(async ({ page }, info) => {
  await isolate(page, info.testId)
  await page.route('**/api/commands?*', async route => {
    const query = new URL(route.request().url()).searchParams
    const linked = query.get('workspace') === 'alpha' && (
      query.get('chat_id') === 'alpha-chat-1' || query.get('project_id') === 'alpha-general'
    )
    const skills = (linked ? names : names.slice(0, 1)).map(name => ({
      name, source: 'skill', description: `Instructions for ${name}`, argument_hint: '',
    }))
    await route.fulfill({ json: { commands: [], skills } })
  })
})

async function checkPicker(page: Page, selector: string, linked: boolean) {
  const input = page.locator(selector)
  await input.fill(draft)
  const picker = page.getByRole('listbox', { name: 'Slash commands' })
  await expect(picker.locator('.commands-picker-name')).toHaveText(
    (linked ? names : names.slice(0, 1)).map(name => `/${name}`),
  )
  await expect(input).toBeFocused()
  expect((await horizontalOverflow(page)).overflow).toBeLessThanOrEqual(0)
  return picker
}

test('chat keeps keyboard selection in the draft and drops linked skills on chat switch', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('ciao-theme', 'dark'))
  await boot(page, '/chat/alpha-chat-1', COMPOSER)
  const picker = await checkPicker(page, COMPOSER, true)
  const input = page.locator(COMPOSER)
  // Wrapping to the last row must scroll the list without blurring the draft.
  await input.press('ArrowUp')
  const selected = picker.getByRole('option', { selected: true })
  await expect(selected).toContainText('/ciao-upkeep')
  await expect(selected).toBeInViewport({ ratio: 0.95 })
  await input.press('Enter')
  await expect(input).toHaveValue(`${draft}upkeep`)
  await expect(input).toBeFocused()
  await page.locator('.chat-item', { hasText: 'alpha second conversation' }).click()
  await expect(page).toHaveURL(/alpha-chat-2$/)
  await checkPicker(page, COMPOSER, false)
})

for (const path of ['/', '/quick']) {
  test(`project change removes repository matches in ${path}`, async ({ page }) => {
    const selector = '#home-intake-prompt'
    await boot(page, path, selector)
    const picker = await checkPicker(page, selector, true)
    await page.locator(selector).press('ArrowUp')
    const selected = picker.getByRole('option', { selected: true })
    await expect(selected.locator('.commands-picker-name')).toHaveText('/ciao-upkeep')
    // Measure before Tab: a clipped row can still be selected and accepted.
    await expect.poll(() => selected.evaluate(row => {
      const list = row.closest<HTMLElement>('[role="listbox"]')!
      const top = list.getBoundingClientRect().top + list.clientTop
      const rect = row.getBoundingClientRect()
      return Math.max(top - rect.top, rect.bottom - (top + list.clientHeight))
    }), { message: 'Upkeep must fit inside the picker after ArrowUp' }).toBeLessThanOrEqual(0.5)
    await page.locator(selector).press('Tab')
    await expect(page.locator(selector)).toHaveValue(`${draft}upkeep`)
    await page.getByRole('button', { name: /^Choose a project for the new chat/ }).click()
    await page.getByRole('option', { name: /alpha-notes/ }).click()
    await page.locator(selector).fill('')
    await checkPicker(page, selector, false)
  })
}

test.describe('phone', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } })
  test('linked skills remain reachable on a phone', async ({ page }) => {
    await boot(page, '/chat/alpha-chat-1', COMPOSER)
    const picker = await checkPicker(page, COMPOSER, true)
    const release = picker.getByText('/ciao-release', { exact: true })
    for (const row of await picker.getByRole('option').all()) {
      expect((await row.boundingBox())!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR)
    }
    await release.tap()
    await expect(page.locator(COMPOSER)).toHaveValue(`${draft}release`)
  })
})
