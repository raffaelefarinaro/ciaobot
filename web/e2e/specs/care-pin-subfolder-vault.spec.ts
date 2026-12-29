import { expect, test, type Page } from '@playwright/test'
import { boot, isolate } from '../support/app'
import { CARE_PROPOSAL_PATH, careReports } from '../../src/lib/careReportFixture'
import { UNSURE_FIXTURE_ITEMS } from '../../src/stories/unsureFixture'

/**
 * Every surface that opens a chat with a file pinned, on a workspace whose
 * vault is a subfolder of its agent root (`alpha/memory-vault`). The engine
 * hands the page install-relative viewer paths (`alpha/memory-vault/...`); a
 * pin anchors a relative path at the chat's agent root (`/install/alpha`), so
 * pinning the raw path is a 404 and the page showed "Could not update pinned
 * file". The page now resolves the viewer path first
 * (`GET /api/workspace-file-path`) and pins the absolute result.
 *
 * The engine's two rules are modelled here: the resolver knows the files under
 * `alpha/` and answers their absolute path, and a pin refuses anything that is
 * not absolute with the engine's own 404.
 */
const PROPOSAL = [
  '---',
  'type: guide-edit',
  'target: AGENTS.md',
  'title: Trim the guide',
  'summary: Removes an outdated status section.',
  'rationale: Nobody uses it.',
  'proposed_change: Delete the section.',
  'created: 2026-11-26',
  'status: draft',
  '---',
  '',
  'Loaded into every chat.',
  '',
].join('\n')
const INSTALL = '/install'
const VAULT = 'alpha/memory-vault'

interface Engine { pins: string[]; creates: { title: string; care_key?: string }[]; messages: string[] }

async function engine(page: Page): Promise<Engine> {
  const seen: Engine = { pins: [], creates: [], messages: [] }
  page.on('websocket', socket => {
    if (!socket.url().endsWith('/ws/chat/care-fix')) return
    socket.on('framesent', ({ payload }) => {
      const frame = JSON.parse(String(payload))
      if (frame.runId) seen.messages.push(frame.messages[0].content)
    })
  })
  await page.route(/\/api\/care-report\?/, route => route.fulfill({
    json: {
      ...careReports.needsYou,
      workspace: 'alpha',
      report_path: `${VAULT}/Workspace/Care-Report.md`,
      unsure_path: `${VAULT}/Workspace/Unsure.md`,
      needs_you: careReports.needsYou.needs_you.map(item => ({
        ...item,
        chat_id: seen.creates.some(c => c.care_key === item.care_key) ? 'care-fix' : '',
        open_path: item.path && item.path !== 'AGENTS.md' ? `${VAULT}/${item.path}` : '',
      })),
    },
  }))
  await page.route(/\/api\/memory\/unsure(\?.*)?$/, route => route.fulfill({
    json: {
      workspace: 'alpha', path: `${VAULT}/Workspace/Unsure.md`, found: true,
      items: UNSURE_FIXTURE_ITEMS, counts: { waiting: UNSURE_FIXTURE_ITEMS.length, ticked: 0 },
    },
  }))
  await page.route(/\/api\/memory\/proposals\?/, route => route.fulfill({ json: {
    workspace: 'alpha', found: true, folder_state: 'available', counts: { waiting: 1 }, skipped: 0, truncated: false,
    items: [{ path: CARE_PROPOSAL_PATH, open_path: `${VAULT}/${CARE_PROPOSAL_PATH}`, revision: 'a'.repeat(64),
      identity: '1:2', withheld: false, type: 'guide-edit', target: 'AGENTS.md', title: 'Trim the guide',
      summary: 'Removes an outdated status section.', rationale: 'Nobody uses it.', proposed_change: 'Delete the section.',
      evidence: [], created: '2026-11-26', status: 'draft', body: 'Loaded into every chat.', problems: [] }],
  } }))
  await page.route(/\/api\/workspace-file-path\?/, route => {
    const path = new URL(route.request().url()).searchParams.get('path') || ''
    return path.startsWith('alpha/') || path.startsWith(`${INSTALL}/`)
      ? route.fulfill({ json: { path: path.startsWith('/') ? path : `${INSTALL}/${path}` } })
      : route.fulfill({ status: 404, json: { error: 'not found' } })
  })
  await page.route(/\/api\/workspace-file\?/, route => route.fulfill({ body: PROPOSAL, contentType: 'text/plain' }))
  await page.route(/\/api\/projects$/, async route => {
    const response = await route.fetch()
    const projects = (await response.json()) as { name: string }[]
    await route.fulfill({ response, json: projects.map(p => (p.name === 'General' ? { ...p, is_auto: true } : p)) })
  })
  await page.route(/\/api\/projects\/alpha-general\/chats$/, async route => {
    if (route.request().method() !== 'POST') return route.fallback()
    const { title, care_key } = route.request().postDataJSON()
    seen.creates.push({ title, care_key })
    const list = await (await page.request.get('/api/chats')).json() as Record<string, unknown>[]
    const row = list.find(c => c.chat_id === 'alpha-chat-2')!
    await route.fulfill({ status: 201, json: { ...row, chat_id: 'care-fix', title, pinned_file_path: '', pin_revision: 0 } })
  })
  await page.route(/\/api\/chats\/care-fix$/, async route => {
    if (route.request().method() !== 'PATCH') return route.fallback()
    const { pin } = route.request().postDataJSON() as { pin: { path: string } }
    seen.pins.push(pin.path)
    if (!pin.path.startsWith('/')) return route.fulfill({ status: 404, json: { error: 'not found' } })
    const list = await (await page.request.get('/api/chats')).json() as Record<string, unknown>[]
    const row = list.find(c => c.chat_id === 'alpha-chat-2')!
    await route.fulfill({ json: { ...row, chat_id: 'care-fix', pinned_file_path: pin.path, pin_revision: 1, dismissed_pin_paths: [] } })
  })
  return seen
}

