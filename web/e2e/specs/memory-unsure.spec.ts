import { expect, test, type Page, type Route } from '@playwright/test'
import { activeWorkspaceButton, boot, COMPOSER, horizontalOverflow, isolate, seedInbox, TOUCH_FLOOR } from '../support/app'
import { UNSURE_FIXTURE_ITEMS } from '../../src/stories/unsureFixture'
import type { UnsureItem } from '../../src/lib/unsureList'
import type { ChatInfo } from '../../src/lib/types'

// Serve the same synthetic Unsure lines as the stories, including stateful
// decisions, stale reads and restoration in the original order.
type State = { items: UnsureItem[]; conflictNext?: boolean; readError?: boolean; posts: Array<Record<string, string>> }

async function markGeneralProject(page: Page): Promise<void> {
  const projects = await (await page.request.get('/api/projects')).json()
  const marked = projects.map((p: { name: string }) => (p.name === 'General' ? { ...p, is_auto: true } : p))
  expect((await page.request.post('/__fixture__/projects', { data: { projects: marked } })).ok()).toBe(true)
}

async function discussionChat(page: Page): Promise<ChatInfo> {
  // The fixture serves known chat IDs for reads and pins. Reuse one as the
  // discussion returned by the mocked creation endpoint.
  const chats: ChatInfo[] = await (await page.request.get('/api/chats')).json()
  const chat = chats.find(c => c.project_id === 'alpha-general' && !c.archived)
  expect(chat).toBeDefined()
  return chat!
}

function payload(state: State) {
  const ticked = state.items.filter(i => i.checked).length
  return {
    workspace: 'alpha', path: 'memory-vault/alpha/Workspace/Unsure.md', found: state.items.length > 0,
    discussion_token: 'test-discussion-revision',
    items: state.items, counts: { waiting: state.items.length - ticked, ticked },
  }
}

async function answerList(page: Page, items: UnsureItem[] = UNSURE_FIXTURE_ITEMS): Promise<State> {
  const state: State = { items: items.map(i => ({ ...i })), posts: [] }
  await page.route(/\/api\/memory\/unsure(\?.*)?$/, async (route: Route) => {
    const request = route.request()
    if (request.method() === 'GET') {
      if (state.readError) {
        await route.fulfill({ status: 503, json: { error: 'The list is unavailable.' } })
        return
      }
      const workspace = new URL(request.url()).searchParams.get('workspace')
      const data = workspace === 'alpha' ? payload(state) : { ...payload({ ...state, items: [] }), workspace }
      await route.fulfill({ json: data })
      return
    }
    const body = request.postDataJSON() as Record<string, string>
    state.posts.push(body)
    if (body.op === 'restore') {
      const removed = items.find(i => i.raw === body.line)!
      const at = state.items.findIndex(i => i.id === body.before)
      state.items.splice(at < 0 ? state.items.length : at, 0, { ...removed })
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(payload(state)) })
      return
    }
    const index = state.items.findIndex(i => i.id === body.id)
    if (state.conflictNext || index < 0) {
      state.conflictNext = false
      await route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'the list changed; reload it', code: 'line_changed' }) })
      return
    }
    const current = state.items[index]
    if (body.op === 'remove') state.items.splice(index, 1)
    else {
      const checked = body.op === 'tick'
      state.items[index] = {
        ...current, checked, id: `${body.op[0]}${current.id.slice(1)}`,
        raw: current.raw.replace(/^- \[[ x]\]/, checked ? '- [x]' : '- [ ]'),
      }
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(payload(state)) })
  })
  return state
}

const [FIRST, SECOND, THIRD] = UNSURE_FIXTURE_ITEMS
const detailTitle = (page: Page) => page.locator('#mu-detail-title')

