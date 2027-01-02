import { snapshot } from '../../src/test/agUiFixtures'
import { expect, test } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { gzipSync } from 'node:zlib'
import { boot, COMPOSER, horizontalOverflow, isolate } from '../support/app'

for (const mobile of [false, true]) {
  test(`published artifact links fit on ${mobile ? 'mobile' : 'desktop'}`, async ({ page }, info) => {
    await isolate(page, `published-${info.workerIndex}-${mobile}`)
    await page.setViewportSize(mobile ? { width: 390, height: 844 } : { width: 1280, height: 900 })
    const id = 'a1b2c3d4'.repeat(4)
    await page.route('**/api/artifacts?workspace=alpha', route => route.fulfill({ json: {
      artifacts: [{ id, title: 'Weekly status', origin_chat_id: 'alpha-chat-1', archived: false }],
    } }))
    await page.route('**/api/chats/alpha-chat-1/messages*', route => route.fulfill({ json: snapshot([
      { role: 'user', content: 'Check my report', turn_index: 0 },
      { role: 'assistant', content: `Artifact id: \`${id}\` (published).\n\nChecked \`index.html\` and \`data.json\`.`, turn_index: 0 },
    ]) }))
    await boot(page, '/chat/alpha-chat-1', COMPOSER)
    const reply = page.locator('.message-content').filter({ hasText: 'Artifact id:' })
    const link = reply.getByRole('link', { name: id })
    await expect(link).toHaveAttribute('data-file-path', `Artifacts/active/${id}/index.html`)
    await expect(reply.getByRole('link', { name: 'data.json' })).toHaveAttribute('data-file-path', `Artifacts/active/${id}/data.json`)
    await link.focus()
    await expect(link).toBeFocused()
    expect((await horizontalOverflow(page)).overflow).toBeLessThanOrEqual(0)
    await reply.screenshot({ path: info.outputPath('published.png') })
  })

  test(`chat-relative file opens on ${mobile ? 'mobile' : 'desktop with a failed pin'}`, async ({ page }, testInfo) => {
    await isolate(page, `chat-file-${testInfo.workerIndex}-${mobile}`)
    await page.setViewportSize(mobile ? { width: 390, height: 844 } : { width: 1280, height: 900 })
    const canonical = '/fixture/work/memory-vault/Workspace/draft.md'
    await page.route('**/api/chats/alpha-chat-1/messages*', route => route.fulfill({ json: snapshot([
      { role: 'user', content: 'Write a draft', turn_index: 0 },
      { role: 'assistant', content: 'Open `memory-vault/Workspace/draft.md`.', turn_index: 0 },
    ]) }))
    await page.route('**/api/chats/alpha-chat-1/file-paths/resolve', route => route.fulfill({ json: { results: route.request().postDataJSON().paths.map((input: string) => ({ input, path: input === 'memory-vault/Workspace/draft.md' ? canonical : null })) } }))
    await page.route('**/api/chats/alpha-chat-1/file-path?*', route => route.fulfill({ json: { path: canonical } }))
    await page.route('**/api/workspace-file?*', route => route.fulfill({ body: '# Workspace draft\n\nCorrect source workspace.', contentType: 'text/plain' }))
    let pinAttempts = 0
    await page.route('**/api/chats/alpha-chat-1', route => {
      // The boot also GETs the chat detail; only the pin write (PATCH) is mocked.
      if (route.request().method() !== 'PATCH') return route.fallback()
      pinAttempts++
      expect(route.request().postDataJSON().pin.path).toBe(canonical)
      return route.fulfill({ status: 404, json: { error: 'not found' } })
    })
    await boot(page, '/chat/alpha-chat-1', COMPOSER)
    await expect(page.locator('.startup-overlay')).toHaveCount(0)
    const fileLink = page.locator(`a[data-file-path="${canonical}"]`)
    await fileLink.click()
    const viewer = page.locator('.fv-modal')
    await expect(viewer).toBeVisible()
    await expect(viewer).toContainText('Correct source workspace.')
    await expect(viewer.locator('.fv-subtitle')).toContainText(canonical)
    await expect.poll(() => viewer.evaluate(el => el.contains(document.activeElement))).toBe(true)
    if (!mobile) {
      await expect(page.getByText('Could not update pinned file', { exact: true })).toBeVisible()
      expect(pinAttempts).toBe(1)
      await viewer.getByRole('button', { name: 'Pin to sidebar', exact: true }).click()
      await expect.poll(() => pinAttempts).toBe(2)
      await expect(viewer).toBeVisible()
    } else {
      expect(pinAttempts).toBe(0)
    }
    expect((await horizontalOverflow(page)).overflow).toBeLessThanOrEqual(0)
    await page.screenshot({ path: testInfo.outputPath('file-open.png'), fullPage: true })
    await page.keyboard.press('Escape')
    await expect(viewer).toHaveCount(0)
    await expect(fileLink).toBeFocused()
    await page.screenshot({ path: testInfo.outputPath('chat-after-close.png'), fullPage: true })
    await expect(page).toHaveURL(/\/chat\/alpha-chat-1$/)
    // First lazy mount and subsequent opens must share the same focus contract.
    await fileLink.press('Enter')
    await expect(viewer).toBeVisible()
    await expect.poll(() => viewer.evaluate(el => el.contains(document.activeElement))).toBe(true)
    await page.keyboard.press('Escape')
    await expect(viewer).toHaveCount(0)
    await expect(fileLink).toBeFocused()
  })
}

