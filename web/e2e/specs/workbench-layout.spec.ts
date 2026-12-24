import { expect, test, type Page } from '@playwright/test'
import { boot, COMPOSER, horizontalOverflow, isolate, quiesce, seedInbox, TOUCH_FLOOR } from '../support/app'

/**
 * #2274: the Chat details rail is docked from a ResizeObserver on
 * `.chat-panel` (ChatPanel's `isWidePane`), not from the viewport itself. A
 * resize therefore changes the pane width in one frame and removes the rail a
 * task later, and two separate `boundingBox()` round-trips can land on either
 * side of that: at 390 the transcript measured 352px narrower than the
 * composer (the docked rail's 320px plus its 32px gap), which is the number CI
 * reported.
 *
 * `HOLD_CHAT_PANEL_OBSERVER` holds only that one callback, leaving every other
 * ResizeObserver on the page alone, so a test can resize while the rail is
 * certain to still be docked and release it at the point it wants to study.
 */
const HOLD_CHAT_PANEL_OBSERVER = () => {
  const Native = window.ResizeObserver
  const held: Array<() => void> = []
  const harness = window as unknown as { heldResizeCallbacks: () => number; releaseResize: () => void }
  harness.heldResizeCallbacks = () => held.length
  harness.releaseResize = () => { held.splice(0).forEach((run) => run()) }
  window.ResizeObserver = class extends Native {
    constructor(cb: ResizeObserverCallback) {
      super((entries, observer) => {
        if (!entries.some((entry) => (entry.target as Element).classList?.contains('chat-panel'))) {
          cb(entries, observer)
          return
        }
        held.push(() => cb(entries, observer))
      })
    }
  }
}

type ObserverHarness = { heldResizeCallbacks: () => number; releaseResize: () => void }

const heldResizeCallbacks = (page: Page) =>
  page.evaluate(() => (window as unknown as ObserverHarness).heldResizeCallbacks())

/** Deliver the held pane-width callback once the resize has queued one. */
async function releaseHeldResize(page: Page): Promise<void> {
  await expect.poll(() => heldResizeCallbacks(page)).toBeGreaterThan(0)
  await page.evaluate(() => (window as unknown as ObserverHarness).releaseResize())
}

/**
 * Both boxes in one page evaluation, with the rail state they were laid out
 * against. Reading them in two round-trips is what mixed the frames: the
 * browser can relayout between one call and the next.
 */
const readReadingColumn = (page: Page) => page.evaluate(() => {
  const box = (selector: string) => {
    const el = document.querySelector(selector)
    if (!el) throw new Error(`missing ${selector}`)
    const r = el.getBoundingClientRect()
    return { x: r.x, width: r.width }
  }
  return {
    transcript: box('.messages-content'),
    composer: box('.composer-surface'),
    rail: document.querySelector('.chat-panel--rail') !== null,
  }
})

interface ReadingColumnStep {
  width: number
  /** Which side of the 940px pane switch this width is on: rail docked or not. */
  rail: boolean
}

const READING_COLUMN_STEPS: ReadingColumnStep[] = [
  { width: 1440, rail: true },
  { width: 390, rail: false },
]

/**
 * Wait for the rail state this width implies, then read both boxes from one
 * frame and assert the pair. `railTimeout` bounds the rail wait so a test can
 * prove the measurement has to block on it; `onMeasured` fires once the boxes
 * have been read. Both thresholds from the original check are unchanged.
 */
async function measureReadingColumn(
  page: Page,
  step: ReadingColumnStep,
  options: { railTimeout?: number; onMeasured?: () => void } = {},
) {
  await expect(page.locator('.chat-panel--rail'), `Chat details rail at ${step.width}px`)
    .toHaveCount(step.rail ? 1 : 0, options.railTimeout ? { timeout: options.railTimeout } : undefined)
  await quiesce(page)
  const { transcript, composer, rail } = await readReadingColumn(page)
  options.onMeasured?.()
  expect(rail, `Chat details rail sampled with the boxes at ${step.width}px`).toBe(step.rail)
  expect(Math.abs(transcript.x - composer.x), `left edges at ${step.width}px`).toBeLessThanOrEqual(1)
  // A non-overlay scrollbar reserves space inside the transcript.
  expect(
    Math.abs(transcript.x + transcript.width - composer.x - composer.width),
    `right edges at ${step.width}px`,
  ).toBeLessThanOrEqual(12)
  return { transcript, composer, rail }
}

/**
 * Prototype A at a desktop width: layout facts jsdom cannot see. The review
 * rail must sit beside the request column rather than under it, and the
 * sidebar's utility row and destinations must not collapse
 * back into one crowded row - which is what it did at the default 340px
 * sidebar before the rail was restacked. The Home section gaps are here for the
 * same reason: one owner for the gap between sections is a claim about real
 * boxes, and only a real layout engine can check it.
 */
test.use({ viewport: { width: 1440, height: 900 } })

async function openSidebar(page: Page): Promise<void> {
  await quiesce(page)
  if (await page.locator('.sidebar.collapsed').count()) {
    await page.getByRole('button', { name: 'Open sidebar', exact: true }).filter({ visible: true }).first().click()
  }
  await quiesce(page)
}

async function longSidebarFixture(page: Page): Promise<void> {
  await page.route('**/api/workspaces', async route => {
    const response = await route.fetch()
    const data = await response.json()
    data.workspaces.push(...Array.from({ length: 24 }, (_, i) => ({
      ...data.workspaces[0], name: `workspace-${i + 3}`,
    })))
    await route.fulfill({ response, json: data })
  })
  await page.route('**/api/vault/graph?*', async route => {
    const response = await route.fetch()
    const data = await response.json()
    data.nodes.push(...Array.from({ length: 24 }, (_, i) => ({
      ...data.nodes[0], id: `synthetic-${i}`, type: `category-${i}`, title: `Synthetic note ${i}`,
    })))
    await route.fulfill({ response, json: data })
  })
  const response = await page.request.post('/__fixture__/projects', {
    data: { projects: [
      { project_id: 'alpha-general', name: 'General', workspace: 'alpha', context: '', order: 0, is_auto: true },
      ...Array.from({ length: 35 }, (_, i) => ({
        project_id: `shell-project-${i}`, name: `Project ${i}`, workspace: 'alpha', context: '', order: i + 1,
      })),
    ] },
  })
  expect(response.ok()).toBe(true)
}

