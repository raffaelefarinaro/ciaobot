import { expect, test } from '@playwright/test'
import { boot, isolate } from '../support/app'

test('a repository review link pre-fills the folder and writes only on confirmation', async ({ page }) => {
  await isolate(page, 'project-repo-review')
  const path = '/synthetic/repos/new project'
  const canonical = '/synthetic/repos/canonical project'
  const url = `/project/alpha-notes?linkRepo=${encodeURIComponent(path)}`
  const writes: unknown[] = []
  await page.route('**/api/repos/candidates', route => route.fulfill({ json: { candidates: [] } }))
  await page.route('**/api/projects/alpha-notes', async route => {
    if (route.request().method() !== 'PATCH') return route.continue()
    writes.push(route.request().postDataJSON())
    if (writes.length === 1) {
      return route.fulfill({ status: 409, json: {
        error: 'Review the resolved repository folder before linking it.', canonical_repo_path: canonical,
      } })
    }
    await route.fulfill({ json: {
      project_id: 'alpha-notes', name: 'Notes', workspace: 'alpha',
      repo: { path: canonical, branch: 'main', dirty: false, missing: false },
    } })
  })

  const dialog = page.getByRole('dialog', { name: 'Link a repository' })
  await boot(page, url, '.project-view')
  await expect(dialog.getByRole('textbox', { name: 'Repository folder' })).toHaveValue(path)
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused()
  await expect(page).toHaveURL(/\/project\/alpha-notes$/)
  expect(writes).toEqual([])
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(dialog).toHaveCount(0)
  expect(writes).toEqual([])

  await page.goto(url)
  await dialog.getByRole('button', { name: 'Link', exact: true }).click()
  await expect(dialog.getByRole('textbox', { name: 'Repository folder' })).toHaveValue(canonical)
  await expect(dialog.getByRole('alert')).toContainText('Review the resolved repository folder')
  expect(writes).toEqual([{ repo_path: path, require_canonical_repo: true }])
  await dialog.getByRole('button', { name: 'Link', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  expect(writes).toEqual([
    { repo_path: path, require_canonical_repo: true },
    { repo_path: canonical, require_canonical_repo: true },
  ])
})