test('downloads the original chat document when the preview is unavailable', async ({ page }, testInfo) => {
  await isolate(page, `chat-file-download-${testInfo.workerIndex}`)
  await page.setViewportSize({ width: 390, height: 844 })
  const path = 'exports/brief.docx'
  const canonical = `/fixture/work/${path}`
  const original = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0xff, 0x00])
  await page.route('**/api/chats/alpha-chat-1/messages*', route => route.fulfill({ json: snapshot([
    { role: 'user', content: 'Write a brief', turn_index: 0 },
    { role: 'assistant', content: `Open \`${path}\`.`, turn_index: 0 },
  ]) }))
  await page.route('**/api/chats/alpha-chat-1/file-paths/resolve', route => route.fulfill({ json: {
    results: [{ input: path, path: canonical }],
  } }))
  await page.route('**/api/chats/alpha-chat-1/file-path?*', route => route.fulfill({ json: { path: canonical } }))
  await page.route('**/api/workspace-file?*', route => route.fulfill({ status: 415, json: { error: 'unsupported type' } }))
  await boot(page, '/chat/alpha-chat-1', COMPOSER)
  await page.locator(`a[data-file-path="${canonical}"]`).click()
  const viewer = page.getByRole('dialog')
  await expect(viewer.getByText('No preview available for this file.')).toBeVisible()
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    viewer.getByRole('link', { name: 'Download original' }).click(),
  ])
  const params = new URL(download.url()).searchParams
  expect(params.get('path')).toBe(canonical)
  expect(params.get('download')).toBe('1')
  expect(download.suggestedFilename()).toBe('brief.docx')
  expect(readFileSync(await download.path())).toEqual(original)
  await expect(viewer).toBeVisible()
  await expect(page).toHaveURL(/\/chat\/alpha-chat-1$/)
})

