import { expect, test } from '@playwright/test'
import { boot, horizontalOverflow, isolate, TOUCH_FLOOR } from '../support/app'

// Let Playwright own the delayed PATCH. WebKit can stall at startup when
// both the service worker and page routes intercept this fixture's requests.
test.use({ serviceWorkers: 'block' })

test('keyboard entry focuses the first enabled pin action even in the mount millisecond', async ({ page }, info) => {
  await isolate(page, `pin-entry-${info.workerIndex}`)
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.addInitScript(() => {
    localStorage.setItem('ciao.home.alpha.pins', '["chat:alpha-chat-1","chat:alpha-chat-2"]')
  })
  await boot(page, '/', '.home-rail .home-pins .dots')
  const trigger = page.locator('.home-pins .dots').last()
  const menu = page.getByRole('menu')
  // Force the focus event and the menu's Vue listeners to share a timestamp.
  // Browser timers and rendering continue to run.
  let now = Date.now()
  for (const key of ['Enter', 'Space', 'ArrowDown']) {
    await page.clock.setFixedTime(new Date(++now))
    await trigger.press(key)
    await expect(menu.getByRole('menuitem', { name: 'Move up' })).toBeFocused()
    // Subsequent physical key presses occur after the mount millisecond.
    await page.clock.setFixedTime(new Date(++now))
    await page.keyboard.press('ArrowDown')
    await expect(menu.getByRole('menuitem', { name: 'Remove from Home' })).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(trigger).toBeFocused()
  }
})

test('pin actions close across the dock breakpoint and return focus to visible controls', async ({ page }, info) => {
  await isolate(page, `pin-breakpoint-${info.workerIndex}`)
  const resize = (width: number) => page.setViewportSize({ width, height: 900 })
  await resize(1440)
  await page.addInitScript(() => {
    localStorage.setItem('ciao-setup-card-dismissed', '1')
    localStorage.setItem('ciao.home.alpha.pins', '["chat:alpha-chat-1","chat:alpha-chat-2"]')
  })
  await boot(page, '/', '.home-rail .home-pins')
  const pins = page.locator('.home-pins')
  const fold = pins.getByRole('button', { name: 'Pinned', exact: true })
  const dots = pins.locator('.dots').last()
  const menu = page.getByRole('menu')
  const add = pins.getByRole('button', { name: 'Add', exact: true })
  await fold.press('Enter')
  await expect(fold).toHaveAttribute('aria-expanded', 'false')
  await resize(1100)
  await pins.getByRole('button', { name: 'Expand pinned previews' }).press('Enter')
  await dots.press('Enter')
  await expect(menu.getByRole('menuitem').first()).toBeFocused()
  await resize(1440)
  await expect(fold).toHaveAttribute('aria-expanded', 'false')
  await expect(menu).toHaveCount(0)
  await expect(add).toBeFocused()
  await expect(add).toBeInViewport()

  await fold.press('Enter')
  await dots.press('Enter')
  await expect(menu.getByRole('menuitem').first()).toBeFocused()
  await resize(1100)
  await expect(page.locator('.home-main .home-pins')).toBeVisible()
  await expect(menu).toHaveCount(0)
  await expect(dots).toBeFocused()
  await expect(dots).toBeVisible()

  // Compact mode has no row triggers at all.
  await resize(1440)
  await expect(fold).toHaveAttribute('aria-expanded', 'true')
  await pins.getByRole('button', { name: 'Collapse pinned previews' }).press('Enter')
  await expect(pins.getByRole('button', { name: 'Expand pinned previews' })).toBeVisible()
  await dots.press('Enter')
  await expect(menu.getByRole('menuitem').first()).toBeFocused()
  await resize(1100)
  await expect(dots).toHaveCount(0)
  await expect(menu).toHaveCount(0)
  await expect(add).toBeFocused()
})

