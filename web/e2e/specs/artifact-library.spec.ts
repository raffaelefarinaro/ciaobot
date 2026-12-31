import { expect, test, type Locator, type Page } from '@playwright/test'
import { snapshot } from '../../src/test/agUiFixtures'
import { boot, COMPOSER, horizontalOverflow, isolate, seedInbox, settled, TOUCH_FLOOR } from '../support/app'

const samples = [
  { id: 'orders', title: 'Weekly orders', color: '#166c59', values: [42, 59, 47, 64, 78, 82, 96] },
  { id: 'returns', title: 'Returns by day and fulfilment centre', color: '#654aa5', values: [9, 7, 3, 6, 5, 4, 2] },
]
const [orders] = samples
const project = { project_id: 'alpha-notes', name: 'Storefront' }
const chatId = 'alpha-chat-2'
const root = '/synthetic/alpha/Artifacts/active'
const pin = `${root}/${orders.id}/index.html`
const reply = 'Sunday led the week with 96 orders.'

for (const width of [1440]) {
  test(`Home keeps one compact pin action during a slow index read at ${width}px`, async ({ page }, info) => {
    await isolate(page, `home-art-load-${info.workerIndex}-${width}`)
    const menus: string[] = []
    page.on('request', request => {
      if (/\/HomePinMenu-.*\.js$/.test(request.url())) menus.push(request.url())
    })
    await page.setViewportSize({ width, height: 900 })
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    let reachedLastBatch = false
    await page.route('**/api/memory/managed-queue?workspace=alpha&summary=1*', async route => {
      const after = new URL(route.request().url()).searchParams.get('after')
      await route.fulfill({ json: {
        workspace: 'alpha', actionable_proposals: 0, next_after: after ? null : 'more',
        questions: [], next_questions_after: null,
      } })
      if (after === 'more') reachedLastBatch = true
    })
    await page.route('**/api/artifacts?workspace=alpha', async route => {
      await held
      await route.fulfill({ json: { artifacts: [] } })
    })
    try {
      await boot(page, '/', '.home-pins [aria-haspopup=dialog]')
      const gallery = page.locator('.home-pins')
      await fits(page, gallery)
      await expect(gallery.getByRole('status')).toBeVisible()
      await expect(gallery.getByRole('button', { name: 'Pin something' })).toBeVisible()
      await expect(gallery.locator('h2, .sk-block')).toHaveCount(0)
      await expect(gallery.locator('iframe')).toHaveCount(0)
    } finally { release() }
    await expect(page.locator('.home-pins [role=status]')).toHaveCount(0)
    const rail = page.locator('.home-rail')
    const glance = rail.locator('.home-review-summary')
    await expect(rail.getByText('Pin something')).toBeVisible()
    await expect(glance).toHaveCSS('border-top-width', '1px')
    await expect(rail.locator('.home-pins')).toHaveCSS('border-bottom-width', '0px')
    await expect.poll(() => reachedLastBatch).toBe(true)
    await expect(rail.locator('[data-glance="queue"]')).toHaveCount(0)
    await settled(rail)
    expect(menus).toEqual([])
    await rail.screenshot({ path: info.outputPath('empty-pinned.png') })
    await page.setViewportSize({ width: 390, height: 844 })
    await expect(rail.getByText('Pin something')).toBeHidden()
    await expect(glance).toHaveCSS('border-top-width', '0px')
  })
}