test('Back closes the file viewer and leaves the chat where it was', async ({ browser }, testInfo) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true })
  const page = await context.newPage()
  try {
    await isolate(page, `chat-file-back-${testInfo.workerIndex}`)
    const canonical = '/fixture/work/memory-vault/Workspace/draft.md'
    await page.route('**/api/chats/alpha-chat-1/messages*', route => route.fulfill({ json: snapshot([
      { role: 'user', content: 'Write a draft', turn_index: 0 },
      { role: 'assistant', content: 'Open `memory-vault/Workspace/draft.md`.', turn_index: 0 },
    ]) }))
    await page.route('**/api/chats/alpha-chat-1/file-paths/resolve', route => route.fulfill({ json: { results: route.request().postDataJSON().paths.map((input: string) => ({ input, path: input === 'memory-vault/Workspace/draft.md' ? canonical : null })) } }))
    await page.route('**/api/chats/alpha-chat-1/file-path?*', route => route.fulfill({ json: { path: canonical } }))
    await page.route('**/api/workspace-file?*', route => route.fulfill({ body: '# Workspace draft\n\nCorrect source workspace.', contentType: 'text/plain' }))
    await boot(page, '/chat/alpha-chat-1', COMPOSER)
    await expect(page.locator('.startup-overlay')).toHaveCount(0)
    const fileLink = page.locator(`a[data-file-path="${canonical}"]`)
    const viewer = page.locator('.fv-modal')
    const marker = () => page.evaluate(() => (history.state?.ciaoOverlay ?? null) as string | null)

    const lengthBefore = await page.evaluate(() => history.length)
    await fileLink.click()
    await expect(viewer).toBeVisible()
    await expect.poll(() => page.evaluate(() => history.length)).toBe(lengthBefore + 1)

    await page.goBack()
    await expect(viewer).toHaveCount(0)
    await expect(page).toHaveURL(/\/chat\/alpha-chat-1$/)
    await expect(fileLink).toBeFocused()

    await fileLink.click()
    await expect(viewer).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(viewer).toHaveCount(0)
    await expect.poll(marker).toBeNull()

    await page.goForward().catch(() => null)
    await expect(viewer).toHaveCount(0)
    await expect(page).toHaveURL(/\/chat\/alpha-chat-1$/)
    await expect.poll(marker).toBeNull()
  } finally {
    await context.close()
  }
})

function compressedBytes(assets: Set<string>) {
  // The fixture serves uncompressed assets. Measure bytes independently of runner speed.
  return [...assets].reduce((total, path) => {
    const asset = new URL(`../../../ciao/web/static${path}`, import.meta.url)
    return total + gzipSync(readFileSync(asset)).byteLength
  }, 0)
}

// A few hundred bytes over budget used to cost a red PR and another CI round.
// Small growth now warns; only a jump past this share of the budget fails.
// Run `npm run check:bundle` before pushing to see the numbers locally.
const BUDGET_TOLERANCE = 0.02

function checkBundleBudget(name: string, bytes: number, budget: number) {
  const limit = Math.floor(budget * (1 + BUDGET_TOLERANCE))
  // Printed so a CI log records the measurement a budget change cites.
  console.log(`bundle budget: ${name} ${bytes} compressed bytes (budget ${budget}, limit ${limit})`)
  if (bytes >= budget && bytes < limit) {
    const message = `${name} is ${bytes - budget} bytes over its ${budget}-byte bundle budget. Trim it or raise the budget with this measurement before the release.`
    console.log(process.env.CI ? `::warning title=Bundle budget::${message}` : `WARNING: ${message}`)
  }
  expect(bytes, `${name} bundle exceeds its budget by more than ${BUDGET_TOLERANCE * 100}%`).toBeLessThan(limit)
}

