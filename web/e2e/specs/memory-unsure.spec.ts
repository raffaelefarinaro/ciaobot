import { expect, test, type Page, type Route } from '@playwright/test'
import { activeWorkspaceButton, boot, COMPOSER, horizontalOverflow, isolate, seedInbox, TOUCH_FLOOR } from '../support/app'
import { UNSURE_FIXTURE_ITEMS } from '../../src/stories/unsureFixture'
import type { UnsureItem } from '../../src/lib/unsureList'
import type { ChatInfo } from '../../src/lib/types'

/**
 * Memory → Unsure as a review queue over Workspace/Unsure.md, acted on through
 * /api/memory/unsure. The route is answered here, statefully, from the
 * thirteen-line synthetic list the stories use, so what a real layout does
 * (the two panes, the keys, the phone's swipe, the sidebar count moving, touch
 * targets, no sideways scroll) is checked against the same data.
 */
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

  test('tabbing through expanded history preserves the decision until explicit selection', async ({ page }) => {
    const state = await answerList(page, [FIRST, { ...SECOND, checked: true }, { ...THIRD, checked: true }])
    await boot(page, '/memory/unsure', '[data-unsure-row]')
    const history = page.getByRole('button', { name: /Previously checked/ })
    await history.press('Enter')
    await page.keyboard.press('Tab')
    const checked = page.locator('.mu-row--approved')
    await expect(checked.first()).toBeFocused()
    await page.keyboard.press('d')
    await expect(detailTitle(page)).toHaveText(FIRST.title)
    await page.keyboard.press('Tab')
    await expect(page.locator('.mu .rq-detail')).toBeFocused()
    await expect(page.getByRole('button', { name: `Approve: ${FIRST.title}` })).toBeVisible()
    await page.keyboard.press('Shift+Tab')
    await page.keyboard.press('ArrowDown')
    await expect(checked.last()).toBeFocused()
    await expect(detailTitle(page)).toHaveText(THIRD.title)
    await page.keyboard.press('Shift+Tab')
    await page.keyboard.press('Shift+Tab')
    await expect(detailTitle(page)).toHaveText(THIRD.title)
    await page.keyboard.press('Enter')
    await expect(detailTitle(page)).toHaveText(FIRST.title)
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

  test('shows the queue beside the open item, with what approving saves and where', async ({ page }) => {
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
    await expect(page.locator('[data-unsure-count]')).toHaveText('1 of 12')
    await expect(detailTitle(page)).toHaveText(FIRST.title)
    await expect(page.locator('.mud-effect-line')).toHaveText(FIRST.proposal)
    await expect(page.locator('.mud-effect-where')).toContainText(`Saved to ${FIRST.destination}`)
    await expect(page.getByRole('link', { name: 'Open the chat chat-7e11530b' })).toHaveAttribute('href', '/chat/chat-7e11530b')
    // Two panes side by side, the rail's two windows beside them.
    const list = await page.locator('.rq-list-pane').boundingBox()
    const detail = await page.locator('.rq-detail').boundingBox()
    expect(detail!.x).toBeGreaterThan(list!.x + list!.width - 2)
    await expect(page.locator('.mm-review-rail .docked-window')).toHaveCount(2)
    await expect(page.locator('a[href="/memory/queue"] .memory-nav-count')).toHaveText('12')
    await page.screenshot({ path: 'test-results/memory-unsure-desktop.png', fullPage: true })
  })

  test('long synthetic Unsure list and detail scroll independently', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 960 })
    const items = Array.from({ length: 30 }, (_, n) => ({
      ...FIRST, id: `synthetic-${n}`, title: `Synthetic question ${n}`,
      reason: 'Synthetic explanation. '.repeat(250), checked: false,
    }))
    await answerList(page, items)
    await boot(page, '/memory/queue?section=unsure', '[data-unsure-row]')
    const list = page.locator('.mu .rq-list')
    const detail = page.locator('.mu .rq-detail')
    expect(await list.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true)
    expect(await detail.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true)
    await list.hover()
    await page.mouse.wheel(0, 300)
    await expect.poll(() => list.evaluate(el => el.scrollTop)).toBeGreaterThan(0)
    expect(await detail.evaluate(el => el.scrollTop)).toBe(0)
    await detail.focus()
    await page.keyboard.press('PageDown')
    await expect.poll(() => detail.evaluate(el => el.scrollTop)).toBeGreaterThan(0)
    expect((await horizontalOverflow(page)).overflow).toBeLessThanOrEqual(0)
  })

  test('a rail taller than the page still ends above the window edge', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 640 })
    await answerList(page)
    await page.route(/\/api\/workspace-file\?exact=1/, route => route.fulfill({
      contentType: 'text/plain',
      body: [
        '# Guide',
        '<!-- ciao:memory:start -->', '## Agent memory', 'A synthetic note.', '<!-- ciao:memory:end -->',
        '<!-- ciao:profile:start -->', '## User profile', 'A synthetic preference.', '<!-- ciao:profile:end -->',
        '<!-- ciao:vocabulary:start cap=1200 digest=0123456789abcdef -->', '## Vocabulary and terminology', '- People: `Ada`', '<!-- ciao:vocabulary:end -->',
      ].join('\n'),
    }))
    await boot(page, '/memory/queue?section=unsure', '[data-unsure-row]')
    const card = page.locator('.guide-budget')
    await expect(card.locator('.guide-vocabulary')).toBeVisible()
    const wrap = page.locator('.mm-review-wrap')
    await wrap.evaluate(el => { el.scrollTop = el.scrollHeight })
    expect(await wrap.evaluate(el => el.scrollTop)).toBeGreaterThan(0)
    const [pane, box] = [await wrap.boundingBox(), await card.boundingBox()]
    expect(pane!.y + pane!.height - (box!.y + box!.height)).toBeGreaterThanOrEqual(24)
  })

  test('stacked rail keeps the review window within the visible pane', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 })
    await answerList(page)
    await boot(page, '/memory/queue?section=unsure', '[data-unsure-row]')
    const wrap = page.locator('.mm-review-wrap')
    const queue = page.locator('.mu .rq-queue')
    const bounds = await wrap.boundingBox()
    const review = await queue.boundingBox()
    expect(review!.y + review!.height).toBeLessThanOrEqual(bounds!.y + bounds!.height)
    expect(await page.locator('.mu .rq-list').evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true)
    await expect(page.locator('.mu .rq-detail-actions')).toBeInViewport()
    await wrap.evaluate(el => { el.scrollTop = el.scrollHeight })
    await expect(page.locator('.mm-review-rail')).toBeInViewport()
  })

  test('wide Unsure panes contain wheel overscroll; stacked Unsure permits page scrolling', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 960 })
    const items = Array.from({ length: 30 }, (_, n) => ({
      ...FIRST, id: `boundary-${n}`, title: `Boundary question ${n}`,
      reason: 'Synthetic explanation. '.repeat(250), checked: false,
    }))
    await answerList(page, items)
    await boot(page, '/memory/queue?section=unsure', '[data-unsure-row]')
    const wrap = page.locator('.mm-review-wrap')
    await wrap.evaluate(el => {
      el.style.position = 'relative'
      const spacer = document.createElement('div')
      Object.assign(spacer.style, { position: 'absolute', top: '2000px', height: '1px', width: '1px' })
      el.appendChild(spacer)
    })
    for (const selector of ['.mu .rq-list', '.mu .rq-detail']) {
      const pane = page.locator(selector)
      for (const direction of [-1, 1]) {
        await pane.hover()
        await wrap.evaluate(el => { el.scrollTop = 100 })
        await pane.evaluate((el, dir) => { el.scrollTop = dir < 0 ? 0 : el.scrollHeight }, direction)
        await page.mouse.wheel(0, direction * 300)
        await page.waitForTimeout(150)
        expect(await wrap.evaluate(el => el.scrollTop), `${selector} direction ${direction}`).toBe(100)
      }
    }
    await page.setViewportSize({ width: 1280, height: 900 })
    await expect.poll(() => page.locator('.mu .rq-list').evaluate(el => getComputedStyle(el).overscrollBehaviorY)).toBe('auto')
    expect(await page.locator('.mu .rq-detail').evaluate(el => getComputedStyle(el).overscrollBehaviorY)).toBe('auto')
    const list = page.locator('.mu .rq-list')
    await list.hover()
    await list.evaluate(el => { el.scrollTop = el.scrollHeight })
    const before = await wrap.evaluate(el => el.scrollTop)
    await page.mouse.wheel(0, 300)
    await expect.poll(() => wrap.evaluate(el => el.scrollTop)).toBeGreaterThan(before)
  })

  test('A approves and moves on, D dismisses, Undo puts it back, and the arrows move', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 })
    const state = await answerList(page)
    await boot(page, '/memory/unsure', '[data-unsure-row]')

    await page.keyboard.press('a')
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
    await page.locator('[data-unsure-row][aria-selected="true"]').focus()
    await page.keyboard.press('ArrowDown')
    await expect(detailTitle(page)).toHaveText(THIRD.title)
    await expect(page.locator('[data-unsure-row][aria-selected="true"]')).toBeFocused()
    await page.keyboard.press('s')
    await expect(detailTitle(page)).toHaveText(UNSURE_FIXTURE_ITEMS[3].title)
    expect(state.posts).toHaveLength(3)
    await expect(page.locator('[data-unsure-row][aria-selected="true"]')).toBeFocused()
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
    await boot(page, '/memory/unsure', '.rq-state')

    await expect(page.locator('.mu')).toContainText('Nothing is waiting. Care adds a line here only when it is not sure enough to write something down.')
    await expect(page.locator('a[href="/memory/queue"] .memory-nav-count')).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Open Unsure.md' })).toBeDisabled()
  })
})