async function expectMenuWithinViewport(page: Page): Promise<void> {
  await expect.poll(() => page.locator('.workspace-scope-menu').evaluate(el => {
    const r = el.getBoundingClientRect()
    const trigger = document.querySelector('.workspace-scope-trigger')!.getBoundingClientRect()
    const vv = window.visualViewport
    const top = vv?.offsetTop ?? 0
    const bottom = top + (vv?.height ?? innerHeight)
    return r.top >= top && r.bottom <= trigger.top - 3 && trigger.bottom <= bottom
      && r.left >= 0 && r.right <= innerWidth
  })).toBe(true)
}

test.describe('sidebar shell navigation', () => {
  test.beforeEach(async ({ page }, testInfo) => {
    await isolate(page, `shell-${testInfo.workerIndex}-${testInfo.title}`)
  })

  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 450 }]) {
    test(`one context scroller and a fixed workspace footer at ${viewport.width}px`, async ({ page }, testInfo) => {
      await longSidebarFixture(page)
      await page.setViewportSize(viewport)
      await boot(page)
      await openSidebar(page)
      const context = page.locator('.sidebar-context')
      const trigger = page.locator('.workspace-scope-trigger')
      for (const [path, ready] of [
        ['/', '.project-header'],
        ...(viewport.width >= 768 ? [['/settings', '.settings-nav-list']] : []),
        ['/memory/map', '.mm-sidebar-scroll .mm-chip'],
      ]) {
        if (path !== '/') {
          // The finite Settings index fits a 900px pane. A short pane makes
          // its complete real index overflow without inventing extra links.
          await page.setViewportSize({ ...viewport, height: path.includes('settings') ? 450 : viewport.height })
          await page.goto(path)
          // Context rows can be hidden by the initially collapsed phone drawer.
          await expect(page.locator('.startup-overlay')).toHaveCount(0)
          await openSidebar(page)
          await expect(page.locator(ready).first()).toBeVisible()
        }
        await quiesce(page)
        const y = (await trigger.boundingBox())!.y
        await expect.poll(() => context.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true)
        await context.evaluate(el => { el.scrollTop = el.scrollHeight })
        expect((await trigger.boundingBox())!.y).toBeCloseTo(y, 1)
        expect(await page.locator('.sidebar').evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0)
        expect(await context.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0)
        if (path.includes('settings')) {
          // Help and resources follow the workspace links in the Settings index.
          await expect(context.locator('.settings-nav-list a').last()).toBeInViewport()
          const last = context.locator('.settings-nav-item[href^="/settings"]').last()
          await last.scrollIntoViewIfNeeded()
          await expect(last).toBeInViewport()
          const href = await last.getAttribute('href')
          await last.click()
          await expect(page).toHaveURL(new RegExp(`${href}$`))
          await openSidebar(page)
          expect((await trigger.boundingBox())!.y).toBeCloseTo(y, 1)
        }
        if (path.includes('memory')) {
          expect(await context.locator('.memory-nav-list').count()).toBe(1)
          expect(await context.locator('.mm-sidebar-scroll').count()).toBe(1)
          const last = context.locator('.mm-chip').last()
          await last.click()
          await expect(last).toHaveClass(/\boff\b/)
          expect((await trigger.boundingBox())!.y).toBeCloseTo(y, 1)
          await context.evaluate(el => { el.scrollTop = 0 })
          await expect(context.locator('.memory-nav-item').first()).toBeInViewport()
        }
        await page.screenshot({ path: testInfo.outputPath(`${viewport.width}-${path.includes('settings') ? 'settings' : path.includes('memory') ? 'memory' : 'home'}.png`) })
      }
    })

    test(`workspace menu stays upward, scrollable and keyboard reachable at ${viewport.width}px`, async ({ page }, testInfo) => {
      await longSidebarFixture(page)
      await page.setViewportSize(viewport)
      await boot(page)
      await openSidebar(page)
      const trigger = page.locator('.workspace-scope-trigger')
      await trigger.click()
      const menu = page.locator('.workspace-scope-menu')
      const items = menu.getByRole('menuitem')
      await expect(items.first()).toBeFocused()
      await expectMenuWithinViewport(page)
      expect(await menu.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true)
      await page.keyboard.press('End')
      await expect(items.last()).toBeFocused()
      await expect(items.last()).toBeInViewport()
      expect(await menu.evaluate(el => el.scrollTop)).toBeGreaterThan(0)
      await page.keyboard.press('Home')
      await expect(items.first()).toBeFocused()
      await expect(items.first()).toBeInViewport()
      expect(await menu.evaluate(el => el.scrollTop)).toBe(0)
      await page.screenshot({ path: testInfo.outputPath(`menu-${viewport.width}.png`) })
      const oldTrigger = (await trigger.boundingBox())!
      await page.evaluate(() => {
        const viewport = window.visualViewport!
        Object.defineProperty(viewport, 'height', { configurable: true, value: viewport.height / 2 })
        viewport.dispatchEvent(new Event('scroll'))
      })
      expect(oldTrigger.y).toBeGreaterThan(viewport.height / 2)
      await expectMenuWithinViewport(page)
      await page.keyboard.press('End')
      await expect(items.last()).toBeInViewport()
      await page.evaluate(() => {
        Reflect.deleteProperty(window.visualViewport!, 'height')
        window.visualViewport!.dispatchEvent(new Event('scroll'))
      })
      await page.setViewportSize({ width: viewport.width, height: 320 })
      await expectMenuWithinViewport(page)
      expect(await page.locator('.sidebar-context').evaluate(el => el.clientHeight)).toBeGreaterThanOrEqual(TOUCH_FLOOR)
      expect(await page.locator('.sidebar-header').evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true)
      await page.keyboard.press('End')
      await expect(items.last()).toBeFocused()
      await expect(items.last()).toBeInViewport()
      await page.keyboard.press('Home')
      await expect(items.first()).toBeInViewport()
      await page.keyboard.press('Escape')
      await expect(trigger).toBeFocused()
      await expect(menu).toHaveCount(0)
      await expect(trigger).toBeInViewport()
      await trigger.click()
      await menu.hover()
      await page.mouse.wheel(0, 10000)
      await expect(items.last()).toBeInViewport()
      await menu.locator('.workspace-scope-link').click()
      await expect(page).toHaveURL(/\/settings\/workspace$/)
      if (viewport.width > 768) {
        await page.getByRole('button', { name: 'Collapse sidebar', exact: true }).click()
        await expect(trigger).toHaveCount(0)
        await openSidebar(page)
        await expect(trigger).toBeInViewport()
      }
    })
  }

  test('the new-chat picker keeps a long project list inside the window', async ({ page }) => {
    await longSidebarFixture(page)
    await boot(page)
    const trigger = page.getByRole('button', { name: /^Choose a project for the new chat/ })
    const dialog = page.getByRole('dialog', { name: 'New chat' })
    const projects = dialog.getByRole('listbox')
    const first = projects.getByRole('option', { name: 'General' })
    const last = projects.getByRole('option', { name: 'Project 34' })

    for (const viewport of [{ width: 1280, height: 720 }, { width: 390, height: 430 }]) {
      await page.setViewportSize(viewport)
      await trigger.click()
      await expect(first).toBeFocused()
      const bounds = (await dialog.boundingBox())!
      expect(bounds.y).toBeGreaterThan(0)
      expect(bounds.y + bounds.height).toBeLessThan(viewport.height)
      expect(bounds.x).toBeGreaterThan(0)
      expect(bounds.x + bounds.width).toBeLessThan(viewport.width)
      if (viewport.width === 1280) expect(bounds.width).toBeGreaterThanOrEqual(520)
      await expect(last).not.toBeInViewport()

      await page.keyboard.press('ArrowUp')
      await expect(last).toBeFocused()
      await expect(last).toBeInViewport({ ratio: 1 })
      await expect(dialog.getByText('New chat', { exact: true })).toBeInViewport({ ratio: 1 })
      await expect(projects.evaluate(el => el.scrollTop)).resolves.toBeGreaterThan(0)
      await page.keyboard.press('ArrowDown')
      await expect(first).toBeInViewport({ ratio: 1 })

      await page.keyboard.press('Escape')
      await expect(trigger).toBeFocused()
    }

    await trigger.click()
    await projects.hover()
    const selected = projects.getByRole('option', { selected: true })
    const selectedProject = await selected.textContent()
    await page.mouse.wheel(0, 3000)
    await expect(last).toBeInViewport({ ratio: 1 })
    expect(await selected.textContent()).toBe(selectedProject)
    await expect(dialog.getByText('New chat', { exact: true })).toBeInViewport({ ratio: 1 })
    await last.click()
    await expect(dialog).toHaveCount(0)
    await expect(trigger).toHaveAccessibleName(/default Project 34/)
  })

  test('a touch scroll leaves the keyboard selection in the new-chat picker alone', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 430 })
    await longSidebarFixture(page)
    await boot(page)
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true })
    await page.getByRole('button', { name: /^Choose a project for the new chat/ }).click()
    const list = page.getByRole('dialog', { name: 'New chat' }).getByRole('listbox')
    const general = list.getByRole('option', { name: 'General' })
    await expect(general).toBeFocused()
    const project = (await list.getByRole('option', { name: 'Project 3', exact: true }).boundingBox())!
    const x = Math.round(project.x + project.width / 2)
    const y = Math.round(project.y + project.height / 2)
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] })
    for (const distance of [4, 20, 60, 100]) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y - distance }] })
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    await expect.poll(() => list.evaluate(el => el.scrollTop)).toBeGreaterThan(0)
    await expect(general).toBeFocused()
    await expect(general).toHaveAttribute('aria-selected', 'true')
  })

  test('Home intake and the supported new-chat chord remain available from Settings', async ({ page }) => {
    await page.route('**/api/projects/alpha-general/chats', route => route.fulfill({ json: {
      chat_id: 'home-new-chat', project_id: 'alpha-general', title: 'New Chat',
      provider: 'claude', model: 'sonnet', mode: 'default', session_id: '', created_at: '', archived: false,
    } }))
    await boot(page, '/settings/general', '.settings-nav-list')
    await page.locator('.nav-links a[href="/"]').click()
    await expect(page.locator('.home-intake-form')).toBeVisible()
    await page.getByRole('button', { name: /^Choose a project for the new chat/ }).click()
    await expect(page.getByRole('dialog', { name: 'New chat' })).toBeVisible()
    await page.getByRole('option', { name: 'General' }).click()
    const created = page.waitForRequest(request => request.method() === 'POST' && request.url().endsWith('/api/projects/alpha-general/chats'))
    await page.locator('.home-intake').getByRole('button', { name: 'New chat', exact: true }).click()
    await created
    await expect(page).toHaveURL(/\/chat\/home-new-chat$/)
    await expect(page.locator(COMPOSER)).toBeVisible()
    await page.keyboard.press('Alt+n')
    await expect(page.getByRole('dialog', { name: 'New chat' })).toBeVisible()
    await page.keyboard.press('Escape')
  })

  test('200% reflow, coarse targets and visible keyboard focus keep the footer usable', async ({ browser }, testInfo) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, hasTouch: true, reducedMotion: 'reduce', colorScheme: 'light' })
    const page = await context.newPage()
    try {
      await isolate(page, `shell-touch-${testInfo.workerIndex}`)
      await longSidebarFixture(page)
      await boot(page)
      // Same CSS viewport reflow as a 1440×900 browser window at 200%.
      await page.setViewportSize({ width: 720, height: 450 })
      await openSidebar(page)
      for (const selector of ['.nav-links a', '.workspace-scope-trigger']) {
        for (const control of await page.locator(selector).all()) {
          const box = (await control.boundingBox())!
          expect(box.height).toBeGreaterThanOrEqual(TOUCH_FLOOR)
          expect(box.width).toBeGreaterThanOrEqual(TOUCH_FLOOR)
        }
      }
      await page.locator('.workspace-scope-trigger').focus()
      await page.keyboard.press('ArrowDown')
      await expectMenuWithinViewport(page)
      for (const control of await page.locator('.workspace-scope-menu [role="menuitem"]').all()) {
        const box = (await control.boundingBox())!
        expect(box.height).toBeGreaterThanOrEqual(TOUCH_FLOOR)
        expect(box.width).toBeGreaterThanOrEqual(TOUCH_FLOOR)
      }
      const last = page.locator('.workspace-scope-menu [role="menuitem"]').last()
      await page.keyboard.press('End')
      await expect(last).toBeFocused()
      await expect(last).toBeInViewport()
      const focus = await last.evaluate(el => {
        const style = getComputedStyle(el)
        return { visible: el.matches(':focus-visible'), outline: style.outlineStyle }
      })
      expect(focus.visible).toBe(true)
      expect(focus.outline).not.toBe('none')
      await page.screenshot({ path: testInfo.outputPath('light-reduced-motion-200-percent.png') })
    } finally {
      await context.close()
    }
  })
})