test('a direct chat stays below the cost of also loading Home', async ({ page }, testInfo) => {
  await isolate(page, `direct-chat-${testInfo.workerIndex}`)
  const assets = new Set<string>()
  page.on('request', request => {
    const path = new URL(request.url()).pathname
    if (/^\/assets\/.*\.(?:js|css)$/.test(path)) assets.add(path)
  })
  await boot(page, '/chat/alpha-chat-1', COMPOSER)
  await expect(page.locator('.messages')).toHaveAttribute('aria-busy', 'false')
  // Native voice adds inline dictation, the conversation dock and the voice
  // controls to a direct chat. CI measured 437,340 bytes on 2026-12-14, so
  // the budget moves by 8,000 to account for the complete feature. Home's
  // Dictate and Start voice mode (#4074) share the composer dictation code,
  // which moves out of ChatPanel into a chunk of its own: CI measured 439,077
  // on 2026-12-14 (a local build: 435,405 before, 437,112 after), so the
  // budget moves to 440,000. The shared composer model picker moves the chip,
  // picker lifecycle and focus handling into ComposerModelPicker.vue for Home
  // and chat: a local build measured 438,223 on 2026-12-15 (CI measured
  // 440,541 on the first version before trimming), so the budget moves to
  // 441,000. Sharing the composer with voice mode keeps attachments and
  // model controls mounted during capture. On 2026-12-17, Node 22 measured
  // 440,975 bytes on 2a23fcd0b and 443,834 on 3d04324e1 (+2,859), so the
  // direct-chat budget moves to 444,000.
  // Interface language selection and localized labels: Node 22.23.4 measured
  // 442,372 on 88c6fe332 and 445,336 with localization (+2,964). Non-English
  // catalogs are lazy and must stay out of the English route.
  const chatBytes = compressedBytes(assets)
  expect([...assets].some(path => path.includes('ComposerOptionsMenu-'))).toBe(false)
  expect([...assets].some(path => path.includes('SubagentCard-'))).toBe(false)
  expect([...assets].some(path => path.includes('ScheduleCard-'))).toBe(false)
  expect([...assets].some(path => path.includes('ListenControls-'))).toBe(false)
  expect([...assets].some(path => path.includes('/NeedsYouStack-'))).toBe(false)
  expect([...assets].some(path => path.includes('ChatVoiceDock-'))).toBe(false)
  expect([...assets].some(path => path.includes('ArchiveSuggestion'))).toBe(false)
  expect([...assets].some(path => path.includes('ArchiveTaskDialog'))).toBe(false)
  expect([...assets].some(path => path.includes('TaskHandoverCard'))).toBe(false)
  expect([...assets].some(path => path.includes('TaskOriginNote'))).toBe(false)
  expect([...assets].filter(path => /\/(TaskSidebarList|TaskBoardView|taskBoard)-/.test(path))).toEqual([])
  // Node 22.23.4: 445,983 on 23219ec3a, 449,835 with searchable Settings
  // navigation. The index must survive a failed Settings page download;
  // the forms themselves stay lazy (also covered by the Home journey).
  expect([...assets].some(path => path.includes('SettingsView-'))).toBe(false)
  expect([...assets].some(path => path.includes('SettingsSidebarNav-'))).toBe(false)
  expect([...assets].some(path => path.includes('/webhooks-'))).toBe(false)
  // Node 22.23.4: 450,439 on 43d3c3526, 451,428 with the inline dictation
  // timer and selection mapping. The marker must paint on the first capture
  // frame, including when the native app is offline.
  // The folding message queue adds 425 after trimming (Node 26.15.1: 450,547 on
  // 55ca457d4, 450,972 with it). CI measured 452,360 before that trim. Queue
  // controls stay in the chat chunk so they survive a deploy that removes old
  // chunks, so the budget moves to 453,000.
  // Named colour themes: CI measured 451,766 on dbc1b1f79 and 455,431 with
  // the palettes (+3,665). They load with the shell so a reload paints the
  // chosen theme at once; the theme editor stays lazy with Settings. With the
  // folding queue as well, Node 26.15.1 measures 454,758, and CI has run about
  // 1,200 higher, so the budget moves from 453,000 to 457,000.
  // Inline mentions (Node 26.15.1): 460,114 on e0ac372e4 and 465,746
  // with scoped resolution, live signals and detail dialogs. Carry forward
  // the existing overage and account for the measured 5,632-byte delta.
  // Home settings anchor in shared navigation (Node 24.22.1): 471,865 on
  // 08403e770 and 471,913 here. Keep the existing overage visible.
  // Sending deferred writes when the page closes (Node 22.23.4): 471,917 on
  // 2f70d1cc5, 16 bytes under the limit, and 472,117 here on a newer develop.
  // It must load with the shell, so the budget moves to 463,000.
  // Touch hover guards apply to the shared shell and chat styles. Node 24.22.1
  // measured 472,007 on 55f5ffe7d and 472,502 on 9eb333b3a (CI: 472,522).
  // Account for the 495-byte delta, keeping the existing overage visible.
  // Response timing (Node 24.22.1): 472,044 on dc8fdffaf and 473,052
  // with the live frame measurement and duration disclosure (+1,008).
  // Load the detailed rows only when the reader opens the duration.
  expect([...assets].some(path => path.includes('TurnTimingDetail-'))).toBe(false)
  // Dictation geometry and motion for the shared shell and active transcript
  // load with chat. Node 24.22.1: 470,805 on 7033530e0 vs 476,311 here.
  // Add just the 5,506-byte difference, preserving the existing warning.
  checkBundleBudget('direct chat', chatBytes, 470_101)
})

