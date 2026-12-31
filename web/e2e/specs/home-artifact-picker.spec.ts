import { expect, test } from '@playwright/test'
import { boot, horizontalOverflow, isolate, TOUCH_FLOOR } from '../support/app'

// Let Playwright own the delayed PATCH. WebKit can stall at startup when
// both the service worker and page routes intercept this fixture's requests.
test.use({ serviceWorkers: 'block' })

test('pin titles stay fixed while actions appear and server warnings survive collapse', async ({ page }, info) => {
  await isolate(page, `home-health-${info.workerIndex}`)
  await page.setViewportSize({ width: 1440, height: 960 })
  await page.route('**/api/server/health', route => route.fulfill({ json: {
    platform: 'macos', alerts: ['cpu_high'], cpu_percent: 96, memory: null, disk: null,
    version: 'test', uptime_seconds: 600, checks: [], events: [],
  } }))
  await page.route('**/api/artifacts?workspace=alpha', route => route.fulfill({ json: {
    artifacts: ['Ciaobot', 'SquadraSmart', 'Upwordo'].map((name, i) => ({
      id: `weekly-${i}`, title: `${name} · Weekly analytics`, saved: true, updated_at: '2026-12-28T15:11:00Z',
    })),
  } }))
  await boot(page, '/', '.home-pins .dots')
  const pins = page.locator('.home-pins')
  const action = pins.locator('.dots').first()
  const title = pins.locator('strong').first()
  const warning = page.locator('.home-resource-alert a')
  await expect(warning).toContainText('Mac · CPU 96%')
  await expect(warning).toHaveAttribute('href', '/settings/advanced')
  await expect(pins.locator('time')).toHaveCount(3)
  await page.evaluate(() => document.fonts.ready.then(() => true))
  const before = await title.boundingBox()
  if (await page.evaluate(() => matchMedia('(hover: hover) and (pointer: fine) and (not (any-pointer: coarse))').matches)) {
    await page.mouse.move(0, 0)
    await expect(action).toHaveCSS('opacity', '0')
    await title.hover()
    await expect(action).toHaveCSS('opacity', '1')
    await page.mouse.move(0, 0)
  } else {
    expect((await action.boundingBox())!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR)
  }
  await action.focus()
  await expect(action).toHaveCSS('opacity', '1')
  expect(await title.boundingBox()).toEqual(before)
  await page.setViewportSize({ width: 390, height: 844 })
  await expect(pins).toBeHidden()
  await expect(page.locator('.home-today')).toBeHidden()
  await expect(warning).toBeVisible()
  await warning.click()
  await expect(page.locator('#server-health-title')).toBeVisible()
})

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

