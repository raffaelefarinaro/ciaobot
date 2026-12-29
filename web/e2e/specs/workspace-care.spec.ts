import { expect, test, type Page } from '@playwright/test'
import { boot, horizontalOverflow, isolate, TOUCH_FLOOR } from '../support/app'
import { careReports } from '../../src/lib/careReportFixture'
import { UNSURE_FIXTURE_ITEMS, unsureFixtureList } from '../../src/stories/unsureFixture'
import type { CareReport } from '../../src/lib/careReport'

/**
 * Workspace care on Home and its report page. What only a real layout can say:
 * the care signal stays in At a glance, docked or stacked. The report page reads without sideways
 * scroll at 390px and its controls meet the 44px floor. The care read is
 * answered here, per state.
 */
/** Pane widths the rail's drop depends on: the viewport minus the sidebar. */
const DOCKED = { width: 1440, height: 900 }
const DROPPED = { width: 1000, height: 900 }
async function answerCare(page: Page, report: CareReport) {
  await page.route(/\/api\/care-report\?/, route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      ...report,
      workspace: 'alpha',
      report_path: 'alpha/Workspace/Care-Report.md',
      unsure_path: 'alpha/Workspace/Unsure.md',
    }),
  }))
  if (report.needs_you.some(item => item.path === 'Workspace/Unsure.md')) {
    await page.route(/\/api\/memory\/unsure(\?.*)?$/, route => route.fulfill({
      json: unsureFixtureList('alpha', UNSURE_FIXTURE_ITEMS),
    }))
  }
}

/** A stacked Home starts with At a glance folded, like the phone sidebar. */
async function revealGlance(page: Page) {
  const toggle = page.getByRole('button', { name: 'At a glance', exact: true })
  if (await toggle.isVisible() && await toggle.getAttribute('aria-expanded') === 'false') {
    await toggle.press('Enter')
  }
}