test('Home loads chat and file code only when the user needs it', async ({ page }, testInfo) => {
  await isolate(page, `optional-code-${testInfo.workerIndex}`)
  const optionalRequests: string[] = []
  const homeAssets = new Set<string>()
  page.on('request', request => {
    const pathname = new URL(request.url()).pathname
    if (/^\/assets\/.*\.(?:js|css)$/.test(pathname)) homeAssets.add(pathname)
    if (/\/assets\/(?:ArchiveTaskDialog|ArtifactView|ChatPanel|FileViewerModal|HomeIntakeVoice|NotificationInboxList|PinnedFilePanel|SettingsSidebarNav|SettingsView|ModelSelector|NewChatPicker|SlashCommandPicker|composer-tools)-.*\.js$/.test(pathname)) {
      optionalRequests.push(pathname)
    }
  })
  await boot(page)
  // The sidebar can be ready before the Home composer has loaded.
  await expect(page.getByRole('button', { name: /Model for the new chat/ })).toBeVisible()
  expect(optionalRequests).toEqual([])
  expect([...homeAssets].filter(path => /\/(TaskSidebarList|TaskBoardView|taskBoard)-/.test(path))).toEqual([])
  expect([...homeAssets].some(path => path.includes('/voiceModels-'))).toBe(false)
  expect([...homeAssets].some(path => path.includes('/elapsedTime-'))).toBe(false)
  expect([...homeAssets].some(path => path.includes('/webhooks-'))).toBe(false)
  const compressedHomeBytes = compressedBytes(homeAssets)
  // 290,000 bytes (~283 KiB) since 2026-12-14. It was 285,000 earlier that
  // day, 280,000 from 2026-10-26, 270,000 earlier that day, 260,000 from 2026-10-22,
  // before that 250,000, set when the page-load work landed. The notification
  // inbox bell (#2077) is on every page, so its store and projection ship in
  // the shell chunk Home loads: origin/develop measured 257,553 compressed
  // bytes without it and this build measures 263,694, so the inbox costs about
  // 6.1 KB. None of it is optional (the bell count must work on every page,
  // and the row view is already a lazy chunk), which leaves roughly 6 KB of
  // headroom. The shared drag engine (useDragSort) that the sidebar
  // mounts on every page then took the build from 263,694 to 270,564 (#2079),
  // so the budget moved to 280,000. The recent-chats shortcut (#4045) has to
  // listen on every page, and its handler and title-rail list took the CI
  // build to 280,102, so the budget moved to 285,000 on 2026-12-14. The quick
  // entry page (/quick, #4051) then took the merged build to 285,532 (it took
  // 279,920 to 286,311 before the shortcut landed): a second entry into the
  // shared composer stack splits it out of ChatLayout and HomeSurface
  // into about ten smaller chunks, about 6.4 KB of chunking overhead for code
  // Home already loaded, plus about 0.6 KB of quick code in the shell (the
  // quick send itself is a lazy chunk Home never loads). Grouping that stack
  // with manualChunks measured 280,569 on top of 279,920 and grew the chat
  // page and /quick, so the budget moved to 290,000. The native voice feature
  // measured 290,280 on 2026-12-14, so the budget moves to 291,000. Home's
  // voice controls (#4074) load as their own chunk only with the native voice
  // bridge, which a browser lacks; what Home always ships is the intake's
  // voice wiring and the main window's voice-mode handoff listener: CI
  // measured 291,144 on 2026-12-14 (a local build: 289,547 before, 290,376
  // after), so the budget moves to 292,000. The shared composer model picker
  // (ComposerModelPicker.vue) replaces Home's duplicate chip and picker
  // lifecycle: a local build measured 291,631 on 2026-12-15 (CI measured
  // 292,710 on the first version before trimming), so the budget moves to
  // 293,000. Comment dictation keeps its voice component lazy, but the new
  // chunk shifted the shared build: a local build measured 292,985 on
  // 2026-12-15, so the budget moves to 294,000. Raise only with a measurement,
  // not to silence a regression. Workflow child routing and queue error
  // recovery share the project store: with Node 22 base develop measured
  // 293,945 and this change measured 294,447, so the budget moves to 295,000.
  // Device language detection and localized Home labels measured 297,330 on
  // Node 22.23.4, up from 294,953 on 88c6fe332 (+2,377). Keeping the phone
  // sidebar's inline project rename above the keyboard measured 298,036 on CI
  // on 2026-12-19, so the budget moves to 299,000.
  // Node 22.23.4: 298,484 on 23219ec3a, 303,088 with the searchable
  // sidebar, section links and keyboard focus targets shared by both pages.
  // Saved artifacts render directly on Home (square previews, list switch,
  // project badges and refresh status). CI measured 308,278 bytes with them
  // on 00f7def78. Management and the HTML viewer remain lazy.
  // Node 22.23.4: 309,269 bytes with context boundaries and summary
  // replay in the shared socket store. Detailed Activity stays lazy.
  // Named colour themes: CI measured 309,637 on dbc1b1f79 and 313,241 with
  // the palettes (+3,604), which the shell needs for its first paint.
  // The silent-turn mark lives in the shared store, chat rows and Home rows;
  // its cards and restart code are lazy. Node 26.15.1: 313,167 on 8289ad39e,
  // 313,482 with it (+315). CI measured 313,852 on that base, so the budget
  // moves to 315,000.
  // Shared swipe handling, scoped search triggers and Undo add 2,038 bytes
  // on Node 26.15.1 (318,246 on 9848eee18 vs 320,284; Linux CI: 321,339).
  // The search dialog, archive review and touch menu load on demand. Add
  // only the measured feature cost, keeping the existing overage visible.
  // Long-press row actions, deferred send progress and pending reply status:
  // Node 24.22.1 measured 323,299 on e5f40b848 and 323,793 combined (+494).
  // #4295: the shared drag timeout and late-release protection bring Home
  // to 323,982 compressed bytes on Node 22. Allow 200 bytes for this change.
  // Unified search keeps the dialog and registry lazy. Node 26.15.1 measured
  // 323,387 on d90293da3 and 323,559 with the launcher and voice hooks.
  // Add only the 172-byte difference (Linux CI measured 324,257 on 17327a3e9).
  // Node 22.23.4: 324,121 on 49cb67b8d, 324,693 with compact pins,
  // Today tokens and the visible Home health check. The reading and its
  // formatters load only on an alert. Add just the measured 572 bytes.
  // Shared chat signals and link recognition: 323,559 on e0ac372e4 and
  // 323,867 with inline mentions (Node 26.15.1). Add only those 308 bytes.
  // The refresh guard must be present before an update replaces lazy chunks.
  // Node 24.22.1: 324,869 on 7570f9f5b, 325,647 with the guard (+778).
  // Home validates the failed turn before a swipe without loading chat.
  // Node 22.23.4: 325,647 on f8b46b9b2, 326,493 with Retry (+846).
  // Workspace activity preferences (Node 24.22.1): 326,533 on 08403e770
  // and 328,070 here (+1,537). Setup, limits and provider marks load on demand.
  // Home's phone chips measure which names fit before the first paint, so the
  // code loads with the composer. Node 24.22.1: 327,833 on 171c43403 and
  // 328,480 here. Add only those 647 bytes.
  checkBundleBudget('Home', compressedHomeBytes, 322_654)
  await page.screenshot({ path: testInfo.outputPath('home.png'), fullPage: true })

  await page.getByRole('button', { name: /^Notifications,/ }).first().click()
  await expect(page.locator('.notif-inbox')).toBeVisible()
  expect(optionalRequests.some(path => path.includes('/NotificationInboxList-'))).toBe(true)
  await page.keyboard.press('Escape')

  await page.getByRole('button', { name: /Model for the new chat/ }).click()
  await expect(page.getByRole('listbox')).toBeVisible()
  expect(optionalRequests.some(path => path.includes('/ModelSelector-'))).toBe(true)
  await page.keyboard.press('Escape')

  await page.getByRole('link', { name: 'settings', exact: true }).click()
  await expect(page.locator('nav[aria-label="Settings sections"]')).toBeVisible()
  await expect(page.locator('.settings-main')).toBeVisible()
  expect(optionalRequests.some(path => path.includes('/SettingsSidebarNav-'))).toBe(false)
  expect(optionalRequests.some(path => path.includes('/SettingsView-'))).toBe(true)
  await boot(page, '/chat/alpha-chat-1', COMPOSER)
  expect(optionalRequests.some(path => path.includes('/ChatPanel-'))).toBe(true)
  expect(optionalRequests.some(path => /\/(?:FileViewerModal|PinnedFilePanel)-/.test(path))).toBe(false)
  await expect(page.locator('.messages')).toHaveAttribute('aria-busy', 'false')
  await expect(page.locator('.history-skeleton-stack')).toHaveCount(0)
  await page.screenshot({ path: testInfo.outputPath('chat.png'), fullPage: true })
})

