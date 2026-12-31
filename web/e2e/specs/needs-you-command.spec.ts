import { expect, test, type Page } from '@playwright/test'
import { COMPOSER, boot, horizontalOverflow, isolate, settled, TOUCH_FLOOR } from '../support/app'

/**
 * The command card, in a real browser.
 *
 * The assistant suggests a shell command. The card shows it as text and types
 * it into this chat's terminal at the prompt, without Enter. The user presses
 * Enter. The fixture shell holds what it was sent until a newline arrives, so
 * a command still in `pending` has not run.
 */
const CHAT_PATH = '/chat/alpha-chat-1'
const CHAT_ID = 'alpha-chat-1'
const TITLE = 'Suggested command — review before running'

/** Put a `command` action on the chat, before the app boots. */
async function raiseCommand(page: Page, command: string): Promise<void> {
  const res = await page.request.post('/__fixture__/chat-action', {
    data: { chat_id: CHAT_ID, kind: 'command', params: { command } },
  })
  expect(res.ok(), 'the fixture refused the action').toBe(true)
}

/** The input each shell in this browser context holds without a newline yet. */
async function pendingInputs(page: Page): Promise<string[]> {
  return page.evaluate(async () => {
    const res = await fetch('/__fixture__/terminal')
    const body = await res.json() as { sessions: { pending?: string }[] }
    return body.sessions.map(session => session.pending ?? '')
  })
}

test.describe('the command card', () => {
  test.use({ viewport: { width: 1440, height: 900 } })

  test('Home keeps keyboard focus on the chat when a mixed request becomes a command', async ({ page }, testInfo) => {
    await isolate(page, `home-command-focus-${testInfo.workerIndex}`)
    await raiseCommand(page, 'echo review-only')
    const response = await page.request.post('/__fixture__/chat-action', {
      data: { chat_id: CHAT_ID, kind: 'restart', params: {} },
    })
    const { action } = await response.json()
    await boot(page, '/', '.home-tier--needsYou .home-chat-item')
    const row = page.locator('.home-tier--needsYou .home-chat-item').filter({ hasText: 'alpha first conversation' })
    await expect(row).toContainText('waiting for you')
    await row.focus()
    // Another client dismisses the other card while this control has focus.
    const dismissed = await page.request.post(`/api/chats/${CHAT_ID}/actions/${action.id}/dismiss`, { data: {} })
    expect(dismissed.ok()).toBe(true)
    await expect(page.getByRole('button', { name: /Review command/ })).toBeFocused()
  })

  test('waits for Enter, then I ran it continues the chat and closes the terminal pane', async ({ page }, testInfo) => {
    await isolate(page, `needs-you-command-${testInfo.workerIndex}`)
    await raiseCommand(page, 'echo needs-you')
    await boot(page, CHAT_PATH, COMPOSER)

    const card = page.locator('.needs-you-card')
    await expect(card.locator('.needs-you-card-title')).toHaveText(TITLE)
    await expect(card.locator('.needs-you-command-text code')).toHaveText('echo needs-you')

    const copy = card.getByRole('button', { name: 'Copy', exact: true })
    const dismiss = card.getByRole('button', { name: 'Not now', exact: true })
    const [copyBox, dismissBox] = await Promise.all([copy.boundingBox(), dismiss.boundingBox()])
    expect(dismissBox!.y).toBe(copyBox!.y)
    expect(dismissBox!.x).toBeGreaterThan(copyBox!.x + copyBox!.width)

    await card.getByRole('button', { name: 'Type it in a terminal', exact: true }).click()
    await expect(page.locator('.terminal-pane')).toBeVisible()
    await expect.poll(() => pendingInputs(page)).toContain('echo needs-you')

    await expect(card.locator('.needs-you-card-title'))
      .toHaveText('Review it, then press Enter in the terminal')

    await page.locator('.terminal-pane .xterm-helper-textarea').press('Enter')
    await expect.poll(() => pendingInputs(page)).toEqual([''])

    const continued = page.waitForResponse(response =>
      /\/actions\/[^/]+\/continue$/.test(response.url()) && response.request().method() === 'POST',
    )
    await card.getByRole('button', { name: 'I ran it', exact: true }).click()
    await expect(card).toHaveCount(0)
    expect((await continued).ok()).toBe(true)
    await expect(page.locator('.terminal-pane')).toBeHidden()
    await expect.poll(() => pendingInputs(page)).toEqual([''])
  })

  test('shows markup in a command as text, never as an element', async ({ page }, testInfo) => {
    await isolate(page, `needs-you-command-markup-${testInfo.workerIndex}`)
    await raiseCommand(page, '<img src=x onerror=alert(1)>')
    await boot(page, CHAT_PATH, COMPOSER)

    const card = page.locator('.needs-you-card')
    await expect(card.locator('.needs-you-command-text code')).toHaveText('<img src=x onerror=alert(1)>')
    await expect(card.locator('img')).toHaveCount(0)
  })
})

