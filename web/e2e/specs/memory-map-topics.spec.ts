import { expect, test, type Page } from '@playwright/test'
import { boot, horizontalOverflow, isolate } from '../support/app'
import { answerSharedGraph } from '../support/memoryMap'

async function expectLoading(page: Page, selector: string) {
  await expect(page.locator(selector)).toBeInViewport()
  await expect(page.getByRole('status', { name: 'Loading vault graph' })
    .filter({ has: page.locator('.graph .clusters') })).toBeVisible()
  await expect(page.locator('.mm-toolbar, .mm-empty')).toHaveCount(0)
  const { overflow, culprits } = await horizontalOverflow(page)
  expect(overflow, JSON.stringify(culprits)).toBeLessThanOrEqual(0)
}

for (const width of [1440, 390]) {
  test.describe(`Memory Map at ${width}px`, () => {
    test.use({ viewport: { width, height: 844 }, isMobile: width === 390, hasTouch: width === 390 })

    test.beforeEach(async ({ page }, info) => {
      await isolate(page, `map-topics-${width}-${info.workerIndex}-${info.title}`)
    })

    test('shows topic clusters through code and data loading and recovers from a failed read', async ({ page }) => {
      let releaseCode!: () => void
      let releaseData!: () => void
      const code = new Promise<void>(resolve => { releaseCode = resolve })
      const data = new Promise<void>(resolve => { releaseData = resolve })
      await page.route(/\/MemoryMapView-[^/]+\.js$/, async route => {
        await code
        await route.continue()
      })
      await page.route('**/api/vault/graph?*', async route => {
        await data
        await route.fulfill({ status: 500, json: { error: 'Graph unavailable' } })
      }, { times: 1 })
      try {
        const lazy = '.route-skeleton .graph .clusters'
        await boot(page, '/memory/map', lazy)
        await expectLoading(page, lazy)
        releaseCode()
        await expect(page.locator('.route-skeleton')).toHaveCount(0)
        await expectLoading(page, '.skeleton--custom .graph .clusters')
        releaseData()
        const error = page.locator('.mm-empty[role="alert"]')
        await expect(error).toBeInViewport()
        await expect(page.getByText('No notes found')).toHaveCount(0)
        await error.getByRole('button', { name: 'Retry' }).click()
        const views = page.locator('.mm-toolbar .mm-seg button')
        await expect(views).toHaveText(['Topics', 'Graph', 'List'])
        await expect(views.first()).toHaveAttribute('aria-pressed', 'true')
        await expect(page.locator('.mm-toolbar-stats')).toHaveCount(0)
        await expect(page.locator('.atlas .topic').first()).toBeInViewport()
        await expect(error).toHaveCount(0)
        await expect(page.getByRole('status', { name: 'Loading vault graph' })).toHaveCount(0)
        await page.getByRole('button', { name: 'List', exact: true }).click()
        await expect(page.locator('.mm-toolbar-stale')).toBeVisible()
      } finally {
        releaseCode()
        releaseData()
      }
    })

    test('follows a citation from the local brain to a read-only shared note', async ({ page }, info) => {
      await answerSharedGraph(page)
      await boot(page, '/memory/map', '.mm-toolbar')
      const topics = page.getByRole('region', { name: 'Topics' })
      await expect(topics.locator('.atlas .brain')).toHaveCount(2)
      await expect(topics.locator('.brain').filter({ hasText: 'Team brain' })).toBeVisible()
      const { overflow, culprits } = await horizontalOverflow(page)
      expect(overflow, JSON.stringify(culprits)).toBeLessThanOrEqual(0)
      await page.screenshot({ path: info.outputPath('topics.png') })
      await topics.getByRole('button', { name: 'All brains' }).click()
      const picker = page.locator('.mm-brain-picker')
      await expect(picker).toBeInViewport()
      await expect(picker).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
      await picker.getByRole('button', { name: 'Only Team brain' }).click()
      await expect(topics.locator('.atlas .brain')).toHaveCount(1)
      await topics.getByRole('button', { name: 'Overview', exact: true }).click()
      await topics.getByRole('button', { name: 'Connections only', exact: true }).click()
      await expect(topics.getByRole('button', { name: /Launch decision.*alpha/ })).toBeVisible()
      await topics.getByRole('button', { name: /Team guide.*Team brain.*Read-only/ }).click()
      await topics.getByRole('button', { name: 'Open note', exact: true }).click()
      const detail = page.locator('.mm-shared-note')
      await expect(detail).toBeInViewport()
      await expect(detail).toContainText('Read-only')
      await expect(detail).toContainText('Launch decision')
      await expect(detail.getByRole('button')).toHaveText(['Close note'])
    })
  })
}
