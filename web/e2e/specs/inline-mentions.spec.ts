import { expect, test, type Page } from '@playwright/test'
import { snapshot } from '../../src/test/agUiFixtures'
import { boot, COMPOSER, fixtureWrites, horizontalOverflow, isolate, seedInbox, settled } from '../support/app'

const working = 'chat-0123abcd'
const unread = 'chat-abcdef12'
const archived = 'chat-99887766'
const task = '0123456789abcdef0123456789abcdef'
const draft = 'Keep this unsent'
const references = `Try /impeccable and /prototype for @task/${task}. Ask @reviewer about @memory-vault/Mobile/Navigation.md in @project/alpha-notes.`

async function streams(page: Page, chat_ids: string[]) {
  expect((await page.request.post('/__fixture__/streams', { data: { chat_ids } })).ok()).toBe(true)
}

async function seed(page: Page) {
  // The fixture patches existing rows by their original IDs. Give them real
  // engine-shaped IDs so both the list and individual detail reads agree.
  await seedInbox(page, {
    chats: {
      'alpha-chat-2': { chat_id: working, title: 'Navigation fix', project_id: 'alpha-general' },
      'alpha-chat-3': {
        chat_id: unread, title: 'Release notes', archived: false, archive_path: '', postprocess: null,
        last_activity_at: '2026-01-02T10:00:00Z', last_read_at: '2026-01-01T09:05:00Z', last_snippet: 'Ready',
      },
      'alpha-chat-6': { chat_id: archived, title: 'Earlier design' },
    },
    tasks: { alpha: [{
      id: task, title: 'Check mobile layout', status: 'in_review', project_id: 'alpha-general',
      due: '', assignee: 'user', chat_id: '', attempt_id: '', revision: 'a'.repeat(64),
      relative_path: `Workspace/Tasks/${task}.md`, body: 'Check the narrow layout.',
      created_at: '2026-01-01T09:00:00Z', updated_at: '2026-01-01T09:05:00Z',
    }] },
  })
  await streams(page, [working])
  const projects = [
    { project_id: 'alpha-general', name: 'General', workspace: 'alpha', order: 0, vault_folder: 'Mobile' },
    { project_id: 'alpha-notes', name: 'Mobile app', workspace: 'alpha', order: 1 },
  ]
  expect((await page.request.post('/__fixture__/projects', { data: { projects } })).ok()).toBe(true)
  await page.route('**/api/projects/alpha-general/files*', route => route.fulfill({ json: [
    { path: 'Navigation.md', vault_path: 'memory-vault/Mobile/Navigation.md' },
  ] }))
  await page.route('**/api/agent-assets*', route => route.fulfill({ json: {
    subagents: [{ name: 'reviewer', description: 'Review the changes.' }], commands: [],
  } }))
  await page.route('**/api/commands*', route => route.fulfill({ json: {
    commands: [{ name: 'prototype', source: 'project', description: 'Preview the layout.', argument_hint: '', path: 'commands/prototype.md' }],
    skills: [{ name: 'impeccable', source: 'skill', description: 'Polish the interface.', argument_hint: '', path: 'skills/impeccable/SKILL.md' }],
  } }))
  await page.route('**/api/chats/alpha-chat-1/messages*', route => route.fulfill({ json: snapshot([
    {
      role: 'user', turn_index: 0, sent_at: '2026-01-01T09:00:00Z',
      content: `Waiting for @chat/${working}. Compare @chat/${unread} with @chat/${archived}.\n\n${references}`,
    },
    {
      role: 'assistant', turn_index: 0, sent_at: '2026-01-01T09:01:00Z', duration_ms: 60000,
      content: `${references}\n\nKeep \`/prototype\` and [the guide](https://example.org/impeccable) unchanged.`,
    },
  ]) }))
}

