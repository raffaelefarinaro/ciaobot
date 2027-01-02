import { expect, test, type Page } from '@playwright/test'
import { boot, horizontalOverflow, isolate, TOUCH_FLOOR } from '../support/app'
import { CARE_PROPOSAL_PATH, careReports } from '../../src/lib/careReportFixture'
import type { CareReport } from '../../src/lib/careReport'

/**
 * Care links to the exact Queue proposal. The synthetic engine serves the
 * confined list and decision API, including receipt-based undo.
 */
const VIEWER_PATH = `alpha/Workspace/Proposals/guide-trim-duplicates.md`

const PROPOSAL = [
  '---',
  'type: guide-edit',
  'target: AGENTS.md',
  'title: Trim the guide',
  'summary: Removes an outdated status section and a repeated folder path from the guide.',
  'rationale: |',
  '  The status section names a synthetic tool nobody uses now.',
  '  The chat-logs folder is written twice, once with an old name.',
  'evidence:',
  '  - Workspace/Care-Report.md',
  '  - https://example.com/synthetic/issue/1',
  'proposed_change: Delete the "Tool status" section and the second chat-logs line.',
  'created: 2026-11-26',
  'status: draft',
  '---',
  '',
  'Both lines are loaded into every chat.',
  '',
].join('\n')

function withViewerPaths(report: CareReport): CareReport {
  return {
    ...report,
    workspace: 'alpha',
    report_path: 'alpha/Workspace/Care-Report.md',
    unsure_path: 'alpha/Workspace/Unsure.md',
    needs_you: report.needs_you.map(item => ({ ...item, open_path: item.open_path ? `alpha/${item.path}` : '' })),
  }
}

async function answer(page: Page, status = 'draft', capped = false) {
  let current = status
  const saves: { path: string; content: string }[] = []
  const proposalItem = () => ({
    path: CARE_PROPOSAL_PATH, open_path: VIEWER_PATH, revision: 'a'.repeat(64), identity: '1:2',
    withheld: false, type: 'guide-edit', target: 'AGENTS.md', title: 'Trim the guide',
    summary: 'Removes an outdated status section and a repeated folder path from the guide.',
    rationale: 'The status section names a synthetic tool nobody uses now.',
    proposed_change: 'Delete the "Tool status" section and the second chat-logs line.',
    evidence: ['Workspace/Care-Report.md'], created: '2026-11-26', status: current,
    body: 'Both lines are loaded into every chat.', problems: [],
  })
  await page.route(/\/api\/memory\/proposals\?/, route => {
    const exact = new URL(route.request().url()).searchParams.has('path')
    return route.fulfill({ json: exact
      ? { workspace: 'alpha', item: proposalItem() }
      : { workspace: 'alpha', found: true, folder_state: 'available', items: !capped && ['draft', 'ready'].includes(current) ? [proposalItem()] : [], counts: { waiting: !capped && current === 'draft' ? 1 : 0 }, skipped: 0, truncated: capped } })
  })
  await page.route('**/api/memory/proposal-decision', route => {
    const input = route.request().postDataJSON() as { op: string; path: string; revision: string; identity: string; receipt?: string }
    expect(input.path).toBe(CARE_PROPOSAL_PATH)
    if (input.op === 'reject') {
      expect(input.revision).toBe('a'.repeat(64))
      expect(input.identity).toBe('1:2')
      current = 'rejected'
    } else {
      expect(input.receipt).toBe('receipt')
      current = 'draft'
    }
    saves.push({ path: input.path, content: current })
    return route.fulfill({ json: { previous_status: 'draft', revision: 'b'.repeat(64), identity: '1:3', receipt: 'receipt' } })
  })
  await page.route(/\/api\/care-report\?/, route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify(withViewerPaths({
      ...careReports.needsYou,
      needs_you: careReports.needsYou.needs_you.map(item => (item.path === CARE_PROPOSAL_PATH ? { ...item, proposal_status: current } : item)),
    })),
  }))
  await page.route(/\/api\/workspace-file(\?|$)/, async route => {
    const request = route.request()
    if (request.method() === 'POST') {
      const body = request.postDataJSON() as { path: string; content: string }
      saves.push(body)
      current = /^status: (\w+)$/m.exec(body.content)?.[1] ?? current
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true,"snapshot":null}' })
      return
    }
    const url = new URL(request.url())
    const path = url.searchParams.get('path')
    // Queue's Always loaded window reads the workspace guide beside the list.
    if (/^[^/]+\/(AGENTS|CLAUDE)\.md$/.test(path ?? '')) {
      await route.fulfill({ status: 404, body: '' })
      return
    }
    expect(path).toBe(VIEWER_PATH)
    await route.fulfill({ status: 200, contentType: 'text/markdown', body: PROPOSAL.replace('status: draft', `status: ${current}`) })
  })
  return saves
}

