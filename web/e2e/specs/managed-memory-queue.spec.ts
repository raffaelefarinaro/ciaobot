import { expect, test } from '@playwright/test'
import { boot, isolate } from '../support/app'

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
  const queue = page.getByRole('region', { name: 'Memory proposals' })
  await queue.locator('summary').click()
  await queue.getByRole('button', { name: 'Draft proposal' }).click()
  await expect(queue.getByRole('textbox', { name: 'Proposal statement' })).toHaveValue(evidence)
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
