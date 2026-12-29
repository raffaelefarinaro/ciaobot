import { expect, test, type Page } from '@playwright/test'
import { boot, isolate, seedInbox, settled } from '../support/app'

test.use({ viewport: { width: 1440, height: 1000 }, serviceWorkers: 'block' })

const home = '.home-tier > .chat-line[data-chat-id]'
const sidebar = '.chat-list > [data-chat-id]'
const id = (n: number) => `alpha-chat-${n}`
const stamp = (hour: number) => `2026-01-02T${hour}:00:00Z`

async function openLists(page: Page, hidden = false) {
  await isolate(page, `chat-motion-${test.info().testId}`)
  // Keep visible promotions within Unread so the result frame alone cannot
  // reorder Home before the refreshed activity stamps reach both lists.
  const rows = hidden ? [1, 2, 3, 4] : [1, 2, 3]
  await seedInbox(page, {
    removeChats: hidden ? [5, 6, 7].map(id) : [4, 5, 6, 7].map(id),
    chats: Object.fromEntries(rows.map(n => [id(n), {
      project_id: 'alpha-general', archived: false, postprocess: {},
      last_activity_at: stamp(14 - n), last_read_at: stamp(hidden ? 14 : 10),
    }])),
  })
  await boot(page)
  await expect.poll(async () => (await (await page.request.get('/__fixture__/ws-count')).json()).open)
    .toBeGreaterThan(0)
  await expectOrder(page, rows.slice(0, 3), rows)
  for (const selector of [home, sidebar]) {
    await expect(page.locator(selector).nth(2)).toBeInViewport()
    await settled(page.locator(selector).first())
  }
}

async function expectOrder(page: Page, recent: number[], expanded = recent) {
  for (const selector of [home, sidebar]) {
    await expect.poll(() => page.locator(selector).evaluateAll(els => els.map(el => el.getAttribute('data-chat-id'))))
      .toEqual((selector === home ? recent : expanded).map(id))
  }
}

async function result(page: Page, n: number, hour = 15) {
  const title = `Updated conversation ${n} at ${hour}`
  await seedInbox(page, {
    chats: { [id(n)]: { last_activity_at: stamp(hour), title } },
    events: [{ type: 'chat_result_ready', chat_id: id(n), project_id: 'alpha-general' }],
  })
  // Even when order stays put, wait for the HTTP reconciliation to render.
  for (const selector of [home, sidebar]) {
    await expect(page.locator(`${selector}[data-chat-id="${id(n)}"]`)).toContainText(title)
  }
}

// Seek the browser's real animations synchronously: a slow CI round trip can
// outlast the whole move. Record the displacement, not just the timing option.
async function observe(page: Page, holdChat = '') {
  return page.evaluateHandle(({ home, sidebar, holdChat }) => {
    const samples: { list: string; chat: string; duration: number; dy: number }[] = []
    const animate = Element.prototype.animate
    Element.prototype.animate = function (frames, options) {
      const animation = animate.call(this, frames, options)
      const row = this.closest<HTMLElement>(`${home}, ${sidebar}`)
      const duration = Number(animation.effect?.getTiming().duration)
      if (row && [320, 260, 650].includes(duration)) {
        animation.currentTime = 0
        const start = this.getBoundingClientRect().top
        animation.currentTime = duration - 0.01
        const dy = this.getBoundingClientRect().top - start
        animation.currentTime = 0
        if (row.dataset.chatId === holdChat && duration === 320 && !row.previousElementSibling?.matches('[data-chat-id]')) {
          animation.pause()
          animation.currentTime = 80
        }
        samples.push({ list: row.matches(home) ? 'home' : 'sidebar', chat: row.dataset.chatId!, duration, dy })
      }
      return animation
    }
    return samples
  }, { home, sidebar, holdChat })
}

for (const reducedMotion of ['no-preference', 'reduce'] as const) {
  test(`one result promotes the same visible chat in Home and the expanded sidebar (${reducedMotion})`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion })
    await openLists(page)
    const samples = await observe(page)
    await result(page, 3)
    await expectOrder(page, [3, 1, 2])
    for (const selector of [home, sidebar]) await settled(page.locator(selector).first())
    const moves = await samples.jsonValue()
    if (reducedMotion === 'reduce') {
      expect(moves).toEqual([])
      return
    }
    for (const list of ['home', 'sidebar']) {
      const promoted = moves.filter(m => m.list === list && m.chat === id(3))
      expect(promoted.find(m => m.duration === 320)?.dy).toBeLessThan(-20)
      expect(promoted.map(m => m.duration)).toContain(650)
      expect(moves.find(m => m.list === list && m.chat === id(1) && m.duration === 260)?.dy).toBeGreaterThan(20)
    }
  })
}

test('a fourth recent chat enters Home while its existing sidebar row moves up', async ({ page }) => {
  await openLists(page, true)
  await expect(page.locator(sidebar).nth(3)).toBeInViewport()
  const samples = await observe(page)
  await result(page, 4)
  await expectOrder(page, [4, 1, 2, 3])
  await expect.poll(async () => (await samples.jsonValue()).filter(m => m.chat === id(4))
    .map(m => `${m.list}:${m.duration}`)).toEqual(expect.arrayContaining(['home:320', 'sidebar:320']))
})

test('fresh activity on the first chat leaves both lists still', async ({ page }) => {
  await openLists(page)
  const samples = await observe(page)
  await result(page, 1)
  await expectOrder(page, [1, 2, 3])
  for (const selector of [home, sidebar]) await settled(page.locator(selector).first())
  expect(await samples.jsonValue()).toEqual([])
})

test('a second result during travel leaves both lists in the latest order', async ({ page }) => {
  await openLists(page)
  // Hold travel partway through so even a slow fixture response interrupts it.
  const samples = await observe(page, id(3))
  await result(page, 3)
  await expectOrder(page, [3, 1, 2])
  await expect.poll(async () => (await samples.jsonValue())
    .filter(m => m.chat === id(3) && m.duration === 320).map(m => m.list).sort()).toEqual(['home', 'sidebar'])
  await result(page, 2, 16)
  await expectOrder(page, [2, 3, 1])
  for (const selector of [home, sidebar]) {
    const rows = page.locator(selector)
    await expect.poll(() => rows.nth(1).evaluate(el => el.getAnimations({ subtree: true })
      .some(a => a.playState === 'paused' && a.effect?.getTiming().duration === 320))).toBe(false)
    await Promise.all([settled(rows.first()), settled(rows.nth(1)), settled(rows.last())])
    const tops = await rows.evaluateAll(els => els.map(el => el.getBoundingClientRect().top))
    expect(tops[0]).toBeLessThan(tops[1])
    expect(tops[1]).toBeLessThan(tops[2])
  }
})