test.describe('Workspace care', () => {
  test.beforeEach(async ({ page }, testInfo) => {
    await isolate(page, `care-${testInfo.workerIndex}-${testInfo.title}`)
    await page.setViewportSize(DROPPED)
  })

  for (const width of [1440, 390]) {
    test(`shared brain suggestions lead to Settings at ${width}px`, async ({ page }, info) => {
      await page.setViewportSize({ width, height: 900 })
      await answerCare(page, { ...careReports.complete, shared_suggestions: [
        { text: 'Confirm which owner, decision or status is current before updating either note.', count: 1 },
        { text: 'Verify notes aged 30+ days with their owner before updating them.', count: 3 },
      ] })
      await boot(page, '/memory/care', '#mc-shared-title')
      expect((await horizontalOverflow(page)).overflow).toBeLessThanOrEqual(0)
      const open = page.getByRole('link', { name: 'Open Shared brains' })
      expect((await open.boundingBox())!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR)
      await page.locator('.mc-card').screenshot({ path: info.outputPath(`care-suggestions-${width}.png`), animations: 'disabled' })
      await open.click()
      await expect(page).toHaveURL(/\/settings\/workspace#settings-shared-brains$/)
    })
  }

  test('a run that needs you is one At a glance row when the rail stacks', async ({ page }) => {
    await answerCare(page, careReports.needsYou)
    await boot(page)
    await expect(page.locator('.needs-you-row', { hasText: 'Care needs you' })).toHaveCount(0)
    const open = page.getByRole('region', { name: 'At a glance' }).getByRole('button', { name: /^Care needs you/ })
    const toggle = page.getByRole('button', { name: 'At a glance', exact: true })
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await expect(open).toBeHidden()
    await revealGlance(page)
    await expect(open).toBeVisible()
    expect((await open.boundingBox())!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR)


    // Keyboard: the primary is reachable and opens the report page.
    await open.focus()
    await page.keyboard.press('Enter')
    await expect(page).toHaveURL(/\/memory\/care$/)
    await expect(page.getByRole('heading', { name: 'Done with 4 things for you' })).toBeVisible()
    await expect(page.getByRole('navigation', { name: 'Memory sections' }).getByText('Workspace care', { exact: true })).toHaveCount(0)
    await expect(page.locator('.page-tag')).toContainText('Workspace care')
    await page.screenshot({ path: 'test-results/workspace-care-report-desktop.png' })
  })

  test('a clean run raises no Needs you element at all', async ({ page }) => {
    await answerCare(page, careReports.complete)
    await boot(page)
    await expect(page.locator('section.needs-you')).toHaveCount(0)
    await revealGlance(page)
    await expect(page.locator('.home-review-item--care')).toContainText('Workspace care')
  })

  test('Home clears a stale Unsure reminder when the queue is empty', async ({ page }) => {
    await answerCare(page, {
      ...careReports.needsYou,
      needs_you: careReports.needsYou.needs_you.filter(item => item.path === 'Workspace/Unsure.md'),
    })
    await page.route(/\/api\/memory\/unsure(\?.*)?$/, route => route.fulfill({
      json: unsureFixtureList('alpha', []),
    }))
    await boot(page)
    await revealGlance(page)
    const line = page.locator('.home-review-item--care')
    await expect(line).toContainText('Workspace care')
    await expect(line).not.toContainText('needs you')
    await line.click()
    await expect(page.getByRole('heading', { name: 'Done', exact: true })).toBeVisible()
    await expect(page.getByRole('heading', { name: 'What needs you' })).toHaveCount(0)
  })

  test('with the rail docked, care is one actionable rail line and no Needs you row', async ({ page }) => {
    await page.setViewportSize(DOCKED)
    await answerCare(page, careReports.needsYou)
    await boot(page)
    const line = page.locator('.home-review-item--care')
    await expect(line).toContainText('Care needs you')
    await expect(line).toContainText('4 things need you')
    await expect(line).toHaveClass(/home-review-item--care-attention/)
    await expect(line).toHaveAttribute('aria-label', 'Care needs you. 4 things need you. Open the care report.')
    await expect(line.locator('.care-glyph--blocked')).toBeVisible()
    // Once: the words appear on the page a single time, and there is no row.
    await expect(page.locator('.needs-you-row', { hasText: 'Care needs you' })).toHaveCount(0)
    await expect(page.getByText('Care needs you')).toHaveCount(1)
    await page.screenshot({ path: 'test-results/workspace-care-rail-docked.png' })

    // Keyboard: the row is reachable and opens the report page.
    await line.focus()
    await expect(line).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(page).toHaveURL(/\/memory\/care$/)
    await expect(page.getByRole('heading', { name: 'Done with 4 things for you' })).toBeVisible()
  })

  test('a run that did not finish is the rail line alone while docked', async ({ page }) => {
    await page.setViewportSize(DOCKED)
    await answerCare(page, careReports.blocked)
    await boot(page)
    const line = page.locator('.home-review-item--care')
    await expect(line).toContainText('Care did not finish')
    await expect(line).toContainText('4 of 6 steps · 2 blocked')
    await expect(line).toHaveClass(/home-review-item--care-error/)
    await expect(line.locator('.care-glyph--blocked')).toBeVisible()
    await expect(page.getByText('Care did not finish')).toHaveCount(1)
    await expect(page.locator('section.needs-you')).toHaveCount(0)
    await page.screenshot({ path: 'test-results/workspace-care-rail-error.png' })
  })

  test('the switch is at the pane edge: 940px folds the stacked rail, 941px and 960px are docked', async ({ page }) => {
    await answerCare(page, careReports.blocked)
    await boot(page)
    const pane = page.locator('.chat-main')
    // The sidebar has a fixed width, so the pane is the window less a constant.
    const paneAt = async (window: number) => {
      await page.setViewportSize({ width: window, height: 900 })
      return pane.evaluate(el => el.clientWidth)
    }
    const offset = 1200 - (await paneAt(1200))
    const line = page.locator('.home-review-item--care')
    const row = page.locator('.needs-you-row', { hasText: 'Care did not finish' })
    const toggle = page.getByRole('button', { name: 'At a glance', exact: true })
    expect(await paneAt(940 + offset)).toBe(940)
    await expect(toggle).toBeVisible()
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await expect(line).toBeHidden()
    await toggle.press('Enter')
    await expect(line).toBeVisible()
    await expect(row).toHaveCount(0)
    for (const width of [941, 960]) {
      expect(await paneAt(width + offset)).toBe(width)
      await expect(toggle).toHaveCount(0)
      await expect(line).toHaveCount(1)
      await expect(row).toHaveCount(0)
    }
  })

  test('resizing across the rail drop preserves the one care signal', async ({ page }) => {
    await page.setViewportSize(DOCKED)
    await answerCare(page, careReports.blocked)
    await boot(page)
    const line = page.locator('.home-review-item--care')
    const row = page.locator('.needs-you-row', { hasText: 'Care did not finish' })
    await expect(line).toHaveCount(1)
    await expect(row).toHaveCount(0)
    await page.setViewportSize(DROPPED)
    await expect(row).toHaveCount(0)
    await expect(line).toBeHidden()
    await revealGlance(page)
    await expect(line).toBeVisible()
    await page.setViewportSize(DOCKED)
    await expect(line).toHaveCount(1)
    await expect(row).toHaveCount(0)
  })

  test('a run that did not finish reads as an error row and lists blocked steps', async ({ page }) => {
    await answerCare(page, careReports.blocked)
    await boot(page)
    await revealGlance(page)
    const row = page.locator('.home-review-item--care')
    await expect(row).toHaveClass(/home-review-item--care-error/)
    await row.click()
    await expect(page.getByRole('heading', { name: 'Did not finish: 4 of 6 steps' })).toBeVisible()
    // Nothing needs the person, so the steps are open to show what stopped.
    await expect(page.getByText('Nothing needs your decision. Some steps did not finish; they are below.')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Fix Hygiene with a chat' })).toBeVisible()
  })

  test('See details opens the report at the item\'s section, scrolled to and marked', async ({ page }) => {
    await answerCare(page, careReports.needsYou)
    const filler = Array.from({ length: 60 }, (_, i) => `- [x] step-${i}: something that was done`).join('\n')
    const report = `# Care report 2026-11-27\n\n${filler}\n\n## What needs you\n\n1. An item.\n\n## Hygiene\n\n- index rebuilt; audit exit 1, 4 findings before, 4 after; fixed 0\n- A link in People/User.md points outside this vault.\n`
    await page.route(/\/api\/workspace-file\?/, route => route.fulfill({ body: report, contentType: 'text/plain' }))
    await boot(page, '/memory/care', '.mc-need')
    await page.locator('.mc-need').nth(3).getByRole('button', { name: /^See details: / }).click()
    const dialog = page.getByRole('dialog')
    await expect(dialog).toBeVisible()
    const heading = dialog.getByRole('heading', { name: 'Hygiene', exact: true })
    // The mark stays for the open; the tint is brief and is covered by the viewer's unit test.
    await expect(heading).toHaveAttribute('data-fv-target', '')
    await expect(heading).toBeInViewport()
    await expect(dialog.getByRole('heading', { name: /^Care report/ })).not.toBeInViewport()
    await page.screenshot({ path: 'test-results/workspace-care-see-details.png' })
  })

  test('the Unsure item carries no number: its button and the sidebar badge show the live count', async ({ page }) => {
    await answerCare(page, careReports.needsYou)
    const list = unsureFixtureList('alpha', UNSURE_FIXTURE_ITEMS)
    await page.route(/\/api\/memory\/unsure(\?.*)?$/, route => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(list),
    }))
    await boot(page, '/memory/care', '.mc-need')
    const waiting = list.counts.waiting
    expect(waiting).toBeGreaterThan(0)
    const need = page.locator('.mc-need').nth(2)
    await expect(need.locator('.mc-need-title')).toHaveText('Items are waiting for your decision.')
    await expect(need.getByRole('button', { name: /^Open Unsure/ })).toHaveText(`Open Unsure · ${waiting}`)
    // The same number as the Unsure row in the sidebar.
    await expect(page.locator('a[href="/memory/queue"] .memory-nav-count')).toHaveText(String(waiting))
  })

  test('an action trails its item on a wide pane and sits under it on a phone', async ({ page }, info) => {
    await answerCare(page, careReports.needsYou)
    await page.setViewportSize({ width: 1280, height: 900 })
    await boot(page, '/memory/care', '.mc-need')
    const rows = page.locator('.mc-need')
    const measure = () => rows.evaluateAll(els => els.map(el => {
      const box = (s: string) => el.querySelector(s)!.getBoundingClientRect()
      const body = box('.mc-need-body'), action = box('.mc-action'), row = el.getBoundingClientRect()
      return { beside: action.left >= body.right, under: action.top >= body.bottom, gapRight: Math.round(row.right - action.right) }
    }))
    for (const row of await measure()) expect(row).toEqual({ beside: true, under: false, gapRight: 0 })
    await page.screenshot({ path: info.outputPath('care-wide.png') })
    await page.setViewportSize({ width: 390, height: 844 })
    await expect.poll(async () => (await measure()).every(row => row.under)).toBe(true)
    expect((await horizontalOverflow(page)).overflow).toBeLessThanOrEqual(0)
    await page.screenshot({ path: info.outputPath('care-phone.png') })
  })

  test('what needs you leads and the steps and notes fold below it', async ({ page }) => {
    await answerCare(page, careReports.needsYou)
    await boot(page, '/memory/care', '.mc-need')
    const needs = page.locator('.mc-need')
    await expect(needs).toHaveCount(4)
    // The buttons come from each item's path.
    await expect(needs.nth(0).getByRole('button', { name: /^Review proposal: / })).toBeVisible()
    await expect(needs.nth(1).getByRole('button', { name: /^Optimize: / })).toBeVisible()
    await expect(needs.nth(2).getByRole('button', { name: /^Open Unsure · \d+: / })).toBeVisible()
    // A real note is decided in a chat, with Open note and its report section beside it.
    for (const name of [/^Decide in a chat: /, /^Open note: /, /^See details: /]) {
      const control = needs.nth(3).getByRole('button', { name })
      await expect(control).toBeVisible()
      expect((await control.boundingBox())!.height).toBeGreaterThanOrEqual(44)
    }
    // Proposal, guide and Unsure have one destination each and offer no chat.
    for (const i of [0, 1, 2]) await expect(needs.nth(i).getByRole('button', { name: /^(Decide in|Fix with) a chat: / })).toHaveCount(0)
    await expect(page.getByRole('button', { name: /^(Decide in|Fix with) a chat: / })).toHaveCount(1)
    const steps = page.locator('details.mc-disclosure').first()
    await expect(steps).not.toHaveAttribute('open', '')
    await expect(page.locator('.mc-step').first()).toBeHidden()
    const summary = steps.locator('summary')
    await expect(summary).toHaveText(/Steps\s*5: 5 done/)
    expect((await summary.boundingBox())!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR)
    // Below what needs you, in the page's reading order.
    expect((await summary.boundingBox())!.y).toBeGreaterThan((await needs.nth(3).boundingBox())!.y)
    await summary.focus()
    await page.keyboard.press('Enter')
    await expect(page.locator('.mc-step').first()).toBeVisible()
    // The choice holds for the session. The toggle event writes it a moment
    // after `open` flips, so wait for the write before reloading.
    await expect.poll(() => page.evaluate(() => sessionStorage.getItem('ciao.care.stepsOpen'))).toBe('open')
    await page.reload()
    await expect(page.locator('.mc-step').first()).toBeVisible()
    const notes = page.locator('details.mc-disclosure').nth(1)
    await expect(notes.locator('summary')).toHaveText(/Notes\s*4/)
    await expect(notes.locator('.mc-notes li').first()).toBeHidden()
  })
})

