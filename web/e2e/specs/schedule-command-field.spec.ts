import { expect, test, type Page } from '@playwright/test'
import { boot, horizontalOverflow, isolate, seedInbox, TOUCH_FLOOR } from '../support/app'

const HINT = 'Runs before the prompt. If it succeeds and prints nothing, no chat opens and no tokens are used.'
const PHONE = { width: 390, height: 844 }
// 200% page zoom is indistinguishable from halving the CSS viewport; see browser-zoom.spec.ts.
const ZOOMED = { width: 640, height: 450 }

/** Open the new-automation form; on a phone the sidebar is a drawer. */
async function openNewForm(page: Page, mobile = false) {
  await boot(page, '/schedules', '.overview-body a.ov-item')
  if (mobile) await page.getByRole('button', { name: 'Open sidebar' }).click()
  await page.getByRole('button', { name: 'New automation' }).first().click()
  // The phone drawer does not close itself when New is chosen; close it so the
  // form is what the screenshot and the measurements see.
  if (mobile) await page.mouse.click(360, 600) // the scrim to the right of the drawer
  const form = page.getByRole('form', { name: 'New automation' })
  const field = form.getByRole('textbox', { name: 'Command (optional)', exact: true })
  await field.scrollIntoViewIfNeeded()
  await expect(field).toBeVisible()
  return field
}

async function openEditCard(page: Page, patches: Array<Record<string, unknown>>) {
  const command = './scripts/sync.sh'
  await seedInbox(page, { schedules: { 'alpha-daily-brief': { command } } })
  await page.route('**/api/schedules/alpha-daily-brief', async (route) => {
    if (route.request().method() === 'PATCH') {
      patches.push(route.request().postDataJSON())
      await route.fulfill({ json: { schedule_id: 'alpha-daily-brief', enabled: true, ...route.request().postDataJSON() } })
      return
    }
    await route.fallback()
  })
  await boot(page, '/schedules/alpha-daily-brief', 'text=Daily project briefing')
  await expect(page.locator('.full-command code')).toHaveText(command)
  await page.locator('.prompt-actions').getByRole('button', { name: 'Edit', exact: true }).click()
  const field = page.locator('.content-form').getByRole('textbox', { name: 'Command (optional)', exact: true })
  await expect(field).toHaveValue(command)
  await field.scrollIntoViewIfNeeded()
  await expect(field).toBeVisible()
  return field
}

async function expectFocusRing(field: ReturnType<Page['getByLabel']>) {
  const ring = await field.evaluate((el) => {
    const s = getComputedStyle(el)
    return { matches: el.matches(':focus-visible'), outlineStyle: s.outlineStyle, outlineWidth: s.outlineWidth, boxShadow: s.boxShadow, border: s.borderColor }
  })
  console.log(`RING: ${JSON.stringify(ring)}`)
  expect(ring.matches).toBe(true)
  expect(ring.outlineStyle !== 'none' || ring.boxShadow !== 'none', JSON.stringify(ring)).toBe(true)
}

async function tabTo(page: Page, field: ReturnType<Page['getByLabel']>, from: string, key = 'Tab') {
  await page.locator(from).focus()
  let reached = false
  for (let i = 0; i < 4 && !reached; i++) {
    await page.keyboard.press(key)
    reached = await field.evaluate((el) => el === document.activeElement)
  }
  expect(reached, 'field not reached by keyboard').toBe(true)
}

