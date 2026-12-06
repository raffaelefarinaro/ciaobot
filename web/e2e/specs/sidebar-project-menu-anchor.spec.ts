import { expect, test, type Locator, type Page } from '@playwright/test'
import { boot, isolate } from '../support/app'

/**
 * A project's ⋯ menu is anchored to its trigger. On a fine pointer the row
 * collapses ⋯ and + to zero width while idle; hovering (or focusing) restores
 * both slots. Opening the menu moves focus into portalled content, so the row
 * is neither hovered nor focus-within any more. If only ⋯ keeps its slot, +
 * collapses and drags the trigger — and with it the open menu — 44px sideways.
 * The menu must hold its position for as long as it is open.
 */
const LONG_PROJECT = 'alpha-notes-a-very-long-unbreakable-project-identifier'
const READY = '.project-header'
/** Far from the sidebar and from the portalled menu, over the chat surface. */
const AWAY = { x: 900, y: 700 }

/** Boxes of the anchor and the menu, plus the offset between them. */
async function anchorGeometry(trigger: Locator, menu: Locator) {
  const triggerBox = (await trigger.boundingBox())!
  const menuBox = (await menu.boundingBox())!
  return {
    triggerX: triggerBox.x,
    triggerWidth: triggerBox.width,
    menuX: menuBox.x,
    menuY: menuBox.y,
    menuWidth: menuBox.width,
    // The menu's edge relative to the trigger: the number that must not move.
    rightGap: (triggerBox.x + triggerBox.width) - (menuBox.x + menuBox.width),
    topGap: menuBox.y - (triggerBox.y + triggerBox.height),
  }
}

function menuGeometry(page: Page, row: Locator) {
  return anchorGeometry(
    row.getByRole('button', { name: 'Project actions' }),
    page.getByRole('menu'),
  )
}

test.describe('sidebar project menu anchor', () => {
  test.beforeEach(async ({ page }, testInfo) => {
    await isolate(page, `sidebar-project-menu-anchor-${testInfo.workerIndex}`)
    await page.setViewportSize({ width: 1440, height: 900 })
  })

  test('the open menu keeps its place when the pointer leaves the row', async ({ page }) => {
    await boot(page, '/', READY)

    const row = page.locator('.project-header').filter({ hasText: LONG_PROJECT })
    const trigger = row.getByRole('button', { name: 'Project actions' })
    const menu = page.getByRole('menu')

    await row.hover()
    await expect(trigger).toBeVisible()
    await trigger.click()
    await expect(menu).toBeVisible()
    await expect(page.getByRole('menuitem', { name: 'Rename' })).toBeVisible()

    const open = await menuGeometry(page, row)

    // Synthetic pointer move out of the sidebar. The menu is not modal, so it
    // stays open; the row stops being hovered.
    await page.mouse.move(AWAY.x, AWAY.y)
    await expect(menu).toBeVisible()
    expect(await row.evaluate((el) => el.matches(':hover')), 'the row lost hover').toBe(false)

    const away = await menuGeometry(page, row)

    expect(away.triggerX, 'the trigger keeps its slot').toBeCloseTo(open.triggerX, 1)
    expect(away.triggerWidth).toBe(open.triggerWidth)
    expect(away.menuX, 'the menu keeps its place').toBeCloseTo(open.menuX, 1)
    expect(away.menuY).toBeCloseTo(open.menuY, 1)
    expect(away.menuWidth).toBe(open.menuWidth)
    expect(away.rightGap).toBeCloseTo(open.rightGap, 1)
    expect(away.topGap).toBeCloseTo(open.topGap, 1)

    await page.screenshot({ path: test.info().outputPath('sidebar-project-menu-away.png') })
    await page.keyboard.press('Escape')
    await expect(menu).toBeHidden()
  })

  test('a keyboard-opened menu does not jump when focus leaves the row', async ({ page }) => {
    await boot(page, '/', READY)

    const row = page.locator('.project-header').filter({ hasText: LONG_PROJECT })
    const trigger = row.getByRole('button', { name: 'Project actions' })
    const menu = page.getByRole('menu')

    // Park the pointer over the chat surface: no hover state is available to
    // stand in for the focus the row is about to lose.
    await page.mouse.move(AWAY.x, AWAY.y)
    await trigger.focus()
    await expect(menu).toBeHidden()
    const triggerBox = (await trigger.boundingBox())!

    await page.keyboard.press('Enter')
    await expect(menu).toBeVisible()
    await expect(menu.getByRole('menuitem', { name: 'Rename' })).toBeVisible()

    const open = await menuGeometry(page, row)
    expect(open.triggerX, 'the trigger keeps its slot focused → open').toBeCloseTo(triggerBox.x, 1)
    expect(open.triggerWidth).toBe(triggerBox.width)
    // The menu is still placed against that trigger (align end): its right edge
    // meets the trigger's right edge where it sat while focused.
    expect(Math.abs(open.rightGap)).toBeLessThan(1)
    expect(Math.abs(open.topGap - 4)).toBeLessThan(1)

    await page.keyboard.press('Escape')
    await expect(menu).toBeHidden()
    await expect(trigger).toBeFocused()
  })

  test('touch keeps both 44px controls and the menu in place', async ({ browser }) => {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      isMobile: true,
      hasTouch: true,
    })
    const page = await context.newPage()
    await isolate(page, `sidebar-project-menu-anchor-touch-${test.info().workerIndex}`)
    await boot(page, '/', READY)

    const row = page.locator('.project-header').filter({ hasText: LONG_PROJECT })
    const trigger = row.getByRole('button', { name: 'Project actions' })
    const menu = page.getByRole('menu')

    expect(await trigger.boundingBox()).toMatchObject({ width: 44, height: 44 })
    await expect(menu).toBeHidden()

    await trigger.tap()
    await expect(menu).toBeVisible()
    const open = await menuGeometry(page, row)
    await page.mouse.move(AWAY.x, AWAY.y)
    const after = await menuGeometry(page, row)
    expect(after.triggerX).toBeCloseTo(open.triggerX, 1)
    expect(after.menuX).toBeCloseTo(open.menuX, 1)
    await context.close()
  })
})
