import { expect, test, type Locator, type Page } from '@playwright/test'
import { boot, COMPOSER, horizontalOverflow, isolate, quiesce } from '../support/app'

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
  await panel.getByLabel('Entire workspace').check()
  await panel.getByRole('button', { name: 'Link folder' }).click()
  await panel.page().getByRole('dialog').getByRole('button', { name: 'Confirm' }).click()
}

for (const phone of [false, true]) {
  const device = phone ? 'phone' : 'desktop'
  test.describe(`Project access on ${device}`, () => {
    test.use({
      viewport: phone ? { width: 390, height: 844 } : { width: 1440, height: 900 },
      isMobile: phone, hasTouch: phone,
    })

    test('reviews project additions before saving and removes access without a prompt', async ({ page }, info) => {
      await isolate(page, `scope-${info.testId}`)
      await page.addInitScript(theme => localStorage.setItem('ciao-theme', theme), phone ? 'dark' : 'light')
      const panel = await openCard(page)
      await select(panel, 'Reading Notes')
      await expect(panel.getByLabel('Selected projects')).toBeChecked()
      await expect(panel.getByRole('button', { name: 'Link folder' })).toBeDisabled()
      const general = panel.getByRole('checkbox', { name: 'General' })
      await general.check()
      await panel.getByRole('button', { name: 'Link folder' }).click()
      const scope = panel.locator('.shared-brain-scope')
      await expect(scope).toHaveText('Chat scope · General')
      const edit = panel.getByRole('button', { name: 'Edit reading-notes' })
      const save = panel.getByRole('button', { name: 'Save changes' })
      async function capture(state: string) {
        await quiesce(page)
        expect((await horizontalOverflow(page)).overflow).toBeLessThanOrEqual(0)
        await page.screenshot({ path: info.outputPath(`${device}-${state}.png`), animations: 'disabled' })
      }
      await capture('overview')
      await edit.click()
      const search = panel.getByRole('searchbox')
      await search.fill('notes')
      await expect(general).toBeHidden()
      await panel.getByRole('checkbox', { name: /alpha-notes/ }).check()
      await search.clear()
      await expect(general).toBeChecked()
      await save.scrollIntoViewIfNeeded()
      await capture('edit')
      await save.click()
      const dialog = page.getByRole('dialog', { name: 'Expand chat scope?' })
      await expect(dialog).toContainText('alpha-notes')
      await capture('confirm')
      if (phone) {
        await page.setViewportSize({ width: 320, height: 180 })
        await expect(dialog).toBeInViewport({ ratio: 0.99 })
        await dialog.getByRole('button', { name: 'Cancel' }).scrollIntoViewIfNeeded()
        await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeInViewport()
        await page.setViewportSize({ width: 390, height: 844 })
      }
      await dialog.getByRole('button', { name: 'Cancel' }).click()
      await expect(scope).toHaveText('Chat scope · General')
      await save.click()
      await dialog.getByRole('button', { name: 'Confirm' }).click()
      await expect(scope).toContainText('General, alpha-notes')
      await edit.click()
      await general.uncheck()
      await save.click()
      await expect(scope).toHaveText(/^Chat scope · alpha-notes/)
    })
  })
}

