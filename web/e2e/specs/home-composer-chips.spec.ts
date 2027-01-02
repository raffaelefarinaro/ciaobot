import { expect, test, type Page } from '@playwright/test'
import { boot, horizontalOverflow, isolate, spillingComposerChips, TOUCH_FLOOR } from '../support/app'

/**
 * Home's composer bar at phone widths. The project chip gets the spare width;
 * the model's name is whole or replaced by its logo, never cut; the project's
 * name ellipsises only once the model's name, both arrows and the folder are
 * gone. Every chip keeps its content inside its border and stays a 44px
 * target. Only a real layout engine can measure any of this.
 *
 * In Ciaobot for Mac and iPhone the bar also carries Dictate and, on an empty
 * composer, Start voice mode in place of Send: `voice` installs a recorder for
 * that bridge before the page loads.
 */
const LONG = 'ciaobot_development'

async function openHome(page: Page, options: { id: string; project: string; voice: boolean }) {
  await isolate(page, `home-composer-chips-${options.id}`)
  await page.route('**/api/projects', async route => {
    const response = await route.fetch()
    const projects = await response.json() as { name: string }[]
    await route.fulfill({ response, json: projects.map(p => p.name === 'General' ? { ...p, name: options.project } : p) })
  })
  await page.route('**/api/models**', async route => {
    const response = await route.fetch()
    await route.fulfill({ response, body: (await response.text()).replaceAll('synthetic-model', 'opus-5.6') })
  })
  if (options.voice) {
    await page.addInitScript(() => {
      Object.assign(window, { ciaoManualVoice: true, webkit: { messageHandlers: { ciaoVoice: { postMessage: () => {} } } } })
    })
  }
  await boot(page, '/', '#home-intake-prompt')
  await expect(page.locator('.home-intake-project')).toContainText(options.project)
}

/** What the bar shows: each label whole, cut or hidden, and the decorations. */
function shown(page: Page) {
  return page.locator('.home-intake .composer-bar').evaluate(bar => {
    const visible = (selector: string) => [...bar.querySelectorAll(selector)].some(el => el.getBoundingClientRect().width > 0)
    const label = (selector: string) => {
      const el = bar.querySelector<HTMLElement>(selector)!
      return !el.getBoundingClientRect().width ? 'hidden' : el.scrollWidth > el.clientWidth ? 'cut' : 'whole'
    }
    return {
      project: label('.home-intake-project .composer-chip-label'),
      model: label('.model-picker-summary .composer-chip-label'),
      logo: visible('.composer-provider-mark'),
      folder: visible('.home-intake-chip-icon'),
      arrows: visible('.composer-chip-arrow'),
    }
  })
}

async function checkBar(page: Page) {
  const bar = page.locator('.home-intake .composer-bar')
  expect(await spillingComposerChips(page)).toEqual([])
  for (const control of await bar.locator('button:visible').all()) {
    await expect(control).toBeInViewport({ ratio: 1 })
    const box = (await control.boundingBox())!
    expect(box.height).toBeGreaterThanOrEqual(TOUCH_FLOOR)
    expect(box.width).toBeGreaterThanOrEqual(TOUCH_FLOOR)
  }
  await expect.poll(async () => (await horizontalOverflow(page)).overflow).toBeLessThanOrEqual(0)
}

for (const width of [320, 360, 390, 430]) {
  for (const voice of [false, true]) {
    test.describe(`Home composer chips at ${width}px${voice ? ' with voice' : ''}`, () => {
      test.use({ viewport: { width, height: 740 }, isMobile: true, hasTouch: true })

      for (const project of ['General', LONG]) {
        test(`never cut the model and cut ${project} last`, async ({ page }) => {
          await openHome(page, { id: `${width}-${voice}-${project}`, project, voice })
          const bar = page.locator('.home-intake .composer-bar')
          const model = page.locator('.model-picker-summary')
          await expect(model).toHaveAccessibleName(/Claude Code · Opus-5\.6/)
          for (const draft of ['', 'Draft the launch note for Friday']) {
            await page.locator('#home-intake-prompt').fill(draft)
            if (voice) {
              await expect(bar.getByRole('button', { name: 'Dictate' })).toBeVisible()
              await expect(bar.getByRole('button', { name: 'Start voice mode' })).toHaveCount(draft ? 0 : 1)
              await expect(bar.getByRole('button', { name: 'Send', exact: true })).toHaveCount(draft ? 1 : 0)
            }
            await checkBar(page)
            const view = await shown(page)
            expect(view.model).not.toBe('cut')
            expect(view.logo).toBe(true)
            if (view.project === 'cut') expect(view).toMatchObject({ model: 'hidden', folder: false, arrows: false })
            expect(view.arrows).toBe(view.model === 'whole')
            if (width === 430) {
              expect(view.project).toBe('whole')
              if (project === 'General') expect(view.model).toBe('whole')
            }
          }
          await expect(page.locator('.home-intake-project')).toHaveAccessibleName(new RegExp(project))
        })
      }
    })
  }
}

test.describe('Home composer chips as the page changes', () => {
  test.use({ viewport: { width: 430, height: 740 }, isMobile: true, hasTouch: true })

  test('refit to a new width and text size, and leave wide windows alone', async ({ page }) => {
    await openHome(page, { id: 'refit', project: LONG, voice: true })
    await expect(page.getByRole('button', { name: 'Start voice mode' })).toBeVisible()
    await expect.poll(() => shown(page)).toMatchObject({ project: 'whole', model: 'hidden', folder: true })
    await page.evaluate(() => document.documentElement.style.setProperty('--font-scale', '1.5'))
    await expect.poll(() => shown(page)).toMatchObject({ project: 'cut', model: 'hidden', folder: false })
    await checkBar(page)
    await page.evaluate(() => document.documentElement.style.setProperty('--font-scale', '1.15'))
    await expect.poll(() => shown(page)).toMatchObject({ project: 'whole', folder: true })
    await page.setViewportSize({ width: 360, height: 740 })
    await expect.poll(() => shown(page)).toMatchObject({ project: 'cut', model: 'hidden' })
    await page.setViewportSize({ width: 1280, height: 740 })
    await expect.poll(() => shown(page)).toEqual({ project: 'whole', model: 'whole', logo: true, folder: true, arrows: true })
  })

  test('show the logo alone until the models load', async ({ page }) => {
    let release = () => {}
    const held = new Promise<void>(resolve => { release = resolve })
    await isolate(page, 'home-composer-chips-loading')
    await page.route('**/api/models**', async route => { await held; await route.continue() })
    await boot(page, '/', '#home-intake-prompt')
    const model = page.locator('.model-picker-summary')
    await expect(model).toHaveAccessibleName(/Claude Code/)
    await expect(model.locator('.composer-provider-mark')).toBeVisible()
    await expect(model.locator('.composer-chip-provider')).toBeHidden()
    await checkBar(page)
    release()
    await expect(model).toHaveAccessibleName(/Synthetic Model/)
    await expect(model.locator('.composer-chip-provider')).toHaveCount(0)
    await checkBar(page)
  })
})
