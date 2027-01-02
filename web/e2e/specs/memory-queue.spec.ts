import { expect, test, type Page } from '@playwright/test'
import { boot, horizontalOverflow, isolate } from '../support/app'
import { skillFixtureItems } from '../../src/stories/skillsFixture'
import { UNSURE_FIXTURE_ITEMS } from '../../src/stories/unsureFixture'

const [finding, checked] = UNSURE_FIXTURE_ITEMS
const [skill] = skillFixtureItems('alpha')
const evidence = 'Capture without a proposal'
const statement = 'Check the checksum before packaging.'
const captureId = 'a'.repeat(64)
const managed = {
  workspace: 'alpha', next_after: null, questions: [], next_questions_after: null, note_creation_on_host: true,
  captures: [{ id: captureId, kind: 'task_completion', evidence }],
  proposals: [{
    id: `${captureId}:0`, group_id: 'task-group', kind: 'task_completion', statement,
    revision: 1, evidence_ids: [captureId], status: 'pending',
  }],
}

const activity = {
  workspace: 'alpha', next_after: null, manual: 0, waiting: 1, history: 1, care_paused: false, last_check: null,
  captures: [{
    id: captureId, kind: 'task_completion', evidence, title: 'Package the release', project: null, chat_id: null,
    captured_at: '2027-01-02T10:00:00+00:00', messages: null, check: 'automatic', check_reason: null, provider: 'claude',
  }],
}

async function proposals(page: Page, truncated = false) {
  await page.route('**/api/memory/proposals?*', route => route.fulfill({ json: {
    workspace: 'alpha', found: true, folder_state: 'available', items: [skill],
    counts: { waiting: 1 }, skipped: 0, truncated,
  } }))
}

for (const width of [1440, 390]) {
  test.describe(`Memory Queue at ${width}px`, () => {
    test.use({ viewport: { width, height: 844 }, isMobile: width === 390, hasTouch: width === 390 })
    test.beforeEach(async ({ page }, info) => {
      await isolate(page, `queue-${width}-${info.testId}`)
    })

    test('all sources share one open detail; history follows the last waiting row', async ({ page }, info) => {
      await proposals(page)
      await page.route('**/api/memory/unsure?*', route => route.fulfill({ json: {
        workspace: 'alpha', path: 'memory-vault/alpha/Workspace/Unsure.md', found: true,
        items: [finding, { ...checked, checked: true }], counts: { waiting: 1, ticked: 1 },
      } }))
      await page.route('**/api/memory/managed-queue?*', route => route.fulfill({ json: managed }))
      await boot(page, '/memory/queue', '[data-queue-count]')
      await expect(page.locator('[data-queue-count]')).toHaveText('3')
      const rows = page.locator('.mq-list article button.rq-row[aria-expanded]')
      await expect(rows).toHaveCount(3)
      await expect(rows.filter({ hasText: finding.title })).toHaveAttribute('aria-expanded', 'true')
      await expect(page.getByText(evidence)).toHaveCount(0)
      await expect(page.locator('.mm-queue-switch, .rq-list-pane, [data-review-card]')).toHaveCount(0)
      const budget = page.getByRole('complementary', { name: 'Always loaded' })
      const list = (await page.locator('.mq-list').boundingBox())!
      const rail = (await budget.boundingBox())!
      const toggle = budget.getByRole('button', { name: 'Always loaded' })
      if (width === 390) {
        expect(rail.y).toBeGreaterThanOrEqual(list.y + list.height)
        await expect(toggle).toHaveAttribute('aria-expanded', 'false')
      } else {
        expect(rail.x).toBeGreaterThan(list.x + list.width)
        await expect(toggle).toHaveCount(0)
      }
      await page.screenshot({ path: info.outputPath('mixed-queue.png'), animations: 'disabled' })
      for (const title of [skill.title, statement, finding.title]) {
        const row = rows.filter({ hasText: title })
        if (width === 390) await row.tap()
        else await row.press('Enter')
        await expect(row).toHaveAttribute('aria-expanded', 'true')
        await expect(page.locator('article button.rq-row[aria-expanded="true"]')).toHaveCount(1)
        await expect(page.locator('article .mq-detail:visible')).toHaveCount(1)
        await expect(page.locator('article').filter({
          has: page.locator('button.rq-row').filter({ hasText: title }),
        }).locator('.mq-detail')).toBeVisible()
        expect((await horizontalOverflow(page)).overflow).toBeLessThanOrEqual(0)
      }
      const history = page.getByRole('button', { name: /Previously checked/ })
      expect((await history.boundingBox())!.y).toBeGreaterThan((await rows.last().boundingBox())!.y)
    })

    for (const section of ['queue', 'activity']) {
      test(`${section} retains its loading layout through delayed code and data`, async ({ page }) => {
        let releaseCode!: () => void
        let releaseData!: () => void
        const code = new Promise<void>(resolve => { releaseCode = resolve })
        const data = new Promise<void>(resolve => { releaseData = resolve })
        await page.route(/\/MemoryMapView-[^/]+\.js$/, async route => {
          await code
          await route.continue()
        })
        await page.route('**/api/memory/managed-queue?*', async route => {
          await data
          const view = new URL(route.request().url()).searchParams.has('activity') ? activity : managed
          await route.fulfill({ json: view })
        })
        try {
          const lazy = section === 'queue' ? '.queue .queue-copy' : '.page-grid--single .card .sk-btn'
          await boot(page, `/memory/${section}`, `.route-skeleton[data-page="memory"] ${lazy}`)
          await expect(page.locator('.route-skeleton .graph')).toHaveCount(0)
          await expect(page.locator('.route-skeleton .page-rail')).toHaveCount(section === 'queue' ? 1 : 0)
          expect((await horizontalOverflow(page)).overflow).toBeLessThanOrEqual(0)
          releaseCode()
          await expect(page.locator('.route-skeleton')).toHaveCount(0)
          const pending = section === 'queue' ? '.managed-unified .rq-skeleton-row' : '.captured-skeleton .sk-line'
          await expect(page.locator(pending).first()).toBeInViewport()
          await expect(page.getByText('Nothing else is waiting.')).toHaveCount(0)
          expect((await horizontalOverflow(page)).overflow).toBeLessThanOrEqual(0)
          releaseData()
          await expect(page.locator(pending)).toHaveCount(0)
          if (section === 'queue') {
            await expect(page.locator('[data-queue-count]')).toHaveText('1')
            await expect(page.locator('button.rq-row')).toContainText(statement)
            await expect(page.locator('.mq-detail .managed-queue-text')).toHaveText(statement)
            await expect(page.locator('.captured-row')).toHaveCount(0)
          } else {
            await expect(page.locator('.captured-row summary').first()).toContainText('Package the release')
          }
        } finally {
          releaseCode()
          releaseData()
        }
      })
    }
  })
}