for (const width of [1440, 390]) {
  test(`Add stays modal across a Home resize from ${width}px`, async ({ page }, info) => {
    await isolate(page, `home-modal-${info.workerIndex}-${width}`)
    await page.setViewportSize({ width, height: 900 })
    await page.addInitScript(() => {
      localStorage.setItem('ciao-setup-card-dismissed', '1')
      localStorage.setItem('ciao-theme', window.innerWidth > 940 ? 'light' : 'dark')
    })
    const wide = '.home-rail .home-pins'
    const compact = '.home-main .home-pins'
    await boot(page, '/', width === 1440 ? wide : compact)
    const draft = page.locator('.home-intake textarea').first()
    await draft.fill('Keep this draft')
    const add = page.locator('.home-pins [aria-haspopup=dialog]')
    await add.click()
    const dialog = page.getByRole('dialog', { name: 'Add to Home' })
    const search = dialog.getByRole('searchbox')
    await search.fill('second')
    await expect(dialog.getByRole('button', { name: /alpha second conversation/ })).toBeVisible()
    await expect(search).toBeFocused()
    await expect(page.locator('dialog:modal')).toHaveCount(1)
    const next = width === 1440 ? 390 : 1440
    await page.setViewportSize({ width: next, height: 900 })
    await expect(page.locator(next === 1440 ? wide : compact)).toBeVisible()
    await expect(page.locator('dialog:modal')).toHaveCount(1)
    await expect(search).toBeFocused()
    await expect(search).toHaveValue('second')
    await expect(dialog.getByRole('button', { name: /alpha second conversation/ })).toBeVisible()
    const accent = await page.locator('#ciao-app').evaluate(el => getComputedStyle(el).getPropertyValue('--accent'))
    expect(await dialog.evaluate(el => getComputedStyle(el).getPropertyValue('--accent'))).toBe(accent)
    await expect(draft).toHaveValue('Keep this draft')
    await page.screenshot({ path: info.outputPath(`picker-${next}.png`) })
    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()
    await expect(add).toBeInViewport()
    await expect(add).toBeFocused()
    await expect(draft).toHaveValue('Keep this draft')
    await page.keyboard.press('2')
    await expect(page.locator('#ciao-app')).toHaveAttribute('data-workspace-name', 'beta')
    await expect(draft).toHaveValue('')
    await add.click()
    await expect(search).toHaveValue('')
    await expect(dialog.getByRole('button', { name: /beta second conversation/ })).toBeVisible()
    await expect(dialog.getByRole('button', { name: /alpha second conversation/ })).toHaveCount(0)
  })

  test(`mixed pins and the Home draft at ${width}px`, async ({ page }, info) => {
    await isolate(page, `mixed-home-${info.workerIndex}-${width}`)
    await page.setViewportSize({ width, height: 940 })
    const id = 'a'.repeat(32)
    await page.addInitScript(task => {
      localStorage.setItem('ciao-theme', window.innerWidth > 940 ? 'dark' : 'light')
      localStorage.setItem('ciao-setup-card-dismissed', '1')
      localStorage.setItem('ciao.home.alpha.pins', JSON.stringify(['artifact:weekly', `task:${task}`, 'chat:alpha-chat-2']))
    }, id)
    await page.route('**/api/memory/unsure?workspace=alpha', route => route.fulfill({ json: {
      workspace: 'alpha', path: 'Workspace/Unsure.md', found: true, items: [], counts: { waiting: 2, ticked: 0 },
    } }))
    await page.route('**/api/tasks?workspace=alpha', route => route.fulfill({ json: {
      tasks: [{ id, title: 'Check the launch plan', status: 'in_review', project_id: 'alpha-general', revision: '1' }],
    } }))
    await page.route('**/api/artifacts?workspace=alpha', route => route.fulfill({ json: {
      artifacts: [{ id: 'weekly', title: 'Weekly orders', saved: true, updated_at: new Date().toISOString() }],
    } }))
    let releaseChats!: () => void
    const chatsHeld = new Promise<void>(resolve => { releaseChats = resolve })
    await page.route(/\/api\/chats(?:\?.*)?$/, async route => {
      await chatsHeld
      const response = await route.fetch()
      const rows = await response.json()
      const first = rows.find((row: { chat_id: string }) => row.chat_id === 'alpha-chat-1')
      first.title = 'Review the order history'
      first.last_snippet = 'Sunday led the week with 96 orders.'
      first.last_activity_at = first.last_read_at = new Date().toISOString()
      rows.push({ ...first, chat_id: 'alpha-chat-10', title: 'Prepare the sales report', pending_question: JSON.stringify({
        questions: [{ question: 'Should I include returns in the weekly totals?\nThis changes the monthly comparison too.\nOnly confirmed refunds will count.', options: [{ label: 'Include returns' }] }],
      }) })
      await route.fulfill({ json: rows })
    })
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    await page.route('**/HomeSurface-*.js', async route => { await held; await route.continue() })
    try {
      try {
        await boot(page, '/', '.empty-shell[aria-busy=true] .boot-pins')
        await expect(page.locator('.boot-glance')).toBeVisible()
      } finally { releaseChats() }
      // The catalog is ready, but HomeSurface is still downloading.
      await expect(page.locator('.empty-shell:not([aria-busy]) .boot-tile')).toBeVisible()
      await expect(page.locator('.boot-glance')).toBeVisible()
    } finally { release() }
    const pins = page.locator('.home-pins')
    await expect(pins.locator('article').first()).toContainText('Weekly orders')
    const question = page.locator('.home-tier--needsYou .home-chat-question')
    await expect(question).toContainText('Only confirmed refunds will count.')
    expect(await question.evaluate(el => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1)
    await expect(page.locator('.home-chat-item').filter({ hasText: 'alpha second conversation' })).toHaveCount(0)
    const draft = page.locator('.home-intake textarea').first()
    await draft.fill('Review this week’s orders')
    if (width === 390) {
      await expect(pins.locator('.more')).toBeVisible()
    } else {
      await expect(page.locator('.home-rail article')).toHaveCount(3)
    }
    const glance = page.getByRole('region', { name: 'At a glance' })
    const summary = glance.getByRole('button', { name: 'At a glance' })
    const fold = pins.getByRole('button', { name: 'Pinned', exact: true })
    const usage = glance.getByRole('link', { name: 'Usage' })
    await expect(usage).toHaveAttribute('href', '/stats')
    await expect(page.locator('.home-review-item--care')).toHaveCount(1)
    await expect(glance.locator('[data-glance="queue"]')).toBeVisible()
    await expect(page.locator('.home-today')).toHaveCount(1)
    for (const button of width === 1440 ? [fold, summary] : [summary]) {
      const box = await button.boundingBox()
      expect(box!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR)
      expect(box!.width).toBeGreaterThanOrEqual(TOUCH_FLOOR)
    }
    expect((await horizontalOverflow(page)).overflow).toBeLessThanOrEqual(0)
    await page.screenshot({ path: info.outputPath(`home-${width}.png`) })
    if (width === 1440) {
      const composerTop = () => draft.evaluate(el => el.getBoundingClientRect().top)
      const initialTop = await composerTop()
      await fold.press('Enter')
      await expect(fold).toHaveAttribute('aria-expanded', 'false')
      await expect(pins.locator('article').first()).toBeHidden()
      await expect(pins.getByRole('button', { name: 'Expand pinned previews' })).toBeHidden()
      await expect(usage).toBeVisible()
      const add = pins.getByRole('button', { name: 'Add', exact: true })
      await add.click()
      await page.getByRole('dialog', { name: 'Add to Home' }).press('Escape')
      await expect(add).toBeFocused()
      await summary.press('Space')
      await expect(usage).toBeHidden()
      await expect(glance.locator('[data-glance="queue"]')).toBeHidden()
      expect(await composerTop()).toBe(initialTop)
      await page.screenshot({ path: info.outputPath('home-folded.png') })
      await draft.focus()
      await page.setViewportSize({ width: 1100, height: 940 })
      await expect(page.locator('.home-main .home-pins.bar')).toBeVisible()
      await expect(pins.locator('article').first()).toBeVisible()
      await expect(draft).toBeFocused()
      await page.setViewportSize({ width, height: 940 })
      await expect(fold).toHaveAttribute('aria-expanded', 'false')
      await expect(draft).toHaveValue('Review this week’s orders')
      await fold.press('Enter')
      await expect(pins.locator('article').first()).toBeVisible()
      await expect(summary).toHaveAttribute('aria-expanded', 'false')
      await summary.press('Enter')
      await expect(usage).toBeVisible()
    } else {
      await expect(fold).toHaveCount(0)
      await usage.scrollIntoViewIfNeeded()
      await expect(usage).toBeInViewport()
      await page.screenshot({ path: info.outputPath('home-mobile-review.png') })
    }
    if (width === 390) {
      const count = await pins.locator('article').count()
      await pins.locator('.more').press('Enter')
      await expect(pins.locator('article .open').nth(count)).toBeFocused()
    }
    const titles = pins.locator('article strong')
    await expect(titles).toHaveText(['Weekly orders', 'Check the launch plan', 'alpha second conversation'])
    if (width === 1440) {
      await pins.locator('article').first().dragTo(pins.locator('article').last())
      await expect(titles.last()).toHaveText('Weekly orders')
      await pins.locator('article').last().dragTo(pins.locator('article').first())
    }
    const dots = pins.locator('.dots')
    const menu = page.getByRole('menu')
    const actions = menu.getByRole('menuitem')
    await dots.first().click()
    await expect(actions).toHaveText(['Open chat', 'Move down', 'Remove from Home'])
    await page.keyboard.press('Escape')
    await expect(dots.first()).toBeFocused()
    await page.mouse.move(0, 0)
    await dots.nth(1).scrollIntoViewIfNeeded()
    await dots.nth(1).focus()
    const before = await pins.boundingBox()
    await dots.nth(1).press('Enter')
    await expect(actions).toHaveText(['Move up', 'Move down', 'Remove from Home'])
    await expect(actions.first()).toBeFocused()
    expect(await pins.boundingBox()).toEqual(before)
    for (const item of await actions.all()) expect((await item.boundingBox())!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR)
    await expect(menu).toBeInViewport({ ratio: 1 })
    await page.screenshot({ path: info.outputPath(`pin-menu-${width}.png`) })
    await page.keyboard.press('Enter')
    await expect(titles.first()).toHaveText('Check the launch plan')
    await expect(dots.first()).toBeFocused()
    await dots.last().click()
    await expect(actions).toHaveText(['Move up', 'Remove from Home'])
    await draft.click()
    await expect(menu).toHaveCount(0)
    await expect(draft).toBeFocused()
    await dots.last().click()
    await menu.getByRole('menuitem', { name: 'Remove from Home' }).click()
    await expect(dots.last()).toBeFocused()
    await expect(page.locator('.home-chat-item').filter({ hasText: 'alpha second conversation' })).toBeVisible()
    await pins.getByRole('button', { name: 'Add', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Add to Home' })
    await dialog.getByRole('button', { name: 'Chat', exact: true }).click()
    await dialog.getByRole('searchbox').fill('second')
    await dialog.getByRole('button', { name: /alpha second conversation/ }).click()
    await expect(dialog).toBeHidden()
    await expect(titles.last()).toHaveText('alpha second conversation')
    await expect(page.locator('.chat-line').getByRole('button', { name: /^Save to Home/ })).toHaveCount(0)
    await pins.getByRole('button', { name: 'Add', exact: true }).press('Enter')
    await dialog.getByRole('button', { name: 'Chat', exact: true }).press('Enter')
    await dialog.getByRole('button', { name: /Review the order history/ }).press('Enter')
    await expect(dialog).toBeHidden()
    await expect(titles.last()).toHaveText('Review the order history')
    await expect(page.locator('.home-tier--quiet')).toHaveCount(0)
    await expect(draft).toHaveValue('Review this week’s orders')
    await draft.focus()
    await page.setViewportSize({ width: width === 390 ? 1440 : 320, height: 850 })
    await expect(page.locator(width === 390 ? '.home-rail .home-pins' : '.home-main .home-pins')).toBeVisible()
    await expect(draft).toBeFocused()
    await expect(draft).toHaveValue('Review this week’s orders')
    await expect(usage).toBeVisible()
    await expect(page.locator('.home-review-summary')).toHaveCount(1)
    await page.evaluate(() => { document.documentElement.style.fontSize = '24px' })
    expect(await pins.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  })
}

for (const width of [1440, 390]) {
  test(`pin menu flips above the last row and returns focus to Add at ${width}px`, async ({ page }, info) => {
    await isolate(page, `pin-collision-${info.workerIndex}-${width}`)
    await page.setViewportSize({ width, height: width === 390 ? 535 : 350 })
    await page.addInitScript(() => {
      localStorage.setItem('ciao-theme', innerWidth === 390 ? 'dark' : 'light')
      localStorage.setItem('ciao-setup-card-dismissed', '1')
      localStorage.setItem('ciao.home.alpha.expanded', String(innerWidth === 390))
      localStorage.setItem('ciao.home.alpha.pins', '["chat:alpha-chat-1","task:launch","chat:alpha-chat-2"]')
    })
    await page.route('**/api/tasks?workspace=alpha', route => route.fulfill({ json: {
      tasks: [{ id: 'launch', title: 'Check the launch plan', status: 'in_review', project_id: 'alpha-general', revision: '1' }],
    } }))
    await boot(page, '/', '.home-pins')
    const pins = page.locator('.home-pins')
    const dots = pins.locator('.dots')
    await expect(dots).toHaveCount(3)
    const menu = page.getByRole('menu')
    await dots.last().evaluate(el => el.scrollIntoView({ block: 'end' }))
    await dots.last().press('Enter')
    await expect(menu).toHaveAttribute('data-side', 'top')
    await expect(menu).toBeInViewport({ ratio: 1 })
    await page.screenshot({ path: info.outputPath(`pin-menu-above-${width}.png`) })
    for (const remaining of [2, 1, 0]) {
      if (remaining !== 2) await dots.last().press('Enter')
      if (!remaining) await expect(menu.getByRole('menuitem')).toHaveText(['Remove from Home'])
      await page.keyboard.press('End')
      await expect(menu.getByRole('menuitem', { name: 'Remove from Home' })).toBeFocused()
      await page.keyboard.press('Enter')
      await expect(dots).toHaveCount(remaining)
      await expect(remaining ? dots.last() : pins.getByRole('button', { name: 'Add', exact: true })).toBeFocused()
    }
  })
}

for (const success of [true, false]) {
  test(`late save ${success ? 'success' : 'failure'} leaves a reopened Home picker alone`, async ({ page }, info) => {
    await isolate(page, `art-late-${info.workerIndex}-${success}`)
    await page.addInitScript(() => {
      localStorage.setItem('ciao.artifacts.list', 'true')
      localStorage.setItem('ciao-setup-card-dismissed', '1')
    })
    const artifacts = ['Budget', 'Orders'].map(title => ({
      id: title.toLowerCase(), title, archived: false, saved: false, updated_at: new Date().toISOString(),
    }))
    await page.route('**/api/artifacts?workspace=alpha', route => route.fulfill({ json: { artifacts } }))
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    await page.route('**/api/artifacts/budget?workspace=alpha', async route => {
      await held
      if (!success) return route.fulfill({ status: 503, json: { detail: 'Previous save failed' } })
      artifacts[0].saved = true
      await route.fulfill({ json: artifacts[0] })
    })
    await boot(page, '/', '.home-pins [aria-haspopup=dialog]')
    const gallery = page.getByRole('region', { name: 'Pinned' })
    const add = gallery.getByRole('button', { name: 'Add', exact: true })
    const dialog = page.getByRole('dialog', { name: 'Add to Home' })
    const budget = dialog.getByRole('button', { name: /Budget/ })
    const orders = dialog.getByRole('button', { name: /Orders/ })
    const close = dialog.getByRole('button', { name: 'Close' })
    // Safari does not focus buttons on click. Keep focus elsewhere even in Chromium.
    async function openWithoutFocus() {
      await page.getByRole('button', { name: /Model for the new chat/ }).focus()
      await expect(add).not.toBeFocused()
      await add.evaluate(button => (button as HTMLButtonElement).click())
      await expect(dialog).toBeVisible()
    }
    try {
      await openWithoutFocus()
      await budget.click()
      await expect(orders).toHaveAttribute('aria-disabled', 'true')
      await close.click()
      await expect(add).toBeFocused()
      await openWithoutFocus()
      await orders.focus()
      await expect(orders).toBeFocused()
    } finally { release() }
    await expect(orders).toHaveAttribute('aria-disabled', 'false')
    await expect(orders).toBeFocused()
    await expect(dialog.getByRole('alert')).toHaveCount(0)
    await expect(budget).toHaveCount(success ? 0 : 1)
    await page.keyboard.press('Escape')
    await expect(add).toBeFocused()
    await expect(gallery.getByRole('link', { name: /Budget/ })).toHaveCount(success ? 1 : 0)
    await expect(gallery.getByRole('alert')).toHaveCount(0)
  })
}