test.describe('Proposal review', () => {
  test.beforeEach(async ({ page }, testInfo) => {
    await isolate(page, `proposal-${testInfo.workerIndex}-${testInfo.title}`)
    await page.setViewportSize({ width: 1280, height: 900 })
  })

  test('long proposals expand below their row and scroll with the queue, including at 150% zoom', async ({ page }) => {
    await answer(page)
    await page.route(/\/api\/memory\/proposals\?/, route => {
      const items = Array.from({ length: 30 }, (_, n) => ({
        path: `Workspace/Proposals/item-${n}.md`, open_path: `alpha/Workspace/Proposals/item-${n}.md`,
        revision: 'a'.repeat(64), identity: '1:2', withheld: false, type: 'guide-edit',
        target: 'AGENTS.md', title: `Synthetic proposal ${n}`, summary: 'Synthetic summary',
        rationale: 'Long synthetic detail. '.repeat(300), proposed_change: 'Change', evidence: [],
        created: '2026-11-26', status: 'draft', body: '', problems: [],
      }))
      return route.fulfill({ json: { workspace: 'alpha', found: true, folder_state: 'available', items, counts: { waiting: items.length }, skipped: 0, truncated: false } })
    })
    await boot(page, '/memory/queue?section=skills', '[data-skills-row]')
    const wrap = page.locator('.mm-review-wrap')
    const first = page.locator('[data-skills-row]').first()
    const detail = page.locator('article .mq-detail')
    await expect(first).toHaveAttribute('aria-expanded', 'true')
    await expect(detail).toBeVisible()
    const row = (await first.boundingBox())!
    expect((await detail.boundingBox())!.y).toBeGreaterThanOrEqual(row.y + row.height - 1)
    await detail.hover()
    const before = await wrap.evaluate(el => el.scrollTop)
    await page.mouse.wheel(0, 350)
    await expect.poll(() => wrap.evaluate(el => el.scrollTop)).toBeGreaterThan(before)
    await expect(page.getByRole('button', { name: 'Approve in a chat: Synthetic proposal 0' })).toBeAttached()
    await page.evaluate(() => { document.body.style.zoom = '1.5' })
    const last = page.locator('[data-skills-row]').last()
    await last.click()
    await expect(last).toHaveAttribute('aria-expanded', 'true')
    await expect(first).toHaveAttribute('aria-expanded', 'false')
    await expect(detail).toHaveCount(1)
    expect((await horizontalOverflow(page)).overflow).toBeLessThanOrEqual(0)
  })

  test('Review proposal selects the exact Queue item and guarded Reject can be undone', async ({ page }) => {
    const saves = await answer(page, 'draft', true)
    await boot(page, '/memory/care', '.mc-need')
    await page.getByRole('button', { name: /^Review proposal: / }).click()
    await expect(page).toHaveURL(/\/memory\/queue\?/)
    await expect(page.getByRole('heading', { name: 'Trim the guide' })).toBeVisible()
    await expect(page.getByRole('heading', { name: 'What it changes' })).toBeVisible()
    await page.screenshot({ path: 'test-results/care-look/proposal-review-1280.png', fullPage: true })

    const reject = page.getByRole('button', { name: 'Reject: Trim the guide' })
    await reject.focus()
    await page.keyboard.press('Enter')
    await expect(page.getByText('Rejected “Trim the guide”.', { exact: true })).toBeVisible()
    expect(saves).toHaveLength(1)
    expect(saves[0]).toEqual({ path: CARE_PROPOSAL_PATH, content: 'rejected' })
    await page.getByRole('button', { name: 'Undo' }).click()
    await expect.poll(() => saves[1]?.content).toBe('draft')
    await page.goto(`/memory/care?proposal=${CARE_PROPOSAL_PATH}&workspace=alpha&source=bookmark#top`)
    await expect(page).toHaveURL(/\/memory\/queue\?.*source=bookmark.*#top$/)
    await expect(page.getByRole('heading', { name: 'Trim the guide' })).toBeVisible()
  })

  test('Approve starts a new chat in General and writes nothing itself', async ({ page }) => {
    const saves = await answer(page, 'draft', true)
    // The fixture's General project, marked as the workspace's own.
    await page.route(/\/api\/projects$/, async route => {
      const response = await route.fetch()
      const projects = (await response.json()) as { name: string; workspace: string }[]
      await route.fulfill({ response, json: projects.map(p => (p.name === 'General' ? { ...p, is_auto: true } : p)) })
    })
    // The chat create is where the flow leaves this page; the draft it carries
    // is pinned by the component test. Refusing it here keeps the fixture still.
    const creates: unknown[] = []
    await page.route(/\/api\/projects\/alpha-general\/chats$/, async route => {
      creates.push(route.request().postDataJSON())
      await route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"fixture"}' })
    })
    await boot(page, '/memory/care', '.mc-need')
    await page.getByRole('button', { name: /^Review proposal: / }).click()
    await page.getByRole('button', { name: 'Approve in a chat: Trim the guide' }).click()
    await expect.poll(() => creates).toEqual([{ title: 'Approve: Trim the guide' }])
    expect(saves).toEqual([])
  })

  test('an applied proposal is no longer an item, and its review says so', async ({ page }) => {
    await answer(page, 'applied')
    await boot(page, '/memory/care', '.mc-need')
    // The applied proposal and the confirmed-empty Unsure list both drop out.
    await expect(page.locator('.mc-need')).toHaveCount(2)
    await page.goto(`/memory/queue?section=skills&proposal=${CARE_PROPOSAL_PATH}`)
    await expect(page.getByText('This proposal was applied. It is read-only.')).toBeVisible()
    await expect(page.getByRole('button', { name: /Approve in a chat/ })).toHaveCount(0)
  })
})

test.describe('Proposal review on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })

  for (const colorScheme of ['light', 'dark'] as const) {
    test(`reads without sideways scroll and keeps 44px controls (${colorScheme})`, async ({ page }, testInfo) => {
      await isolate(page, `proposal-phone-${testInfo.workerIndex}-${colorScheme}`)
      await page.emulateMedia({ colorScheme })
      await answer(page)
      await boot(page, '/memory/care', '.mc-need')
      await page.getByRole('button', { name: /^Review proposal: / }).click()
      await expect(page.getByText('Both lines are loaded into every chat.')).toBeVisible()
      await expect(page.getByRole('button', { name: 'Open the file' })).toBeVisible()
      const { overflow, culprits } = await horizontalOverflow(page)
      expect(overflow, JSON.stringify(culprits)).toBeLessThanOrEqual(0)
      for (const name of ['Approve in a chat: Trim the guide', 'Reject: Trim the guide']) {
        expect((await page.getByRole('button', { name }).boundingBox())!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR)
      }
      await page.screenshot({ path: `test-results/care-look/proposal-review-${colorScheme}-390.png`, fullPage: true })
    })
  }
})