test.describe('workbench layout', () => {
  test.beforeEach(async ({ page }, testInfo) => {
    // A slice per test, not per worker: opting in to housekeeping rows writes a
    // session value the fixture keeps, so a test that mutates must not share a
    // slice with one that asserts the mutation is absent.
    await isolate(page, `workbench-${testInfo.workerIndex}-${testInfo.title}`)
  })

  test('the pinned rail sits beside the command surface', async ({ page }) => {
    // One automation that failed gives the rail the one row it can show here.
    await seedInbox(page, { schedules: { 'alpha-daily-brief': { last_status: 'error' } } })
    await boot(page)
    const surface = await page.locator('.home-intake-form').boundingBox()
    const rail = await page.locator('.home-rail').boundingBox()
    expect(surface).not.toBeNull()
    expect(rail).not.toBeNull()
    expect(rail!.x).toBeGreaterThan(surface!.x + surface!.width)

    // Rows, not a card grid: each row spans the rail's width. Up-to-date
    // queues drop out. The fixture's one automation (`alpha-daily-brief`) is
    // healthy by default, and an active automation is not news, so the test
    // fails it above and that failure is the one queue row, under the
    // Workspace care line the rail always carries.
    const rows = page.locator('.home-review-item')
    await expect(rows).toHaveCount(2)
    await expect(rows.first()).toContainText('Workspace care')
    // The window insets its rows 16px and a 1px border per side.
    const list = await page.locator('.home-review-list').boundingBox()
    expect(list!.width).toBeGreaterThan(rail!.width - 40)
    for (const row of await rows.all()) {
      const box = await row.boundingBox()
      expect(box!.width).toBeGreaterThan(list!.width - 2)
    }

    await expect(page.locator('.home-rail .home-pins')).toBeVisible()
    await expect(page.locator('.home-rail .home-today')).toBeVisible()
  })

  test('the sidebar keeps navigation above the context and workspace footer', async ({ page }) => {
    await boot(page)
    const order = ['.sidebar-brand-row', '.nav-links', '.sidebar-context', '.workspace-scope-trigger']
    await expect(page.locator('.sidebar-new-chat')).toHaveCount(0)
    let previousBottom = -Infinity
    for (const selector of order) {
      const box = await page.locator(selector).first().boundingBox()
      expect(box, selector).not.toBeNull()
      expect(box!.y, `${selector} starts below the control above it`).toBeGreaterThanOrEqual(previousBottom - 0.5)
      previousBottom = box!.y + box!.height
    }
    // Every destination shows its label at the default sidebar width.
    for (const label of ['Home', 'Automations', 'Memory', 'Tasks', 'Usage', 'Settings']) {
      await expect(page.locator('.nav-links .nav-item-label', { hasText: label })).toBeVisible()
    }
  })

  test('the Chat details rail reopens without scrolling sideways', async ({ page }) => {
    // The hide button overhung the rail's right edge, so the rail was wider
    // than itself; focusing the button on reopen scrolled it sideways and cut
    // off the rail's left edge.
    await boot(page, '/chat/alpha-chat-2', COMPOSER)
    const rail = page.locator('.chat-rail')
    await page.locator('.chat-rail-hide').click()
    await expect(rail).toHaveCount(0)
    await page.locator('[aria-controls="chat-work-rail"]').first().click()
    await expect(rail).toBeVisible()
    const box = await rail.evaluate(r => ({ left: r.scrollLeft, over: r.scrollWidth - r.clientWidth }))
    expect(box).toEqual({ left: 0, over: 0 })
  })

  test('transcript and composer share a reading column at wide and narrow widths', async ({ page }) => {
    await boot(page, '/chat/alpha-chat-2', COMPOSER)
    for (const step of READING_COLUMN_STEPS) {
      await page.setViewportSize({ width: step.width, height: 900 })
      await measureReadingColumn(page, step)
    }
  })

  /**
   * #2274's regression: the pane-width observer is held, so after each resize
   * the rail is still in the previous width's state - absent at 1440 (not yet
   * docked), docked at 390 (not yet removed). That docked 390 frame is where
   * the old two-read check measured a 6px transcript against a 358px composer,
   * 352px apart, exactly the CI failure.
   *
   * The measurement is started while the observer is held. With the rail held
   * in the previous state the measurement must not settle - its own rail wait
   * is bounded here so the test observes the block instead of assuming one -
   * and no read may have happened. The release is an explicit handshake, not a
   * delay; only then does the measurement settle, read both boxes from one
   * frame, and run the original edge thresholds against the expected rail
   * state.
   */
  test('the reading column measurement waits for the Chat details rail to follow the width', async ({ page }) => {
    await page.addInitScript(HOLD_CHAT_PANEL_OBSERVER)
    await boot(page, '/chat/alpha-chat-2', COMPOSER)

    for (const step of READING_COLUMN_STEPS) {
      await page.setViewportSize({ width: step.width, height: 900 })
      await expect.poll(() => heldResizeCallbacks(page)).toBeGreaterThan(0)
      // The rail has not followed this width yet: the previous state is still
      // on screen, so the measurement below has nothing to settle on.
      await expect(page.locator('.chat-panel--rail'), `rail before the observer runs at ${step.width}px`)
        .toHaveCount(step.rail ? 0 : 1)

      let measured = false
      const blocked = await measureReadingColumn(page, step, { railTimeout: 1000, onMeasured: () => { measured = true } })
        .then(() => null, (err: Error) => err)
      expect(blocked, `the measurement settled at ${step.width}px while the rail was held`).not.toBeNull()
      expect(blocked!.message, `the measurement blocked on the rail state at ${step.width}px`)
        .toContain('.chat-panel--rail')
      expect(measured, `a measurement ran at ${step.width}px while the rail was still in the old state`).toBe(false)

      await releaseHeldResize(page)
      const read = await measureReadingColumn(page, step, { onMeasured: () => { measured = true } })
      expect(read.rail, `rail sampled with the boxes at ${step.width}px`).toBe(step.rail)
      expect(measured, `the measurement ran once the rail followed ${step.width}px`).toBe(true)
    }
  })

  test('Home separates its sections by one gap, whatever is open', async ({ page }) => {
    // Every section root on Home used to carry its own top margin, so the space
    // between the composer and whatever came next depended on which notices
    // happened to be open: 12px next to a notice, 42px down to the recent list,
    // and the two summing wherever both applied. `.home-main` owns the gap now,
    // and this measures it in a real layout engine rather than trusting the
    // stylesheet — jsdom gives every rect 0x0.
    await page.request.post('/__fixture__/needs-you')
    await boot(page, '/', '.needs-you')

    const measure = (selector: string) => page.evaluate((sel) => {
      const column = document.querySelector(sel)
      if (!column) throw new Error(`missing ${sel}`)
      const sections = Array.from(column.children).filter(
        el => el.getBoundingClientRect().height > 0,
      )
      return {
        rowGap: Number.parseFloat(getComputedStyle(column).rowGap),
        names: sections.map(el => String(el.className).split(' ')[0]),
        gaps: sections.slice(1).map((el, i) => {
          const above = sections[i].getBoundingClientRect().bottom
          return Math.round((el.getBoundingClientRect().top - above) * 100) / 100
        }),
      }
    }, selector)
    const main = await measure('.home-main')

    // "Needs you" is in the request column below the composer at every width.
    expect(main.names).toContain('needs-you')
    expect(main.names).toContain('home-intake')
    expect(main.names.indexOf('needs-you')).toBeGreaterThan(main.names.indexOf('home-intake'))
    // Every main-column boundary is the one token, not just the two ends being
    // equal, which a leftover section margin in the middle would still pass.
    expect(main.gaps).toHaveLength(main.names.length - 1)
    for (const [i, gap] of main.gaps.entries()) {
      expect(gap, `${main.names[i]} → ${main.names[i + 1]}`).toBeCloseTo(main.rowGap, 0)
    }
    // Pinned and At a glance live in one Home sidebar card, without collapse arrows.
    const rail = page.locator('.home-rail')
    await expect(rail).toHaveCount(1)
    await expect(rail).toHaveClass(/\bdocked-window\b/)
    await expect(rail.locator(':scope > .home-pins')).toBeVisible()
    await expect(rail.locator(':scope > .home-review-summary')).toBeVisible()
    await expect(rail.locator('.dock-toggle')).toHaveCount(0)
    await expect(rail.getByRole('button', { name: 'Pinned', exact: true })).toHaveCount(0)
    await expect(rail.getByRole('button', { name: 'At a glance', exact: true })).toHaveCount(0)
  })

  test('a Home section root keeps the column it is laid out in', async ({ page }) => {
    // The shared gap reset used to read `margin: 0 auto`, and its inline half is
    // not free: `.home-main` is a column flex container, so an auto inline margin
    // on a child absorbs the free space on the cross axis. The chip (the one root
    // with `align-self: flex-start`) floated to the middle of the column and the
    // setup card — a root with no width of its own — collapsed to fit its text.
    // Neither is a gap, so the gap assertions above stayed green throughout; only
    // the edges say otherwise, and only a real layout engine has them.
    await page.request.post('/__fixture__/needs-you')
    await boot(page, '/', '.needs-you')

    // Hiding a row is how the recovery chip comes to be at all.
    await page.locator('.needs-you-row').first().getByRole('button', { name: /More actions/ }).click()
    await page.getByRole('menuitem', { name: 'Hide for now' }).click()
    await expect(page.locator('.home-notice-reopen')).toBeVisible()
    await expect(page.locator('.home-setup')).toBeVisible()

    const report = await page.evaluate(() => {
      const el = document.querySelector('.home-main')!
      const rect = el.getBoundingClientRect()
      const style = getComputedStyle(el)
      const column = {
        left: rect.left + parseFloat(style.paddingLeft),
        width: rect.width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
      }
      const read = (selector: string, area: { left: number, width: number }) => {
        const r = document.querySelector(selector)!.getBoundingClientRect()
        return { offset: Math.round(r.left - area.left), width: Math.round(r.width) }
      }
      return {
        column: Math.round(column.width),
        chip: read('.home-main .home-notice-reopen', column),
        setup: read('.home-setup', column),
      }
    })
    expect(report.chip.offset, 'the chip sits on the column edge, not in its middle').toBe(0)
    expect(report.setup, 'the setup card is as wide as the column').toEqual({ offset: 0, width: report.column })
  })

  test('a Home with no housekeeping rows has no phantom gap for them', async ({ page }) => {
    // The list renders nothing at all when it has no rows, so the gap the
    // layout reserves must not survive it: a doubled gap above the recent list
    // is the exact artefact a margin-only reset leaves behind.
    await boot(page, '/', '.home-intake')
    await expect(page.locator('.needs-you')).toHaveCount(0)

    const report = await page.evaluate(() => {
      const main = document.querySelector('.home-main')!
      const sections = Array.from(main.children).filter(
        el => el.getBoundingClientRect().height > 0,
      )
      return {
        rowGap: Number.parseFloat(getComputedStyle(main).rowGap),
        names: sections.map(el => String(el.className).split(' ')[0]),
        gaps: sections.slice(1).map((el, i) =>
          Math.round((el.getBoundingClientRect().top - sections[i].getBoundingClientRect().bottom) * 100) / 100),
      }
    })
    expect(report.names.length).toBeGreaterThan(1)
    for (const [i, gap] of report.gaps.entries()) {
      expect(gap, `${report.names[i]} → ${report.names[i + 1]}`).toBeCloseTo(report.rowGap, 0)
    }
  })

  test('"Needs you" sits below the composer, fits the column and keeps its spacing tokens', async ({ page }) => {
    await page.request.post('/__fixture__/needs-you')
    await boot(page, '/', '.needs-you')
    await expect(page.locator('.home-main .needs-you')).toBeVisible()
    await expect(page.locator('.home-rail .needs-you')).toHaveCount(0)

    const group = (await page.locator('.needs-you').boundingBox())!
    const form = (await page.locator('.home-intake-form').boundingBox())!
    const columnWidth = await page.locator('.home-main').evaluate(el => {
      const rect = el.getBoundingClientRect()
      const style = getComputedStyle(el)
      return rect.width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
    })
    expect(group.y).toBeGreaterThanOrEqual(form.y + form.height)
    expect(group.width).toBeGreaterThan(columnWidth - 2)

    const overflow = await page.locator('.home-main').evaluate(r => r.scrollWidth - r.clientWidth)
    expect(overflow).toBeLessThanOrEqual(0)

    // Every control is a 44px target and no two are closer than 8px; the lead
    // buttons share one width.
    const report = await page.locator('.needs-you-row').evaluateAll(list => list.map((row) => {
      const controls = Array.from(row.querySelectorAll('button, a')).map(el => el.getBoundingClientRect())
      const lead = row.querySelector('.needs-you-primary button, .needs-you-primary a')!.getBoundingClientRect()
      return {
        heights: controls.map(c => Math.round(c.height)),
        gaps: controls.slice(1).map((c, i) => Math.round(c.left - controls[i].right)),
        lead: Math.round(lead.width),
      }
    }))
    expect(report.length).toBeGreaterThan(0)
    for (const row of report) {
      for (const h of row.heights) expect(h).toBeGreaterThanOrEqual(TOUCH_FLOOR)
      for (const g of row.gaps) expect(g).toBeGreaterThanOrEqual(8)
    }
    expect(new Set(report.map(r => r.lead)).size).toBe(1)
  })

  test('"Needs you" stays below the composer when the pane narrows past 940px', async ({ page }) => {
    await page.request.post('/__fixture__/needs-you')
    await boot(page, '/', '.needs-you')
    await page.setViewportSize({ width: 900, height: 900 })
    await expect(page.locator('.home-main .needs-you')).toBeVisible()
    const group = (await page.locator('.needs-you').boundingBox())!
    const form = (await page.locator('.home-intake-form').boundingBox())!
    expect(group.y).toBeGreaterThanOrEqual(form.y + form.height)
  })

  test('Home is top-aligned and the composer is stable once the first load has settled', async ({ page }) => {
    await page.request.post('/__fixture__/needs-you')
    await boot(page, '/', '.needs-you')
    const form = page.locator('.home-intake-form')
    const settled = (await form.boundingBox())!
    // Poll the composer's y over a short window: it must never leave `settled`.
    const expectComposerStill = async (windowMs: number) => {
      const until = Date.now() + windowMs
      do {
        expect((await form.boundingBox())!.y).toBeCloseTo(settled.y, 0)
        await page.waitForTimeout(50)
      } while (Date.now() < until)
    }
    // The list is already in place; nothing arrives later to push the composer.
    await expectComposerStill(1500)
    // Re-reading the data (the 60s poll, a focus) does not move it either.
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await expectComposerStill(500)

    // Top-aligned: the content starts at the top of the pane, not centred in it.
    const pane = (await page.locator('.empty-state').boundingBox())!
    const bench = (await page.locator('.home-workbench').boundingBox())!
    expect(bench.y - pane.y).toBeLessThan(80)
    await expect(page.getByRole('button', { name: /^\+ .* chat$/ })).toHaveCount(0)
  })

  test('the selected chat row is marked by its fill, not by an accent bar', async ({ page }) => {
    await boot(page, '/chat/alpha-chat-1', COMPOSER)

    // The rail's selection is the filled row plus the brighter label. It also
    // carried a 2px accent bar down its left edge, which said the same thing a
    // second time and was the only place the workspace accent bled into a list
    // it did not belong to.
    const [selected, other] = await page.evaluate(() => {
      const rows = Array.from(document.querySelectorAll('.chat-item'))
      const read = (el: Element) => {
        const cs = getComputedStyle(el)
        return { background: cs.backgroundColor, color: cs.color, shadow: cs.boxShadow }
      }
      return [read(rows.find(r => r.classList.contains('active'))!), read(rows.find(r => !r.classList.contains('active'))!)]
    })
    expect(selected.shadow, 'the selected row still paints an inset bar').toBe('none')
    expect(selected.background).not.toBe(other.background)
    expect(selected.color).not.toBe(other.color)
  })
})

