import { expect, test, type Locator, type Page } from '@playwright/test'
import { boot, horizontalOverflow, isolate, quiesce } from '../support/app'

/**
 * Settings > Workspace's "Shared brains" card (#3008), on a phone.
 * A real browser verifies whether the folder picker fits the width,
 * whether the buttons reach 44px on a coarse pointer, and whether the keyboard
 * reaches Remove and its confirm. The fixture keeps the list per session.
 */
const OVERVIEW = '/settings/workspace#settings-shared-brains'
const LIMIT_SENTENCE = 'You can connect up to 5 shared brains. Remove one to add another.'

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })

function card(page: Page): Locator {
  return page.locator('.card', { has: page.getByText('Shared brains', { exact: true }) })
}

async function openCard(page: Page): Promise<Locator> {
  await boot(page, OVERVIEW, '.settings-main .section-title')
  const panel = card(page)
  await expect(panel).toBeVisible()
  await expect(panel.getByText('Checking the shared brains')).toHaveCount(0)
  await quiesce(page)
  return panel
}

async function select(panel: Locator, folder: string): Promise<void> {
  await panel.getByRole('button', { name: 'Choose folder' }).click()
  await panel.getByRole('button', { name: folder, exact: true }).click()
  await panel.getByRole('button', { name: 'Use this folder' }).click()
}

async function link(panel: Locator, folder: string, updates = false): Promise<void> {
  await select(panel, folder)
  if (updates) await panel.getByRole('checkbox', { name: /Automatically pull Git updates/ }).check()
  await panel.getByRole('button', { name: 'Link folder' }).click()
}