for (const action of ['Escape', 'navigation'] as const) {
  test(`${action} cancels the project picker while its code loads`, async ({ page }, testInfo) => {
    await isolate(page, `project-picker-${action}-${testInfo.workerIndex}`)
    const chunk = /\/assets\/NewChatPicker-.*\.js$/
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    await page.route(chunk, async route => {
      await gate
      await route.continue()
    })
    try {
      await boot(page)
      const trigger = page.getByRole('button', { name: /^Choose a project for the new chat/ })
      const dialog = page.getByRole('dialog', { name: 'New chat' })
      await Promise.all([page.waitForRequest(chunk), trigger.click()])
      if (action === 'Escape') await page.keyboard.press('Escape')
      else await page.getByRole('link', { name: 'settings', exact: true }).click()
      const response = page.waitForResponse(chunk)
      release()
      await response
      await expect(dialog).toHaveCount(0)
      if (action === 'Escape') await expect(trigger).toBeFocused()
      else {
        await expect(page).toHaveURL(/\/settings/)
        await page.locator('.nav-links a[href="/"]').click()
      }
      await trigger.click()
      await expect(dialog).toBeVisible()
    } finally {
      release()
    }
  })
}

test('a failed project picker download offers a confirmed reload', async ({ page }, testInfo) => {
  await isolate(page, `project-picker-failure-${testInfo.workerIndex}`)
  await page.route(/\/assets\/NewChatPicker-.*\.js$/, route => route.abort())
  await boot(page)
  await page.getByRole('button', { name: /^Choose a project for the new chat/ }).click()
  const reload = page.getByRole('dialog', { name: 'Reload Ciaobot' })
  await expect(reload).toContainText('The project picker could not load.')
  await reload.getByRole('button', { name: 'Cancel' }).click()
  await expect(reload).toHaveCount(0)
  await page.getByRole('link', { name: 'settings', exact: true }).click()
  await expect(page).toHaveURL(/\/settings/)
})