test.describe('schedule command', () => {
  test('new form: labelled, explained, Tab reachable, focus ring, create body', async ({ page }, testInfo) => {
    await isolate(page, `schedcmd-n-${testInfo.workerIndex}`)
    await page.setViewportSize({ width: 1280, height: 900 })
    const posts: Array<Record<string, unknown>> = []
    await page.route('**/api/schedules', async (route) => {
      if (route.request().method() === 'POST') {
        posts.push(route.request().postDataJSON())
        await route.fulfill({ json: { schedule_id: 'new-one', title: 'n', prompt: 'p', daily_time_utc: '', timezone_name: 'UTC', frequency: 'manual', enabled: true, workspace: 'alpha' } })
        return
      }
      await route.fallback()
    })
    const field = await openNewForm(page)
    await expect(field).toHaveAccessibleDescription(HINT)
    await tabTo(page, field, '#nsf-prompt')
    await expectFocusRing(field)
    await field.fill('./scripts/check.sh')
    const help = page.locator('.command-help')
    await expect(help.getByText('It fails: the prompt runs with the error added.')).toBeHidden()
    await help.locator('summary').click()
    await expect(help.getByText('It fails: the prompt runs with the error added.')).toBeVisible()
    await page.screenshot({ path: testInfo.outputPath('new-help.png'), fullPage: true })
    const prompt = 'Check the docs and summarize any changes.'
    await page.locator('#nsf-prompt').fill(prompt)
    await page.locator('#nsf-frequency').selectOption('manual')
    await page.getByRole('button', { name: 'Create automation' }).click()
    await expect.poll(() => posts.length).toBeGreaterThan(0)
    expect(posts[0]).toHaveProperty('prompt', prompt)
    expect(posts[0]).toHaveProperty('command', './scripts/check.sh')
  })

  test('edit an existing command: labelled, Tab reachable, focus ring, patch body', async ({ page }, testInfo) => {
    await isolate(page, `schedcmd-e-${testInfo.workerIndex}`)
    await page.setViewportSize({ width: 1280, height: 900 })
    const patches: Array<Record<string, unknown>> = []
    const field = await openEditCard(page, patches)
    await expect(page.getByText(HINT)).toBeVisible()
    await expect(field).toHaveAccessibleDescription(HINT)

    await tabTo(page, field, '.content-form textarea[id$="-description"]')
    await expectFocusRing(field)
    await field.fill('./scripts/check.sh')
    await page.screenshot({ path: testInfo.outputPath('edit.png') })
    await page.locator('.content-form .btn-primary').click()
    await expect.poll(() => patches.length).toBeGreaterThan(0)
    expect(patches[0]).toHaveProperty('command', './scripts/check.sh')
  })

  for (const surface of ['new', 'edit'] as const) {
    test(`${surface}: 390x844 touch target and no horizontal overflow`, async ({ browser }, testInfo) => {
      const context = await browser.newContext({ viewport: PHONE, hasTouch: true, isMobile: true })
      const page = await context.newPage()
      await isolate(page, `schedcmd-m-${surface}-${testInfo.workerIndex}`)
      const field = surface === 'new' ? await openNewForm(page, true) : await openEditCard(page, [])
      await field.fill('git -C docs pull && ./scripts/some-really-long-sync-script-name-without-breaks.sh --flag')
      await page.locator('.command-help summary').click()
      await page.screenshot({ path: testInfo.outputPath('phone.png') })
      const box = await field.boundingBox()
      const { overflow, culprits } = await horizontalOverflow(page)
      console.log(`MOBILE ${surface}: field ${box!.width}x${box!.height}, overflow ${overflow}`)
      expect(box!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR)
      expect(overflow, `scrolls ${overflow}px; ${JSON.stringify(culprits)}`).toBeLessThanOrEqual(0)
      await context.close()
    })

    test(`${surface}: 200% zoom has no horizontal overflow`, async ({ page }, testInfo) => {
      await isolate(page, `schedcmd-z-${surface}-${testInfo.workerIndex}`)
      await page.setViewportSize({ width: 1280, height: 900 })
      const field = surface === 'new' ? await openNewForm(page) : await openEditCard(page, [])
      await page.setViewportSize(ZOOMED)
      await field.scrollIntoViewIfNeeded()
      await expect(field).toBeVisible()
      await field.fill('git -C docs pull && ./scripts/some-really-long-sync-script-name-without-breaks.sh --flag')
      const box = await field.boundingBox()
      const { overflow, culprits } = await horizontalOverflow(page)
      console.log(`ZOOM ${surface}: field ${box!.width}x${box!.height}, overflow ${overflow}`)
      expect(overflow, `scrolls ${overflow}px; ${JSON.stringify(culprits)}`).toBeLessThanOrEqual(0)
    })
  }
})
