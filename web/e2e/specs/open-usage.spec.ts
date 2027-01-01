import { expect, test } from '@playwright/test'
import { boot, horizontalOverflow, isolate, TOUCH_FLOOR } from '../support/app'

test.use({ serviceWorkers: 'block' })

test('dismissal leaves setup in Usage and reading limits requires opt-in', async ({ page }, info) => {
  await isolate(page, `discover-${info.workerIndex}`)
  await page.setViewportSize({ width: 1550, height: 980 })
  const prefs = { supported: true, installed: false, today: true, home: false,
    connected: false, dismissed: false, selected: null }
  let reads = 0
  await page.route('**/api/openusage**', route => {
    const req = route.request()
    if (new URL(req.url()).pathname.endsWith('/limits')) {
      reads++
      return route.fulfill({ json: { accounts: [], selected: null } })
    }
    if (req.method() === 'PATCH') Object.assign(prefs, req.postDataJSON())
    return route.fulfill({ json: prefs })
  })
  await boot(page, '/', '.openusage-offer')
  const offer = page.locator('.openusage-offer')
  await expect(offer.getByRole('link', { name: 'Download' })).toHaveAttribute(
    'href', 'https://github.com/robinebers/openusage/releases/latest',
  )
  await expect(offer.getByRole('link', { name: 'OpenUsage', exact: true })).toHaveAttribute(
    'href', 'https://github.com/robinebers/openusage',
  )
  await offer.getByText('Not now').click()
  await expect(offer).toHaveCount(0)
  await page.locator('.home-today-link').click()
  await expect(offer).toBeVisible()
  prefs.installed = true
  await offer.getByText('Check again').click()
  await expect(offer).toContainText('OpenUsage detected')
  expect(reads).toBe(0)
  await offer.getByText('Use on Usage only').click()
  await expect(page.locator('.open-usage')).toContainText('No readings yet')
  expect(reads).toBe(1)
  await boot(page, '/', '.home-today-link')
  await expect(offer).toHaveCount(0)
  await expect(page.locator('.open-usage')).toHaveCount(0)
  expect(reads).toBe(1)
})

for (const [installed, width] of [[true, 1550], [false, 1550], [true, 390]] as const) {
  test(`the Home offer keeps its two actions on one row, ${installed ? 'detected' : 'not installed'}, ${width}px`, async ({ page }, info) => {
    await isolate(page, `offer-row-${installed}-${width}-${info.workerIndex}`)
    await page.setViewportSize({ width, height: 980 })
    await page.route('**/api/openusage**', route => route.fulfill({ json: {
      supported: true, installed, today: true, home: false, connected: false, dismissed: false, selected: null,
    } }))
    await boot(page, '/', '.home-review-summary')
    const toggle = page.getByRole('button', { name: 'At a glance' })
    if (await toggle.isVisible()) await toggle.click()
    const offer = page.locator('.openusage-offer')
    const actions = offer.locator('.offer-actions > *')
    await expect(actions).toHaveCount(2)
    const [first, second] = await Promise.all([actions.nth(0).boundingBox(), actions.nth(1).boundingBox()])
    expect(second!.y).toBe(first!.y)
    expect(Math.min(first!.height, second!.height)).toBeGreaterThanOrEqual(TOUCH_FLOOR)
    expect((await horizontalOverflow(page)).overflow).toBeLessThanOrEqual(0)
    await page.locator('.home-review-summary').screenshot({ path: info.outputPath('offer.png') })
  })
}

