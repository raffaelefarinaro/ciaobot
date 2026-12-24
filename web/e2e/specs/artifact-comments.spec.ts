import { snapshot } from '../../src/test/agUiFixtures'
import { readFileSync } from 'node:fs'
import { expect, test, type Page } from '@playwright/test'
import { boot, COMPOSER, isolate } from '../support/app'

/**
 * Commenting on an HTML artifact behaves like commenting on Markdown.
 *
 * Only a real browser can show this: the artifact runs in a sandboxed,
 * opaque-origin frame, jsdom has no CSS Custom Highlight API, and focus and
 * keystrokes inside a frame are exactly what never reached the page.
 *
 * - A selection in the frame gets the page's own `.fv-comment-trigger` (the
 *   bridge used to draw a different orange pill inside the frame).
 * - Typing with a frame selection opens the composer seeded with the key.
 * - Commenting across <th> cells leaves the header row's child count alone:
 *   a <mark> around the indentation between cells rendered as a phantom
 *   column and shifted every row under it.
 */
const BRIDGE = (() => {
  const py = readFileSync(new URL('../../../ciao/web/artifact_bridge.py', import.meta.url), 'utf8')
  const open = 'BRIDGE_SCRIPT = r"""'
  const from = py.indexOf(open) + open.length
  return py.slice(from, py.indexOf('"""', from))
})()

const TABLE_DOC = `<!doctype html><html><head><script>
${BRIDGE}
</script><style>body{font:16px/1.5 sans-serif;padding:16px}th,td{padding:4px 12px;border:1px solid #ccc}</style></head>
<body>
  <table>
    <thead>
      <tr>
        <th>Name</th>
        <th>Owner</th>
        <th>Status</th>
      </tr>
    </thead>
    <tbody>
      <tr><td>Alpha</td><td>Ana</td><td>Open</td></tr>
    </tbody>
  </table>
</body></html>`

async function openArtifact(page: Page, session: string, doc = TABLE_DOC, pinned = false) {
  await isolate(page, session)
  const canonical = '/fixture/work/memory-vault/Workspace/table.html'
  await page.route('**/api/chats/alpha-chat-1/messages*', route => route.fulfill({ json: snapshot([
    { role: 'user', content: 'Build a table', turn_index: 0 },
    { role: 'assistant', content: 'Open [table](memory-vault/Workspace/table.html).', turn_index: 0 },
  ]) }))
  await page.route('**/api/chats/alpha-chat-1/file-path?*', route => route.fulfill({ json: { path: canonical } }))
  await page.route('**/api/workspace-file?*', route => route.fulfill({ body: doc, contentType: 'text/html' }))
  await page.route('**/api/workspace-html?*', route => route.fulfill({ body: doc, contentType: 'text/html' }))
  // A refused pin falls back to the file viewer modal.
  await page.route('**/api/chats/alpha-chat-1', route => {
    if (route.request().method() !== 'PATCH') return route.fallback()
    if (!pinned) return route.fulfill({ status: 404, json: { error: 'not found' } })
    return route.fulfill({ json: { chat_id: 'alpha-chat-1', pinned_file_path: canonical, pin_revision: 1, dismissed_pin_paths: [] } })
  })

  await boot(page, '/chat/alpha-chat-1', COMPOSER)
  await page.locator('a[data-file-path="memory-vault/Workspace/table.html"]').click()
  const viewer = page.locator(pinned ? '.pinned-file-panel' : '.fv-modal')
  await expect(viewer.locator('.hav-frame')).toBeVisible()
  const frame = viewer.frameLocator('.hav-frame')
  await expect(frame.locator('body')).toBeVisible()
  return frame
}

test.use({ viewport: { width: 1280, height: 900 } })

for (const pinned of [false, true]) {
  test(`keyboard confirms and dismisses ${pinned ? 'pinned' : 'modal'} artifact links`, async ({ page, browserName }, info) => {
    // macOS WebKit's default tab order includes links with Option+Tab.
    const nextLink = browserName === 'webkit' && process.platform === 'darwin' ? 'Alt+Tab' : 'Tab'
    const frame = await openArtifact(page, info.testId, TABLE_DOC.replace('</body>', '<a href="/tasks">Tasks</a></body>'), pinned)
    const source = frame.getByRole('link', { name: 'Tasks' })
    const cancel = page.locator('.artifact-link button')
    const offer = page.locator('.artifact-link a')
    for (const key of ['Enter', 'Escape']) {
      await source.focus()
      await page.keyboard.press('Enter')
      await expect(cancel).toBeFocused()
      if (key === 'Escape') {
        await page.keyboard.press(nextLink)
        await expect(offer).toBeFocused()
      }
      await page.keyboard.press(key)
      await expect(cancel).toHaveCount(0)
      await expect(page.locator('.hav-frame')).toBeFocused()
      await expect(page).toHaveURL(/\/chat\/alpha-chat-1/)
    }
    await source.focus()
    await page.keyboard.press('Enter')
    await expect(cancel).toBeFocused()
    await page.keyboard.press(nextLink)
    await expect(offer).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(page).toHaveURL(/\/tasks$/)
  })
}