test.describe('Workspace care while a run is in progress', () => {
  test.beforeEach(async ({ page }, testInfo) => {
    await isolate(page, `care-run-${testInfo.workerIndex}-${testInfo.title}`)
    await page.setViewportSize(DROPPED)
  })

  test('a run that has not rewritten the report shows nothing of the previous one', async ({ page }) => {
    await answerCare(page, careReports.runningStale)
    await boot(page, '/memory/care', '.mc-summary-title')
    await expect(page.getByRole('heading', { name: 'Running now' })).toBeVisible()
    await expect(page.getByText('Care is starting. Results appear here as steps finish.')).toBeVisible()
    await expect(page.locator('.mc-last-run')).toContainText(/^Previous run: .* · 1 thing needed you$/)
    await expect(page.locator('.mc-need')).toHaveCount(0)
    await expect(page.locator('details.mc-disclosure')).toHaveCount(0)
    await expect(page.locator('.mc-seg--done, .mc-seg--blocked')).toHaveCount(0)
    // The Daily care window beside the card says Running, dated by the dispatch, and cannot start a second run.
    const rail = page.locator('section.care-rail')
    await expect(rail.getByText('Running', { exact: true })).toBeVisible()
    await expect(rail.getByRole('button', { name: 'Running…' })).toBeDisabled()
    await page.screenshot({ path: 'test-results/care-look/running-stale.png', fullPage: true })
  })

  test('once the report is this run\'s, its steps show open', async ({ page }) => {
    await answerCare(page, careReports.running)
    await boot(page, '/memory/care', '.mc-step')
    await expect(page.locator('details.mc-disclosure').first()).toHaveAttribute('open', '')
    await expect(page.locator('.mc-step')).toHaveCount(6)
    await expect(page.locator('.mc-last-run')).toHaveCount(0)
  })

  test('Home says Care is running, not the previous run\'s state', async ({ page }) => {
    await answerCare(page, careReports.runningStale)
    await page.setViewportSize(DOCKED)
    await boot(page)
    const line = page.locator('.home-review-item--care')
    await expect(line).toContainText('Care is running')
    await expect(line).not.toContainText('needs you')
    await expect(page.locator('.needs-you-row', { hasText: 'Care' })).toHaveCount(0)
  })
})