for (const [width, theme] of [[390, 'light'], [1280, 'dark'], [640, 'dark']] as const) {
  test(`OpenUsage: Home to Usage, ${width}px ${theme}`, async ({ page }, info) => {
    await isolate(page, `openusage-${width}-${info.workerIndex}`)
    await page.setViewportSize({ width, height: width === 640 ? 450 : 920 })
    await page.addInitScript(value => localStorage.setItem('ciao-theme', value), theme)
    const accounts = ['Claude', 'Codex', 'Ollama'].map((label, index) => ({
      key: `test-${index}`, label, provider: label.toLowerCase(),
      stale: false, fetched_at: new Date().toISOString(),
      session: index === 1 ? null : { remaining: index ? 100 : 7, resets_at: new Date(Date.now() + 3600000).toISOString() },
      weekly: { remaining: 74 + index, resets_at: null },
    }))
    const prefs = { supported: true, installed: true, today: true, home: true, connected: true,
      dismissed: true, selected: accounts.map(a => a.key) }
    let reads = 0
    let release!: () => void
    const held = new Promise<void>(r => { release = r })
    await page.route('**/api/openusage**', async route => {
      const request = route.request()
      if (new URL(request.url()).pathname.endsWith('/limits')) {
        reads++
        await held
        return route.fulfill({ json: { accounts, selected: prefs.selected } })
      }
      if (request.method() === 'PATCH') {
        const patch = request.postDataJSON()
        if (patch.account) {
          prefs.selected = patch.enabled ? [...prefs.selected, patch.account] :
            prefs.selected.filter(key => key !== patch.account)
        } else Object.assign(prefs, patch)
      }
      return route.fulfill({ json: prefs })
    })
    await boot(page, '/', '.home-review-summary')
    const glance = page.locator('.home-review-summary')
    const toggle = glance.getByRole('button', { name: 'At a glance' })
    if (await toggle.isVisible()) {
      expect(reads).toBe(0)
      await toggle.click()
    }
    try {
      await expect.poll(() => reads).toBe(1)
      await expect(glance.locator('.home-today')).toBeVisible()
      await expect(glance).not.toContainText('74%')
    } finally { release() }
    const counters = glance.getByRole('img', { name: /Claude: .*74%/ })
    await expect(counters).toBeVisible()
    const alignment = await counters.evaluate(el => {
      const mark = el.querySelector('.mark')!.getBoundingClientRect()
      const text = document.createRange()
      text.selectNodeContents(el.querySelector('b')!)
      const value = text.getBoundingClientRect()
      return Math.abs(mark.x + mark.width / 2 - value.x - value.width / 2)
    })
    expect(alignment).toBeLessThan(2)
    // Only the link opens Usage, and it looks like the one beside Today.
    const details = glance.getByRole('link', { name: 'Details' })
    const look = (el: Element) => {
      const { color, fontSize, fontWeight, textDecorationLine } = getComputedStyle(el)
      return { color, fontSize, fontWeight, textDecorationLine, right: el.getBoundingClientRect().right }
    }
    expect(await details.evaluate(look)).toEqual(await glance.locator('.home-today-link').evaluate(look))
    await counters.click()
    await expect(page).not.toHaveURL(/\/stats/)
    await details.focus()
    await expect(details).toBeFocused()
    expect((await details.boundingBox())!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR)
    expect((await horizontalOverflow(page)).overflow).toBeLessThanOrEqual(0)
    await glance.screenshot({ path: info.outputPath(`home-${width}.png`) })
    await details.press('Enter')
    await expect(page).toHaveURL(/\/stats\?range=today/)
    const usage = page.locator('.usage-view')
    await expect(usage).toContainText('Ollama')
    await expect(usage).toContainText('74%')
    await page.screenshot({ path: info.outputPath(`usage-${width}.png`) })
    await usage.getByRole('button', { name: '7 days', exact: true }).click()
    await expect(usage).toContainText('74%')
    expect(reads).toBe(1)
    expect((await horizontalOverflow(page)).overflow).toBeLessThanOrEqual(0)
    await usage.getByText('Manage', { exact: true }).click()
    await expect(page.locator('#home-usage')).toBeVisible()
    await page.locator('#home-usage').scrollIntoViewIfNeeded()
    await page.screenshot({ path: info.outputPath(`settings-${width}.png`) })
    const settings = page.locator('#home-usage')
    const codex = settings.getByRole('checkbox', { name: 'Codex' })
    await codex.click()
    await expect(codex).not.toBeChecked()
    for (const name of ['Today’s activity', 'Usage remaining']) {
      const control = settings.getByRole('switch', { name })
      await control.click()
      await expect(control).not.toBeChecked()
    }
    await boot(page, '/', '.home-review-summary')
    if (await toggle.isVisible()) await toggle.click()
    await expect(glance.locator('.home-today')).toHaveCount(0)
    await expect(glance.locator('.open-usage')).toHaveCount(0)
    expect(reads).toBe(1)
    await boot(page, '/stats', '.usage-kpi')
    await expect(usage.locator('.open-usage')).toContainText('Claude')
    await expect(usage.locator('.open-usage')).not.toContainText('Codex')
  })
}
