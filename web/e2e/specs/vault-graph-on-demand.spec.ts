import { expect, test } from '@playwright/test'
import { boot, isolate, COMPOSER } from '../support/app'

/**
 * Why this is a browser test: "the boot never reads the vault graph" is a
 * statement about every request a full cold load makes — router restore,
 * workspace reconciliation and each store that wakes up on the way. A vitest
 * mount drives one store with a hand-seeded workspace and cannot see a
 * request some other path issued.
 */
test('a cold chat load reads no vault graph, and opening Memory reads it once', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await isolate(page, 'vault-graph-on-demand')
  const graphReads: string[] = []
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/api/vault/graph') graphReads.push(request.url())
  })

  // Workspace reconciliation (the switch that used to trigger the read)
  // finishes before the chat list and composer can render, so a read it
  // caused has been issued by the time the composer shows.
  await boot(page, '/chat/alpha-chat-1', COMPOSER)
  await expect(page.locator('.chat-panel')).toBeVisible()
  expect(graphReads).toEqual([])

  await page.locator('a.nav-item[href="/memory"]').click()
  await expect.poll(() => graphReads.length).toBe(1)
  // The sidebar's Map count reads the graph that load produced; no second
  // read follows from the sidebar or the section.
  await expect(page.locator('.memory-nav-list .memory-nav-item', { hasText: 'Map' }).locator('.memory-nav-count')).toBeVisible()
  expect(graphReads).toHaveLength(1)
})
