import { expect, test } from '@playwright/test'
import { boot, isolate } from '../support/app'

test('opens the captured evidence as an editable draft in a normal chat', async ({ page }, info) => {
  await isolate(page, `managed-chat-${info.workerIndex}`)
  const mutations: unknown[] = []
  const creates: unknown[] = []
  await page.route(/\/api\/projects$/, async route => {
    const response = await route.fetch()
    const projects = (await response.json()) as { name: string }[]
    await route.fulfill({ response, json: projects.map(project => (
      project.name === 'General' ? { ...project, is_auto: true } : project
    )) })
  })
  await page.route('**/api/projects/alpha-general/chats', route => {
    creates.push(route.request().postDataJSON())
    return route.fulfill({ json: {
      chat_id: 'managed-draft', project_id: 'alpha-general', title: 'Draft a memory proposal',
      provider: 'claude', model: 'sonnet', mode: 'default', session_id: '', created_at: '', archived: false,
      draft_prompt: 'Draft a proposal from the attached Queue evidence.',
    } })
  })
  await page.route('**/api/memory/managed-queue?*', async route => {
    const workspace = new URL(route.request().url()).searchParams.get('workspace')
    if (route.request().method() === 'POST') mutations.push(route.request().postDataJSON())
    await route.fulfill({ json: {
      workspace, proposals: [], next_after: null, note_creation_on_host: false,
      captures: [{ id: 'c'.repeat(64), kind: 'project_closure', evidence: 'Check each release checksum.' }],
    } })
  })
  await boot(page, '/memory/queue?section=managed', '.managed-queue-capture')
  await page.locator('.managed-queue-capture summary').click()
  await page.getByRole('button', { name: 'Draft in chat' }).click()
  await expect(page.locator('textarea.chat-input')).toHaveValue(/attached Queue evidence/)
  await expect(page.locator('textarea.chat-input')).not.toHaveValue(/Check each release checksum/)
  expect(creates).toEqual([{ title: 'Draft a memory proposal', memory_capture_id: 'c'.repeat(64) }])
  await expect(page.getByRole('button', { name: 'Send message' })).toBeEnabled()
  expect(mutations).toEqual([])
})

test('opens a linked excerpt only in Queue and treats it as plain text', async ({ page }, info) => {
  await isolate(page, `managed-linked-${info.workerIndex}`)
  const id = 'b'.repeat(64)
  const excerpt = '<b>Literal linked evidence.</b>'
  const changes: unknown[] = []
  await page.route('**/api/memory/managed-queue?*', async route => {
    const workspace = new URL(route.request().url()).searchParams.get('workspace')
    if (route.request().method() === 'POST') {
      changes.push(route.request().postDataJSON())
      return route.fulfill({ json: { id, excerpt } })
    }
    return route.fulfill({ json: {
      workspace, next_after: null, note_creation_on_host: true, proposals: [],
      captures: [{ id, kind: 'external_care', evidence: 'Workspace Care sampled a linked note.' }],
    } })
  })
  await boot(page, '/memory/queue?section=managed', '.managed-queue-capture')
  const row = page.locator('.managed-queue-capture')
  await row.locator('summary').click()
  await expect(row.getByText(excerpt, { exact: true })).toHaveCount(0)
  await expect(row.getByRole('button', { name: 'Draft in chat' })).toHaveCount(0)
  expect(changes).toEqual([])
  await row.getByRole('button', { name: 'Read linked evidence' }).click()
  await expect(row.getByText(excerpt, { exact: true })).toBeVisible()
  expect(changes).toEqual([{ action: 'read_linked', capture_id: id }])
  await expect(page).toHaveURL(/\/memory\/queue/)
  await row.getByRole('button', { name: 'Close excerpt' }).click()
  await expect(row.getByText(excerpt, { exact: true })).toHaveCount(0)
})