/**
 * Home's section gaps at phone width. The same three boxes, the same one token,
 * on the layout that stacks the rail under the column — a `margin-top` on the
 * recent list that the shared gap also applies would show up here as a double.
 */
test.describe('home section gaps on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 } })

  test.beforeEach(async ({ page }, testInfo) => {
    await isolate(page, `homegaps-${testInfo.workerIndex}`)
  })

  test('one gap between every section, at both widths', async ({ page }) => {
    await page.request.post('/__fixture__/needs-you')
    await boot(page, '/', '.needs-you')

    const report = await page.evaluate(() => {
      const main = document.querySelector('.home-main')!
      const sections = Array.from(main.children).filter(
        el => el.getBoundingClientRect().height > 0,
      )
      return {
        rowGap: Number.parseFloat(getComputedStyle(main).rowGap),
        names: sections.map(el => String(el.className).split(' ')[0]),
        gaps: sections.slice(1).map((el, i) =>
          Math.round((el.getBoundingClientRect().top - sections[i].getBoundingClientRect().bottom) * 100) / 100),
      }
    })
    expect(report.names).toContain('needs-you')
    expect(report.gaps).toHaveLength(report.names.length - 1)
    for (const [i, gap] of report.gaps.entries()) {
      expect(gap, `${report.names[i]} → ${report.names[i + 1]}`).toBeCloseTo(report.rowGap, 0)
    }
    expect(report.rowGap).toBeGreaterThan(0)

    // On a phone the list follows the composer and sits
    // above the chat list, so the 44px controls inside it never overflow.
    await expect(page.locator('.home-rail .needs-you')).toHaveCount(0)
    const intake = (await page.locator('.home-intake').boundingBox())!
    const group = (await page.locator('.needs-you').boundingBox())!
    const recent = (await page.locator('.home-recent').boundingBox())!
    expect(group.y).toBeGreaterThanOrEqual(intake.y + intake.height)
    expect(intake.y).toBeLessThan(recent.y)
    expect(await page.locator('.home-main').evaluate(r => r.scrollWidth - r.clientWidth)).toBeLessThanOrEqual(0)
  })
})

