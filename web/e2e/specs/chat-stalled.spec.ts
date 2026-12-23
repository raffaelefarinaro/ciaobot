import { expect, test, type Page } from '@playwright/test'
import { boot, COMPOSER, isolate, TOUCH_MIN } from '../support/app'

/**
 * The engine reports a running turn that went silent (`chat_stalled`, and the
 * snapshot's `stalled` map). The chat stops claiming to work, offers one
 * decision, and Home gathers several silent chats into a single action.
 */
const CHAT = 'alpha-chat-1'
const silent = { since: '2026-08-11T09:52:00Z', step_open: false, disk: 'was_full' }

async function working(page: Page, chats = [CHAT]) {
  await page.request.post('/__fixture__/streams', { data: { chat_ids: chats } })
  await page.request.post('/__fixture__/chat-frame', { data: { chat_id: CHAT, frames: [
    { type: 'RUN_STARTED', threadId: CHAT, runId: 'r' },
    { type: 'CUSTOM', name: 'ciao.user_echo', value: { text: 'Find out why chats load slowly', turn_index: 20 } },
    { type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: 'Checking whether tool details stay out of the first download.', ciao: { phase: 'commentary' } },
  ] } })
}
const stall = (page: Page, chat_id: string, stalled: object | null) =>
  page.request.post('/__fixture__/stalled', { data: { chat_id, stalled } })

for (const [name, width, height] of [['desktop', 1280, 800], ['phone', 390, 844]] as const) {
  test(`a silent chat offers one decision and clears itself (${name})`, async ({ page }, info) => {
    await page.setViewportSize({ width, height })
    await isolate(page, `stalled-${name}-${info.workerIndex}`)
    await boot(page, `/chat/${CHAT}`, COMPOSER)
    await working(page)
    const line = page.locator('.trace-block.live .trace-label')
    await expect(line).toHaveText('Working')
    await page.screenshot({ path: info.outputPath('1-working.png') })

    await stall(page, CHAT, { ...silent, disk: 'full' })
    const card = page.locator('.stalled-turn')
    const restart = card.getByRole('button', { name: 'Stop and continue' })
    await expect(line).toHaveText('Not responding')
    await expect(page.locator('.trace-block.live .activity-glyph--working')).toHaveCount(0)
    await expect(restart).toBeDisabled()
    await expect(card).toContainText('Free some space')
    await expect(card).toBeInViewport()
    await expect(page.locator('.trace-block.live .live-preview')).toHaveCount(0)
    await page.screenshot({ path: info.outputPath('2-disk-full.png') })

    await stall(page, CHAT, silent)
    await expect(restart).toBeEnabled()
    await expect(restart).toBeInViewport()
    await page.screenshot({ path: info.outputPath('3-ready.png') })

    await stall(page, CHAT, { ...silent, step_open: true, disk: '' })
    await expect(card).toContainText('This chat may be stuck')
    await page.screenshot({ path: info.outputPath('4-long-step.png') })

    // The agent speaks again: the chat is simply working.
    await stall(page, CHAT, null)
    await expect(card).toHaveCount(0)
    await expect(line).toHaveText('Working')
  })
}

test('restarting waits for the stop, then sends one prompt', async ({ page }, info) => {
  await isolate(page, `stalled-restart-${info.workerIndex}`)
  const posts: string[] = []
  let release = () => {}
  const held = new Promise<void>(resolve => { release = resolve })
  let accept = () => {}
  const accepted = new Promise<void>(resolve => { accept = resolve })
  await page.route(`**/api/chats/${CHAT}/stop`, async route => {
    posts.push('stop'); await held; await route.fulfill({ json: { stopped: true } })
  })
  await page.route(`**/api/chats/${CHAT}/prompt`, async route => {
    posts.push('prompt'); await accepted; await route.fulfill({ json: { ok: true } })
  })
  await boot(page, `/chat/${CHAT}`, COMPOSER)
  await working(page)
  await stall(page, CHAT, silent)
  await page.getByRole('button', { name: 'Stop and continue' }).click()
  const busy = page.getByRole('button', { name: 'Restarting…' })
  await expect(busy).toBeDisabled()
  expect(posts).toEqual(['stop'])
  await page.screenshot({ path: info.outputPath('5-restarting.png') })
  release()
  // The stop cleared the mark; the card stays until the prompt is in.
  await expect.poll(() => posts).toEqual(['stop', 'prompt'])
  await expect(busy).toBeDisabled()
  accept()
  await expect(page.locator('.stalled-turn')).toHaveCount(0)
  expect(posts).toEqual(['stop', 'prompt'])
})

for (const [name, width, height] of [['desktop', 1280, 800], ['phone', 390, 844]] as const) {
  test(`Home gathers several silent chats (${name})`, async ({ page }, info) => {
    await page.setViewportSize({ width, height })
    await isolate(page, `stalled-home-${name}-${info.workerIndex}`)
    const posts: string[] = []
    await page.route(/\/api\/chats\/[^/]+\/(stop|prompt)$/, async route => {
      posts.push(new URL(route.request().url()).pathname.split('/').slice(-2).join(' '))
      await route.fulfill({ json: { stopped: true, ok: true } })
    })
    await boot(page)
    const chats = (await (await page.request.get('/api/chats?active_only=1')).json() as { chat_id: string; project_id: string; archived?: boolean }[])
      .filter(c => !c.archived && c.chat_id.startsWith('alpha-')).map(c => c.chat_id)
    const rows = page.locator('.home-tier--needsYou .home-chat-status', { hasText: 'not responding since' })
    await page.request.post('/__fixture__/streams', { data: { chat_ids: chats } })
    await stall(page, CHAT, silent)
    await expect(rows).toHaveCount(1)
    await expect(page.locator('.stalled-chats')).toHaveCount(0)
    for (const id of chats) await stall(page, id, silent)
    const all = page.getByRole('button', { name: 'Stop and continue all' })
    await expect(all).toBeVisible()
    if (name === 'phone') expect((await all.boundingBox())!.height).toBeGreaterThanOrEqual(TOUCH_MIN - 8)
    await page.screenshot({ path: info.outputPath('6-home.png') })
    const count = await rows.count()
    expect(count).toBeGreaterThan(1)
    await all.click()
    await expect(page.locator('.stalled-chats')).toHaveCount(0)
    expect(posts).toHaveLength(count * 2)
    for (let i = 0; i < posts.length; i += 2) expect(posts[i].replace('stop', 'prompt')).toBe(posts[i + 1])
  })
}
