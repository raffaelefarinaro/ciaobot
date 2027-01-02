import { expect, test } from '@playwright/test'
import { COMPOSER, activeWorkspaceButton, boot, isolate } from '../support/app'

/**
 * Why this is a browser test and not a vitest one.
 *
 * The rule in CLAUDE.md — unmodified 1-9 map to the *visible* sidebar order and
 * stay inert while a text field is focused — is entirely about `document
 * .activeElement`. jsdom will happily report a focused textarea that no real
 * keystroke is routed to, and `@vue/test-utils` dispatches synthetic
 * KeyboardEvents straight at a handler, so a mounted test can pass while the
 * shortcut in a real browser is either dead or stealing digits from the
 * composer. Only a real browser decides where a typed character lands.
 */
test.describe('workspace shortcuts', () => {
  test.beforeEach(async ({ page }, testInfo) => {
    await isolate(page, `shortcuts-${testInfo.workerIndex}`)
  })

  test('digits follow the visible sidebar order', async ({ page }) => {
    await boot(page)

    // The scope control and its menu are the visible workspace order.
    const scope = activeWorkspaceButton(page)
    await expect(scope).toContainText('Alpha')
    await scope.click()
    const menu = page.getByRole('menu', { name: 'Choose workspace' })
    const options = menu.getByRole('menuitem')
    await expect(options.nth(0)).toContainText('Alpha')
    await expect(options.nth(1)).toContainText('Beta')
    await expect(options.nth(2)).toContainText('Gamma')

    // The open menu owns the keyboard; workspace shortcuts resume on dismissal.
    await page.keyboard.press('Escape')
    await expect(menu).toHaveCount(0)
    await page.keyboard.press('3')
    await expect(activeWorkspaceButton(page)).toContainText('Gamma')

    await page.keyboard.press('1')
    await expect(activeWorkspaceButton(page)).toContainText('Alpha')
  })

  test('switching workspace from the sidebar lands on its Home, and a reload keeps it', async ({ page }) => {
    const chooseBeta = async () => {
      await activeWorkspaceButton(page).click()
      await page.getByRole('menu', { name: 'Choose workspace' }).getByRole('menuitem', { name: /Beta/ }).click()
      await expect(activeWorkspaceButton(page)).toContainText('Beta')
    }

    // From an open chat.
    await boot(page, '/chat/alpha-chat-1', COMPOSER)
    await chooseBeta()
    await expect(page).toHaveURL(/\/$/)
    await expect(page.locator(COMPOSER)).toHaveCount(0)

    // From Home: no chat of the new workspace opens, and none is remembered
    // for the reload to bring back.
    await page.keyboard.press('1')
    await expect(activeWorkspaceButton(page)).toContainText('Alpha')
    await chooseBeta()
    await expect(page.locator(COMPOSER)).toHaveCount(0)
    await page.reload()
    await expect(activeWorkspaceButton(page)).toContainText('Beta')
    await expect(page).toHaveURL(/\/$/)
    await expect(page.locator(COMPOSER)).toHaveCount(0)
  })

  test('a digit typed into the composer stays in the composer', async ({ page }) => {
    await boot(page, '/chat/alpha-chat-1', COMPOSER)

    const composer = page.locator(COMPOSER)
    await composer.click()
    await expect(composer).toBeFocused()

    await page.keyboard.type('2')

    // Both halves matter: the workspace must not move, and the character must
    // actually reach the field. A handler that merely returns early would pass
    // the first assertion and fail the second.
    await expect(composer).toHaveValue('2')
    await expect(activeWorkspaceButton(page)).toContainText('Alpha')

    // Focus leaves the field, and the same key now means "switch workspace".
    await composer.blur()
    await page.keyboard.press('2')
    await expect(activeWorkspaceButton(page)).toContainText('Beta')
  })

  test('the Mac app switches workspaces and opens the model picker with Command', async ({ page }) => {
    await page.addInitScript(() => {
      Object.assign(window, { __CIAOBOT_DESKTOP__: true, __CIAOBOT_DESKTOP_COMMAND_M__: true })
    })
    await boot(page, '/chat/alpha-chat-1', COMPOSER)
    const composer = page.locator(COMPOSER)
    await composer.click()

    await page.keyboard.type('2')
    await expect(composer).toHaveValue('2')
    await expect(activeWorkspaceButton(page)).toContainText('Alpha')
    await expect(activeWorkspaceButton(page)).toHaveAttribute('aria-keyshortcuts', 'Meta+1')
    await page.keyboard.press('Alt+KeyM')
    await expect(page.getByRole('listbox')).toHaveCount(0)
    await page.keyboard.press('Meta+KeyM')
    await expect(page.getByRole('listbox')).toBeVisible()
    await page.keyboard.press('Escape')
    await composer.focus()

    await page.keyboard.press('Meta+Digit2')
    await expect(activeWorkspaceButton(page)).toContainText('Beta')
  })

  // Real key presses into the real composer, through every listener on the page.
  // The assertion is that none claims the key: what the browser then edits
  // depends on the host platform, so it is not checked here.
  for (const client of ['browser', 'mac-app'] as const) {
    test(`default shortcuts leave text editing keys to the composer on Apple (${client})`, async ({ page }) => {
      await page.addInitScript((native) => {
        Object.defineProperty(navigator, 'userAgentData', { value: undefined, configurable: true })
        Object.defineProperty(navigator, 'platform', { value: 'MacIntel', configurable: true })
        if (native) Object.assign(window, { __CIAOBOT_DESKTOP__: true, __CIAOBOT_DESKTOP_COMMAND_M__: true })
        window.addEventListener('keydown', (event) => {
          // Runs after the app's own window listeners.
          setTimeout(() => { (window as unknown as { __prevented: boolean }).__prevented = event.defaultPrevented })
        })
      }, client === 'mac-app')
      await boot(page, '/chat/alpha-chat-1', COMPOSER)
      const composer = page.locator(COMPOSER)
      await composer.fill('hello world')
      const modifier = client === 'mac-app' ? 'Meta' : 'Alt'
      const prevented = () => page.evaluate(() => (window as unknown as { __prevented: boolean }).__prevented)
      for (const code of ['ArrowLeft', 'ArrowRight', 'Backspace']) {
        await page.keyboard.press(`${modifier}+${code}`)
        await expect.poll(prevented, { message: code }).toBe(false)
      }
      await expect(page.getByRole('alertdialog')).toHaveCount(0)
      await expect(page).toHaveURL(/\/chat\/alpha-chat-1$/)

      // The chat rail still has a chord: from the field in the Mac app, outside it in a browser.
      if (client === 'browser') await composer.blur()
      await page.keyboard.press(client === 'mac-app' ? 'Meta+Shift+BracketRight' : 'Alt+ArrowRight')
      await expect(page).toHaveURL(/\/chat\/alpha-chat-2$/)
    })
  }

  test('Tab reaches the primary navigation without a mouse', async ({ page }) => {
    await boot(page)

    // Walk forward from the top of the document and record what focus lands
    // on. A control that is only reachable by click (no tabindex, or a div
    // with a @click handler) never appears here — which is the regression this
    // guards, and one a mounted component test cannot see at all.
    const reached = new Set<string>()
    for (let i = 0; i < 40; i += 1) {
      await page.keyboard.press('Tab')
      const label = await page.evaluate(() => {
        const el = document.activeElement as HTMLElement | null
        return el ? (el.innerText || el.getAttribute('aria-label') || '').trim().toLowerCase() : ''
      })
      if (label) reached.add(label.split('\n').pop() as string)
    }

    // "Home" is the visible label for the home route.
    for (const item of ['home', 'automations', 'memory', 'settings']) {
      expect(reached, `"${item}" should be reachable by Tab`).toContain(item)
    }
  })
})