test.describe('shared brains card', () => {
  // One fixture session per test: the linked folders are per session.
  test.beforeEach(async ({ page }, testInfo) => {
    await isolate(page, `shared-brain-${testInfo.testId}`)
  })

  test('links local and Git folders, shows their status, keeps them after a reload, and fits a phone', async ({ page }, testInfo) => {
    const panel = await openCard(page)
    const choose = panel.getByRole('button', { name: 'Choose folder' })
    expect((await choose.boundingBox())?.height).toBeGreaterThanOrEqual(44)
    await choose.click()
    const folder = panel.getByRole('button', { name: 'Reading Notes', exact: true })
    expect((await folder.boundingBox())?.height).toBeGreaterThanOrEqual(44)
    await panel.screenshot({ path: testInfo.outputPath('mobile-picker.png') })
    const { overflow, culprits } = await horizontalOverflow(page)
    expect(overflow, JSON.stringify(culprits)).toBeLessThanOrEqual(0)

    await folder.click()
    await panel.getByRole('button', { name: 'Use this folder' }).click()
    await expect(panel.getByText('Name from folder: reading-notes')).toBeVisible()
    await expect(panel.getByRole('checkbox')).toHaveCount(0)
    await panel.getByRole('button', { name: 'Link folder' }).click()

    await select(panel, 'team-notes')
    const updates = panel.getByRole('checkbox', { name: /Automatically pull Git updates/ })
    await expect(updates).not.toBeChecked()
    await panel.screenshot({ path: testInfo.outputPath('mobile-git-review.png') })
    await updates.check()
    await panel.getByRole('button', { name: 'Link folder' }).click()
    await expect(panel.getByText('team-notes', { exact: true })).toBeVisible()
    await expect(panel.getByText('Up to date')).toHaveCount(1)
    await expect(panel.getByText('Folder is locally available. Read in place, never updated.', { exact: true })).toHaveCount(1)

    await page.reload()
    await quiesce(page)
    await expect(card(page).getByText('reading-notes', { exact: true })).toBeVisible()
    await expect(card(page).getByText('team-notes', { exact: true })).toBeVisible()
  })

  test("the engine's refusals show inline, in its own words, and change nothing", async ({ page }) => {
    const panel = await openCard(page)
    await link(panel, 'team-notes', true)
    await expect(panel.getByText('team-notes', { exact: true })).toBeVisible()

    await select(panel, 'Ciaobot install')
    await expect(panel.getByRole('alert')).toContainText('Shared brain folder must be outside the Ciaobot install and its vaults')
    await expect(panel.getByText('/synthetic/Ciaobot install', { exact: true })).toBeVisible()
    await panel.getByRole('button', { name: 'Cancel' }).click()

    await select(panel, 'team-notes')
    await expect(panel.getByRole('alert')).toContainText('This folder is already linked')
    await panel.getByRole('button', { name: 'Cancel' }).click()

    await select(panel, 'team-notes-copy')
    await expect(panel.getByText(/This repository already has a Git link/)).toBeVisible()
    await expect(panel.getByRole('checkbox')).toHaveCount(0)

    await expect(panel.getByText('team-notes', { exact: true })).toHaveCount(1)
    await expect(panel.getByText('other-notes', { exact: true })).toHaveCount(0)
  })

  test('the engine refuses a sixth row, and five folders show the replacement sentence', async ({ page }) => {
    const panel = await openCard(page)
    for (const n of [1, 2, 3, 4, 5]) await link(panel, `brain-${n}`)
    await expect(panel.getByText('brain-5', { exact: true })).toBeVisible()
    await expect(panel.getByText(LIMIT_SENTENCE)).toBeVisible()
    await expect(panel.getByText(LIMIT_SENTENCE)).toBeFocused()
    await expect(panel.getByRole('button', { name: 'Choose folder' })).toHaveCount(0)

    const rows = [1, 2, 3, 4, 5, 6].map((n) => ({ path: `/synthetic/brain-${n}` }))
    const sixth = await page.request.patch('/api/workspaces/alpha', { data: { shared_brains: rows } })
    expect(sixth.status()).toBe(400)
    expect(await sixth.json()).toEqual({ error: 'A workspace can link at most 5 shared brains' })
  })

  test('a linked folder says local availability and never shows Git metadata', async ({ page }) => {
    const panel = await openCard(page)
    await link(panel, 'unavailable-folder')
    await expect(panel.getByText('Folder is not available to read on this computer')).toBeVisible()
    await expect(panel.getByText('First update pending')).toHaveCount(0)
  })

  test('opens a hidden folder by absolute path and recovers focus after a list conflict', async ({ page }) => {
    const panel = await openCard(page)
    await panel.getByRole('button', { name: 'Choose folder' }).click()
    await expect(panel.getByRole('button', { name: '.hidden-notes' })).toHaveCount(0)
    await panel.getByRole('textbox', { name: 'Or enter an absolute folder path' }).fill('/synthetic/.hidden-notes')
    await panel.getByRole('button', { name: 'Open path' }).click()
    await panel.getByRole('button', { name: 'Use this folder' }).click()
    await expect(panel.getByText('Name from folder: hidden-notes')).toBeVisible()
    const response = await page.request.patch('/api/workspaces/alpha', {
      data: { shared_brains: [{ path: '/synthetic/local-folder', kind: 'folder' }] },
    })
    expect(response.ok()).toBe(true)
    // Hold the fixture's successful refresh while the conflict and stale-list alerts coexist.
    let releaseRefresh!: () => void
    const heldRefresh = new Promise<void>(resolve => { releaseRefresh = resolve })
    await page.route('**/api/workspaces/alpha/shared-brains', async route => {
      await heldRefresh
      await route.continue()
    }, { times: 1 })
    const conflictAlert = panel.getByRole('alert').filter({ hasText: 'Shared brains changed' })
    try {
      await panel.getByRole('button', { name: 'Link folder' }).click()
      await expect(panel.getByRole('button', { name: 'Checking...' })).toBeDisabled()
      await expect(conflictAlert).toBeVisible()
    } finally {
      releaseRefresh()
    }
    await expect(panel.getByText('local-folder', { exact: true })).toBeVisible()
    await expect(conflictAlert).toBeFocused()
    await expect(panel.getByText('hidden-notes', { exact: true })).toHaveCount(0)
  })

  test('a folder with local changes says so in words', async ({ page }) => {
    const panel = await openCard(page)
    await link(panel, 'team-notes-dirty', true)
    await expect(panel.getByText('Not updated: local changes in the folder')).toBeVisible()
  })

  test('removing one brain asks first, runs from the keyboard, and leaves the other', async ({ page }) => {
    const panel = await openCard(page)
    await link(panel, 'team-notes')
    await link(panel, 'other-notes')
    await expect(panel.getByText('other-notes', { exact: true })).toBeVisible()

    await panel.getByRole('button', { name: 'Remove team-notes' }).focus()
    await page.keyboard.press('Enter')
    const dialog = page.getByRole('dialog', { name: 'Disconnect this shared brain?' })
    await expect(dialog).toContainText('Only this brain is disconnected.')
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(dialog.getByRole('button', { name: 'Remove', exact: true })).toBeFocused()
    await page.keyboard.press('Enter')

    await expect(panel.getByText('team-notes', { exact: true })).toHaveCount(0)
    await expect(panel.getByText('other-notes', { exact: true })).toBeVisible()
  })
})

test.describe('shared brain desktop keyboard flow', () => {
  test.use({ viewport: { width: 1440, height: 900 }, isMobile: false, hasTouch: false })

  test('the folder pick and review have keyboard focus and fit at desktop zoom', async ({ page }, testInfo) => {
    await isolate(page, `shared-brain-${testInfo.testId}`)
    const panel = await openCard(page)
    await panel.getByRole('button', { name: 'Choose folder' }).focus()
    await page.keyboard.press('Enter')
    const folder = panel.getByRole('button', { name: 'team-notes', exact: true })
    await folder.focus()
    await page.keyboard.press('Enter')
    await expect(panel.getByText('/synthetic/team-notes', { exact: true })).toBeFocused()
    await panel.getByRole('button', { name: 'Use this folder' }).focus()
    await page.keyboard.press('Enter')
    await expect(panel.locator('form > [tabindex="-1"]')).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(panel.getByRole('checkbox')).toBeFocused()
    await panel.screenshot({ path: testInfo.outputPath('desktop-git-review.png') })
    await page.setViewportSize({ width: 720, height: 450 }) // effective CSS viewport at 200% desktop zoom
    const { overflow, culprits } = await horizontalOverflow(page)
    expect(overflow, JSON.stringify(culprits)).toBeLessThanOrEqual(0)
    await page.keyboard.press('Tab')
    await expect(panel.getByRole('button', { name: 'Link folder' })).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(panel.getByText('Folder is locally available. Read in place, never updated.', { exact: true })).toBeVisible()
  })
})