test.describe('Memory page chrome', () => {
  test('care has its Daily care window beside the card, and no explainer bar or back link; the site link is in the sidebar', async ({ page }, testInfo) => {
    await isolate(page, `care-chrome-${testInfo.workerIndex}`)
    await page.setViewportSize(DOCKED)
    await answerCare(page, careReports.complete)
    await page.route(/\/api\/schedules$/, route => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify([{ schedule_id: careReports.complete.schedule!.id, enabled: true, next_run: new Date(Date.now() + 12 * 3_600_000).toISOString() }]),
    }))
    await boot(page, '/memory/care', '.mc-summary-title')
    await expect(page.locator('section.care-rail')).toContainText(/in 1[12]h/)
    await expect(page.getByRole('button', { name: 'How memory works' })).toHaveCount(0)
    await expect(page.locator('.mc-back')).toHaveCount(0)
    const rail = page.locator('section.care-rail')
    await expect(rail.getByRole('heading', { name: 'Daily care' })).toBeVisible()
    for (const label of ['Last run', 'Next run', 'Weekly checks']) await expect(rail.getByText(label, { exact: true })).toBeVisible()
    const card = (await page.locator('.mc-card').boundingBox())!
    const window = (await rail.boundingBox())!
    expect(window.x).toBeGreaterThan(card.x + card.width)
    for (const name of ['Run care again', 'Open Care-Report.md']) {
      expect((await rail.getByRole('button', { name }).boundingBox())!.height).toBeGreaterThanOrEqual(44)
    }
    const link = page.getByRole('link', { name: /^How memory works/ })
    await expect(link).toHaveAttribute('href', 'https://www.raffaelefarinaro.com/ciaobot/memory.html')
    await expect(link).toHaveAttribute('target', '_blank')
    await expect(link).toHaveAttribute('rel', 'noopener noreferrer')
    await page.screenshot({ path: 'test-results/care-chrome/care-desktop.png' })
    await page.goto('/memory/unsure')
    await expect(page.locator('.page-tag')).toContainText('Queue')
    await expect(page.locator('.mm-review-rail')).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'How memory works' })).toHaveCount(0)
    await page.screenshot({ path: 'test-results/care-chrome/unsure-desktop.png' })
    await page.goto('/memory/categories')
    await expect(page.getByRole('heading', { name: /categories on/ })).toBeVisible()
    await page.screenshot({ path: 'test-results/care-chrome/categories-desktop.png' })
  })

  test('on a phone the window drops below the card', async ({ page }, testInfo) => {
    await isolate(page, `care-chrome-phone-${testInfo.workerIndex}`)
    await page.setViewportSize({ width: 390, height: 844 })
    await answerCare(page, careReports.complete)
    await boot(page, '/memory/care', '.mc-summary-title')
    // The loading skeleton uses the same card and title classes. Wait for the
    // report and its rail before measuring the two elements.
    await expect(page.getByRole('heading', { name: 'Done', exact: true })).toBeVisible()
    const rail = page.locator('section.care-rail')
    await expect(rail.getByRole('heading', { name: 'Daily care' })).toBeVisible()
    const card = (await page.locator('.mc-card').boundingBox())!
    const window = (await rail.boundingBox())!
    expect(window.y).toBeGreaterThanOrEqual(card.y + card.height)
    const { overflow, culprits } = await horizontalOverflow(page)
    expect(overflow, JSON.stringify(culprits)).toBeLessThanOrEqual(0)
  })
})