for (const { width, height, mobile } of [
  { width: 1440, height: 900, mobile: false },
  { width: 390, height: 844, mobile: true },
]) {
  test.describe(`a suggested command at ${width}px`, () => {
    test.use({ viewport: { width, height }, hasTouch: mobile, isMobile: mobile })

    test('Home keeps microphone review inside the chat row', async ({ page }, testInfo) => {
      await isolate(page, `home-mic-${width}-${testInfo.workerIndex}`)
      await page.emulateMedia({ colorScheme: 'dark' })
      await page.request.post('/__fixture__/inbox', { data: { chats: {
        [CHAT_ID]: { title: 'Ciao release 2.3', last_activity_at: new Date().toISOString() },
      } } })
      await page.request.post('/__fixture__/chat-action', { data: {
        chat_id: CHAT_ID, kind: 'system_setting', params: { setting: 'microphone' },
      } })
      await boot(page, '/', '.home-command-review')
      const row = page.getByRole('button', { name: /Review Microphone/ })
      await settled(row)
      const line = page.locator('.chat-line').filter({ has: row })
      await expect(line.locator('button:not(.home-chat-action, .item-menu-trigger)')).toHaveCount(1)
      const trigger = line.locator('.item-menu-trigger')
      if (mobile) {
        await expect(trigger).toHaveCSS('opacity', '0')
        await expect(trigger).toHaveCSS('pointer-events', 'none')
        await expect(trigger).toHaveAttribute('aria-label', 'More actions for Ciao release 2.3')
      } else {
        await expect(trigger).toHaveCount(0)
      }
      expect(await row.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
      await page.locator('.home-tier--needsYou').screenshot({ path: testInfo.outputPath(`mic-${width}.png`) })
      if (mobile) await row.tap()
      else await row.press('Enter')
      await expect(page).toHaveURL(new RegExp(`${CHAT_PATH}$`))
      await expect(page.locator('.needs-you-card-title')).toContainText('Microphone')
    })

    test('Home opens the command for review without typing or accepting it', async ({ page }, testInfo) => {
      await isolate(page, `home-command-${width}-${testInfo.workerIndex}`)
      await page.emulateMedia({ colorScheme: 'dark' })
      const outcome = mobile ? 'needs_input' : 'blocked'
      await page.request.post('/__fixture__/inbox', { data: {
        chats: {
          [CHAT_ID]: { title: 'Ciao release 2.3', last_activity_at: new Date().toISOString(), schedule_id: 'alpha-daily-brief' },
        },
        tasks: { alpha: [{
          id: 'release', title: 'Release', status: 'in_progress', assignee: 'agent', chat_id: CHAT_ID,
          attempt_id: 'attempt', live_attempt_id: 'attempt', attempt_state: 'needs_you', attempt_outcome: outcome,
        }] },
      } })
      await raiseCommand(page, 'echo review-only')
      const writes: string[] = []
      page.on('request', request => {
        if (request.method() === 'POST' && request.url().includes('/actions/')) writes.push(request.url())
      })
      await boot(page, '/', '.home-command-review')
      const row = page.getByRole('button', { name: /Review command/ })
      await settled(row)
      await expect(row).toContainText('Ciao release 2.3')
      await expect(row.locator('.home-chat-status')).toHaveText(outcome.replace('_', ' '))
      const review = row.locator('.home-command-review')
      const project = (await row.locator('.home-chat-project').boundingBox())!
      const label = (await review.boundingBox())!
      expect((await row.boundingBox())!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR)
      if (mobile) expect(label.y).toBeGreaterThanOrEqual(project.y + project.height)
      else expect(label.x).toBeGreaterThan(project.x + project.width)
      await page.locator('.home-tier--needsYou').screenshot({ path: testInfo.outputPath(`home-${width}.png`) })
      if (mobile) await review.tap()
      else await row.press('Enter')
      await expect(page).toHaveURL(new RegExp(`${CHAT_PATH}$`))
      await expect(page.locator('.needs-you-command-text code')).toHaveText('echo review-only')
      await expect(page.locator('.needs-you-card-title')).toHaveText(TITLE)
      await expect(page.locator('.needs-you-command-text code')).toBeInViewport()
      expect(await pendingInputs(page)).toEqual([])
      expect(writes).toEqual([])
    })

    test('Home reopens a typed command without running it', async ({ page }, testInfo) => {
      await isolate(page, `home-terminal-${width}-${testInfo.workerIndex}`)
      await page.emulateMedia({ colorScheme: 'dark' })
      const command = 'echo still-pending'
      await raiseCommand(page, command)
      await boot(page, CHAT_PATH, COMPOSER)
      const started = page.waitForResponse(response => response.url().endsWith('/start')
        && response.url().includes(`/chats/${CHAT_ID}/actions/`))
      await page.getByRole('button', { name: 'Type it in a terminal', exact: true }).click()
      expect((await started).ok()).toBe(true)
      await expect.poll(() => pendingInputs(page)).toEqual([command])

      await boot(page, '/', '.home-terminal-hint')
      const tier = page.locator('.home-tier--needsYou')
      const line = tier.locator('.chat-line').filter({ hasText: 'alpha first conversation' })
      const row = line.locator('.home-chat-item')
      const hint = row.locator('.home-terminal-hint')
      const time = row.locator('.list-row-sub .home-chat-time')
      const open = row.locator('.list-row-end .home-terminal-open')
      await expect(line.locator('.home-answer, .home-command-review')).toHaveCount(0)
      await expect(hint).toContainText('press Enter')
      await expect(time).toBeVisible()
      await expect(open.locator('svg')).toBeVisible()
      await expect(row).toHaveAccessibleName(/Open chat/)
      await settled(row)
      // The narrow label remains available to screen readers but takes no layout space.
      const arrow = (await open.locator('svg').boundingBox())!
      const openBox = (await open.boundingBox())!
      if (mobile) expect(openBox.width).toBeCloseTo(arrow.width)
      else expect(openBox.width).toBeGreaterThan(arrow.width)
      const titleBox = (await row.locator('.home-chat-title').boundingBox())!
      const hintBox = (await hint.boundingBox())!
      expect(hintBox.y).toBeGreaterThanOrEqual(titleBox.y + titleBox.height)
      expect((await time.boundingBox())!.y).toBeGreaterThanOrEqual(hintBox.y + hintBox.height)
      expect((await row.boundingBox())!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR)
      expect((await horizontalOverflow(page)).overflow).toBeLessThanOrEqual(0)
      await tier.screenshot({ path: testInfo.outputPath(`terminal-${width}.png`) })

      if (mobile) {
        const rowBox = (await row.boundingBox())!
        expect(openBox.x + openBox.width).toBeLessThanOrEqual(rowBox.x + rowBox.width)
        await expect(line.locator('.item-menu-trigger')).toHaveCSS('opacity', '0')
        await open.tap()
      } else {
        await row.focus()
        await expect(row).toHaveAccessibleName(/Open chat/)
        await row.press('Enter')
      }
      await expect(page).toHaveURL(new RegExp(`${CHAT_PATH}$`))
      await expect(page.locator('.needs-you-card-title')).toHaveText('Review it, then press Enter in the terminal')
      expect(await pendingInputs(page)).toEqual([command])
    })

    test('shows a banner without resizing the card', async ({ page, context }, testInfo) => {
      await isolate(page, `needs-you-command-copy-${width}-${testInfo.workerIndex}`)
      await context.grantPermissions(['clipboard-read', 'clipboard-write'])
      await raiseCommand(page, 'echo needs-you')
      await boot(page, CHAT_PATH, COMPOSER)

      const card = page.locator('.needs-you-card')
      const ran = card.getByRole('button', { name: 'I ran it', exact: true })
      await settled(card)
      await expect(ran).toBeHidden()
      const before = (await card.boundingBox())!

      await card.getByRole('button', { name: 'Copy', exact: true }).click()
      const banner = page.getByRole('status').filter({ hasText: 'Command copied' })
      await expect(banner).toBeVisible()
      await expect(card.getByRole('status')).toHaveCount(0)
      await expect(ran).toBeVisible()
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('echo needs-you')
      await settled(card)
      expect((await card.boundingBox())!.height).toBe(before.height)

      await ran.click()
      await expect(card).toHaveCount(0)
    })
  })
}

test.describe('the command card on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })

  test('offers 44px controls and does not scroll sideways', async ({ page }, testInfo) => {
    await isolate(page, `needs-you-command-phone-${testInfo.workerIndex}`)
    await raiseCommand(page, 'echo needs-you')
    await boot(page, CHAT_PATH, COMPOSER)

    const card = page.locator('.needs-you-card')
    await expect(card).toBeVisible()
    const { overflow, culprits } = await horizontalOverflow(page)
    expect(
      overflow,
      `the phone layout scrolls ${overflow}px sideways; widest unclipped: ${JSON.stringify(culprits)}`,
    ).toBeLessThanOrEqual(0)

    const controls = card.locator('button')
    const count = await controls.count()
    expect(count).toBeGreaterThan(0)
    for (let i = 0; i < count; i += 1) {
      const size = (await controls.nth(i).boundingBox())!
      expect(size.height, `control ${i} is ${size.height}px tall`).toBeGreaterThanOrEqual(TOUCH_FLOOR)
      expect(size.width, `control ${i} is ${size.width}px wide`).toBeGreaterThanOrEqual(TOUCH_FLOOR)
    }
  })
})
