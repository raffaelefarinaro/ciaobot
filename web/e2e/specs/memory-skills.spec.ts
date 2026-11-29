import { expect, test, type Page, type Route } from '@playwright/test'
import { activeWorkspaceButton, boot, horizontalOverflow, isolate } from '../support/app'
import { skillFixtureItems } from '../../src/stories/skillsFixture'
import { UNSURE_FIXTURE_ITEMS } from '../../src/stories/unsureFixture'
import type { SkillProposalItem } from '../../src/lib/skillProposals'

/**
 * Memory → Skills: the open skill-edit proposals as a review queue. The list
 * route and the proposal files (`/api/workspace-file`, the file viewer's own
 * read and save) are answered here, statefully, from the stories' three
 * synthetic proposals, so the two panes, the keys, Reject writing only the
 * status line, Undo, the sidebar count and the phone card are checked in a
 * real layout.
 */
type State = { items: SkillProposalItem[]; statuses: Record<string, string>; saves: Array<{ path: string; content: string; expected_content?: string }> }

const ITEMS = skillFixtureItems('alpha')
const [FIRST, SECOND] = ITEMS

function fileText(item: SkillProposalItem, status: string): string {
  return ['---', 'type: skill-edit', `target: ${item.target}`, `title: "${item.title}"`, 'summary: s', 'rationale: r',
    'evidence:', '  - chat-a290cb48', 'proposed_change: c', `created: ${item.created}`, `status: ${status}`, '---', '', 'Body.', ''].join('\n')
}

async function answer(page: Page, items: SkillProposalItem[] = ITEMS): Promise<State> {
  const state: State = { items, statuses: Object.fromEntries(items.map(i => [i.open_path, i.status])), saves: [] }
  const open = () => state.items.filter(i => state.statuses[i.open_path] === 'draft' || state.statuses[i.open_path] === 'ready')
  await page.route(/\/api\/memory\/proposals(\?.*)?$/, async (route: Route) => {
    const listed = open()
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ workspace: 'alpha', found: true, items: listed, counts: { waiting: listed.length }, skipped: 0, truncated: false }) })
  })
  await page.route('**/api/memory/proposal-decision', async (route: Route) => {
    const body = route.request().postDataJSON() as { workspace: string; path: string; revision: string; op: string; previous_status?: string; identity?: string }
    const item = state.items.find(i => i.path === body.path)
    if (!item || body.workspace !== 'alpha' || (body.op === 'undo' && (body.revision !== 'b'.repeat(64) || body.identity !== '1:2'))) {
      await route.fulfill({ status: 409, contentType: 'application/json', body: '{"error":"proposal changed"}' })
      return
    }
    const path = item.open_path
    const previous_status = state.statuses[path]
    const expected_content = fileText(item, previous_status)
    state.statuses[path] = body.op === 'reject' ? 'rejected' : body.previous_status!
    state.saves.push({ path, expected_content, content: fileText(item, state.statuses[path]) })
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ previous_status, revision: 'b'.repeat(64), identity: '1:2', receipt: 'receipt' }) })
  })
  await page.route(/\/api\/workspace-file(\?.*)?$/, async (route: Route) => {
    const request = route.request()
    if (request.method() === 'POST') {
      const body = request.postDataJSON() as { path: string; content: string; expected_content?: string }
      const item = state.items.find(i => i.open_path === body.path)!
      // The engine's conditional save: only over the text the page read.
      if (body.expected_content !== fileText(item, state.statuses[body.path])) {
        await route.fulfill({ status: 409, contentType: 'application/json', body: '{"code":"file_changed"}' })
        return
      }
      state.saves.push(body)
      state.statuses[body.path] = /^status: (\w+)$/m.exec(body.content)![1]
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' })
      return
    }
    const path = new URL(request.url()).searchParams.get('path') ?? ''
    const item = state.items.find(i => i.open_path === path)
    if (!item) { await route.fulfill({ status: 404, body: 'not found' }); return }
    await route.fulfill({ status: 200, contentType: 'text/plain', body: fileText(item, state.statuses[path]) })
  })
  return state
}

const detailTitle = (page: Page) => page.locator('#msk-detail-title')