test.describe('Workspace care page states, looked at', () => {
  const states = {
    'running-stale': careReports.runningStale,
    'needs-you': careReports.needsYou,
    'nothing-needs-you': careReports.complete,
    running: careReports.running,
    'did-not-finish': careReports.blocked,
  } as const
  for (const [name, report] of Object.entries(states)) {
    for (const colorScheme of ['light', 'dark'] as const) {
      for (const width of [1280, 390]) {
        test(`${name}, ${colorScheme}, ${width}px`, async ({ page }, testInfo) => {
          await isolate(page, `care-look-${testInfo.workerIndex}-${name}-${colorScheme}-${width}`)
          await page.setViewportSize({ width, height: 900 })
          await page.emulateMedia({ colorScheme })
          await answerCare(page, report)
          await boot(page, '/memory/care', '.mc-summary-title')
          const { overflow, culprits } = await horizontalOverflow(page)
          expect(overflow, JSON.stringify(culprits)).toBeLessThanOrEqual(0)
          await page.screenshot({ path: `test-results/care-look/${name}-${colorScheme}-${width}.png`, fullPage: true })
        })
      }
    }
  }
})

test.describe('Workspace care on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })

  test.beforeEach(async ({ page }, testInfo) => {
    await isolate(page, `care-phone-${testInfo.workerIndex}-${testInfo.title}`)
  })

  test('the stacked rail keeps Workspace Care on a phone after expanding At a glance', async ({ page }) => {
    await answerCare(page, careReports.blocked)
    await boot(page)
    await expect(page.locator('.needs-you-row', { hasText: 'Care did not finish' })).toHaveCount(0)
    const glance = page.getByRole('region', { name: 'At a glance' })
    const toggle = glance.getByRole('button', { name: 'At a glance', exact: true })
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await expect(page.locator('.home-review-item--care')).toBeHidden()
    await toggle.press('Enter')
    await expect(page.locator('.home-review-item--care')).toBeVisible()
  })

  test('the Care row is touch-sized without horizontal overflow', async ({ page }) => {
    await answerCare(page, careReports.needsYou)
    await boot(page)
    await page.getByRole('button', { name: 'At a glance', exact: true }).press('Enter')
    const row = page.locator('.home-review-item--care')
    await expect(row).toBeVisible()
    const open = await row.boundingBox()
    expect(open!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR)
    const { overflow } = await horizontalOverflow(page)
    expect(overflow).toBeLessThanOrEqual(0)
  })

  test('the linked discussion stays touch-sized beside a note at larger text sizes', async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'dark' })
    await answerCare(page, { ...careReports.needsYou, needs_you: [
      { ...careReports.needsYou.needs_you[3], chat_id: 'alpha-chat-2' },
    ] })
    await boot(page, '/memory/care', '.mc-need')
    await page.evaluate(() => document.documentElement.style.setProperty('--font-scale', '1.5'))
    const link = page.getByRole('link', { name: /^Open chat: Links/ })
    await expect(link).toBeVisible()
    expect((await link.boundingBox())!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR)
    expect((await horizontalOverflow(page)).overflow).toBeLessThanOrEqual(0)
    await page.screenshot({ path: 'test-results/workspace-care-linked-phone.png' })
    await link.tap()
    await expect(page).toHaveURL(/\/chat\/alpha-chat-2$/)
  })

  test('the report page does not scroll sideways and keeps its controls 44px tall', async ({ page }) => {
    await answerCare(page, careReports.blocked)
    await boot(page, '/memory/care', '.mc-step')
    const { overflow, culprits } = await horizontalOverflow(page)
    expect(overflow, JSON.stringify(culprits)).toBeLessThanOrEqual(0)
    for (const control of await page.locator('.mc button, .mc a').all()) {
      if (!(await control.isVisible())) continue
      expect((await control.boundingBox())!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR)
    }
    await page.screenshot({ path: 'test-results/workspace-care-report-phone.png', fullPage: true })
  })
})