for (const action of ['escape', 'focus', 'outside'] as const) {
  test(`pending Home model picker cancels on ${action}`, async ({ page }, testInfo) => {
    await isolate(page, `model-pending-${action}-${testInfo.workerIndex}`)
    let release!: () => void
    let requested!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const requestStarted = new Promise<void>(resolve => { requested = resolve })
    await page.route(/\/assets\/ModelSelector-.*\.js$/, async route => {
      requested()
      await gate
      await route.continue()
    })
    try {
      await boot(page)
      const trigger = page.getByRole('button', { name: /Model for the new chat/ })
      const prompt = page.locator('#home-intake-prompt')
      await trigger.click()
      await requestStarted
      if (action === 'escape') await page.keyboard.press('Escape')
      else if (action === 'focus') await prompt.focus()
      else await prompt.click()
      await expect(trigger).toHaveAttribute('aria-expanded', 'false')
      const response = page.waitForResponse(/\/assets\/ModelSelector-.*\.js$/)
      release()
      await response
      await expect(page.getByRole('listbox')).toHaveCount(0)
      if (action !== 'escape') await expect(prompt).toBeFocused()
      else await expect(trigger).toBeFocused()
      await trigger.click()
      await expect(page.getByRole('listbox')).toBeVisible()
    } finally {
      release()
    }
  })
}

