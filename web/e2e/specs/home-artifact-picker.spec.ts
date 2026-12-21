import { expect, test } from '@playwright/test'
import { boot, isolate } from '../support/app'

// Let Playwright own the delayed PATCH. WebKit can stall at startup when
// both the service worker and page routes intercept this fixture's requests.
test.use({ serviceWorkers: 'block' })

for (const success of [true, false]) {
  test(`late save ${success ? 'success' : 'failure'} leaves a reopened Home picker alone`, async ({ page }, info) => {
    await isolate(page, `art-late-${info.workerIndex}-${success}`)
    await page.addInitScript(() => {
      localStorage.setItem('ciao.artifacts.list', 'true')
      localStorage.setItem('ciao-setup-card-dismissed', '1')
    })
    const artifacts = ['Budget', 'Orders'].map(title => ({
      id: title.toLowerCase(), title, archived: false, saved: false, updated_at: new Date().toISOString(),
    }))
    await page.route('**/api/artifacts?workspace=alpha', route => route.fulfill({ json: { artifacts } }))
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    await page.route('**/api/artifacts/budget?workspace=alpha', async route => {
      await held
      if (!success) return route.fulfill({ status: 503, json: { detail: 'Previous save failed' } })
      artifacts[0].saved = true
      await route.fulfill({ json: artifacts[0] })
    })
    await boot(page, '/', '.art-gallery [aria-haspopup=dialog]')
    const gallery = page.getByRole('region', { name: 'Saved to Home' })
    const add = gallery.getByRole('button', { name: 'Add', exact: true })
    const dialog = page.getByRole('dialog', { name: 'Add to Home' })
    const budget = dialog.getByRole('button', { name: /Budget/ })
    const orders = dialog.getByRole('button', { name: /Orders/ })
    const close = dialog.getByRole('button', { name: 'Close' })
    // Safari does not focus buttons on click. Keep focus elsewhere even in Chromium.
    async function openWithoutFocus() {
      await page.getByRole('button', { name: /Model for the new chat/ }).focus()
      await expect(add).not.toBeFocused()
      await add.evaluate(button => (button as HTMLButtonElement).click())
      await expect(dialog).toBeVisible()
    }
    try {
      await openWithoutFocus()
      await budget.click()
      await expect(orders).toHaveAttribute('aria-disabled', 'true')
      await close.click()
      await expect(add).toBeFocused()
      await openWithoutFocus()
      await orders.focus()
      await expect(orders).toBeFocused()
    } finally { release() }
    await expect(orders).toHaveAttribute('aria-disabled', 'false')
    await expect(orders).toBeFocused()
    await expect(dialog.getByRole('alert')).toHaveCount(0)
    await expect(budget).toHaveCount(success ? 0 : 1)
    await page.keyboard.press('Escape')
    await expect(add).toBeFocused()
    await expect(gallery.getByRole('link', { name: /Budget/ })).toHaveCount(success ? 1 : 0)
    await expect(gallery.getByRole('alert')).toHaveCount(0)
  })
}