test.describe('mobile library links', () => {
  test.use({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true })
  test('touch confirmation fits long URLs and opens only after a second tap', async ({ page }, info) => {
    await isolate(page, info.testId)
    const destination = `https://example.invalid/${'x'.repeat(4000)}`
    const doc = TABLE_DOC.replace('</body>', `<a href="${destination}">Source</a> <a href="/tasks">Tasks</a></body>`)
    await page.route('**/api/artifacts/report?workspace=alpha', route => route.fulfill({ json: {
      id: 'report', title: 'Report', revision: 'v1', updated_at: new Date().toISOString(),
      saved: true, archived: false, files: ['index.html'], schedules: [], folder: 'report',
    } }))
    await page.route('**/api/artifacts/report/preview?*', route => route.fulfill({ body: doc, contentType: 'text/html' }))
    await boot(page, '/artifacts/report?manage=1', '.workbench iframe')
    const frame = page.frameLocator('.workbench iframe')
    const offer = page.locator('.artifact-link a')
    const cancel = page.locator('.artifact-link button')
    await frame.getByText('Source').tap()
    await expect(offer).toHaveText(destination)
    await expect(cancel).toBeFocused()
    for (const target of [cancel, offer]) {
      await expect(target).toBeInViewport({ ratio: 1 })
      const box = await target.boundingBox()
      expect(box!.height).toBeGreaterThanOrEqual(44)
      expect(box!.width).toBeGreaterThanOrEqual(44)
    }
    expect(await offer.evaluate(el => el.scrollWidth <= el.clientWidth && el.scrollHeight > el.clientHeight)).toBe(true)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await cancel.tap()
    await expect(offer).toHaveCount(0)
    await frame.getByText('Tasks').tap()
    await expect(offer).toHaveText('/tasks')
    await expect(page).toHaveURL(/\/artifacts\/report\?manage=1/)
    await offer.tap()
    await expect(page).toHaveURL(/\/tasks$/)
  })
})

test('artifact links need a separate host click and preserve the sandbox', async ({ page, context }, info) => {
  const destination = 'https://example.invalid/report'
  await context.route('https://example.invalid/**', route => route.fulfill({ body: 'Report', contentType: 'text/html' }))
  const frame = await openArtifact(page, info.testId, TABLE_DOC.replace('</body>', `
    <a href="${destination}"><span>Report</span></a>
    <a href="/tasks">Tasks</a>
    <a href="/api/status">Unsafe</a>
    <button onclick="parent.postMessage({frame:'ciao-artifact',type:'ciao:artifact-link',href:'/tasks'},'*')">Forge</button>
    </body>`))
  const offer = page.locator('.artifact-link a')
  await frame.getByText('Report').click({ modifiers: ['Alt'] })
  const dialog = page.getByRole('dialog', { name: 'Add comment', exact: true })
  await expect(dialog).toBeVisible()
  await expect(offer).toHaveCount(0)
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await frame.getByText('Report').evaluate(el => (el as HTMLElement).click())
  await frame.getByText('Unsafe').click()
  await expect(offer).toHaveCount(0)
  await frame.getByText('Forge').click()
  await expect(offer).toHaveText('/tasks')
  await expect(page).toHaveURL(/\/chat\/alpha-chat-1/)
  await offer.evaluate(el => (el as HTMLElement).click())
  await expect(offer).toBeVisible()
  await frame.getByText('Report').click()
  await expect(offer).toHaveText('/tasks')
  await page.locator('.artifact-link button').click()
  await frame.getByText('Report').click()
  await expect(offer).toHaveText(destination)
  expect(context.pages()).toHaveLength(1)
  const popup = context.waitForEvent('page')
  await offer.click()
  const report = await popup
  await expect(report).toHaveURL(destination)
  expect(await report.evaluate(() => window.opener === null)).toBe(true)
  await report.close()
  await expect(page.locator('.hav-frame')).toHaveAttribute('sandbox', 'allow-scripts')
  await frame.getByText('Tasks').press('Enter')
  await expect(offer).toHaveText('/tasks')
  await offer.click()
  await expect(page).toHaveURL(/\/tasks$/)
  await expect(page.locator('.fv-modal')).toHaveCount(0)
})

async function openTableComment(page: Page, session: string) {
  const frame = await openArtifact(page, session)
  const row = frame.locator('thead tr')
  const before = await row.evaluate(tr => tr.childNodes.length)

  // Focus the frame, then select "Name … Status" across the three <th>s.
  await frame.locator('tbody td').first().click()
  await row.evaluate(tr => {
    const ths = tr.querySelectorAll('th')
    const range = document.createRange()
    range.setStart(ths[0].firstChild as Node, 0)
    range.setEnd(ths[2].firstChild as Node, 6)
    const sel = getSelection()
    sel?.removeAllRanges()
    sel?.addRange(range)
  })

  // The page's own Comment button, not a pill inside the frame.
  const trigger = page.locator('.fv-comment-trigger')
  await expect(trigger).toBeVisible()
  await expect(trigger).toHaveText('Comment')
  await expect(frame.locator('#ciao-comment-pill')).toHaveCount(0)
  await page.screenshot({ path: test.info().outputPath('artifact-comment-trigger.png'), fullPage: false })

  // Typing with focus in the frame opens the composer, seeded with the key.
  await page.keyboard.press('W')
  const dialog = page.getByRole('dialog', { name: 'Add comment', exact: true })
  await expect(dialog).toBeVisible()
  const textarea = dialog.locator('textarea')
  await expect(textarea).toHaveValue('W')
  await expect(textarea).toBeFocused()
  await expect(trigger).toBeHidden()
  return { frame, row, before, dialog, textarea }
}