test.describe('Memory › Skills', () => {
  test.beforeEach(async ({ page }, testInfo) => {
    await isolate(page, `memory-skills-${testInfo.workerIndex}`)
  })

  test('a workspace-bound proposal opens only after switching to its named workspace',
    ({ page }) => checkBoundProposalSwitch(page, false))
  test('a workspace-bound proposal stays bound when projects startup fails before the registry',
    ({ page }) => checkBoundProposalSwitch(page, true))

  async function checkBoundProposalSwitch(page: Page, siblingFails: boolean) {
    const reads: string[] = []
    const writes: string[] = []
    // Let the bound pane mount before startup resolves the active workspace.
    let releaseWorkspaces!: () => void
    const heldWorkspaces = new Promise<void>(resolve => { releaseWorkspaces = resolve })
    await page.route('**/api/workspaces', async route => {
      await heldWorkspaces
      await route.continue()
    })
    if (siblingFails) {
      await page.route('**/api/projects', route => route.fulfill({ status: 503, json: { error: 'Synthetic startup error' } }))
    }
    await page.route('**/api/memory/proposals?*', async route => {
      const search = new URL(route.request().url()).searchParams
      const workspace = search.get('workspace')!
      reads.push(`${workspace}:${search.get('path') ?? 'list'}`)
      const item = { ...FIRST, title: `Proposal in ${workspace}`, open_path: `${workspace}/${FIRST.path}` }
      await route.fulfill({ json: search.has('path') ? { workspace, item } : {
        workspace, found: true, folder_state: 'available',
        items: workspace === 'beta' ? [] : [item],
        counts: { waiting: workspace === 'beta' ? 0 : 1 }, skipped: 0, truncated: workspace === 'beta',
      } })
    })
    page.on('request', request => {
      if (request.method() === 'POST' &&
          /\/api\/(?:memory\/proposal-decision|workspace-file|projects\/[^/]+\/chats)$/.test(new URL(request.url()).pathname)) {
        writes.push(request.url())
      }
    })
    const link = `/memory/queue?section=skills&workspace=beta&proposal=${encodeURIComponent(FIRST.path)}&source=care#top`
    try {
      await boot(page, link, '[data-skills-scope], [data-skills-missing]')
      if (siblingFails) {
        // Wait for fetchAll's finally while the authoritative registry is still held.
        await page.waitForFunction(() => {
          const root = document.querySelector('#app') as (Element & {
            __vue_app__?: { config: { globalProperties: { $pinia?: { state: { value: { projects?: { bootstrapped?: boolean } } } } } } }
          }) | null
          return root?.__vue_app__?.config.globalProperties.$pinia?.state.value.projects?.bootstrapped === true
        })
      }
      expect(reads).toEqual([])
    } finally {
      releaseWorkspaces()
    }
    const scope = activeWorkspaceButton(page)
    await expect(scope).toContainText('Alpha')
    const bound = new URL(link, page.url()).href
    await expect(page.getByText('Proposal in alpha')).toHaveCount(0)
    await expect(page).toHaveURL(bound)
    await page.keyboard.press('a')
    await page.keyboard.press('d')
    expect(reads).toEqual([])
    expect(writes).toEqual([])

    await scope.click()
    await page.getByRole('menu', { name: 'Choose workspace' }).getByRole('menuitem', { name: /Beta/ }).click()
    await expect(scope).toContainText('Beta')
    await expect(detailTitle(page)).toHaveText('Proposal in beta')
    await expect(page).toHaveURL(bound)
    expect(reads).toContain(`beta:${FIRST.path}`)
    expect(reads.every(read => read.startsWith('beta:'))).toBe(true)
    expect(writes).toEqual([])

    const matchedReads = reads.length
    await scope.click()
    await page.getByRole('menu', { name: 'Choose workspace' }).getByRole('menuitem', { name: /Alpha/ }).click()
    await expect(scope).toContainText('Alpha')
    await expect(detailTitle(page)).toHaveText('Proposal in alpha')
    await expect(page).toHaveURL(new URL('/memory/queue?section=skills&source=care#top', page.url()).href)
    expect(reads.slice(matchedReads)).toContain('alpha:list')
    expect(reads).not.toContain(`alpha:${FIRST.path}`)
    expect(writes).toEqual([])
  }

  test('the startup default cannot authorize a personal-bound proposal before the registry',
    ({ page }) => checkProvisionalPersonalLink(page, '/memory/queue'))
  test('a trailing slash cannot bypass the sidebar guard for a bound proposal',
    ({ page }) => checkProvisionalPersonalLink(page, '/memory/queue/'))

  async function checkProvisionalPersonalLink(page: Page, path: string) {
    const reads: string[] = []
    const writes: string[] = []
    let releaseWorkspaces!: () => void
    const heldWorkspaces = new Promise<void>(resolve => { releaseWorkspaces = resolve })
    await page.route('**/api/workspaces', async route => {
      await heldWorkspaces
      await route.continue()
    })
    await page.route('**/api/memory/proposals?*', async route => {
      const search = new URL(route.request().url()).searchParams
      const workspace = search.get('workspace')
      reads.push(`${workspace}:${search.get('path') ?? 'list'}`)
      const item = { ...FIRST, title: 'Provisional personal proposal' }
      await route.fulfill({ json: search.has('path') ? { workspace, item } : {
        workspace, found: true, items: [], counts: { waiting: 0 }, skipped: 0, truncated: true,
      } })
    })
    page.on('request', request => {
      if (request.method() === 'POST' &&
          /\/api\/(?:memory\/proposal-decision|workspace-file|projects\/[^/]+\/chats)$/.test(new URL(request.url()).pathname)) {
        writes.push(request.url())
      }
    })
    const link = `${path}?workspace=personal&proposal=${encodeURIComponent(FIRST.path)}#top`
    try {
      await boot(page, link, '[data-skills-scope], #msk-detail-title')
      await page.keyboard.press('a')
      await page.keyboard.press('d')
      expect(reads).toEqual([])
      await expect(detailTitle(page)).toHaveCount(0)
      await expect(page.getByRole('button', { name: /Approve in a chat:|Reject:/ })).toHaveCount(0)
      expect(writes).toEqual([])
    } finally {
      releaseWorkspaces()
    }
    await expect(activeWorkspaceButton(page)).toContainText('Alpha')
    await expect(page.locator('[data-skills-missing]')).toBeVisible()
    await expect(page).toHaveURL(new URL(link, page.url()).href)
    expect(reads).toEqual([])
    expect(writes).toEqual([])
  }

  test('an unrelated switch clears the original binding after a held registry refresh',
    ({ page }) => checkSwitchDuringRegistryRefresh(page, false))
  test('a held workspace switch cannot clear a replacement proposal link',
    ({ page }) => checkSwitchDuringRegistryRefresh(page, true))

  async function checkSwitchDuringRegistryRefresh(page: Page, replaceLink: boolean) {
    const reads: string[] = []
    await page.route('**/api/memory/proposals?*', async route => {
      const query = new URL(route.request().url()).searchParams
      const workspace = query.get('workspace')
      reads.push(`${workspace}:${query.get('path') ?? 'list'}`)
      const item = { ...FIRST, title: `Proposal in ${workspace}` }
      await route.fulfill({ json: query.has('path') ? { workspace, item } : {
        workspace, found: true, items: [item], counts: { waiting: 1 }, skipped: 0, truncated: false,
      } })
    })
    const original = `/memory/queue?section=skills&workspace=beta&proposal=${encodeURIComponent(FIRST.path)}&source=care#top`
    await boot(page, original, '[data-skills-missing]')
    await expect(activeWorkspaceButton(page)).toContainText('Alpha')
    await expect.poll(async () => (await (await page.request.get('/__fixture__/ws-count')).json()).open).toBeGreaterThan(0)

    let releaseRegistry!: () => void
    const heldRegistry = new Promise<void>(resolve => { releaseRegistry = resolve })
    await page.route('**/api/workspaces', async route => {
      await heldRegistry
      await route.continue()
    })
    const refresh = page.waitForRequest(request => new URL(request.url()).pathname === '/api/workspaces')
    const replacement = `/memory/queue?section=skills&workspace=alpha&proposal=${encodeURIComponent(SECOND.path)}&source=changes#new`
    try {
      const result = await page.request.post('/__fixture__/inbox', { data: { events: [{ type: 'workspaces_changed' }] } })
      expect(result.ok()).toBe(true)
      await refresh
      await expect(page.locator('[data-skills-scope]')).toBeVisible()
      await activeWorkspaceButton(page).click()
      await page.getByRole('menu', { name: 'Choose workspace' }).getByRole('menuitem', { name: /Gamma/ }).click()
      await expect(activeWorkspaceButton(page)).toContainText('Gamma')
      await expect(page).toHaveURL(new URL(original, page.url()).href)

      if (replaceLink) {
        // Replace the deep link without remounting the Queue or releasing the pending read.
        await page.evaluate(location => {
          const root = document.querySelector('#app') as Element & {
            __vue_app__: { config: { globalProperties: { $router: { replace: (path: string) => Promise<unknown> } } } }
          }
          return root.__vue_app__.config.globalProperties.$router.replace(location)
        }, replacement)
      }
      await expect(page.locator('[data-skills-scope]')).toBeVisible()
      await expect(detailTitle(page)).toHaveCount(0)
      expect(reads).toEqual([])
    } finally {
      releaseRegistry()
    }
    if (replaceLink) {
      await expect(page.locator('[data-skills-missing]')).toBeVisible()
      const expected = new URL(replacement, page.url())
      await expect(page).toHaveURL(url => url.pathname === expected.pathname && url.hash === expected.hash
        && url.searchParams.toString() === expected.searchParams.toString())
      expect(reads).toEqual([])
    } else {
      await expect(page).toHaveURL(new URL('/memory/queue?section=skills&source=care#top', page.url()).href)
      await expect(detailTitle(page)).toHaveText('Proposal in gamma')
      expect(reads).toContain('gamma:list')
      expect(reads.every(read => read === 'gamma:list')).toBe(true)
    }
  }

  test('legacy selection survives reload and selector navigation without firing review shortcuts', async ({ page }) => {
    const state = await answer(page)
    let unsureWrites = 0
    await page.route(/\/api\/memory\/unsure(\?.*)?$/, async route => {
      if (route.request().method() !== 'GET') unsureWrites++
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
        workspace: 'alpha', found: true, path: 'memory-vault/alpha/Workspace/Unsure.md',
        items: UNSURE_FIXTURE_ITEMS, counts: { waiting: 12, ticked: 1 },
      }) })
    })
    await boot(page, '/memory/skills?x=1#top', '[data-skills-row]')
    await expect(page).toHaveURL(/\/memory\/queue\?.*section=skills.*#top/)
    const selector = page.getByRole('button', { name: 'Unsure', exact: true })
    await selector.focus()
    await page.keyboard.press('d')
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
    await expect(page.locator('[data-skills-row]')).toHaveCount(3)
    expect(state.saves).toHaveLength(0)
    expect(unsureWrites).toBe(0)
    await selector.click()
    await expect(page).toHaveURL(/section=unsure/)
    await page.reload()
    await expect(page.getByRole('button', { name: 'Unsure', exact: true })).toHaveAttribute('aria-pressed', 'true')
    await page.goBack()
    await expect(page.getByRole('button', { name: 'Proposals', exact: true })).toHaveAttribute('aria-pressed', 'true')
    expect(state.saves).toHaveLength(0)
    expect(unsureWrites).toBe(0)
    await page.locator('[data-skills-row]').first().focus()
    await page.keyboard.press('d')
    await expect.poll(() => state.saves.length).toBe(1)
    expect(unsureWrites).toBe(0)
  })

  test('shows the suggestions beside the open one, its change as a diff', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 960 })
    await answer(page)
    await boot(page, '/memory/skills', '[data-skills-row]')

    await expect(page.locator('.page-tag')).toContainText('Queue')
    await expect(page.locator('[data-skills-row]')).toHaveCount(3)
    await expect(page.locator('[data-skills-count]')).toHaveText('1 of 3')
    await expect(detailTitle(page)).toHaveText(FIRST.title)
    await expect(page.locator('.pd-change-count')).toHaveText('+2 −1')
    await expect(page.locator('.pd-diff-row--add')).toHaveCount(2)
    await expect(page.getByRole('link', { name: 'Open the chat chat-a290cb48' })).toHaveAttribute('href', '/chat/chat-a290cb48')
    const list = await page.locator('.rq-list-pane').boundingBox()
    const detail = await page.locator('.rq-detail').boundingBox()
    expect(detail!.x).toBeGreaterThan(list!.x + list!.width - 2)
    await expect(page.locator('a[href="/memory/queue"] .memory-nav-count')).toHaveText('3')
    await page.screenshot({ path: 'test-results/memory-skills-desktop.png', fullPage: true })
  })

  test('D rejects (only the status line), moves on, and Undo puts it back', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 })
    const state = await answer(page)
    await boot(page, '/memory/skills', '[data-skills-row]')

    await page.keyboard.press('d')
    await expect(detailTitle(page)).toHaveText(SECOND.title)
    expect(state.saves).toHaveLength(1)
    expect(state.saves[0].path).toBe(FIRST.open_path)
    expect(state.saves[0].content).toBe(fileText(FIRST, 'rejected'))
    await expect(page.locator('a[href="/memory/queue"] .memory-nav-count')).toHaveText('2')
    await expect(page.locator('[data-skills-notice]')).toContainText(`Rejected “${FIRST.title}”.`)

    await page.getByRole('button', { name: 'Undo' }).click()
    await expect(detailTitle(page)).toHaveText(FIRST.title)
    expect(state.saves[1].content).toBe(fileText(FIRST, 'ready'))
    await expect(page.locator('a[href="/memory/queue"] .memory-nav-count')).toHaveText('3')

    await page.locator('[data-skills-row][aria-selected="true"]').focus()
    await page.keyboard.press('ArrowDown')
    await expect(detailTitle(page)).toHaveText(SECOND.title)
    await expect(page.locator('[data-skills-row][aria-selected="true"]')).toBeFocused()
  })

  test('Approve opens a new chat in the General project and writes no file', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 })
    const state = await answer(page)
    const projects = await (await page.request.get('/api/projects')).json()
    const marked = projects.map((p: { name: string }) => (p.name === 'General' ? { ...p, is_auto: true } : p))
    expect((await page.request.post('/__fixture__/projects', { data: { projects: marked } })).ok()).toBe(true)
    await boot(page, '/memory/skills', '[data-skills-row]')

    const created = page.waitForRequest(request => request.method() === 'POST' && request.url().endsWith('/api/projects/alpha-general/chats'))
    await page.getByRole('button', { name: `Approve in a chat: ${FIRST.title}` }).click()
    const body = (await created).postDataJSON() as { title: string }
    expect(body.title).toBe(`Approve: ${FIRST.title}`)
    expect(state.saves).toHaveLength(0)
  })
})