test.describe('Memory › Unsure on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })

  test.beforeEach(async ({ page }, testInfo) => {
    await isolate(page, `memory-unsure-phone-${testInfo.testId}-${testInfo.retry}`)
  })

  test('one card at a time, no sideways scroll, every control 44px', async ({ page }) => {
    await answerList(page)
    await boot(page, '/memory/unsure', '[data-review-card]')

    await expect(page.locator('[data-unsure-count]')).toHaveText('1 of 12')
    await expect(page.locator('[data-review-card]')).toContainText(FIRST.title)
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
    await boot(page, '/memory/unsure', '[data-review-card]')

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
    await boot(page, '/memory/unsure', '[data-review-card]')
    const summary = page.locator('summary').filter({ hasText: 'Previously checked' })
    const undo = page.getByRole('button', { name: `Undo approval: ${SECOND.title}`, includeHidden: true })
    await expect(summary).toContainText('1')
    await expect(undo).toBeHidden()
    await summary.click()
    await expect(undo).toBeVisible()
    await expect(page.locator('.mu-history a[href="/chat/chat-30605c3a"]')).toBeVisible()
    await expect(page.locator('.mu-history textarea')).toHaveCount(0)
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
    await boot(page, '/memory/unsure', '[data-review-card]')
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

  test('swiping the card right approves and left dismisses; a short drag springs back', async ({ page }) => {
    const state = await answerList(page)
    await boot(page, '/memory/unsure', '[data-review-card]')
    const card = page.locator('[data-review-card]')

    async function swipe(dx: number, hold = false): Promise<void> {
      // A fling sends the card 1.25 card-widths off to its side, and the next
      // item's text lands before that 180ms exit/return transition ends. On a
      // loaded runner the next press could then be measured while the card is
      // still past the right edge (the CI trace aimed it at x=522 on a 390px
      // viewport), so the press hit nothing and no drag ever started. Wait for
      // the card to be back at rest before aiming at it.
      await expect(card).toHaveCSS('transform', 'none')
      const box = (await card.boundingBox())!
      const x = box.x + box.width / 2
      const y = box.y + 120
      // A press outside the viewport reaches no element: fail where the gesture
      // is aimed, not as a missing item on the next title.
      expect(x).toBeGreaterThanOrEqual(0)
      expect(x).toBeLessThanOrEqual(page.viewportSize()!.width)
      await page.mouse.move(x, y)
      await page.mouse.down()
      for (let step = 1; step <= 8; step++) await page.mouse.move(x + (dx * step) / 8, y + step)
      if (hold) return
      await page.mouse.up()
    }

    await swipe(60)
    await expect(card).toContainText(FIRST.title)
    expect(state.posts).toHaveLength(0)

    await swipe(180, true)
    await expect(page.locator('.rvd-stamp--approve')).toHaveCSS('opacity', '1')
    await page.screenshot({ path: 'test-results/memory-unsure-phone-drag.png' })
    await page.mouse.up()
    await expect(card).toContainText(SECOND.title)
    expect(state.posts[0]).toEqual({ workspace: 'alpha', op: 'tick', id: FIRST.id })

    await swipe(-180)
    await expect(card).toContainText(THIRD.title)
    expect(state.posts[1]).toEqual({ workspace: 'alpha', op: 'remove', id: SECOND.id })
    await expect(page.locator('[data-unsure-count]')).toHaveText('1 of 10')
  })
})