for (const width of [1440, 360]) {
  test.describe(`Artifact list at ${width}px`, () => {
    test.use({ viewport: { width, height: 900 }, isMobile: width === 360, hasTouch: width === 360 })
    test('loading matches the flat list', async ({ page }, info) => {
      await isolate(page, `art-load-${info.workerIndex}-${width}`)
      await page.emulateMedia({ reducedMotion: 'reduce' })
      await page.addInitScript(() => localStorage.setItem('ciao-theme', 'dark'))
      let release!: () => void
      const held = new Promise<void>(resolve => { release = resolve })
      await page.route('**/api/artifacts?workspace=alpha', async route => {
        await held
        await route.fulfill({ json: { artifacts: samples.map(({ id, title }) => ({
          id, title, saved: true, archived: false, revision: 'v1', updated_at: new Date().toISOString(),
        })) } })
      })
      let releaseCode!: () => void
      const code = new Promise<void>(resolve => { releaseCode = resolve })
      await page.route('**/assets/ArtifactView-*.js', async route => { await code; await route.continue() })
      const gallery = page.locator('.art-gallery')
      const placeholder = gallery.locator('.artifact-skeleton .rows .entry').first()
      let before
      try {
        await boot(page, '/artifacts', '[data-page="artifacts"] .filters + .row')
        await expect(page.locator('[data-page="artifacts"] .row')).toHaveCount(6)
        releaseCode()
        await fits(page, gallery)
        await expect(gallery.getByRole('status')).toHaveCount(1)
        await expect(gallery.locator('iframe')).toHaveCount(0)
        await expect(placeholder).toBeVisible()
        before = await placeholder.boundingBox()
        await page.screenshot({ path: info.outputPath(`artifacts-${width}-list.png`) })
      } finally { releaseCode(); release() }
      await expect(gallery.locator('a.list-row')).toHaveCount(samples.length)
      await expect(gallery.locator('.skeleton')).toHaveCount(0)
      await expect(gallery.locator('iframe')).toHaveCount(0)
      const loaded = gallery.locator('.rows .entry').first()
      await expect(loaded).toBeVisible()
      const after = await loaded.boundingBox()
      for (const key of ['x', 'y', 'width', 'height'] as const) {
        expect(Math.abs(before![key] - after![key]), key).toBeLessThanOrEqual(2)
      }
    })
  })
}