test.describe('Memory › Skills on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })

  test.beforeEach(async ({ page }, testInfo) => {
    await isolate(page, `memory-skills-phone-${testInfo.workerIndex}`)
  })

  test('one card at a time, no sideways scroll, every control 44px, swipe left rejects', async ({ page }) => {
    const state = await answer(page)
    await boot(page, '/memory/skills', '[data-review-card]')

    await expect(page.locator('[data-skills-count]')).toHaveText('1 of 3')
    const { overflow, culprits } = await horizontalOverflow(page)
    expect(overflow, `scrolls ${overflow}px sideways; widest: ${JSON.stringify(culprits)}`).toBeLessThanOrEqual(0)
    for (const name of [`Approve in a chat: ${FIRST.title}`, `Reject: ${FIRST.title}`, `Skip: ${FIRST.title}`]) {
      const box = await page.getByRole('button', { name }).boundingBox()
      expect(box, name).not.toBeNull()
      expect(box!.height, name).toBeGreaterThanOrEqual(44)
      expect(box!.width, name).toBeGreaterThanOrEqual(44)
    }
    await page.screenshot({ path: 'test-results/memory-skills-phone.png' })

    const card = page.locator('[data-review-card]')
    const box = (await card.boundingBox())!
    const x = box.x + box.width / 2
    const y = box.y + 120
    await page.mouse.move(x, y)
    await page.mouse.down()
    for (let step = 1; step <= 8; step++) await page.mouse.move(x - (180 * step) / 8, y + step)
    await expect(page.locator('.rvd-stamp--dismiss')).toHaveText('REJECT')
    await page.mouse.up()
    await expect(card).toContainText(SECOND.title)
    expect(state.saves[0].content).toBe(fileText(FIRST, 'rejected'))
  })
})