test('a proposal-only queue opens the first proposal and labels a capped result as partial', async ({ page }, info) => {
  await isolate(page, `queue-partial-${info.testId}`)
  await proposals(page, true)
  await boot(page, '/memory/queue', '[data-skills-row]')
  await expect(page.locator('[data-skills-row]')).toHaveAttribute('aria-expanded', 'true')
  await expect(page.locator('[data-queue-count]')).toHaveText('1+')
  await expect(page.locator('.msk-skipped')).toBeVisible()
  await expect(page.getByText('Nothing else is waiting.')).toHaveCount(0)
})

test('a proposal behind several receipt-only pages is listed without asking for more', async ({ page }, info) => {
  await isolate(page, `queue-receipts-${info.testId}`)
  await page.route('**/api/memory/managed-queue?*', route => {
    const query = new URL(route.request().url()).searchParams
    if (query.has('summary')) return route.fallback()
    const index = Number(query.get('after') ?? 0)
    return route.fulfill({ json: index === 3 ? managed : {
      ...managed, proposals: [{ ...managed.proposals[0], status: 'reviewed', statement: 'Already reviewed' }],
      next_after: String(index + 1),
    } })
  })
  await boot(page, '/memory/queue', '.managed-unified button.rq-row')
  await expect(page.locator('[data-queue-count]')).toHaveText('1')
  await expect(page.locator('.mq-list button.rq-row')).toContainText(statement)
  await expect(page.getByText('Already reviewed')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Load more', exact: true })).toHaveCount(0)
})

test('a failed source can retry without hiding other rows or claiming the queue is empty', async ({ page }, info) => {
  await isolate(page, `queue-retry-${info.testId}`)
  await proposals(page)
  let failed = true
  await page.route('**/api/memory/unsure?*', route => failed
    ? route.fulfill({ status: 503, json: { error: 'Unsure unavailable' } })
    : route.fulfill({ json: {
      workspace: 'alpha', path: 'memory-vault/alpha/Workspace/Unsure.md', found: true,
      items: [finding], counts: { waiting: 1, ticked: 0 },
    } }))
  await boot(page, '/memory/queue', '[data-skills-row]')
  await expect(page.locator('[data-queue-count]')).toHaveText('1+')
  await expect(page.getByText('Nothing else is waiting.')).toHaveCount(0)
  const retry = page.getByRole('alert').getByRole('button', { name: /Try again|Retry/ })
  await expect(retry).toBeVisible()
  failed = false
  await retry.click()
  await expect(page.locator('[data-queue-count]')).toHaveText('2')
  await expect(page.locator('[data-unsure-row]')).toContainText(finding.title)
  await expect(page.locator('[data-skills-row]')).toContainText(skill.title)
  await expect(retry).toHaveCount(0)
})