test('native dictation edits the comment and leaves it open for typing', async ({ page }, info) => {
  await page.addInitScript(() => {
    localStorage.setItem('ciao-theme', 'dark')
    const postMessage = ({ op, id }: { op: string; id: string }) => {
      if (op !== 'listen' && op !== 'finish') return
      queueMicrotask(() => window.dispatchEvent(new CustomEvent('ciao-voice', {
        detail: { id, type: op === 'listen' ? 'partial' : 'final', text: 'Which owner' },
      })))
    }
    Object.defineProperty(window, 'webkit', { value: { messageHandlers: { ciaoVoice: { postMessage } } } })
  })
  const { dialog, textarea } = await openTableComment(page, `dictate-comment-${info.workerIndex}`)
  const draft = await textarea.inputValue()
  await textarea.selectText()
  await dialog.getByRole('button', { name: 'Dictate', exact: true }).click()
  await expect(textarea).toHaveValue(draft)
  await expect(textarea).toBeFocused()
  await dialog.screenshot({ path: info.outputPath('recording.png') })
  await dialog.getByRole('button', { name: 'Stop dictation' }).click()
  await expect(textarea).toHaveValue('Which owner')
  await expect(dialog.getByRole('button', { name: 'Dictate', exact: true })).toBeVisible()
  await page.keyboard.type('?')
  await expect(textarea).toHaveValue('Which owner?')
  await dialog.screenshot({ path: info.outputPath('comment.png') })
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(dialog).toBeHidden()
})

test('a selection across header cells comments like Markdown and keeps the table intact', async ({ page }, testInfo) => {
  const { frame, row, before, dialog } = await openTableComment(page, `artifact-comments-${testInfo.workerIndex}`)
  await page.keyboard.type('hich owner?')
  await dialog.getByRole('button', { name: 'Add comment', exact: true }).click()
  await expect(dialog).toBeHidden()

  // The comment is painted without touching the document: same row, no marks.
  await expect.poll(() => frame.locator('body').evaluate(() => CSS.highlights.has('ciao-comment'))).toBe(true)
  expect(await row.evaluate(tr => tr.childNodes.length)).toBe(before)
  await expect(frame.locator('mark')).toHaveCount(0)
  expect(await frame.locator('tbody tr').evaluate(tr => tr.children.length)).toBe(3)

  await page.screenshot({ path: testInfo.outputPath('artifact-comment.png'), fullPage: false })
})

const CONTROL_DOC = `<!doctype html><html><head><script>
${BRIDGE}
</script><style>body{font:16px/1.5 sans-serif;padding:16px}p{margin:0 0 12px}</style></head>
<body>
  <div id="box">
    <p>First paragraph of the comment.</p>
    <p>Second one with <button id="go" onclick="this.textContent='pressed'">Go</button> inside it.</p>
  </div>
</body></html>`

test('a control inside a commented span keeps working', async ({ page }, testInfo) => {
  // getClientRects on a range that contains whole elements returns their
  // border boxes, so the whole commented block (and its button) used to
  // open the comment and swallow the click.
  const frame = await openArtifact(page, `artifact-controls-${testInfo.workerIndex}`, CONTROL_DOC)
  const box = frame.locator('#box')
  await frame.locator('#box p').first().click()
  await box.evaluate(el => {
    const range = document.createRange()
    range.selectNodeContents(el)
    getSelection()?.removeAllRanges()
    getSelection()?.addRange(range)
  })
  await expect(page.locator('.fv-comment-trigger')).toBeVisible()
  await page.keyboard.press('N')
  const dialog = page.getByRole('dialog', { name: 'Add comment', exact: true })
  await expect(dialog.locator('textarea')).toHaveValue('N')
  await dialog.locator('textarea').fill('Note')
  await dialog.getByRole('button', { name: 'Add comment', exact: true }).click()
  await expect(dialog).toBeHidden()
  await expect.poll(() => box.evaluate(() => CSS.highlights.has('ciao-comment'))).toBe(true)

  await frame.locator('#go').click()
  await expect(frame.locator('#go')).toHaveText('pressed')

  // The text itself still shows the pointer.
  await frame.locator('#box p').first().hover({ position: { x: 20, y: 10 } })
  await expect.poll(() => box.evaluate(() => document.documentElement.classList.contains('ciao-comment-hover'))).toBe(true)
})