/**
 * Between 600 and 768px of viewport the phone header and the desktop header both
 * matched at once: the phone grid puts the hamburger in column 1, and the
 * desktop rule promoted the page tag to a visible left-hand title in column 1 -
 * where `chat-pane` is the whole viewport, because the sidebar is a fixed
 * drawer. The two printed on top of each other, at exactly the widths where the
 * phone layout had just been given room to breathe. jsdom cannot see it (every
 * box is 0x0), so it is asserted here rather than in a component test.
 */
test.describe('pane header at a narrow desktop window', () => {
  test.use({ viewport: { width: 700, height: 900 }, isMobile: false, hasTouch: false })

  test.beforeEach(async ({ page }, testInfo) => {
    await isolate(page, `hdr-${testInfo.workerIndex}`)
  })

  test('no two header regions share a grid cell', async ({ page }) => {
    await boot(page, '/', '.home-intake-form')

    const regions = await page.locator('.pane-header').evaluate((head) =>
      Array.from(head.children)
        .filter((el) => getComputedStyle(el).display !== 'none')
        .map((el) => {
          const r = el.getBoundingClientRect()
          return { name: String(el.className).split(' ')[0], x: r.x, y: r.y, right: r.right, bottom: r.bottom }
        })
        .filter((r) => r.right - r.x > 1 && r.bottom - r.y > 1),
    )
    // Without this the loop below would pass on a header that rendered nothing.
    expect(regions.map((r) => r.name)).toEqual(expect.arrayContaining(['header-lead', 'header-trail']))
    await expect(page.getByRole('button', { name: 'Open sidebar', exact: true })).toBeVisible()
    await expect(page.locator('.pane-header .notif-bell')).toBeVisible()

    for (let i = 0; i < regions.length; i++) {
      for (let j = i + 1; j < regions.length; j++) {
        const a = regions[i]
        const b = regions[j]
        const ox = Math.min(a.right, b.right) - Math.max(a.x, b.x)
        const oy = Math.min(a.bottom, b.bottom) - Math.max(a.y, b.y)
        expect(
          ox > 2 && oy > 2,
          `${a.name} and ${b.name} overlap by ${Math.round(ox)}x${Math.round(oy)}px`,
        ).toBe(false)
      }
    }
  })
})

