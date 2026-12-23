import { test, expect } from '@playwright/test'
import { boot, isolate } from '../support/app'

test.beforeEach(async ({ page }, info) => {
  await isolate(page, `native-folder-${info.testId}`)
  await page.addInitScript(() => {
    Object.defineProperty(window, 'webkit', { value: { messageHandlers: {
      ciaobotFolderPicker: { postMessage: async ({ op }: { op: string }) =>
        op === 'pick' ? '/synthetic/Reading Notes' : null },
    } } })
  })
})

test('a Mac folder selection opens Shared brains review without linking', async ({ page }, info) => {
  const writes: string[] = []
  page.on('request', req => {
    if (req.method() === 'PATCH' && req.url().includes('/api/workspaces/')) writes.push(req.url())
  })
  await boot(page, '/settings/workspace#settings-shared-brains', '.settings-main')
  await page.getByRole('button', { name: 'Choose folder' }).click()
  const review = page.locator('.shared-brain-review')
  await expect(review).toContainText('Reading Notes')
  await expect(review.getByRole('button', { name: 'Link folder' })).toBeVisible()
  await review.screenshot({ path: info.outputPath('brain-review.png') })
  expect(writes).toEqual([])
})

test('the native repository picker only updates the text field', async ({ page }, info) => {
  await page.route('**/api/repos/candidates', route => route.fulfill({ json: { candidates: [] } }))
  await boot(page, '/project/alpha-notes?linkRepo=%2Fsynthetic%2Frepo', '.project-view')
  const dialog = page.getByRole('dialog', { name: 'Link a repository' })
  await dialog.getByRole('button', { name: 'Browse…' }).click()
  await expect(dialog.getByLabel('Repository folder')).toHaveValue('/synthetic/Reading Notes')
  await dialog.screenshot({ path: info.outputPath('repository-folder.png') })
})

test('workspace move previews the selected parent and still needs confirmation', async ({ page }, info) => {
  await page.route('**/api/workspace-move', route => route.fulfill({ json: {
    workspace_root: '/synthetic/Ciaobot', local: true, operation: null,
  } }))
  await page.route('**/api/workspace-move/dirs?*', route => {
    const path = new URL(route.request().url()).searchParams.get('path')
    return route.fulfill({ json: { path, display_path: path, parent: '/', dirs: [] } })
  })
  await page.route('**/api/workspace-move/plan', route => route.fulfill({ json: {
    target: route.request().postDataJSON().target, ok: true, warnings: [], refusals: [],
  } }))
  await boot(page, '/settings/advanced', '.settings-main')
  await page.getByRole('button', { name: 'Move…' }).click()
  const dialog = page.getByRole('dialog', { name: 'Move workspace' })
  await dialog.getByRole('button', { name: 'Choose folder' }).click()
  await expect(dialog.locator('.move-dest')).toContainText('/synthetic/Reading Notes/Ciaobot')
  await dialog.screenshot({ path: info.outputPath('move-folder.png') })
})