for (const phone of [false, true]) {
  const mode = phone ? 'phone' : 'desktop'
  test.describe(`inline mentions on ${mode}`, () => {
    test.use({
      viewport: phone ? { width: 390, height: 844 } : { width: 1280, height: 900 },
      hasTouch: phone, isMobile: phone, reducedMotion: phone ? 'reduce' : 'no-preference',
    })

    test.beforeEach(async ({ page }, info) => {
      await isolate(page, info.testId)
      await page.addInitScript(theme => localStorage.setItem('ciao-theme', theme), phone ? 'light' : 'dark')
      await seed(page)
      await boot(page, '/chat/alpha-chat-1', COMPOSER)
    })

    test('queued mentions show titles, signals and inline controls without sending', async ({ page, browserName }, info) => {
      test.skip(browserName === 'webkit', 'the mocked agent catalog is not served after a reload in WebKit')
      const text = `Check @chat/${working} with @reviewer and share the results in @project/alpha-notes.`
      await seedInbox(page, { chats: { 'alpha-chat-1': { pending_queue: [{ id: 'q1', text }] } } })
      await page.reload()
      const row = page.locator('.queued-text')
      const link = row.getByRole('link', { name: /Navigation fix/i })
      await expect(link).toHaveAccessibleName(/working/i)
      await expect(row).not.toContainText('@chat/')
      const more = page.locator('.queued-expand')
      await settled(row)
      if (await more.isVisible()) await more.click()
      await expect(row.getByRole('button', { name: /Mobile app/ })).toBeVisible()
      await expect.poll(() => row.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
      await page.screenshot({ path: info.outputPath(`${mode}-queue.png`) })
      await row.getByRole('button', { name: /reviewer/ }).click()
      await expect(page.getByRole('dialog')).toContainText('Review the changes.')
      await page.keyboard.press('Escape')
      await expect(row).toBeVisible()
      await link.click()
      await expect(page).toHaveURL(`/chat/${working}`)
      await page.goBack()
      await expect(link).toBeFocused()
    })

    test('a draft names its references without changing the text', async ({ page }, info) => {
      const input = page.locator(COMPOSER)
      const text = `Ask @reviewer if @chat/${working} needs /impeccable in @project/alpha-notes `
      await input.fill(text)
      const mentions = page.locator('.composer-surface .draft-mention')
      await expect(mentions).toHaveCount(4)
      await expect(mentions.nth(1).locator('b')).toHaveText('Navigation fix')
      await expect(mentions.nth(2).locator('b')).toHaveText('/impeccable')
      await expect(input).toHaveValue(text)
      // A name that repeats its token is never shortened; a title may be.
      await expect(mentions.nth(2).locator('b')).toHaveCSS('text-overflow', 'clip')
      await expect(mentions.nth(1).locator('b')).toHaveCSS('text-overflow', 'ellipsis')
      // A project keeps its folder, in the draft and the sent bubble.
      for (const icon of [mentions.nth(3).locator('svg'), page.locator('.message-wrap.user button[data-inline-mention^="@project/"] svg')]) {
        await expect(icon.locator('> *')).toHaveCount(1)
        await expect(icon.locator('path')).toHaveAttribute('d', 'M3 5h6l2 3h10v11H3z')
      }
      // The painted copy must wrap exactly like the field, line by line.
      const heights = await input.evaluate((el: HTMLTextAreaElement) => {
        const layer = el.parentElement!.querySelector<HTMLElement>('.draft-mentions')!
        const field = el.cloneNode() as HTMLTextAreaElement
        field.value = el.value
        field.style.cssText = 'height:0;min-height:0;position:absolute;visibility:hidden'
        el.after(field)
        const height = layer.style.height
        layer.style.height = '0px'
        const result = [field.scrollHeight, layer.scrollHeight]
        layer.style.height = height
        field.remove()
        return result
      })
      expect(Math.abs(heights[0] - heights[1])).toBeLessThanOrEqual(1)
      await page.locator('.composer-surface').screenshot({ path: info.outputPath(`${mode}-draft.png`) })
      // The caret inside a token reveals what was typed, and edits stay plain.
      await input.evaluate((el: HTMLTextAreaElement, at) => el.setSelectionRange(at, at), text.indexOf(working) + 3)
      await expect(mentions.nth(1)).toHaveClass(/is-raw/)
      await expect(mentions.nth(1).locator('b')).toBeHidden()
      await page.keyboard.press('Backspace')
      await expect(mentions).toHaveCount(3)
    })

    test('the picker inserts a stable task token without sending', async ({ page }) => {
      const input = page.locator(COMPOSER)
      await input.fill('Review @check')
      const option = page.getByRole('option').filter({ hasText: 'Check mobile layout' })
      await expect(option).toBeVisible()
      if (phone) await option.tap()
      else await input.press('Enter')
      await expect(input).toHaveValue(`Review @task/${task} `)
    })

    test('archive glyph opens the read-only chat at enlarged text size', async ({ page }) => {
      await page.setViewportSize({ width: phone ? 360 : 640, height: 740 })
      await page.evaluate(() => document.documentElement.style.setProperty('--font-scale', '1.5'))
      const bubble = page.locator('.message-wrap.user')
      const link = bubble.getByRole('link', { name: /Earlier design.*archived/i })
      await expect(link.locator('svg')).toBeVisible()
      await expect.poll(() => bubble.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
      await link.click()
      await expect(page).toHaveURL(`/chat/${archived}`)
      await expect(page.locator('.archived-notice')).toBeVisible()
      expect((await fixtureWrites(page)).some(write => write.path.endsWith('/archive'))).toBe(false)
    })

    test('live status keeps focus and chat navigation survives Back', async ({ page }, info) => {
      const bubble = page.locator('.message-wrap.user')
      const link = bubble.getByRole('link', { name: /Navigation fix/i })
      await expect(link).toHaveAccessibleName(/working/i)
      await expect(link).toHaveAttribute('title', /working/i)
      await expect(bubble.getByRole('link', { name: /Release notes/i })).toHaveAccessibleName(/unread/i)
      await expect(bubble.getByRole('link', { name: /Earlier design/i })).toHaveAccessibleName(/archived/i)
      await expect(bubble).not.toContainText('@chat/')
      await page.locator(COMPOSER).fill(draft)
      await link.focus()
      await page.screenshot({ path: info.outputPath(`${mode}-signals.png`) })
      await streams(page, [])
      await expect(link).not.toHaveAccessibleName(/working/i)
      await expect(link).toBeFocused()
      if (phone) await link.tap()
      else await page.keyboard.press('Enter')
      await expect(page).toHaveURL(`/chat/${working}`)
      await page.goBack()
      await expect(page).toHaveURL('/chat/alpha-chat-1')
      await expect(page.locator(COMPOSER)).toHaveValue(draft)
      await expect(link).toBeFocused()
    })

    test('mixed references fit both bubbles and open read-only descriptions or task detail', async ({ page }, info) => {
      const user = page.locator('.message-wrap.user')
      const reply = page.locator('.message-wrap.assistant')
      const controls = 'a, button, [role="button"], [role="link"]'
      for (const bubble of [user, reply]) {
        for (const label of ['/prototype', '/impeccable', '@reviewer', 'Navigation.md', 'Mobile app', 'Check mobile layout']) {
          await expect(bubble.locator(controls).filter({ hasText: label })).toBeVisible()
        }
        await expect(bubble.locator(controls).filter({ hasText: 'Check mobile layout' })).toContainText(/in review/i)
        await settled(bubble)
        await expect.poll(() => bubble.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
      }
      const literal = reply.locator('p').filter({ hasText: 'Keep ' }).locator('code')
      await expect(literal).toHaveText('/prototype')
      await expect(literal.locator(controls)).toHaveCount(0)
      await expect(reply.getByRole('link', { name: 'the guide' })).toHaveAttribute('href', 'https://example.org/impeccable')
      await expect.poll(async () => (await horizontalOverflow(page)).overflow).toBeLessThanOrEqual(0)
      if (phone) {
        for (const target of await user.locator('button.inline-mention').all()) {
          const box = await target.boundingBox()
          expect(box?.height).toBeGreaterThanOrEqual(44)
          expect(box?.width).toBeGreaterThanOrEqual(44)
        }
        await user.evaluate(el => el.scrollIntoView({ block: 'start' }))
      }
      await page.screenshot({ path: info.outputPath(`${mode}-mentions.png`) })
      await page.locator(COMPOSER).fill(draft)
      for (const [trigger, description] of [
        [user.locator(controls).filter({ hasText: '/prototype' }), 'Preview the layout.'],
        [reply.locator(controls).filter({ hasText: '/impeccable' }), 'Polish the interface.'],
        [reply.locator(controls).filter({ hasText: '@reviewer' }), 'Review the changes.'],
      ] as const) {
        await trigger.focus()
        if (phone) await trigger.tap()
        else await page.keyboard.press('Enter')
        const dialog = page.getByRole('dialog').filter({ hasText: description })
        await expect(dialog).toBeVisible()
        if (phone) await dialog.getByRole('button', { name: 'Close', exact: true }).tap()
        else await page.keyboard.press('Escape')
        await expect(dialog).toBeHidden()
        await expect(trigger).toBeFocused()
        await expect(page.locator(COMPOSER)).toHaveValue(draft)
      }
      await user.locator(controls).filter({ hasText: 'Check mobile layout' }).click()
      await expect(page.locator('#task-detail-name')).toHaveValue('Check mobile layout')
      expect((await fixtureWrites(page)).filter(write => /\/(prompt|delegate|archive)$|^\/api\/tasks\//.test(write.path))).toEqual([])
    })
  })
}