test('requires explicit confirmation to create a note from an approved proposal', async ({ page }, info) => {
  await isolate(page, `managed-queue-${info.workerIndex}`)
  await page.setViewportSize({ width: 390, height: 844 })
  const id = 'a'.repeat(64)
  const evidence = 'Verify the checksum before release.'
  const title = 'Release verification'
  const notePath = `Memory - ${title}.md`
  let status: 'captured' | 'pending' | 'approved_unapplied' | 'reviewed' = 'captured'
  let unresolved = false
  const changes: unknown[] = []
  await page.route('**/api/memory/managed-queue?*', async route => {
    const workspace = new URL(route.request().url()).searchParams.get('workspace')
    if (route.request().method() === 'POST') {
      const change = route.request().postDataJSON()
      changes.push(change)
      if (change.action === 'create_note' && !unresolved) {
        unresolved = true
        return route.fulfill({ status: 503, json: { error: 'Publication could not be confirmed.' } })
      }
      status = change.action === 'stage' ? 'pending' : change.action === 'approve' ? 'approved_unapplied' : 'reviewed'
      return route.fulfill({ json: { id: `${id}:0`, status, revision: changes.length } })
    }
    return route.fulfill({ json: {
      workspace, next_after: null, note_creation_on_host: true,
      captures: status === 'captured' ? [{ id, kind: 'task_completion', evidence }] : [],
      proposals: status === 'captured' ? [] : [{
        id: `${id}:0`, group_id: 'task-group', kind: 'task_completion', statement: evidence, status,
        revision: status === 'approved_unapplied' ? 2 : changes.length,
        evidence_ids: [id], outcome: status === 'reviewed' ? 'applied' : null,
        application_title: status === 'approved_unapplied' && unresolved ? title : null,
        note_path: status === 'reviewed' ? notePath : null,
      }],
    } })
  })

  await boot(page, '/memory/queue?section=managed', '.managed-queue-capture')
  const queue = page.getByRole('region', { name: 'Captured activity' })
  await expect(queue.locator('summary')).toContainText(evidence)
  await expect(queue.locator('summary')).toHaveAccessibleName('Completed task Evidence aaaaaaaa')
  await queue.locator('summary').press('Enter')
  await expect(queue.locator('.managed-queue-preview')).toBeHidden()
  await expect(queue.locator('.managed-queue-text')).toHaveText(evidence)
  await queue.getByRole('button', { name: 'Draft proposal' }).click()
  const statement = queue.getByRole('textbox', { name: 'Proposal statement' })
  await expect(statement).toHaveValue('')
  await expect(queue.getByRole('button', { name: 'Save proposal' })).toBeDisabled()
  await statement.fill(evidence)
  await queue.getByRole('button', { name: 'Save proposal' }).click()
  await expect(queue.getByText('Needs review', { exact: false })).toBeVisible()
  await queue.getByRole('button', { name: 'Approve' }).click()
  await expect(queue.getByText('Approved · not applied', { exact: false })).toBeVisible()
  await queue.getByRole('button', { name: 'Review note to create' }).click()
  await queue.getByRole('textbox', { name: 'Note title' }).fill(title)
  await queue.getByRole('button', { name: 'Cancel' }).click()
  expect(changes).toHaveLength(2)
  await queue.getByRole('button', { name: 'Review note to create' }).click()
  await queue.getByRole('textbox', { name: 'Note title' }).fill(title)
  await queue.getByRole('button', { name: 'Confirm and create note' }).click()
  await expect(queue.getByRole('alert')).toContainText('Publication could not be confirmed.')
  await queue.getByRole('button', { name: 'Refresh' }).click()
  await queue.getByRole('button', { name: 'Check publication' }).click()
  await expect(queue.getByText('Note created', { exact: false })).toBeVisible()
  await expect(queue.getByText(`${notePath} · Undo unavailable`)).toBeVisible()
  await queue.getByRole('button', { name: 'Refresh' }).click()
  await expect(queue.getByText(`${notePath} · Undo unavailable`)).toBeVisible()
  expect(changes).toEqual([
    { action: 'stage', capture_id: id, statement: evidence },
    { action: 'approve', proposal_id: `${id}:0`, revision: 1 },
    { action: 'create_note', proposal_id: `${id}:0`, revision: 2, title, body: evidence },
    { action: 'create_note', proposal_id: `${id}:0`, revision: 2, title, body: evidence },
  ])
})