test.describe('expanded-sidebar page chrome', () => {
  test.use({ viewport: { width: 1280, height: 900 } })

  const taskId = '8'.repeat(32)
  const pages = [
    { path: '/', ready: '.home-intake-form', name: 'Home' },
    { path: '/settings', ready: '.settings-main', name: 'Settings › Preferences' },
    { path: '/stats', ready: '.usage-view', name: 'Usage' },
    { path: '/memory/categories', ready: '.memory-map', name: 'Memory · Categories' },
    { path: '/schedules', ready: '.overview-body .ov-item', name: 'Automations' },
    { path: '/tasks', ready: '.task-card[data-task-id]', name: 'Tasks' },
  ]

  test.beforeEach(async ({ page }, ti) => {
    await isolate(page, `page-chrome-${ti.workerIndex}-${ti.testId}`)
    await seedInbox(page, { tasks: { alpha: [{
      id: taskId, title: 'Prepare the offsite', status: 'backlog', project_id: '',
      due: '', assignee: 'user', chat_id: '', attempt_id: '', linked_chats: [],
      relative_path: 'Workspace/Tasks/offsite.md', revision: 'a'.repeat(64),
      created_at: '2026-01-01T09:00:00+00:00', updated_at: '2026-01-01T09:00:00+00:00',
    }] } })
  })

  for (const view of pages) {
    test(`${view.name} keeps its heading without a redundant desktop strip`, async ({ page }) => {
      await boot(page, view.path, view.ready)
      await expect(page.locator('.chat-layout')).toHaveClass(/sidebar-open/)
      const header = page.locator('.pane-header').first()
      // Role lookup excludes aria-hidden/display:none ancestors: this is still
      // the pane's semantic heading, not merely text left in the DOM.
      await expect(header.getByRole('heading', { level: 2, name: view.name, exact: true })).toHaveCount(1)
      await quiesce(page)
      const geometry = await header.evaluate(el => {
        const heading = el.querySelector('.page-tag')!
        const tag = heading.getBoundingClientRect()
        const css = getComputedStyle(heading)
        return {
          height: el.getBoundingClientRect().height, border: getComputedStyle(el).borderBottomWidth,
          tagWidth: tag.width, tagHeight: tag.height, position: css.position, clip: css.clip,
          paneWidth: el.parentElement!.getBoundingClientRect().width,
        }
      })
      expect(geometry.paneWidth).toBeGreaterThanOrEqual(600)
      expect(geometry).toMatchObject({
        border: '0px', tagWidth: 1, tagHeight: 1, position: 'absolute', clip: 'rect(0px, 0px, 0px, 0px)',
      })
      if (view.name === 'Tasks') {
        const action = header.getByRole('button', { name: 'New task', exact: true })
        expect(geometry.height).toBeGreaterThan(0)
        expect(geometry.height).toBeLessThan(61)
        const inset = await header.evaluate(el => Number.parseFloat(getComputedStyle(el).paddingRight))
        const box = (await header.boundingBox())!
        const button = (await action.boundingBox())!
        expect(box.x + box.width - button.x - button.width).toBeCloseTo(inset, 0)
        await action.focus()
        await expect(action).toBeFocused()
        await page.keyboard.press('Enter')
        await expect(page.getByRole('dialog', { name: 'New task', exact: true })).toBeVisible()
        await page.keyboard.press('Escape')
        await expect(page.getByRole('dialog', { name: 'New task', exact: true })).toBeHidden()
      } else {
        expect(geometry.height).toBe(0)
      }
      await page.getByRole('button', { name: 'Collapse sidebar', exact: true }).click()
      await quiesce(page)
      if (view.name === 'Home') {
        expect((await header.boundingBox())!.height).toBe(0)
        await expect(header.getByRole('heading', { level: 2, name: 'Home', exact: true })).toHaveCount(1)
        await expect(header.locator('.page-tag')).toHaveCSS('position', 'absolute')
        await expect(header.locator('.page-tag')).toHaveCSS('clip', 'rect(0px, 0px, 0px, 0px)')
        await expect(header.locator('.page-tag')).toHaveCSS('width', '1px')
        await expect(header.locator('.page-tag')).toHaveCSS('height', '1px')
      } else {
        expect((await header.boundingBox())!.height).toBe(61)
        await expect(header.locator('.page-tag')).toHaveCSS('position', 'static')
      }
      await page.getByRole('button', { name: 'Open sidebar', exact: true }).first().click()
      await quiesce(page)
      expect((await header.boundingBox())!.height).toBe(geometry.height)
      expect((await horizontalOverflow(page)).overflow).toBeLessThanOrEqual(0)
    })
  }

  test('item titles and actions retain their geometry when the sidebar toggles', async ({ page }) => {
    for (const [path, pane] of [
      ['/chat/alpha-chat-2', '.chat-panel'],
      ['/project/alpha-general', '.project-view'],
      ['/schedules/alpha-daily-brief', '.schedule-panel'],
      [`/tasks/${taskId}`, '.task-detail-page'],
    ]) {
      await boot(page, path, pane === '.task-detail-page' ? '#task-detail-name' : `${pane} .title-rail-item[aria-current="page"]`)
      const header = page.locator(`${pane} .pane-header`)
      await expect(header).not.toHaveClass(/pane-header--compact-page/)
      const read = () => header.evaluate(el => {
        const head = el.getBoundingClientRect()
        return ['.header-title', '.header-trail'].map(sel => {
          const r = el.querySelector(sel)!.getBoundingClientRect()
          return { y: r.y - head.y, height: r.height, right: head.right - r.right, inset: Number.parseFloat(getComputedStyle(el).paddingRight) }
        })
      })
      await quiesce(page)
      const before = await read()
      expect((await header.boundingBox())!.height).toBe(61)
      await page.getByRole('button', { name: 'Collapse sidebar', exact: true }).click()
      await quiesce(page)
      const after = await read()
      expect(after.map(r => ({ y: r.y, height: r.height }))).toEqual(before.map(r => ({ y: r.y, height: r.height })))
      // Chat details may dock when collapse widens the pane; that existing
      // layout changes the right inset from the page gutter to the rail inset.
      expect(before[1].right).toBeCloseTo(before[1].inset, 0)
      expect(after[1].right).toBeCloseTo(after[1].inset, 0)
      await expect(header.locator('.header-title')).toBeVisible()
      await expect(header.locator('.header-actions')).toBeVisible()
      await page.getByRole('button', { name: 'Open sidebar', exact: true }).first().click()
    }
  })

  test('an expanded sidebar still replaces the label in a narrow desktop pane', async ({ page }) => {
    await page.setViewportSize({ width: 900, height: 700 })
    await boot(page, '/', '.home-intake-form')
    await quiesce(page)
    await expect(page.locator('.chat-layout')).toHaveClass(/sidebar-open/)
    const header = page.locator('.pane-header')
    const box = (await header.boundingBox())!
    expect(box.width).toBeLessThan(600)
    expect(box.height).toBe(0)
    await expect(header.getByRole('heading', { name: 'Home', exact: true })).toHaveCount(1)
    expect((await horizontalOverflow(page)).overflow).toBeLessThanOrEqual(0)
  })

  test('phone, intermediate and exact breakpoint controls keep the existing split', async ({ page }) => {
    await boot(page, '/', '.home-intake-form')
    // In-app navigation provides real Back history on the destination.
    await page.locator('.nav-links a[href="/tasks"]').click()
    await expect(page.locator('.task-card[data-task-id]')).toBeVisible()
    const header = page.locator('.task-view > .pane-header')
    for (const width of [390, 700, 767, 768, 769]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 })
      await quiesce(page)
      const menu = header.getByRole('button', { name: 'Open sidebar', exact: true })
      if (width <= 768) {
        await expect(menu).toBeVisible()
        await expect(header.locator('.header-back')).toBeVisible()
        expect((await header.boundingBox())!.height).toBeGreaterThan(0)
      } else {
        await expect(menu).toBeHidden()
        await expect(header.locator('.header-back')).toBeHidden()
      }
      if (width <= 767) await expect(header.locator('.notif-bell')).toBeVisible()
      else await expect(header.locator('.notif-bell')).toBeHidden()
      await expect(header.getByRole('heading', { name: 'Tasks', exact: true })).toHaveCount(1)
      await expect(header.getByRole('button', { name: 'New task', exact: true })).toBeVisible()
      expect((await horizontalOverflow(page)).overflow).toBeLessThanOrEqual(0)
    }
  })

  test('the Tasks action survives 200% equivalent reflow and large text', async ({ page }) => {
    await boot(page, '/tasks', '.task-card[data-task-id]')
    await page.request.patch('/api/settings/appearance', { data: { font_scale: 1.5 } })
    await page.reload()
    await expect(page.locator('.task-card[data-task-id]')).toBeVisible()
    // CSS viewport reflow, not a claim of native Chrome page zoom.
    await page.setViewportSize({ width: 640, height: 450 })
    await quiesce(page)
    const action = page.locator('.pane-header .task-new')
    await action.focus()
    await page.keyboard.press('Enter')
    await expect(page.getByRole('dialog', { name: 'New task', exact: true })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.getByRole('dialog', { name: 'New task', exact: true })).toBeHidden()
    expect((await horizontalOverflow(page)).overflow).toBeLessThanOrEqual(0)
  })
})

test.describe('compact page toolbar on a coarse pointer', () => {
  test.use({ viewport: { width: 1280, height: 900 }, hasTouch: true })

  test('New task keeps its 44px target on expanded desktop', async ({ page }, ti) => {
    await isolate(page, `page-chrome-touch-${ti.workerIndex}`)
    await boot(page, '/tasks', '.task-filters')
    await quiesce(page)
    expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true)
    const button = (await page.locator('.pane-header .task-new').boundingBox())!
    expect(button.width).toBeGreaterThanOrEqual(TOUCH_FLOOR)
    expect(button.height).toBeGreaterThanOrEqual(TOUCH_FLOOR)
  })
})
