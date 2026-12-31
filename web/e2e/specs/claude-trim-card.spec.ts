import { expect, test, type Page } from '@playwright/test'
import { boot, isolate, TOUCH_FLOOR } from '../support/app'

// The engine's trim catalog, injected on GET /api/workspaces. The fixture does
// not carry one, so the card only renders here.
const CATALOG = [
  { key: 'tool:CronCreate', kind: 'tool', name: 'CronCreate', label: 'Cron schedules', reason: 'Schedules runs.', group: 'scheduling', default_trimmed: true },
  { key: 'tool:NotebookEdit', kind: 'tool', name: 'NotebookEdit', label: 'Notebook editing', reason: 'Edits Jupyter notebooks.', group: 'features', default_trimmed: true },
  { key: 'tool:ReportFindings', kind: 'tool', name: 'ReportFindings', label: 'Report findings', reason: 'Reports review findings.', group: 'review', default_trimmed: false },
  { key: 'skill:a', kind: 'skill', name: 'a', label: 'Skill A', reason: 'Bundled skill A.', group: 'skills', default_trimmed: true },
  { key: 'skill:b', kind: 'skill', name: 'b', label: 'Skill B', reason: 'Bundled skill B.', group: 'skills', default_trimmed: true },
  { key: 'skill:c', kind: 'skill', name: 'c', label: 'Skill C', reason: 'Bundled skill C.', group: 'skills', default_trimmed: false },
  { key: 'skill:d', kind: 'skill', name: 'd', label: 'Skill D', reason: 'Bundled skill D.', group: 'skills', default_trimmed: false },
  { key: 'setting:disableWorkflows', kind: 'setting', name: 'disableWorkflows', label: 'Workflows', reason: 'Turns off workflows.', group: 'features', default_trimmed: false },
]

async function openCard(page: Page, id: string, patches: Array<Record<string, unknown>>) {
  await isolate(page, id)
  await page.route('**/api/workspaces', async (route) => {
    if (route.request().method() !== 'GET') return route.fallback()
    const response = await route.fetch()
    const json = await response.json()
    await route.fulfill({ response, json: { ...json, claude_trim_options: CATALOG } })
  })
  await page.route('**/api/workspaces/alpha', async (route) => {
    if (route.request().method() === 'PATCH') {
      patches.push(route.request().postDataJSON())
      await route.fulfill({ json: { ok: true } })
      return
    }
    await route.fallback()
  })
  await boot(page, '/settings/providers', '.provider-advanced > summary')
  const summary = page.locator('.provider-advanced > summary')
  await expect(page.locator('.trim-card')).toBeHidden()
  for (const row of await page.locator('.provider-brings, .provider-advanced').all()) {
    expect(await row.evaluate(el => el.clientHeight - el.querySelector('summary')!.offsetHeight)).toBeLessThanOrEqual(1)
  }
  await summary.press('Enter')
  await expect(page.locator('.trim-card')).toBeVisible()
}