test.describe('Memory › Unsure', () => {
  test.beforeEach(async ({ page }, testInfo) => {
    await isolate(page, `memory-unsure-${testInfo.testId}-${testInfo.retry}`)
  })

  test('opens the exact Unsure finding from Chat details and refuses a rewritten match', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 960 })
    const chat = await discussionChat(page)
    await seedInbox(page, { chats: { [chat.chat_id]: { unsure_discussion: true } } })
    const state = await answerList(page, [FIRST, { ...SECOND, discussion_chat_id: chat.chat_id }])
    const chatPath = `/chat/${chat.chat_id}`
    await boot(page, chatPath, COMPOSER)
    const origin = page.locator('.chat-rail-origin')
    const link = origin.getByRole('link', { name: /Open finding/ })
    const href = (await link.getAttribute('href'))!
    await link.click()
    await expect(detailTitle(page)).toHaveText(SECOND.title)

    await activeWorkspaceButton(page).click()
    await page.getByRole('menuitem', { name: /Beta/ }).click()
    await expect(activeWorkspaceButton(page)).toContainText('Beta')
    await page.goto(href)
    await expect(page.getByText('The original finding belongs to another workspace.')).toBeVisible()
    await page.getByRole('button', { name: 'Switch to Alpha' }).click()
    await expect(detailTitle(page)).toHaveText(SECOND.title)

    await boot(page, chatPath, COMPOSER)
    await expect(link).toBeVisible()
    // The same text without a proven binding is not the original finding.
    state.items[1] = { ...SECOND }
    await link.click()
    await expect(page.getByText('Original finding no longer linked.')).toBeVisible()
    await expect(detailTitle(page)).toHaveCount(0)
    await page.getByRole('button', { name: 'Browse other findings' }).click()
    await expect(detailTitle(page)).toHaveText(FIRST.title)

    await boot(page, chatPath, COMPOSER)
    await expect(origin.getByText('Original finding no longer linked')).toBeVisible()
    await expect(link).toHaveCount(0)

    await seedInbox(page, { chats: { [chat.chat_id]: { archived: true, unsure_discussion: true } } })
    await page.reload()
    await expect(origin.getByText('Unsure discussion', { exact: true })).toBeVisible()
    await expect(link).toHaveCount(0)
  })

  test('the narrow Queue lets the reader retry a failed finding check', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 800 })
    const chat = await discussionChat(page)
    await seedInbox(page, { chats: { [chat.chat_id]: { unsure_discussion: true } } })
    const state = await answerList(page, [FIRST, { ...SECOND, discussion_chat_id: chat.chat_id }])
    await boot(page, `/chat/${chat.chat_id}`, COMPOSER)
    await page.getByRole('button', { name: /More chat actions/ }).click()
    await page.getByRole('menuitem', { name: 'Chat details' }).click()
    const link = page.locator('.chat-rail-origin').getByRole('link', { name: /Open finding/ })
    await expect(link).toBeVisible()
    state.readError = true
    await link.click()
    await expect(page.getByText('Could not check the original finding.')).toBeVisible()
    await expect(page.getByText('Nothing else is waiting.')).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Browse other findings' })).toBeVisible()
    state.readError = false
    await page.getByRole('button', { name: 'Try again', exact: true }).click()
    await expect(detailTitle(page)).toHaveText(SECOND.title)
  })

  test('history is below waiting rows and takes explicit keyboard activation', async ({ page }) => {
    const state = await answerList(page, [FIRST, { ...SECOND, checked: true }])
    await boot(page, '/memory/unsure', '[data-unsure-row]')
    const waiting = page.locator('[data-unsure-row]').first()
    const history = page.getByRole('button', { name: /Previously checked/ })
    await expect(waiting).toHaveAttribute('aria-expanded', 'true')
    expect((await history.boundingBox())!.y).toBeGreaterThan((await waiting.boundingBox())!.y)
    await history.press('Enter')
    await page.keyboard.press('Tab')
    const checked = page.locator('button.rq-row').filter({ hasText: SECOND.title })
    await expect(checked).toBeFocused()
    await page.keyboard.press('d')
    await expect(checked).toHaveAttribute('aria-expanded', 'false')
    await page.keyboard.press('Enter')
    await expect(checked).toHaveAttribute('aria-expanded', 'true')
    await expect(page.getByRole('button', { name: `Undo approval: ${SECOND.title}` })).toBeVisible()
    expect(state.posts).toEqual([])
  })

  test('finishing the last waiting row focuses the collapsed history control', async ({ page }) => {
    await answerList(page, [FIRST])
    await boot(page, '/memory/unsure', '[data-unsure-row]')
    await page.locator('[data-unsure-row]').press('a')
    const history = page.getByRole('button', { name: /Previously checked/ })
    await expect(history).toBeFocused()
    await expect(history).toHaveAttribute('aria-expanded', 'false')
  })

  test('expands the legacy Unsure target inline and shows what approving saves and where', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 960 })
    await answerList(page)
    await boot(page, '/memory/unsure', '[data-unsure-row]')

    await expect(page.locator('.page-tag')).toContainText('Queue')
    await expect(page.locator('[data-unsure-row]')).toHaveCount(12)
    const history = page.getByRole('button', { name: /Previously checked/ })
    await expect(history).toHaveAttribute('aria-expanded', 'false')
    await history.press('Enter')
    await expect(page.locator('[data-unsure-row]')).toHaveCount(13)
    await history.press('Space')
    await expect(page.locator('[data-unsure-row]')).toHaveCount(12)
    await expect(detailTitle(page)).toHaveText(FIRST.title)
    await expect(page.locator('.mud-effect-line')).toHaveText(FIRST.proposal)
    await expect(page.locator('.mud-effect-where')).toContainText(`Saved to ${FIRST.destination}`)
    await expect(page.getByRole('link', { name: 'Open the chat chat-7e11530b' })).toHaveAttribute('href', '/chat/chat-7e11530b')
    const first = page.locator('article').filter({ has: page.locator('[data-unsure-row]') }).first()
    const button = first.locator('button.rq-row')
    await expect(button).toHaveAttribute('aria-expanded', 'true')
    await expect(first.locator('.mq-detail')).toBeVisible()
    await expect(page.locator('.rq-list-pane, .mm-review-rail, [data-review-card], .mm-queue-switch')).toHaveCount(0)
    await button.press('Space')
    await expect(button).toHaveAttribute('aria-expanded', 'false')
    await expect(first.locator('.mq-detail')).toBeHidden()
    await button.press('Enter')
    await expect(first.locator('.mq-detail')).toBeVisible()
    await expect(page.locator('a[href="/memory/queue"] .memory-nav-count')).toHaveText('12')
    await page.screenshot({ path: 'test-results/memory-unsure-desktop.png', fullPage: true })
  })

  test('long inline findings scroll with the queue and leave the last row reachable', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 960 })
    const items = Array.from({ length: 30 }, (_, n) => ({
      ...FIRST, id: `synthetic-${n}`, title: `Synthetic question ${n}`,
      reason: 'Synthetic explanation. '.repeat(250), checked: false,
    }))
    await answerList(page, items)
    await boot(page, '/memory/queue?section=unsure', '[data-unsure-row]')
    const wrap = page.locator('.mm-review-wrap')
    const detail = page.locator('article .mq-detail')
    await expect(detail).toBeVisible()
    await detail.hover()
    const before = await wrap.evaluate(el => el.scrollTop)
    await page.mouse.wheel(0, 300)
    await expect.poll(() => wrap.evaluate(el => el.scrollTop)).toBeGreaterThan(before)
    const last = page.locator('[data-unsure-row]').last()
    await last.click()
    await expect(last).toHaveAttribute('aria-expanded', 'true')
    await expect(detailTitle(page)).toHaveText('Synthetic question 29')
    expect((await horizontalOverflow(page)).overflow).toBeLessThanOrEqual(0)
  })

  test('A approves and moves on, D dismisses, Undo puts it back, and the arrows move', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 })
    const state = await answerList(page)
    await boot(page, '/memory/unsure', '[data-unsure-row]')

    await page.locator('[data-unsure-row]').first().press('a')
    await expect(detailTitle(page)).toHaveText(SECOND.title)
    expect(state.posts[0]).toEqual({ workspace: 'alpha', op: 'tick', id: FIRST.id })
    await expect(page.locator('a[href="/memory/queue"] .memory-nav-count')).toHaveText('11')
    await expect(page.locator('[data-unsure-live]')).toContainText(`Approved “${FIRST.title}”.`)

    await page.keyboard.press('d')
    await expect(detailTitle(page)).toHaveText(THIRD.title)
    expect(state.posts[1]).toEqual({ workspace: 'alpha', op: 'remove', id: SECOND.id })
    await page.getByRole('button', { name: 'Undo' }).click()
    await expect(detailTitle(page)).toHaveText(SECOND.title)
    expect(state.posts[2]).toEqual({ workspace: 'alpha', op: 'restore', line: SECOND.raw, before: THIRD.id, after: FIRST.id.replace(/^./, 't'), section: 'Unsure' })

    // Arrows move; focus on a row moves with them.
    await page.locator('[data-unsure-row][aria-expanded="true"]').focus()
    await page.keyboard.press('ArrowDown')
    await expect(detailTitle(page)).toHaveText(THIRD.title)
    await expect(page.locator('[data-unsure-row][aria-expanded="true"]')).toBeFocused()
    await page.keyboard.press('s')
    await expect(detailTitle(page)).toHaveText(UNSURE_FIXTURE_ITEMS[3].title)
    expect(state.posts).toHaveLength(3)
    await expect(page.locator('[data-unsure-row][aria-expanded="true"]')).toBeFocused()
    await page.keyboard.press('d')
    await expect(detailTitle(page)).toHaveText(UNSURE_FIXTURE_ITEMS[4].title)
    expect(state.posts[3]).toEqual({ workspace: 'alpha', op: 'remove', id: UNSURE_FIXTURE_ITEMS[3].id })
  })

  test('a stale page is told and reads the list again', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 })
    const state = await answerList(page)
    await boot(page, '/memory/unsure', '[data-unsure-row]')
    state.conflictNext = true
    await page.getByRole('button', { name: `Dismiss: ${FIRST.title}` }).click()
    await expect(page.locator('[data-unsure-notice]')).toContainText('The list changed since this page read it')
    await expect(page.locator('[data-unsure-row]')).toHaveCount(12)
  })

  test('Discuss opens a General chat and reload can reopen the same discussion', async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1280, height: 900 })
    const repo = UNSURE_FIXTURE_ITEMS.find(i => i.kind === 'repo')!
    const state = await answerList(page, [repo])
    await markGeneralProject(page)
    const chat = await discussionChat(page)
    let creations = 0
    await page.route('**/api/projects/alpha-general/chats', async route => {
      if (route.request().method() !== 'POST') return route.fallback()
      const body = route.request().postDataJSON()
      expect(body.title).toMatch(/^Settle: /)
      expect(body.unsure_item_id).toBe(repo.id)
      expect(body.unsure_section).toBe(repo.section ?? '')
      expect(body.unsure_token).toBe('test-discussion-revision')
      creations++
      state.items[0].discussion_chat_id = chat.chat_id
      await route.fulfill({ status: 201, json: { ...chat, title: body.title } })
    })
    await boot(page, '/memory/unsure', '[data-unsure-row]')

    await expect(page.getByText('Needs an answer')).toBeVisible()
    await page.getByRole('button', { name: `Discuss: ${repo.title}`, exact: true }).click()
    await expect(page).toHaveURL(/\/chat\/[^/?]+/)
    const discussionUrl = page.url()

    await boot(page, '/memory/unsure', '[data-unsure-row]')
    await page.reload()
    const reopen = page.getByRole('button', { name: `Open discussion: ${repo.title}`, exact: true })
    await expect(reopen).toBeVisible()
    await page.screenshot({ path: testInfo.outputPath('open-discussion-desktop.png') })
    await reopen.focus()
    await expect(reopen).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(page).toHaveURL(discussionUrl)
    expect(creations).toBe(1)
    expect(state.posts).toEqual([])
  })

  test('says so when nothing is waiting', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 })
    await answerList(page, [])
    await boot(page, '/memory/unsure', '.mq-list .rq-list-empty')

    await expect(page.locator('[data-queue-count]')).toHaveText('0')
    await expect(page.locator('.mq-list .rq-list-empty')).toHaveText('Nothing else is waiting.')
    await expect(page.locator('a[href="/memory/queue"] .memory-nav-count')).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Open Unsure.md' })).toBeDisabled()
  })
})

