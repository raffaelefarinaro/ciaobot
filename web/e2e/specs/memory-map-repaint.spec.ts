import { expect, test, type Page, type TestInfo } from '@playwright/test'
import { boot, COMPOSER, isolate } from '../support/app'

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    const clearRect = CanvasRenderingContext2D.prototype.clearRect
    CanvasRenderingContext2D.prototype.clearRect = function (...args) {
      if (this.canvas.closest('.mm-canvas-wrap')) {
        this.canvas.dataset.graphPaints = String(Number(this.canvas.dataset.graphPaints ?? 0) + 1)
        delete this.canvas.dataset.firstNode
      }
      return clearRect.apply(this, args)
    }
    const arc = CanvasRenderingContext2D.prototype.arc
    CanvasRenderingContext2D.prototype.arc = function (...args) {
      if (this.canvas.dataset.graphPaints && !this.canvas.dataset.firstNode) {
        this.canvas.dataset.firstNode = `${args[0]},${args[1]}`
      }
      return arc.apply(this, args)
    }
  })
})

function graphCanvas(page: Page) {
  return page.locator('.mm-canvas-wrap canvas')
}

function visiblePixels(page: Page) {
  return graphCanvas(page).evaluate((element: HTMLCanvasElement) => {
    const context = element.getContext('2d')!
    const { data } = context.getImageData(0, 0, element.width, element.height)
    let drawn = 0
    for (let i = 3; i < data.length; i += 4) {
      if (data[i] > 0) drawn++
    }
    return drawn
  })
}

async function verifyResizePaint(page: Page, testInfo: TestInfo, resize: () => Promise<unknown>, reason = 'viewport') {
  const canvas = graphCanvas(page)
  // Wait for the real paint loop to stop: ongoing physics would hide the
  // missing resize repaint. Use frames rather than a fixed settle timeout.
  const waitForIdle = () => canvas.evaluate(element => new Promise<void>(resolve => {
    let previous = element.dataset.graphPaints
    let idle = 0
    function frame() {
      const paints = element.dataset.graphPaints
      idle = paints === previous ? idle + 1 : 0
      previous = paints
      if (idle >= 5) resolve()
      else requestAnimationFrame(frame)
    }
    requestAnimationFrame(frame)
  }))
  const measureCanvas = () => canvas.evaluate((element: HTMLCanvasElement) => {
    const [x, y] = (element.dataset.firstNode ?? '').split(',').map(Number)
    return {
      width: element.width,
      paints: Number(element.dataset.graphPaints),
      // Express the first node relative to the canvas centre in CSS pixels,
      // so this detects an unwanted refit or change in settled geometry.
      x: (x - element.width / 2) / devicePixelRatio,
      y: (y - element.height / 2) / devicePixelRatio,
      cssWidth: element.clientWidth,
      dpr: devicePixelRatio,
    }
  })
  await expect.poll(() => visiblePixels(page)).toBeGreaterThan(0)
  await waitForIdle()
  const before = await measureCanvas()
  await resize()
  await expect.poll(async () => (await measureCanvas()).width).not.toBe(before.width)
  await expect.poll(() => visiblePixels(page)).toBeGreaterThan(0)
  await waitForIdle()
  const after = await measureCanvas()
  expect(after.paints).toBe(before.paints + 1)
  expect(after.x).toBeCloseTo(before.x, 1)
  expect(after.y).toBeCloseTo(before.y, 1)
  if (reason === 'pixel-ratio') expect(after.dpr).toBe(before.dpr * 2)
  await testInfo.attach(`${reason} canvas`, { body: JSON.stringify({
    before, after, drawnPixels: await visiblePixels(page),
  }), contentType: 'application/json' })
  await page.screenshot({ path: testInfo.outputPath(`repainted-${reason}.png`) })
}