test.describe('Claude context trimming card', () => {
  test('search excludes disabled Claude even with a catalog and focuses enabled controls', async ({ page }, info) => {
    await isolate(page, `trim-search-${info.workerIndex}`)
    await page.route('**/api/workspaces', async route => {
      const response = await route.fetch()
      await route.fulfill({ response, json: { ...await response.json(), claude_trim_options: CATALOG } })
    })
    await page.route('**/api/settings/providers', route => route.fulfill({
      json: { connections: { claude: { label: 'Claude', state: 'disabled' } } },
    }))
    await boot(page, '/settings/providers', '#connection-claude')
    const search = page.getByRole('searchbox', { name: 'Search settings' })
    for (const term of ['Claude context trimming', 'Extra denied tools', 'Notebook editing']) {
      await search.fill(term)
      await expect(page.locator('.settings-nav-list [role="status"]')).toHaveText('No matching settings.')
    }
    await page.unroute('**/api/settings/providers')
    await page.reload()
    await expect(page.locator('.provider-advanced > summary')).toBeVisible()
    await search.fill('Notebook editing')
    await page.getByRole('link', { name: /Notebook editing.*Providers/ }).click()
    await expect(page.getByRole('switch', { name: 'Notebook editing' })).toBeFocused()
  })

  test('Overview workspace load failure offers retry', async ({ page }, testInfo) => {
    await isolate(page, `overview-error-${testInfo.workerIndex}`)
    let failing = true
    await page.route('**/api/workspaces', async route => {
      if (failing) return route.fulfill({ status: 503, json: { error: 'Unavailable' } })
      await route.fallback()
    })
    await boot(page, '/settings/workspace', '[data-testid="retry-overview-workspaces"]')
    await page.locator('[data-testid="retry-overview-workspaces"]').locator('..').screenshot({ path: testInfo.outputPath('overview-error.png') })
    failing = false
    await page.getByTestId('retry-overview-workspaces').click()
    await expect(page.locator('#workspace-name-input')).toBeVisible()
  })

  test('workspace load failure offers retry', async ({ page }, testInfo) => {
    await isolate(page, `trim-error-${testInfo.workerIndex}`)
    let failing = true
    await page.route('**/api/workspaces', async route => {
      if (failing) return route.fulfill({ status: 503, json: { error: 'Unavailable' } })
      const response = await route.fetch()
      const json = await response.json()
      await route.fulfill({ response, json: { ...json, claude_trim_options: CATALOG } })
    })
    await boot(page, '/settings/providers', '[data-testid="retry-provider-workspaces"]')
    await page.locator('[data-testid="retry-provider-workspaces"]').locator('..').screenshot({ path: testInfo.outputPath('workspace-error.png') })
    failing = false
    await page.getByRole('button', { name: 'Retry workspaces' }).click()
    await page.locator('.provider-advanced > summary').click()
    await expect(page.locator('.trim-card')).toBeVisible()
  })

  test('keyboard, click, save body, focus ring', async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1280, height: 900 })
    const patches: Array<Record<string, unknown>> = []
    await openCard(page, `trim-${testInfo.workerIndex}`, patches)
    const notebook = page.getByRole('switch', { name: 'Notebook editing' })
    await expect(notebook).toHaveAttribute('aria-checked', 'false')

    // Reachable by Tab from the preceding switch.
    await page.getByRole('switch', { name: 'Cron schedules' }).focus()
    let reached = false
    for (let i = 0; i < 12 && !reached; i++) {
      await page.keyboard.press('Tab')
      reached = await notebook.evaluate((el) => el === document.activeElement)
    }
    expect(reached, 'Notebook editing switch not reached by Tab').toBe(true)

    const ring = await notebook.evaluate((el) => {
      const s = getComputedStyle(el)
      return { matches: el.matches(':focus-visible'), outlineStyle: s.outlineStyle, boxShadow: s.boxShadow }
    })
    expect(ring.matches).toBe(true)
    expect(ring.outlineStyle !== 'none' || ring.boxShadow !== 'none', JSON.stringify(ring)).toBe(true)
    await page.locator('.provider-advanced').screenshot({ path: testInfo.outputPath('trim-desktop.png') })

    await page.keyboard.press('Space')
    await expect(notebook).toHaveAttribute('aria-checked', 'true')

    await page.locator('.workspace-save').click()
    await expect.poll(() => patches.length).toBeGreaterThan(0)
    expect(patches[0]).toHaveProperty('claude_trim', { 'tool:NotebookEdit': false })
  })

  test('mobile hit targets', async ({ browser }, testInfo) => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
    const page = await context.newPage()
    try {
      await openCard(page, `trim-m-${testInfo.workerIndex}`, [])
      await page.locator('.provider-advanced').screenshot({ path: testInfo.outputPath('trim-mobile.png') })
      const targets = [
        page.locator('.provider-advanced > summary'),
        page.getByRole('switch', { name: 'Notebook editing' }),
        page.locator('.trim-disclosure > summary').first(),
        page.locator('.trim-reset'),
        page.locator('#trim-extra-tools-alpha'),
      ]
      for (const target of targets) {
        await target.scrollIntoViewIfNeeded()
        const box = await target.boundingBox()
        expect(box!.width).toBeGreaterThanOrEqual(TOUCH_FLOOR)
        expect(box!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR)
      }
    } finally {
      await context.close()
    }
  })

  test('200% zoom does not overflow the card', async ({ page }, testInfo) => {
    // 200% page zoom == halving the CSS viewport (see browser-zoom.spec.ts).
    await page.setViewportSize({ width: 640, height: 450 })
    await openCard(page, `trim-z-${testInfo.workerIndex}`, [])
    await page.locator('.trim-disclosure > summary').first().click()
    const m = await page.evaluate(() => {
      const card = document.querySelector('.trim-card') as HTMLElement
      const cardRect = card.getBoundingClientRect()
      const switchesRight = Array.from(card.querySelectorAll<HTMLElement>('.settings-switch'))
        .map((el) => el.getBoundingClientRect().right)
      return {
        cardScroll: card.scrollWidth,
        cardClient: card.clientWidth,
        maxSwitchRight: Math.max(...switchesRight),
        cardRight: cardRect.right,
        docScroll: document.documentElement.scrollWidth,
        docClient: document.documentElement.clientWidth,
      }
    })
    expect(m.cardScroll).toBeLessThanOrEqual(m.cardClient)
    expect(m.maxSwitchRight).toBeLessThanOrEqual(m.cardRight + 1)
    expect(m.docScroll).toBeLessThanOrEqual(m.docClient)
  })
})