function chart({ title, color, values }: typeof orders, thumbnail: boolean) {
  const max = Math.max(...values)
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
    <style>
      body{margin:6%;font:clamp(16px,4vw,22px)/1.4 system-ui;color:#182636}
      strong{display:block;font-size:clamp(36px,11vw,68px);letter-spacing:-.04em}
      svg{display:block;width:100%;margin-top:4%;font-size:14px}
      button{font:inherit;color:${color};background:white;border:2px solid;border-radius:8px;padding:10px}
    </style>
    ${title}<strong>${values.reduce((sum, n) => sum + n, 0)}</strong>8–14 June
    <svg viewBox="0 0 350 200" role="img" aria-label="Daily totals">
      ${values.map((value, i) => {
        const y = 170 - value / max * 145
        return `<g transform="translate(${25 + i * 50} 0)" text-anchor="middle">
          <rect x="-17" y="${y}" width="34" height="${170 - y}" rx="4" fill="${color}"/>
          <text y="${y - 7}">${value}</text><text y="192">${'MTWTFSS'[i]}</text></g>`
      }).join('')}
    </svg>
    ${thumbnail ? '' : `<button onclick="this.textContent='Peak: ${max}'">Show peak</button>`}`
}

async function seedArtifacts(page: Page, session: string) {
  await isolate(page, session)
  const projects: { project_id: string }[] = await (await page.request.get('/api/projects')).json()
  const seeded = await page.request.post('/__fixture__/projects', { data: {
    projects: projects.map(p => p.project_id === project.project_id ? { ...p, ...project } : p),
  } })
  expect(seeded.ok()).toBe(true)
  await seedInbox(page, { chats: {
    [chatId]: { title: orders.title, artifact_id: orders.id, pinned_file_path: pin, pin_revision: 1 },
  } })
  // The fixture's events snapshot has its own authoritative pin map.
  await page.routeWebSocket(/\/ws\/events/, ws => {
    const server = ws.connectToServer()
    server.onMessage(message => {
      const frame = typeof message === 'string' ? JSON.parse(message) : null
      if (frame?.type !== 'snapshot') return ws.send(message)
      frame.chat_pins[chatId] = { path: pin, dismissed_paths: [], revision: 1 }
      ws.send(JSON.stringify(frame))
    })
    ws.onMessage(message => server.send(message))
  })
  const artifacts = samples.map(({ id, title }) => ({
    id, title, saved: true, archived: false, revision: 'v1', updated_at: new Date().toISOString(),
    folder: `${root}/${id}`, files: ['index.html'], schedules: [],
    project_id: id === orders.id ? project.project_id : '',
    chat_id: id === orders.id ? chatId : '', origin_chat_id: '', summary: id === orders.id ? 'Daily sales totals' : '',
  }))
  const choice = { ...artifacts[1], id: 'stock', title: 'Stock by warehouse', saved: false }
  const archived = { ...choice, id: 'old', title: 'Old stock', archived: true }
  await page.route('**/api/artifacts?workspace=alpha', route => route.fulfill({ json: { artifacts: [...artifacts, choice, archived] } }))
  await page.route('**/api/artifacts/stock?workspace=alpha', route => {
    expect(route.request().method()).toBe('PATCH')
    expect(route.request().postDataJSON()).toEqual({ saved: true })
    choice.saved = true
    return route.fulfill({ json: choice })
  })
  await page.route('**/api/artifacts/stock/preview?*', route => route.fulfill({ contentType: 'text/html', body: choice.title }))
  await page.route('**/api/artifacts/orders?workspace=alpha', route => route.fulfill({ json: artifacts[0] }))
  await page.route('**/api/artifacts/returns?workspace=alpha', route => route.fulfill({ json: artifacts[1] }))
  await page.route('**/api/artifacts/orders/chat?workspace=alpha', route => route.fulfill({
    json: { chat_id: chatId, path: pin },
  }))
  for (const sample of samples) {
    await page.route(`**/api/artifacts/${sample.id}/preview?*`, route => route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: chart(sample, new URL(route.request().url()).searchParams.get('thumbnail') === '1'),
    }))
  }
  await page.route(`**/api/chats/${chatId}/file-path?*`, route => route.fulfill({ json: { path: pin } }))
  for (const kind of ['file', 'html']) {
    await page.route(`**/api/workspace-${kind}?*`, route => {
      if (new URL(route.request().url()).searchParams.get('path') !== pin) return route.fallback()
      return route.fulfill({ body: chart(orders, false), contentType: kind === 'html' ? 'text/html' : 'text/plain' })
    })
  }
  await page.route(`**/api/chats/${chatId}/messages*`, route => route.fulfill({ json: snapshot([
    { role: 'user', content: 'Which day had the most orders?', turn_index: 0 },
    { role: 'assistant', content: reply, turn_index: 0 },
  ]) }))
}

async function home(page: Page, session: string) {
  await seedArtifacts(page, session)
  await boot(page, '/', '.home-pins article')
  const gallery = page.getByRole('region', { name: 'Pinned' })
  await expect(gallery.locator('iframe')).toHaveCount(0)
  await expect(gallery.locator('.home-pins-head button')).toHaveCount(1)
  const entries = gallery.locator('article')
  for (const sample of samples) {
    const entry = entries.filter({ hasText: sample.title })
    await expect(entry.locator('time')).toHaveText(/^\d{2}:\d{2}$/)
    await expect(entry.locator('time')).toHaveAttribute('aria-label', /^Last updated \d{2}:\d{2}$/)
    await expect(entry.locator('time')).toBeVisible()
    await expect(entry.locator('.open')).toHaveAttribute('href', `/artifacts/${sample.id}`)
  }
  await fits(page, gallery)
  return gallery
}

async function fits(page: Page, pane: Locator) {
  await expect(pane).toBeVisible()
  await settled(pane)
  const { overflow, culprits } = await horizontalOverflow(page)
  expect(overflow, JSON.stringify(culprits)).toBeLessThanOrEqual(0)
  expect(await pane.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
}

async function touchTargets(controls: Locator) {
  const sizes = await controls.evaluateAll(nodes => nodes.map(el => {
    const { width, height, left, right } = el.getBoundingClientRect()
    return { name: el.getAttribute('aria-label') || el.textContent, width, height, inside: left >= 0 && right <= innerWidth }
  }))
  expect(sizes.length).toBeGreaterThan(0)
  expect(sizes.filter(s => !s.inside || Math.min(s.width, s.height) < TOUCH_FLOOR)).toEqual([])
}

for (const width of [1440, 360]) {
  test.describe(`Manage at ${width}px`, () => {
    test.use({ viewport: { width, height: width === 360 ? 800 : 960 }, isMobile: width === 360, hasTouch: width === 360 })
    test('library rows open a standalone preview and leave chat creation explicit', async ({ page }, info) => {
      await seedArtifacts(page, `library-preview-${info.testId}`)
      const discussions: string[] = []
      page.on('request', request => {
        if (/\/api\/artifacts\/[^/]+\/chat\?/.test(request.url())) discussions.push(request.url())
      })
      await boot(page, '/artifacts', '.art-gallery a.list-row')
      const gallery = page.locator('.art-gallery')
      const rows = gallery.locator('a.list-row')
      await expect(rows).toHaveCount(3)
      await expect(gallery.locator('iframe')).toHaveCount(0)
      await expect(gallery.getByRole('link', { name: 'Manage', exact: true })).toHaveCount(0)
      const ordersRow = rows.filter({ hasText: orders.title })
      await expect(ordersRow.locator('.list-row-sub')).toContainText(project.name)
      await expect(ordersRow.locator('.list-row-sub')).toContainText('Daily sales totals')
      await expect(ordersRow.locator('.list-row-end time')).toBeVisible()
      // ListRow extends its highlight into the gutter owned by the scroll pane.
      await fits(page, page.locator('.artifact-main .library'))
      await page.screenshot({ path: info.outputPath(`library-${width}.png`) })
      await ordersRow.click()
      const main = page.locator('.artifact-main')
      await expect(page).toHaveURL(/\/artifacts\/orders$/)
      await expect(main.locator('.workbench iframe')).toBeVisible()
      await expect(main.getByRole('button', { name: 'Open chat', exact: true })).toBeVisible()
      await expect(main.getByRole('button', { name: 'Manage', exact: true })).toHaveAttribute('aria-expanded', 'false')
      await expect(main.getByRole('link', { name: project.name })).toHaveAttribute('href', `/project/${project.project_id}`)
      await main.getByRole('link', { name: 'Artifacts', exact: true }).click()
      await rows.filter({ hasText: samples[1].title }).click()
      await expect(page).toHaveURL(/\/artifacts\/returns$/)
      await expect(main.getByRole('button', { name: 'Start chat', exact: true })).toBeVisible()
      expect(discussions).toEqual([])
    })

    test('keeps the interactive preview through panel changes', async ({ page }, info) => {
      await page.addInitScript(theme => localStorage.setItem('ciao-theme', theme), width === 360 ? 'light' : 'dark')
      await seedArtifacts(page, `manage-${width}-${info.workerIndex}`)
      let releaseCode!: () => void
      let releaseData!: () => void
      const code = new Promise<void>(resolve => { releaseCode = resolve })
      const data = new Promise<void>(resolve => { releaseData = resolve })
      await page.route('**/assets/ArtifactView-*.js', async route => { await code; await route.continue() })
      await page.route('**/api/artifacts/orders?workspace=alpha', async route => { await data; await route.fallback() })
      await boot(page, '/artifacts/orders', '[data-page="artifacts"] .detail .sk-block')
      await fits(page, page.locator('.detail .actions'))
      releaseCode()
      await fits(page, page.locator('.artifact-main .detail .sk-block'))
      releaseData()
      const main = page.locator('.artifact-main')
      const frame = main.locator('iframe')
      const button = frame.contentFrame().getByRole('button')
      await button.click()
      await expect(button).toHaveText('Peak: 96')
      await page.screenshot({ path: info.outputPath(`preview-${width}.png`) })
      const manage = main.getByRole('button', { name: 'Manage' })
      await manage.press('Enter')
      const panel = main.locator('aside')
      await expect(panel.getByRole('button', { name: 'Close' })).toBeFocused()
      await fits(page, panel)
      await expect(frame).toBeInViewport()
      await expect(button).toHaveText('Peak: 96')
      if (width === 360) await touchTargets(main.locator('.toolbar button, .toolbar a, aside button, aside a, aside select'))
      await page.screenshot({ path: info.outputPath(`manage-${width}.png`) })
      await panel.getByRole('button', { name: 'Files' }).click()
      await expect(panel.getByText('index.html')).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(manage).toBeFocused()
      await expect(panel).toBeHidden()
      await expect(button).toHaveText('Peak: 96')
    })
  })
}

for (const mobile of [false]) {
  const device = mobile ? 'phone' : 'desktop'
  test.describe(`${device} Home picker`, () => {
    test.use({ viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 960 }, isMobile: mobile, hasTouch: mobile })
    test('adds in place, restores focus and retries a failed save', async ({ page }, info) => {
      await page.addInitScript(theme => {
        localStorage.setItem('ciao-theme', theme)
        localStorage.setItem('ciao-setup-card-dismissed', '1')
      }, mobile ? 'light' : 'dark')
      let release!: () => void
      const held = new Promise<void>(resolve => { release = resolve })
      let requested = false
      await page.route('**/HomeArtifactPicker-*.js', async route => {
        requested = true
        await held
        await route.continue()
      })
      const gallery = await home(page, `art-add-${device}-${info.workerIndex}`)
      const add = gallery.getByRole('button', { name: 'Add', exact: true })
      const dialog = page.getByRole('dialog', { name: 'Add to Home' })
      await page.locator('.empty-state').evaluate(el => { el.scrollTop = 0 })
      await expect(page.locator('.home-intake')).toBeInViewport()
      await page.screenshot({ path: info.outputPath(`${device}-home.png`) })
      expect(requested).toBe(false)
      await add.press('Enter')
      try {
        await expect(dialog.getByRole('status')).toBeVisible()
        await page.keyboard.press('Escape')
        await expect(add).toBeFocused()
        await add.click()
      } finally { release() }
      const stock = dialog.getByRole('button', { name: /Stock by warehouse/ })
      await expect(stock).toBeVisible()
      await dialog.getByRole('button', { name: 'Artifact', exact: true }).click()
      await expect(dialog.getByRole('searchbox')).toBeVisible()
      await touchTargets(dialog.getByRole('button'))
      await fits(page, dialog)
      await page.screenshot({ path: info.outputPath(`${device}-picker.png`) })
      await page.route('**/api/artifacts/stock?workspace=alpha', route => route.fulfill({
        status: 503, json: { detail: 'Try again' },
      }), { times: 1 })
      await stock.click()
      await expect(dialog.getByRole('alert')).toBeVisible()
      if (mobile) await stock.tap()
      else await stock.press('Enter')
      await expect(dialog).toBeHidden()
      await expect(add).toBeFocused()
      await expect(gallery.getByRole('link', { name: /Stock by warehouse/ })).toBeVisible()
      await expect(page).toHaveURL(/\/$/)
      await add.click()
      await dialog.getByRole('button', { name: 'Artifact', exact: true }).click()
      await expect(dialog).toContainText('No matching items.')
      await dialog.getByRole('button', { name: 'Close' }).click()
      await expect(add).toBeFocused()
    })
  })
}

test.describe('desktop', () => {
  test.use({ viewport: { width: 1440, height: 960 } })

  test('keyboard opens the dedicated chat and interactive pin; 200% zoom keeps the pin accessible', async ({ page }, info) => {
    await page.addInitScript(() => localStorage.setItem('ciao-theme', 'dark'))
    const gallery = await home(page, `art-desktop-${info.workerIndex}`)
    await gallery.screenshot({ path: info.outputPath('home-pinned-list.png') })
    await gallery.getByRole('button', { name: 'Add', exact: true }).focus()
    await page.keyboard.press('Tab')
    const tile = gallery.getByRole('link', { name: /Weekly orders/ })
    await expect(tile).toBeFocused()
    await page.keyboard.press('Enter')

    await expect(page).toHaveURL(/\/artifacts\/orders$/)
    await expect(page.locator('.workbench iframe')).toBeVisible()
    await page.getByRole('button', { name: 'Open chat', exact: true }).press('Enter')
    await expect(page).toHaveURL(new RegExp(`/chat/${chatId}(?:\\?|$)`))
    const chat = page.locator('.chat-panel')
    const panel = page.locator('.pinned-file-panel')
    const frame = panel.locator('.hav-frame')
    await frame.contentFrame().getByRole('button', { name: 'Show peak' }).press('Enter')
    await expect(frame.contentFrame().getByRole('button', { name: 'Peak: 96' })).toBeVisible()
    await expect(chat.getByText(reply)).toBeVisible()
    await expect(page.locator(COMPOSER)).toBeInViewport()
    await fits(page, chat)
    await fits(page, panel)
    await expect(frame).toBeInViewport()
    await expect(panel.locator('.chat-title')).toHaveText(orders.title)
    const more = panel.getByRole('button', { name: 'More file actions' })
    const unpin = panel.getByRole('button', { name: 'Unpin file' })
    const menuBox = (await more.boundingBox())!
    expect(menuBox.x + menuBox.width).toBeLessThanOrEqual((await unpin.boundingBox())!.x)
    await panel.screenshot({ path: info.outputPath('desktop-artifact.png') })
    const chartBox = (await frame.boundingBox())!
    const chatBox = (await chat.boundingBox())!
    expect(chatBox.x + chatBox.width).toBeLessThanOrEqual(chartBox.x + 1)

    // Halve the CSS viewport after opening the split, as in browser-zoom.spec.ts.
    await page.setViewportSize({ width: 720, height: 480 })
    await expect(frame).toBeHidden()
    await expect(page.locator(COMPOSER)).toBeInViewport()
    await fits(page, chat)
    await page.locator('.narrow-pin-btn').press('Enter')
    const viewer = page.locator('.fv-modal')
    await expect(viewer.locator('.hav-frame').contentFrame().getByRole('button', { name: 'Show peak' })).toBeVisible()
    await fits(page, viewer)
    await page.setViewportSize({ width: 1440, height: 960 })
    await boot(page, '/artifacts/orders?manage=1', '.artifact-main .controls')
    const main = page.locator('.artifact-main')
    await fits(page, main.locator('.controls'))
    await main.getByRole('link', { name: 'Keep updated' }).press('Enter')
    await page.getByRole('button', { name: 'New routine' }).click()
    const target = page.getByLabel('Deliver to', { exact: true })
    await expect(target).toHaveValue('artifact:orders')
    await expect(target).toBeDisabled()
    const form = page.getByRole('form', { name: 'New automation' })
    await expect(form.getByRole('textbox', { name: /Command/ })).toHaveValue('')
    await form.locator('#nsf-prompt').fill(
      'Refresh Weekly orders with paid Storefront orders from last Monday through Sunday. Compare daily sales and returns with the prior week. Review customer feedback for the two most common reasons for returns, include counts, and suggest one change for the sales team. Flag missing data before updating the chart.',
    )
    await form.getByLabel('Repeats').selectOption('weekly')
    await form.getByRole('button', { name: 'Monday', exact: true }).click()
    await form.locator('#nsf-time').fill('08:00')
    await form.locator('#nsf-time').blur()
    await fits(page, form)
  })
})

test.describe('phone', () => {
  test.use({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true })

  test('phone Home omits the separate Pinned section and keeps the single sidebar', async ({ page }, info) => {
    await page.addInitScript(() => localStorage.setItem('ciao-theme', 'light'))
    await boot(page, '/', '.home-rail .home-review-summary')
    const rail = page.locator('.home-rail')
    await expect(rail.locator('.home-pins')).toBeHidden()
    await expect(rail.locator(':scope > .home-review-summary')).toBeVisible()
    await expect(page.locator('.home-pins:visible')).toHaveCount(0)
    await fits(page, rail)
    const glance = page.getByRole('region', { name: 'At a glance' })
    const toggle = glance.getByRole('button', { name: 'At a glance', exact: true })
    await expect(toggle).toBeVisible()
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await expect(glance.locator('.home-review-body')).toBeHidden()
    await page.screenshot({ path: info.outputPath('phone-home-single-sidebar.png') })
    await toggle.press('Enter')
    await expect(toggle).toHaveAttribute('aria-expanded', 'true')
    await expect(glance.locator('.home-review-body')).toBeVisible()
  })
})
