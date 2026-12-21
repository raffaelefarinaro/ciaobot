import { expect, test } from '@playwright/test'
import { boot, isolate } from '../support/app'

// Let Playwright own the delayed PATCH. WebKit can stall at startup when
// both the service worker and page routes intercept this fixture's requests.
test.use({ serviceWorkers: 'block' })

for (const width of [1440, 390]) {
  test(`mixed pins and the Home draft at ${width}px`, async ({ page }, info) => {
    await isolate(page, `mixed-home-${info.workerIndex}-${width}`)
    await page.setViewportSize({ width, height: 940 })
    const id = 'a'.repeat(32)
    await page.addInitScript(task => {
      localStorage.setItem('ciao-setup-card-dismissed', '1')
      localStorage.setItem('ciao.home.alpha.pins', JSON.stringify(['artifact:weekly', `task:${task}`, 'chat:alpha-chat-2']))
    }, id)
    await page.route('**/api/tasks?workspace=alpha', route => route.fulfill({ json: {
      tasks: [{ id, title: 'Check the launch plan', status: 'in_review', project_id: 'alpha-general', revision: '1' }],
    } }))
    await page.route('**/api/artifacts?workspace=alpha', route => route.fulfill({ json: {
      artifacts: [{ id: 'weekly', title: 'Weekly orders', saved: true, updated_at: new Date().toISOString() }],
    } }))
    await page.route(/\/api\/chats(?:\?.*)?$/, async route => {
      const response = await route.fetch()
      const rows = await response.json()
      const first = rows.find((row: { chat_id: string }) => row.chat_id === 'alpha-chat-1')
      first.title = 'Review the order history'
      first.last_snippet = 'Sunday led the week with 96 orders.'
      first.last_activity_at = first.last_read_at = new Date().toISOString()
      rows.push({ ...first, chat_id: 'alpha-chat-10', title: 'Prepare the sales report', pending_question: JSON.stringify({
        questions: [{ question: 'Should I include returns in the weekly totals?\nThis changes the monthly comparison too.\nOnly confirmed refunds will count.', options: [{ label: 'Include returns' }] }],
      }) })
      await route.fulfill({ json: rows })
    })
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    await page.route('**/HomeSurface-*.js', async route => { await held; await route.continue() })
    try {
      await boot(page, '/', '.boot-pins')
      await expect(page.locator('.boot-tile')).toBeVisible()
    } finally { release() }
    const pins = page.locator('.home-pins')
    await expect(pins.locator('article').first()).toContainText('Weekly orders')
    const question = page.locator('.home-tier--needsYou .home-chat-question')
    await expect(question).toContainText('Only confirmed refunds will count.')
    expect(await question.evaluate(el => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1)
    await expect(page.locator('.home-chat-item').filter({ hasText: 'alpha second conversation' })).toHaveCount(0)
    const draft = page.locator('.home-intake textarea').first()
    await draft.fill('Review this week’s orders')
    if (width === 390) {
      await expect(pins.locator('.more')).toBeVisible()
    } else {
      await expect(page.locator('.home-rail article')).toHaveCount(3)
    }
    await page.screenshot({ path: info.outputPath(`home-${width}.png`) })
    if (width === 390) {
      const count = await pins.locator('article').count()
      await pins.locator('.more').press('Enter')
      await expect(pins.locator('article .open').nth(count)).toBeFocused()
    }
    const titles = pins.locator('article strong')
    await expect(titles).toHaveText(['Weekly orders', 'Check the launch plan', 'alpha second conversation'])
    if (width === 1440) {
      await pins.locator('article').first().dragTo(pins.locator('article').last())
      await expect(titles.last()).toHaveText('Weekly orders')
      await pins.locator('article').last().dragTo(pins.locator('article').first())
    }
    await pins.locator('.dots').nth(1).press('Enter')
    await pins.getByRole('button', { name: 'Move up' }).press('Enter')
    await expect(titles.first()).toHaveText('Check the launch plan')
    await expect(pins.locator('.dots').first()).toBeFocused()
    await pins.locator('.dots').last().click()
    await pins.getByRole('button', { name: 'Remove from Home' }).click()
    await expect(page.locator('.home-chat-item').filter({ hasText: 'alpha second conversation' })).toBeVisible()
    await pins.getByRole('button', { name: 'Add', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Add to Home' })
    await dialog.getByRole('button', { name: 'Chat', exact: true }).click()
    await dialog.getByRole('searchbox').fill('second')
    await dialog.getByRole('button', { name: /alpha second conversation/ }).click()
    await expect(dialog).toBeHidden()
    await expect(titles.last()).toHaveText('alpha second conversation')
    await page.getByRole('button', { name: 'Save to Home: Review the order history' }).press('Enter')
    await expect(titles.last()).toHaveText('Review the order history')
    await expect(page.locator('.home-tier--quiet')).toHaveCount(0)
    await expect(draft).toHaveValue('Review this week’s orders')
    await draft.focus()
    await page.setViewportSize({ width: width === 390 ? 1440 : 320, height: 850 })
    await expect(page.locator(width === 390 ? '.home-rail .home-pins' : '.home-main .home-pins')).toBeVisible()
    await expect(draft).toBeFocused()
    await page.evaluate(() => { document.documentElement.style.fontSize = '24px' })
    expect(await pins.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  })
}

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
    await boot(page, '/', '.home-pins [aria-haspopup=dialog]')
    const gallery = page.getByRole('region', { name: 'Pinned' })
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