test('Settings navigation survives a failed page download and the page offers confirmed reload', async ({ page }, testInfo) => {
  await isolate(page, `settings-nav-load-${testInfo.workerIndex}`)
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  let chunkUrl = ''
  let chunkStarted!: () => void
  const chunkRequest = new Promise<void>(resolve => { chunkStarted = resolve })
  let duplicateStarted!: () => void
  const duplicateRequest = new Promise<void>(resolve => { duplicateStarted = resolve })
  let allowReload = false
  let reloadRequests = 0
  await page.route(/\/assets\/SettingsView-.*\.js$/, async route => {
    chunkUrl = route.request().url()
    chunkStarted()
    if (route.request().resourceType() === 'fetch') duplicateStarted()
    if (!allowReload) {
      await gate
      await route.abort()
    } else {
      reloadRequests++
      await route.continue()
    }
  })
  try {
    await boot(page)
    await page.getByRole('link', { name: 'settings', exact: true }).click()
    const nav = page.getByRole('navigation', { name: 'Settings sections' })
    await expect(nav).toBeVisible()
    await chunkRequest
    // A second request for the same asset must not escape the failure phase.
    const duplicate = page.evaluate(url => fetch(url).then(() => true, () => false), chunkUrl)
    await duplicateRequest
    release()
    expect(await duplicate).toBe(false)
    const error = page.getByRole('alert').filter({ hasText: 'Settings could not load' })
    await expect(error).toBeVisible()
    await expect(nav).toBeVisible()
    await page.screenshot({ path: testInfo.outputPath('settings-nav-error.png') })
    await error.getByRole('button', { name: 'Reload Ciaobot' }).click()
    const dialog = page.getByRole('dialog', { name: 'Reload Ciaobot' })
    await expect(dialog).toContainText('Unsaved changes')
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    await expect(error).toBeVisible()
    await error.getByRole('button', { name: 'Reload Ciaobot' }).click()
    allowReload = true
    await dialog.getByRole('button', { name: 'Reload', exact: true }).click()
    await expect(page.locator('.settings-main')).toBeVisible()
    expect(reloadRequests).toBeGreaterThan(0)
  } finally {
    release()
  }
})