for (const phone of [false, true]) {
  const device = phone ? 'phone' : 'desktop'
  test.describe(`Setup guidance on ${device}`, () => {
    test.use({
      viewport: phone ? { width: 390, height: 844 } : { width: 1440, height: 900 },
      isMobile: phone, hasTouch: phone,
    })

    test('an empty link names the missing setup and its next step', async ({ page }, info) => {
      await isolate(page, `setup-${info.testId}`)
      const panel = await openCard(page)
      await link(panel, 'Reading Notes')
      await link(panel, 'team-notes')
      await expect(panel.getByText('Setup needed: this folder is empty')).toBeVisible()
      await expect(panel.getByText('Folder has existing content')).toBeVisible()
      await expect(panel.getByRole('button', { name: 'Open setup draft · reading-notes' })).toBeVisible()
      await expect(panel.getByRole('button', { name: 'Open review draft · team-notes' })).toBeVisible()
      expect((await horizontalOverflow(page)).overflow).toBeLessThanOrEqual(0)
      await panel.screenshot({ path: info.outputPath(`${device}-setup-status.png`), animations: 'disabled' })
    })

    test('a creation review shows what is shared and what stays private', async ({ page }, info) => {
      await isolate(page, `review-${info.testId}`)
      const id = 'a'.repeat(32)
      const saves: unknown[] = []
      page.on('request', request => { if (request.method() === 'PATCH' && request.url().includes('/api/workspaces/')) saves.push(request.url()) })
      await page.route(`**/api/workspaces/alpha/shared-brains?review=${id}`, route => route.fulfill({ json: {
        workspace: 'alpha', action: 'brain_create', brain: 'release-team', path: '/synthetic/cloud/release-team',
        enabled: true, project_ids: ['alpha-general'], confirmation: 'fixture', audience: 'Product and release leads',
        purpose: 'Release decisions for the product team', conventions: ['One decision per note', 'Leave customer names out'],
        examples: ['Release cadence: every two weeks'],
      } }))
      await boot(page, `/settings/workspace?brainReview=${id}#settings-shared-brains`, '.brain-review dl')
      const review = page.locator('.brain-review')
      for (const text of ['Product and release leads', 'Release decisions for the product team', 'Leave customer names out',
        'Release cadence: every two weeks', 'The audience stays private.']) await expect(review).toContainText(text)
      expect((await horizontalOverflow(page)).overflow).toBeLessThanOrEqual(0)
      await quiesce(page)
      await review.screenshot({ path: info.outputPath(`${device}-create-review.png`), animations: 'disabled' })
      await review.getByRole('button', { name: 'Cancel' }).click()
      await expect(page.getByText('No shared brains are linked to this workspace yet.')).toBeVisible()
      expect(saves).toEqual([])
    })
  })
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
    await expect(panel.getByRole('checkbox', { name: /Automatically pull/ })).toHaveCount(0)
    await panel.getByLabel('General', { exact: true }).check()
    await panel.getByRole('button', { name: 'Link folder' }).click()

    await select(panel, 'team-notes')
    const updates = panel.getByRole('checkbox', { name: /Automatically pull Git updates/ })
    await expect(updates).not.toBeChecked()
    await panel.screenshot({ path: testInfo.outputPath('mobile-git-review.png') })
    await updates.check()
    await panel.getByLabel('General', { exact: true }).check()
    await panel.getByRole('button', { name: 'Link folder' }).click()
    await expect(panel.getByText('team-notes', { exact: true })).toBeVisible()
    await expect(panel.getByText('Up to date')).toHaveCount(1)
    await expect(panel.getByText('Folder is locally available. Read in place, never updated.', { exact: true })).toHaveCount(1)

    await page.reload()
    await quiesce(page)
    await expect(card(page).getByText('reading-notes', { exact: true })).toBeVisible()
    await expect(card(page).getByText('team-notes', { exact: true })).toBeVisible()
  })

  test('scopes a link before saving and edits private guidance on a narrow phone', async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 340, height: 720 })
    await page.addInitScript(() => localStorage.setItem('ciao-theme', 'dark'))
    const panel = await openCard(page)
    await select(panel, 'team-notes')
    await panel.getByRole('checkbox', { name: /Automatically pull/ }).check()
    const push = panel.getByRole('checkbox', { name: /Allow the agent/ })
    await expect(push).not.toBeChecked()
    await push.check()
    await panel.getByLabel('Selected projects').check()
    await expect(panel.getByRole('button', { name: 'Link folder' })).toBeDisabled()
    const project = panel.locator('.projects label').first()
    await project.click()
    expect((await project.boundingBox())?.height).toBeGreaterThanOrEqual(44)
    await panel.getByText('Private guidance').click()
    await panel.getByLabel('Purpose').fill('Release planning')
    await panel.getByRole('button', { name: 'Link folder' }).click()
    const edit = panel.getByRole('button', { name: 'Edit team-notes' })
    await edit.click()
    await expect(panel.getByLabel('Selected projects')).toBeFocused()
    await expect(push).toBeChecked()
    await expect(push).toHaveAccessibleName(/https:\/\/github.com\/Acme\/Team-Notes\.git/)
    await expect(panel.getByLabel('Purpose')).toHaveValue('Release planning')
    await panel.getByLabel('Audience').fill('Design team')
    await page.evaluate(() => document.documentElement.style.fontSize = '120%')
    expect((await horizontalOverflow(page)).overflow).toBeLessThanOrEqual(0)
    expect((await panel.getByRole('button', { name: 'Save changes' }).boundingBox())?.height).toBeGreaterThanOrEqual(44)
    await page.setViewportSize({ width: 340, height: 1530 })
    await page.screenshot({ path: testInfo.outputPath('mobile-edit.png') })
    await page.setViewportSize({ width: 340, height: 720 })
    await panel.getByRole('button', { name: 'Save changes' }).click()
    await expect(edit).toBeFocused()
    await expect(panel.getByRole('combobox')).toHaveCount(0)
    await expect(panel.getByText('Project · General')).toBeVisible()
    await edit.click()
    await expect(panel.getByLabel('Audience')).toHaveValue('Design team')
  })

  for (const theme of ['light', 'dark']) {
    test(`setup opens only an editable draft and keeps action links readable in ${theme}`, async ({ page }, info) => {
      await page.addInitScript(value => localStorage.setItem('ciao-theme', value), theme)
      const panel = await openCard(page)
      await link(panel, 'team-notes', true)
      const setup = panel.getByRole('button', { name: 'Open review draft · team-notes' })
      await expect(setup).toBeVisible()
      const project = panel.getByRole('combobox', { name: 'Project · team-notes' })
      const id = await project.locator('option').last().getAttribute('value')
      await project.selectOption(id!)
      const contrast = await panel.getByRole('button', { name: 'Edit team-notes' }).evaluate(el => {
        const luminance = (color: string) => {
          const [r, g, b] = color.match(/\d+/g)!.map(v => Number(v) / 255)
            .map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
          return 0.2126 * r + 0.7152 * g + 0.0722 * b
        }
        let parent: Element = el
        while (parent.parentElement && getComputedStyle(parent).backgroundColor === 'rgba(0, 0, 0, 0)') parent = parent.parentElement
        const a = luminance(getComputedStyle(el).color)
        const b = luminance(getComputedStyle(parent).backgroundColor)
        return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
      })
      expect(contrast).toBeGreaterThanOrEqual(4.5)
      await info.attach('Action link contrast', { body: `${contrast.toFixed(2)}:1` })
      expect((await setup.boundingBox())?.height).toBeGreaterThanOrEqual(44)
      expect((await horizontalOverflow(page)).overflow).toBeLessThanOrEqual(0)
      await page.screenshot({ path: info.outputPath(`mobile-setup-${theme}.png`) })
      await page.route(`**/api/projects/${id}/chats`, route => route.fulfill({ json: {
        chat_id: 'brain-draft', project_id: id, title: 'Shared brains · team-notes', mode: 'normal',
        provider: 'claude', model: 'sonnet', session_id: '', archived: false, created_at: '',
      } }))
      await setup.focus()
      await page.keyboard.press('Enter')
      await expect(page).toHaveURL(/\/chat\/brain-draft$/)
      await expect(page.locator(COMPOSER)).toHaveValue(/Inspect the shared brain “team-notes”/)
      await page.screenshot({ path: info.outputPath(`mobile-draft-${theme}.png`) })
      await page.locator(COMPOSER).fill('My draft')
      await expect(page.locator(COMPOSER)).toHaveValue('My draft')
    })
  }

  test('keeps the list placeholder until the first read and recovers from failure', async ({ page }) => {
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    await page.route('**/api/workspaces/alpha/shared-brains', async route => {
      await held
      await route.fulfill({ status: 503, json: { error: 'Unavailable' } })
    }, { times: 1 })
    try {
      await boot(page, OVERVIEW, '.settings-main .section-title')
      await expect(card(page).getByText('Checking the shared brains')).toHaveCount(1)
      await expect(card(page).getByText(/No shared brains/)).toHaveCount(0)
    } finally {
      release()
    }
    await expect(card(page).getByRole('alert')).toContainText('Could not read')
    await card(page).getByRole('button', { name: 'Try again' }).click()
    await expect(card(page).getByText(/No shared brains/)).toBeVisible()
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
    await expect(panel.getByRole('checkbox', { name: /Automatically pull/ })).toHaveCount(0)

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
    await panel.getByLabel('General', { exact: true }).check()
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
    await page.addInitScript(() => localStorage.setItem('ciao-theme', 'light'))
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
    await expect(panel.getByRole('checkbox', { name: /Automatically pull/ })).toBeFocused()
    await page.screenshot({ path: testInfo.outputPath('desktop-git-review.png') })
    await page.setViewportSize({ width: 720, height: 450 }) // effective CSS viewport at 200% desktop zoom
    const { overflow, culprits } = await horizontalOverflow(page)
    expect(overflow, JSON.stringify(culprits)).toBeLessThanOrEqual(0)
    await page.keyboard.press('Tab')
    await expect(panel.getByLabel('Selected projects')).toBeFocused()
    await page.keyboard.press('ArrowRight')
    await expect(panel.getByLabel('Entire workspace')).toBeChecked()
    await page.keyboard.press('Tab')
    await expect(panel.locator('summary')).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(panel.getByRole('button', { name: 'Link folder' })).toBeFocused()
    await page.keyboard.press('Enter')
    await page.getByRole('dialog').getByRole('button', { name: 'Confirm' }).click()
    await expect(panel.getByText('Folder is locally available. Read in place, never updated.', { exact: true })).toBeVisible()
  })
})