async function settled(page: Page, seen: Engine, pin: string) {
  await expect.poll(() => seen.pins).toEqual([pin])
  await expect(page.getByText('Could not update pinned file')).toHaveCount(0)
}

test.describe('chats that pin a file, on a subfolder vault', () => {
  test.beforeEach(async ({ page }, testInfo) => {
    await isolate(page, `care-pin-${testInfo.workerIndex}-${testInfo.title}`)
    await page.setViewportSize({ width: 1280, height: 900 })
  })

  const decisions = [
    ['the note item', 3, `${INSTALL}/${VAULT}/People/User.md`, 'Care: Links in People/User.md and 3'],
  ] as const
  for (const [label, index, pin, title] of decisions) {
    test(`Decide in a chat on ${label} pins the note, with a plain title`, async ({ page }) => {
      const seen = await engine(page)
      await boot(page, '/memory/care', '.mc-need')
      await page.locator('.mc-need').nth(index).getByRole('button', { name: /^Decide in a chat: / }).click()
      await settled(page, seen, pin)
      expect(seen.creates).toHaveLength(1)
      expect(seen.creates[0].title.startsWith(title.replace(/[:,]$/, ''))).toBe(true)
      expect(seen.creates[0].title).not.toMatch(/[\[\]`*]/)
      expect(seen.creates[0].care_key).toBe('need:People/User.md')
      await expect.poll(() => seen.messages).toEqual([expect.stringContaining('What should I do?')])
      await expect(page.locator('textarea.chat-input')).toHaveValue('')
      await page.goBack()
      const link = page.getByRole('link', { name: /^Open chat: Links/ })
      await expect(link).toHaveAttribute('href', '/chat/care-fix')
      await link.focus()
      await expect(link).toBeFocused()
      expect((await link.boundingBox())!.height).toBeGreaterThanOrEqual(44)
      await page.screenshot({ path: 'test-results/workspace-care-linked.png' })
      await link.press('Enter')
      await expect(page).toHaveURL(/\/chat\/care-fix$/)
      await expect(page.locator('textarea.chat-input')).toHaveValue('')
      expect(seen.creates).toHaveLength(1)
      expect(seen.messages).toHaveLength(1)
      expect(seen.pins).toHaveLength(1)
    })
  }

  test('a refused care navigation leaves the question for manual send on reopen', async ({ page }) => {
    const seen = await engine(page)
    await boot(page, '/memory/care', '.mc-need')
    await page.evaluate(() => {
      const root = document.querySelector('#app') as Element & {
        __vue_app__: { config: { globalProperties: { $router: {
          beforeEach: (guard: (to: { path: string }) => boolean | void) => () => void
        } } } }
      }
      const remove = root.__vue_app__.config.globalProperties.$router.beforeEach(to => {
        if (to.path === '/chat/care-fix') { remove(); return false }
      })
    })
    await page.getByRole('button', { name: /^Decide in a chat: / }).click()
    await settled(page, seen, `${INSTALL}/${VAULT}/People/User.md`)
    await page.getByRole('link', { name: /^Open chat: Links/ }).click()
    await expect(page.locator('textarea.chat-input')).toHaveValue(/What should I do\?/)
    expect(seen.creates).toHaveLength(1)
    expect(seen.messages).toHaveLength(0)
  })

  test('Approve pins the proposal and sends once without pressing Enter', async ({ page }) => {
    const seen = await engine(page)
    await boot(page, '/memory/care', '.mc-need')
    await page.getByRole('button', { name: /^Review proposal: / }).click()
    await page.getByRole('button', { name: 'Approve in a chat: Trim the guide' }).click()
    await settled(page, seen, `${INSTALL}/${VAULT}/${CARE_PROPOSAL_PATH}`)
    await expect.poll(() => seen.messages).toEqual([expect.stringContaining(`I approve this proposal: ${VAULT}/${CARE_PROPOSAL_PATH}`)])
    await expect(page.locator('textarea.chat-input')).toHaveValue('')
  })

  test('approval keeps navigation when the chat route is delayed', async ({ page }) => {
    const seen = await engine(page)
    await boot(page, '/memory/care', '.mc-need')
    await page.getByRole('button', { name: /^Review proposal: / }).click()
    await page.evaluate(() => {
      const root = document.querySelector('#app') as Element & {
        __vue_app__: { config: { globalProperties: { $router: {
          beforeEach: (guard: (to: { path: string }) => Promise<void> | void) => void
        } } } }
      }
      const state = window as unknown as { chatNavigationHeld: boolean; releaseChatNavigation: () => void }
      const held = new Promise<void>(resolve => { state.releaseChatNavigation = resolve })
      root.__vue_app__.config.globalProperties.$router.beforeEach(to => {
        if (to.path === '/chat/care-fix') {
          state.chatNavigationHeld = true
          return held
        }
      })
    })
    const approve = page.getByRole('button', { name: 'Approve in a chat: Trim the guide' })
    await approve.click()
    await expect.poll(() => page.evaluate(() => (window as unknown as { chatNavigationHeld: boolean }).chatNavigationHeld)).toBe(true)
    await settled(page, seen, `${INSTALL}/${VAULT}/${CARE_PROPOSAL_PATH}`)
    expect(seen.messages).toHaveLength(0)
    await page.evaluate(() => (window as unknown as { releaseChatNavigation: () => void }).releaseChatNavigation())
    await expect(page).toHaveURL(/\/chat\/care-fix$/)
    await expect.poll(() => seen.messages).toEqual([expect.stringContaining('I approve this proposal:')])
    await expect(page.locator('textarea.chat-input')).toHaveValue('')
    await page.goBack()
    await expect(page).toHaveURL(/\/memory\/queue\?section=skills$/)
  })

  test('a refused chat navigation is not reported as open', async ({ page }) => {
    const seen = await engine(page)
    const sockets: { url: string; closed: boolean }[] = []
    page.on('websocket', socket => {
      const entry = { url: socket.url(), closed: false }
      sockets.push(entry)
      socket.on('close', () => { entry.closed = true })
    })
    await boot(page, '/chat/alpha-chat-2', 'textarea.chat-input')
    await expect.poll(() => sockets.some(s => s.url.includes('/ws/chat/alpha-chat-2') && !s.closed)).toBe(true)
    await page.evaluate(() => {
      const root = document.querySelector('#app') as Element & { __vue_app__: { config: { globalProperties: { $router: { push: (path: string) => Promise<unknown> } } } } }
      return root.__vue_app__.config.globalProperties.$router.push('/memory/care')
    })
    await expect(page.locator('.mc-need').first()).toBeVisible()
    const active = () => page.evaluate(() => {
      const app = (document.querySelector('#app') as Element & { __vue_app__: { config: { globalProperties: { $pinia: { _s: Map<string, { activeChatId: string }> } } } } }).__vue_app__
      return app.config.globalProperties.$pinia._s.get('projects')!.activeChatId
    })
    expect(await active()).toBe('alpha-chat-2')
    await page.getByRole('button', { name: /^Review proposal: / }).click()
    await page.evaluate(() => {
      const root = document.querySelector('#app') as Element & {
        __vue_app__: { config: { globalProperties: { $router: {
          beforeEach: (guard: (to: { path: string }) => boolean | void) => void
        } } } }
      }
      root.__vue_app__.config.globalProperties.$router.beforeEach(to => {
        if (to.path === '/chat/care-fix') {
          ;(window as unknown as { chatNavigationRefused: boolean }).chatNavigationRefused = true
          return false
        }
      })
    })
    await page.getByRole('button', { name: 'Approve in a chat: Trim the guide' }).click()
    await settled(page, seen, `${INSTALL}/${VAULT}/${CARE_PROPOSAL_PATH}`)
    await expect.poll(() => page.evaluate(() => (window as unknown as { chatNavigationRefused: boolean }).chatNavigationRefused)).toBe(true)
    await expect(page).toHaveURL(/\/memory\/queue\?section=skills$/)
    await expect(page.getByText('A new chat is open with the request. Read it, then press Send.')).toHaveCount(0)
    expect(await active()).toBe('alpha-chat-2')
    expect(sockets.some(s => s.url.includes('/ws/chat/alpha-chat-2') && !s.closed)).toBe(true)
    expect(sockets.some(s => s.url.includes('/ws/chat/care-fix'))).toBe(false)
    expect(seen.messages).toHaveLength(0)
  })

  test('lost workspace authority while navigation is held prevents the chat route', async ({ page }) => {
    const seen = await engine(page)
    await boot(page, '/memory/care', '.mc-need')
    await page.getByRole('button', { name: /^Review proposal: / }).click()
    await page.evaluate(() => {
      const app = (document.querySelector('#app') as Element & { __vue_app__: { config: { globalProperties: {
        $router: {
          beforeEach: (guard: (to: { path: string }) => Promise<void> | void) => void
          afterEach: (guard: (to: { path: string }) => void) => void
        }
      } } } }).__vue_app__
      const state = window as unknown as { held: boolean; release: () => void }
      const held = new Promise<void>(resolve => { state.release = resolve })
      app.config.globalProperties.$router.beforeEach(to => {
        if (to.path === '/chat/care-fix') { state.held = true; return held }
      })
      app.config.globalProperties.$router.afterEach(to => {
        if (to.path === '/chat/care-fix') (window as unknown as { finished: boolean }).finished = true
      })
    })
    await page.getByRole('button', { name: 'Approve in a chat: Trim the guide' }).click()
    await expect.poll(() => page.evaluate(() => (window as unknown as { held: boolean }).held)).toBe(true)
    await settled(page, seen, `${INSTALL}/${VAULT}/${CARE_PROPOSAL_PATH}`)
    await page.evaluate(() => {
      const app = (document.querySelector('#app') as Element & { __vue_app__: { config: { globalProperties: {
        $pinia: { _s: Map<string, { workspaceRegistryStatus: string }> }
      } } } }).__vue_app__
      app.config.globalProperties.$pinia._s.get('projects')!.workspaceRegistryStatus = 'loading'
      ;(window as unknown as { release: () => void }).release()
    })
    await expect.poll(() => page.evaluate(() => (window as unknown as { finished: boolean }).finished)).toBe(true)
    await expect(page).toHaveURL(/\/memory\/queue\?section=skills$/)
    expect(seen.messages).toHaveLength(0)
  })

  test('Optimize pins the workspace guide', async ({ page }) => {
    const seen = await engine(page)
    await boot(page, '/memory/care', '.mc-need')
    await page.getByRole('button', { name: /^Optimize/ }).click()
    await settled(page, seen, `${INSTALL}/alpha/AGENTS.md`)
    await expect.poll(() => seen.messages).toEqual([expect.stringContaining('wait for my approval')])
  })

  test('Go through the Unsure list pins Unsure.md', async ({ page }) => {
    const seen = await engine(page)
    await boot(page, '/memory/unsure', '.rq-row')
    await page.getByRole('button', { name: 'Go through it with Ciaobot' }).click()
    await settled(page, seen, `${INSTALL}/${VAULT}/Workspace/Unsure.md`)
  })
})
