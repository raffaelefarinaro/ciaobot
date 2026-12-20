import { snapshot } from '../../src/test/agUiFixtures'
import { expect, test } from '@playwright/test'
import { boot, COMPOSER, isolate, seedInbox } from '../support/app'

const id = '0123456789abcdef0123456789abcdef'
const href = `/automations/drafts/${id}`

for (const width of [1280, 390]) {
  test(`reviews and explicitly creates a draft at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 844 })
    await isolate(page, `schedule-draft-${testInfo.testId}`)
    await seedInbox(page, { schedules: { 'alpha-daily-brief': { revision: 'r1' } } })
    let created = false
    const writes: unknown[] = []
    await page.route(`**/api/schedule-drafts/${id}**`, async route => {
      if (route.request().method() === 'POST') {
        writes.push(route.request().postDataJSON())
        created = true
        await route.fulfill({ json: {
          schedule: { schedule_id: 'alpha-daily-brief', title: 'Weekly launch check', prompt: 'Check launch readiness', workspace: 'alpha' },
          href: '/schedules/alpha-daily-brief',
        } })
      } else {
        await route.fulfill({ json: created
          ? { state: 'created', draft_id: id, href: '/schedules/alpha-daily-brief' }
          : { state: 'draft', draft_id: id, workspace: 'alpha', fields: {
              title: 'Weekly launch check', prompt: 'Check launch readiness', frequency: 'manual', project_id: 'alpha-general',
            } } })
      }
    })
    await page.route('**/api/chats/alpha-chat-1/messages*', route => route.fulfill({ json: snapshot([
      { role: 'assistant', content: `[Review draft](${href})`, turn_index: 0 },
    ]) }))
    await boot(page, '/chat/alpha-chat-1', COMPOSER)
    await page.locator(COMPOSER).fill('Unsent message')
    await page.getByRole('link', { name: 'Review draft' }).click()
    const dialog = page.getByRole('dialog', { name: 'Automation', exact: true })
    await expect(dialog.getByText('Draft · no runs scheduled')).toBeVisible()
    await expect(dialog.getByRole('button', { name: 'Create automation' })).toBeDisabled()
    expect(writes).toHaveLength(0)
    await page.screenshot({ path: testInfo.outputPath(`draft-${width}.png`) })
    await dialog.locator('#nsf-prompt').fill('Edited launch check')
    await page.goBack()
    const confirm = page.getByRole('dialog').filter({ hasText: 'Discard your local edits?' })
    await expect(confirm).toBeVisible()
    await confirm.getByRole('button', { name: 'Discard edits' }).click()
    await expect(dialog).toHaveCount(0)
    await expect(page.locator(COMPOSER)).toHaveValue('Unsent message')
    expect(writes).toHaveLength(0)
    await page.getByRole('link', { name: 'Review draft' }).click()
    if (width === 390) {
      await dialog.getByLabel('Repeats').selectOption('interval')
      await dialog.getByLabel('Every').fill('15')
      await dialog.getByLabel('Deliver to').selectOption('web:alpha-chat-1')
      await expect(dialog.getByText('From the chat')).toBeVisible()
      await expect(dialog.getByLabel('Model choice')).toHaveCount(0)
    } else {
      await dialog.getByLabel('Model choice').selectOption('default')
    }
    await dialog.getByRole('button', { name: 'Create automation' }).click()
    await expect(dialog.getByRole('link', { name: 'Open saved automation' })).toBeVisible()
    expect(writes).toHaveLength(1)
    expect(writes[0]).not.toHaveProperty('timezone')
    await page.screenshot({ path: testInfo.outputPath(`receipt-${width}.png`) })
    await dialog.getByRole('button', { name: 'Close automation' }).click()
    await page.getByRole('link', { name: 'Review draft' }).click()
    await expect(dialog.getByRole('link', { name: 'Open saved automation' })).toBeVisible()
    await expect(dialog.getByRole('button', { name: 'Create automation' })).toHaveCount(0)
    expect(writes).toHaveLength(1)
  })
}

test('direct links guard edits and foreign proposals remain private', async ({ page }, testInfo) => {
  await isolate(page, `schedule-draft-direct-${testInfo.testId}`)
  await seedInbox(page, {})
  let workspace = 'alpha'
  await page.route(`**/api/schedule-drafts/${id}**`, route => route.fulfill({ json: {
    state: 'draft', draft_id: id, workspace,
    fields: { title: 'Private proposal', prompt: 'Review', frequency: 'manual', project_id: 'alpha-general' },
  } }))
  await boot(page, href, 'text=Draft · no runs scheduled')
  await page.locator('#nsf-prompt').fill('Unsaved edit')
  await page.getByRole('button', { name: 'Close automation' }).click()
  const confirm = page.getByRole('dialog').filter({ hasText: 'Discard your local edits?' })
  await expect(confirm).toBeVisible()
  await confirm.getByRole('button', { name: 'Discard edits' }).click()
  await expect(page).toHaveURL(/\/schedules$/)
  workspace = 'beta'
  await page.goto(href)
  await expect(page.getByText('This draft belongs to another workspace. Switch to its workspace and reopen the link.')).toBeVisible()
  await expect(page.getByText('Private proposal')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Create automation' })).toHaveCount(0)
})

test('reviews the entire approved host command on a narrow screen', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await isolate(page, `schedule-command-draft-${testInfo.testId}`)
  await seedInbox(page, { schedules: { 'alpha-daily-brief': { revision: 'r1' } } })
  const command = 'gh pr checks 17 --required --repo example/repo && gh pr merge 17 --merge --repo example/repo --match-head-commit 1234567890123456789012345678901234567890'
  const writes: unknown[] = []
  await page.route(`**/api/schedule-drafts/${id}**`, async route => {
    if (route.request().method() === 'POST') {
      writes.push(route.request().postDataJSON())
      await route.fulfill({ json: {
        schedule: { schedule_id: 'alpha-daily-brief' }, href: '/schedules/alpha-daily-brief',
      } })
    } else {
      await route.fulfill({ json: {
        state: 'draft', draft_id: id, workspace: 'alpha', fields: {
          title: 'Merge PR 17 after CI', prompt: 'Archive this chat once the merge is confirmed.',
          frequency: 'interval', interval_minutes: 5, command, chat_id: 'alpha-chat-1',
        },
      } })
    }
  })
  await boot(page, href, 'text=Proposed command')
  const preview = page.locator('pre.nsf-command-preview')
  await expect(preview).toHaveText(command)
  expect(await preview.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
  await expect(page.getByLabel('Deliver to')).toBeDisabled()
  const create = page.getByRole('button', { name: 'Create automation' })
  await expect(create).toBeDisabled()
  await page.screenshot({ path: testInfo.outputPath('approved-command-review.png') })
  await page.getByRole('checkbox', { name: 'Approve this command' }).check()
  await create.click()
  await expect(page).toHaveURL(/\/schedules\/alpha-daily-brief$/)
  expect(writes).toEqual([expect.objectContaining({
    command, approve_command: true, workspace: 'alpha', web_chat_id: 'alpha-chat-1',
  })])
})

test('reviews a saved prompt change without copying text or running the automation', async ({ page }, testInfo) => {
  await isolate(page, `schedule-prompt-proposal-${testInfo.testId}`)
  await seedInbox(page, { schedules: { 'alpha-daily-brief': { revision: 'r1' } } })
  const writes: unknown[] = []
  await page.route(`**/api/schedule-drafts/${id}`, route => route.fulfill({ json: {
    state: 'prompt_edit', draft_id: id, workspace: 'alpha', schedule_id: 'alpha-daily-brief',
    title: 'Daily brief', revision: 'r1', current_prompt: 'Original instructions', prompt: 'Proposed instructions',
  } }))
  await page.route('**/api/schedules/alpha-daily-brief', async route => {
    if (route.request().method() !== 'PATCH') return route.fallback()
    writes.push(route.request().postDataJSON())
    if (writes.length === 1) return route.fulfill({ status: 503, json: { error: 'Temporarily unavailable' } })
    await route.fulfill({ json: {
      schedule_id: 'alpha-daily-brief', workspace: 'alpha', title: 'Daily brief',
      revision: 'r2', prompt: 'Reviewed instructions',
    } })
  })
  await page.route('**/api/chats/alpha-chat-1/messages*', route => route.fulfill({ json: snapshot([
    { role: 'assistant', content: `[Review proposed prompt](${href})`, turn_index: 0 },
  ]) }))
  await boot(page, '/chat/alpha-chat-1', COMPOSER)
  await page.locator(COMPOSER).fill('Unsent message')
  const open = page.getByRole('link', { name: 'Review proposed prompt' })
  await open.click()
  const dialog = page.getByRole('dialog', { name: 'Automation', exact: true })
  const prompt = dialog.getByLabel('Proposed prompt')
  await expect(prompt).toHaveValue('Proposed instructions')
  await dialog.getByText('Show current prompt').click()
  await expect(dialog.getByText('Original instructions')).toBeVisible()
  expect(writes).toHaveLength(0)
  await dialog.getByRole('button', { name: 'Close automation' }).click()
  await expect(page.locator(COMPOSER)).toHaveValue('Unsent message')
  await open.click()
  await prompt.fill('Reviewed instructions')
  await dialog.getByRole('button', { name: 'Save prompt' }).click()
  await expect(dialog.getByRole('alert')).toContainText('Your edits are still here')
  await expect(prompt).toHaveValue('Reviewed instructions')
  await dialog.getByRole('button', { name: 'Save prompt' }).click()
  await expect(dialog.getByText('Prompt saved.')).toBeVisible()
  expect(writes).toEqual([
    { prompt: 'Reviewed instructions', revision: 'r1' },
    { prompt: 'Reviewed instructions', revision: 'r1' },
  ])
  await dialog.getByRole('button', { name: 'Close automation' }).click()
  await expect(page.locator(COMPOSER)).toHaveValue('Unsent message')
})