test.describe('Memory › Unsure on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })

  test.beforeEach(async ({ page }, testInfo) => {
    await isolate(page, `memory-unsure-phone-${testInfo.testId}-${testInfo.retry}`)
  })

  test('inline rows and actions fit the phone and have 44px targets', async ({ page }) => {
    await answerList(page)
    await boot(page, '/memory/unsure', '[data-unsure-row]')

    const first = page.locator('[data-unsure-row]').first()
    await expect(first).toHaveAttribute('aria-expanded', 'true')
    expect((await first.boundingBox())!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR)
    await expect(page.locator('[data-unsure-row]')).toHaveCount(12)
    const { overflow, culprits } = await horizontalOverflow(page)
    expect(overflow, `scrolls ${overflow}px sideways; widest: ${JSON.stringify(culprits)}`).toBeLessThanOrEqual(0)
    for (const name of [`Approve: ${FIRST.title}`, `Dismiss: ${FIRST.title}`, `Skip: ${FIRST.title}`, 'Open Unsure.md']) {
      const box = await page.getByRole('button', { name }).boundingBox()
      expect(box, name).not.toBeNull()
      expect(box!.height, name).toBeGreaterThanOrEqual(TOUCH_FLOOR)
      expect(box!.width, name).toBeGreaterThanOrEqual(TOUCH_FLOOR)
    }
    await page.screenshot({ path: 'test-results/memory-unsure-phone.png' })
  })

  test('a linked conflict keeps its Open discussion action usable on a phone', async ({ page }, testInfo) => {
    const repo = UNSURE_FIXTURE_ITEMS.find(i => i.kind === 'repo')!
    const state = await answerList(page, [repo])
    const chat = await discussionChat(page)
    state.items[0].discussion_chat_id = chat.chat_id
    await boot(page, '/memory/unsure', '[data-unsure-row]')

    const reopen = page.getByRole('button', { name: `Open discussion: ${repo.title}`, exact: true })
    await expect(reopen).toBeVisible()
    expect((await reopen.boundingBox())!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR)
    expect((await horizontalOverflow(page)).overflow).toBeLessThanOrEqual(0)
    await page.screenshot({ path: testInfo.outputPath('open-discussion-phone.png') })
    await reopen.tap()
    await expect(page).toHaveURL(new RegExp(`/chat/${chat.chat_id}$`))
    expect(state.posts).toEqual([])
  })

  test('checked history starts collapsed and opens to undo an individual approval', async ({ page }) => {
    const state = await answerList(page, [FIRST, { ...SECOND, checked: true }])
    await boot(page, '/memory/unsure', '[data-unsure-row]')
    const summary = page.getByRole('button', { name: /Previously checked/ })
    const undo = page.getByRole('button', { name: `Undo approval: ${SECOND.title}`, includeHidden: true })
    await expect(summary).toContainText('1')
    await expect(undo).toBeHidden()
    await summary.tap()
    await page.locator('button.rq-row').filter({ hasText: SECOND.title }).tap()
    await expect(undo).toBeVisible()
    await expect(page.locator('.mq-detail a[href="/chat/chat-30605c3a"]')).toBeVisible()
    await expect(page.locator('.mq-detail textarea')).toHaveCount(0)
    expect((await horizontalOverflow(page)).overflow).toBeLessThanOrEqual(0)
    await undo.click()
    await expect(summary).toHaveCount(0)
    expect(state.posts.at(-1)).toMatchObject({ op: 'untick', id: SECOND.id })
  })

  test('a discussion-only conflict has a touch-sized Discuss action', async ({ page }) => {
    const title = 'Which release rule applies?'
    await markGeneralProject(page)
    const state = await answerList(page, [{
      ...FIRST, title, text: title, raw: `- Discuss: ${title}`, malformed: true,
      checked: false, kind: '', qualifier: '', reason: '', source: '', proposal: '', destination: '',
    }])
    await boot(page, '/memory/unsure', '[data-unsure-row]')
    await expect(page.getByText('Needs an answer')).toBeVisible()
    await expect(page.getByRole('button', { name: /^Approve/ })).toHaveCount(0)
    const discuss = page.getByRole('button', { name: `Discuss: ${title}` })
    const box = await discuss.boundingBox()
    expect(box?.height).toBeGreaterThanOrEqual(TOUCH_FLOOR)
    expect(box?.width).toBeGreaterThanOrEqual(TOUCH_FLOOR)
    expect((await horizontalOverflow(page)).overflow).toBeLessThanOrEqual(0)
    const created = page.waitForRequest(request => request.method() === 'POST' && request.url().endsWith('/api/projects/alpha-general/chats'))
    await discuss.click()
    await created
    expect(state.posts).toEqual([])
  })

  test('tapping a different finding only changes the detail; decisions require an action', async ({ page }) => {
    const state = await answerList(page, [FIRST, SECOND, THIRD])
    await boot(page, '/memory/unsure', '[data-unsure-row]')
    const rows = page.locator('[data-unsure-row]')
    await rows.nth(1).tap()
    await expect(rows.first()).toHaveAttribute('aria-expanded', 'false')
    await expect(detailTitle(page)).toHaveText(SECOND.title)
    await rows.first().tap()
    expect(state.posts).toHaveLength(0)
    await page.getByRole('button', { name: `Approve: ${FIRST.title}` }).tap()
    await expect(detailTitle(page)).toHaveText(SECOND.title)
    await page.getByRole('button', { name: `Dismiss: ${SECOND.title}` }).tap()
    await expect(detailTitle(page)).toHaveText(THIRD.title)
    expect(state.posts).toEqual([
      { workspace: 'alpha', op: 'tick', id: FIRST.id },
      { workspace: 'alpha', op: 'remove', id: SECOND.id },
    ])
  })
})