test('the settled local Memory Map repaints after returning from a note discussion and resizing', async ({ page }, testInfo) => {
  await isolate(page, 'memory-map-discuss-resize')
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.route('**/api/projects', async route => {
    const response = await route.fetch()
    const projects = await response.json()
    await route.fulfill({ json: projects.map((project: { name: string }) =>
      project.name === 'General' ? { ...project, is_auto: true } : project) })
  })
  const teamPath = 'memory-vault/alpha/People/Team.md'
  await page.route('**/api/vault-markdown-paths', route => route.fulfill({ json: { paths: [teamPath] } }))
  await page.route('**/api/workspace-file?*', route => {
    const path = new URL(route.request().url()).searchParams.get('path')
    const body = path?.endsWith('Launch.md') ? '# Launch decision\n\n[Open team note](../People/Team.md)' : '# Team working agreements'
    return route.fulfill({ body, contentType: 'text/plain' })
  })
  const chat = {
    chat_id: 'memory-map-discussion', project_id: 'alpha-general', title: 'Discuss Team.md',
    provider: 'claude', model: 'sonnet', mode: 'default', session_id: '', created_at: '', archived: false,
  }
  await page.route('**/api/projects/alpha-general/chats', route => route.fulfill({ json: chat }))
  await page.route(`**/api/chats/${chat.chat_id}`, route =>
    route.fulfill({ json: route.request().method() === 'PATCH' ? { ...chat, ...route.request().postDataJSON() } : chat }))

  await boot(page, '/memory/map', '.mm-toolbar')
  await page.getByRole('button', { name: 'List', exact: true }).click()
  await page.getByRole('button', { name: 'Open Launch decision', exact: true }).click()
  await page.getByRole('button', { name: 'Graph', exact: true }).click()
  const canvas = graphCanvas(page)
  await expect.poll(() => visiblePixels(page)).toBeGreaterThan(0)

  const related = page.getByRole('dialog', { name: 'Details for Launch decision' }).getByRole('link', { name: 'Open team note' })
  await related.click({ timeout: 5000 })
  const viewer = page.locator('.fv-modal')
  await expect(viewer).toBeVisible()
  await expect(canvas).toBeAttached()
  await viewer.getByRole('button', { name: 'Discuss', exact: true }).click()
  await expect(page).toHaveURL(/\/chat\/memory-map-discussion$/)
  await expect(viewer).toHaveCount(0)
  await expect(canvas).toHaveCount(0)
  const composer = page.locator(COMPOSER)
  await expect(composer).toHaveValue(/Let's discuss the file/)
  await expect(composer).toBeFocused()
  await composer.fill('Keep this question unsent')

  await page.getByRole('link', { name: /^Memory\b/i }).click()
  await expect(page).toHaveURL(/\/memory\/map$/)
  await expect.poll(() => visiblePixels(page)).toBeGreaterThan(0)
  await page.getByRole('button', { name: 'Close note', exact: true }).click()
  await expect(page.getByRole('dialog', { name: 'Details for Launch decision' })).toHaveCount(0)
  await verifyResizePaint(page, testInfo, () => page.setViewportSize({ width: 1410, height: 940 }))
  const resizedPixels = await visiblePixels(page)
  await page.getByRole('button', { name: 'Zoom out', exact: true }).click()
  await expect.poll(() => visiblePixels(page)).not.toBe(resizedPixels)

  await page.goBack()
  await expect(page).toHaveURL(/\/chat\/memory-map-discussion$/)
  await expect(composer).toHaveValue('Keep this question unsent')
})

test('the settled clustered Memory Map repaints on a window resize', async ({ page, browserName }, testInfo) => {
  await isolate(page, 'memory-map-cluster-resize')
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.route('**/api/vault/shared-brain-graph?*', route => route.fulfill({ json: {
    workspace: 'alpha',
    brains: [{
      id: 'team', name: 'Team brain', status: 'available', truncated: false,
      nodes: [{ id: 'team-guide', title: 'Team guide', type: 'reference', degree: 0 }], edges: [],
    }],
    connections: [{ source: 'alpha', target: 'team' }],
    citations: [{ source: 'memory-vault/alpha/Projects/Launch.md', target: 'team-guide' }],
    citations_truncated: false,
  } }))
  await boot(page, '/memory/map', '.mm-toolbar')
  await expect(page.locator('.mm-canvas-note')).toContainText('Note citation')
  await verifyResizePaint(page, testInfo, () => page.setViewportSize({ width: 1410, height: 940 }))
  if (browserName === 'chromium') {
    const session = await page.context().newCDPSession(page)
    // Chromium emulation does not dispatch a resolution media-query event
    // for a DPR-only CDP change, so also resize the real observed CSS box.
    await verifyResizePaint(page, testInfo, () => session.send('Emulation.setDeviceMetricsOverride', {
      width: 1450, height: 960, deviceScaleFactor: 2, mobile: false,
    }), 'pixel-ratio')
  }
  const point = await graphCanvas(page).evaluate(element => {
    const [x, y] = (element.dataset.firstNode ?? '').split(',').map(Number)
    const bounds = element.getBoundingClientRect()
    return [bounds.left + x / devicePixelRatio, bounds.top + y / devicePixelRatio] as const
  })
  await page.mouse.click(...point)
  await expect(page.getByRole('dialog', { name: /Details for Launch decision/ })).toBeVisible()
})