test('Home uses one sidebar card, folds At a glance when the pane stacks, and hides Pinned on phones', async ({ page }, info) => {
  await isolate(page, `home-sidebar-${info.workerIndex}`)
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.addInitScript(() => {
    localStorage.setItem('ciao-setup-card-dismissed', '1')
    localStorage.setItem('ciao.home.alpha.pins', '["chat:alpha-chat-1","chat:alpha-chat-2"]')
  })
  await boot(page, '/', '.home-rail .home-pins')
  const rail = page.locator('.home-rail')
  const pins = page.locator('.home-pins')
  const glance = page.getByRole('region', { name: 'At a glance' })
  const usage = glance.getByRole('link', { name: 'Usage' })
  const add = pins.getByRole('button', { name: 'Add', exact: true })
  const draft = page.locator('.home-intake textarea').first()

  await expect(rail).toHaveClass(/\bdocked-window\b/)
  await expect(rail.locator(':scope > .home-pins')).toBeVisible()
  await expect(rail.locator(':scope > .home-review-summary')).toBeVisible()
  await expect(page.locator('.home-rail.docked-window')).toHaveCount(1)
  await expect(rail.locator('.dock-toggle')).toHaveCount(0)
  await expect(pins.getByRole('button', { name: 'Pinned', exact: true })).toHaveCount(0)
  await expect(glance.getByRole('button', { name: 'At a glance' })).toHaveCount(0)
  await expect(usage).toBeVisible()
  // Pinned chats stay out of ordinary recents while the Pinned section is shown.
  await expect(page.locator('.home-chat-item').filter({ hasText: 'alpha second conversation' })).toHaveCount(0)

  await draft.fill('Keep this draft')
  await page.setViewportSize({ width: 1100, height: 900 })
  await expect(rail).toBeVisible()
  await expect(pins).toBeVisible()
  const glanceToggle = glance.getByRole('button', { name: 'At a glance', exact: true })
  await expect(glanceToggle).toBeVisible()
  await expect(glanceToggle).toHaveAttribute('aria-expanded', 'false')
  await expect(usage).toBeHidden()
  await expect(draft).toBeFocused()
  await expect(draft).toHaveValue('Keep this draft')
  await expect(add).toBeVisible()
  await add.click()
  await expect(page.getByRole('dialog', { name: 'Add to Home' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(add).toBeFocused()

  // On a phone the separate Pinned section disappears and its chats return to recents.
  // The remaining At a glance sidebar keeps its collapse control and starts folded.
  await page.setViewportSize({ width: 390, height: 844 })
  await expect(pins).toBeHidden()
  await expect(page.locator('.home-pins:visible')).toHaveCount(0)
  await expect(rail.locator(':scope > .home-review-summary')).toBeVisible()
  await expect(page.locator('.home-chat-item').filter({ hasText: 'alpha second conversation' })).toBeVisible()
  await expect(draft).toHaveValue('Keep this draft')
  const phoneToggle = glance.getByRole('button', { name: 'At a glance', exact: true })
  await expect(phoneToggle).toBeVisible()
  await expect(phoneToggle).toHaveAttribute('aria-expanded', 'false')
  await expect(usage).toBeHidden()
  await page.screenshot({ path: info.outputPath('home-phone-single-sidebar.png') })
  await phoneToggle.press('Enter')
  await expect(phoneToggle).toHaveAttribute('aria-expanded', 'true')
  await usage.scrollIntoViewIfNeeded()
  await expect(usage).toBeInViewport()
  expect((await horizontalOverflow(page)).overflow).toBeLessThanOrEqual(0)
  await page.screenshot({ path: info.outputPath('home-phone-sidebar-expanded.png') })

  await page.setViewportSize({ width: 1440, height: 900 })
  await expect(pins).toBeVisible()
  await expect(glance.getByRole('button', { name: 'At a glance', exact: true })).toHaveCount(0)
  await expect(usage).toBeVisible()
  await expect(page.locator('.home-chat-item').filter({ hasText: 'alpha second conversation' })).toHaveCount(0)
})

for (const width of [1440, 1100]) {
  test(`Add stays modal across a Home resize from ${width}px`, async ({ page }, info) => {
    await isolate(page, `home-modal-${info.workerIndex}-${width}`)
    await page.setViewportSize({ width, height: 900 })
    await page.addInitScript(() => {
      localStorage.setItem('ciao-setup-card-dismissed', '1')
      localStorage.setItem('ciao-theme', window.innerWidth > 940 ? 'light' : 'dark')
    })
    await boot(page, '/', '.home-rail .home-pins')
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
    const next = width === 1440 ? 1100 : 1440
    await page.setViewportSize({ width: next, height: 900 })
    await expect(page.locator('.home-rail .home-pins')).toBeVisible()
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
}

test('mixed pins and the Home draft share the single sidebar without folding', async ({ page }, info) => {
  await isolate(page, `mixed-home-${info.workerIndex}`)
  await page.setViewportSize({ width: 1440, height: 940 })
  const id = 'a'.repeat(32)
  await page.addInitScript(task => {
    localStorage.setItem('ciao-theme', 'dark')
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
      await expect(page.locator('.boot-rail .boot-glance')).toBeVisible()
    } finally { releaseChats() }
    // The catalog is ready, but HomeSurface is still downloading.
    await expect(page.locator('.empty-shell:not([aria-busy]) .boot-tile')).toBeVisible()
    await expect(page.locator('.boot-glance')).toBeVisible()
  } finally { release() }
  const rail = page.locator('.home-rail')
  const pins = rail.locator('.home-pins')
  await expect(rail.locator(':scope > .home-pins')).toBeVisible()
  await expect(pins.locator('article').first()).toContainText('Weekly orders')
  const question = page.locator('.home-tier--needsYou .home-chat-question')
  await expect(question).toContainText('Only confirmed refunds will count.')
  expect(await question.evaluate(el => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1)
  await expect(page.locator('.home-chat-item').filter({ hasText: 'alpha second conversation' })).toHaveCount(0)
  const draft = page.locator('.home-intake textarea').first()
  await draft.fill('Review this week’s orders')
  await expect(rail.locator('article')).toHaveCount(3)
  const glance = page.getByRole('region', { name: 'At a glance' })
  const usage = glance.getByRole('link', { name: 'Usage' })
  await expect(usage).toHaveAttribute('href', '/stats?range=today')
  await expect(page.locator('.home-review-item--care')).toHaveCount(1)
  await expect(glance.locator('[data-glance="queue"]')).toBeVisible()
  await expect(page.locator('.home-today')).toHaveCount(1)
  await expect(pins.getByRole('heading', { name: 'Pinned' })).toBeVisible()
  const headBox = await pins.locator('.home-pins-head').boundingBox()
  expect(headBox!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR)
  expect((await horizontalOverflow(page)).overflow).toBeLessThanOrEqual(0)
  await page.screenshot({ path: info.outputPath('home-single-sidebar-1440.png') })
  await draft.focus()
  await page.setViewportSize({ width: 1100, height: 940 })
  await expect(rail.locator(':scope > .home-pins')).toBeVisible()
  await expect(rail.locator(':scope > .home-review-summary')).toBeVisible()
  await expect(pins.locator('article').first()).toBeVisible()
  await expect(draft).toBeFocused()
  await expect(draft).toHaveValue('Review this week’s orders')
  await page.setViewportSize({ width: 1440, height: 940 })
  await expect(draft).toHaveValue('Review this week’s orders')
  await expect(usage).toBeVisible()
  const titles = pins.locator('article strong')
  await expect(titles).toHaveText(['Weekly orders', 'Check the launch plan', 'alpha second conversation'])
  await pins.locator('article').first().dragTo(pins.locator('article').last())
  await expect(titles.last()).toHaveText('Weekly orders')
  await pins.locator('article').last().dragTo(pins.locator('article').first())
  const dots = pins.locator('.dots')
  const menu = page.getByRole('menu')
  const actions = menu.getByRole('menuitem')
  await dots.first().click()
  await expect(actions).toHaveText(['Manage', 'Move down', 'Remove from Home'])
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
  await page.screenshot({ path: info.outputPath('pin-menu-1440.png') })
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
  await page.setViewportSize({ width: 320, height: 850 })
  await expect(pins).toBeHidden()
  await expect(draft).toBeFocused()
  await expect(draft).toHaveValue('Review this week’s orders')
  const phoneToggle = glance.getByRole('button', { name: 'At a glance', exact: true })
  await expect(phoneToggle).toHaveAttribute('aria-expanded', 'false')
  await expect(usage).toBeHidden()
  await expect(page.locator('.home-review-summary')).toHaveCount(1)
  await phoneToggle.press('Enter')
  await expect(phoneToggle).toHaveAttribute('aria-expanded', 'true')
  await expect(usage).toBeVisible()
  await page.setViewportSize({ width: 1440, height: 940 })
  await expect(glance.getByRole('button', { name: 'At a glance', exact: true })).toHaveCount(0)
  await expect(usage).toBeVisible()
  await page.evaluate(() => { document.documentElement.style.fontSize = '24px' })
  expect(await pins.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
})

test('pin menu flips above the last row and returns focus to Add', async ({ page }, info) => {
  await isolate(page, `pin-collision-${info.workerIndex}`)
  await page.setViewportSize({ width: 1440, height: 350 })
  await page.addInitScript(() => {
    localStorage.setItem('ciao-theme', 'light')
    localStorage.setItem('ciao-setup-card-dismissed', '1')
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
  await page.screenshot({ path: info.outputPath('pin-menu-above.png') })
  for (const remaining of [2, 1, 0]) {
    if (remaining !== 2) await dots.last().press('Enter')
    if (!remaining) await expect(menu.getByRole('menuitem')).toHaveText(['Remove from Home'])
    await page.keyboard.press('End')
    await expect(menu.getByRole('menuitem', { name: 'Remove from Home' })).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(dots).toHaveCount(remaining)
    await expect(remaining ? dots.last() : pins.getByRole('button', { name: 'Pin something' })).toBeFocused()
  }
})

for (const success of [true, false]) {
  test(`late save ${success ? 'success' : 'failure'} leaves a reopened Home picker alone`, async ({ page }, info) => {
    await isolate(page, `art-late-${info.workerIndex}-${success}`)
    await page.addInitScript(() => {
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
    const add = gallery.locator('[aria-haspopup=dialog]')
    await expect(add).toHaveAccessibleName('Pin something')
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
