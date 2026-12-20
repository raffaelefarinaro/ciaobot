import { snapshot } from '../../src/test/agUiFixtures'
import { expect, test } from '@playwright/test'
import { boot, COMPOSER, fixtureWrites, isolate, seedInbox } from '../support/app'

for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }]) {
  test(`saved automation stays over chat at ${viewport.width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize(viewport)
    await isolate(page, `schedule-peek-${testInfo.testId}`)
    await seedInbox(page, { schedules: { 'alpha-daily-brief': { revision: 'r1' } } })
    await page.route('**/api/chats/alpha-chat-1/messages*', route => route.fulfill({ json: snapshot([
      ...Array.from({ length: 20 }, (_, i) => ({ role: 'user', content: `Earlier conversation ${i}`, turn_index: i })),
      { role: 'assistant', content: '[Open saved automation](/schedules/alpha-daily-brief)', turn_index: 20 },
    ]) }))
    await boot(page, '/chat/alpha-chat-1', COMPOSER)
    const composer = page.locator(COMPOSER)
    await composer.fill('Unsent chat draft')
    const link = page.getByRole('link', { name: 'Open saved automation' })
    await link.scrollIntoViewIfNeeded()
    await link.focus()
    const beforeMetrics = await page.locator('.messages').evaluate(el => ({ top: el.scrollTop, height: el.scrollHeight, client: el.clientHeight }))
    await page.keyboard.press('Enter')
    const dialog = page.getByRole('dialog', { name: 'Automation', exact: true })
    await expect(dialog).toBeVisible()
    const afterMetrics = await page.locator('.messages').evaluate(el => ({ top: el.scrollTop, height: el.scrollHeight, client: el.clientHeight }))
    expect(afterMetrics.height - afterMetrics.client - afterMetrics.top).toBe(beforeMetrics.height - beforeMetrics.client - beforeMetrics.top)
    await expect(page).toHaveURL(/\/chat\/alpha-chat-1$/)
    await expect(dialog.getByText('Daily project briefing')).toBeVisible()
    for (const heading of ['When', 'Where it runs', 'Model', 'Results']) {
      await expect(dialog.getByRole('heading', { name: heading })).toBeVisible()
    }
    await expect(dialog.getByLabel('Automation status')).toBeAttached()
    expect((await fixtureWrites(page)).filter(w => w.path.startsWith('/api/schedules/'))).toEqual([])

    await dialog.getByRole('button', { name: 'Edit schedule' }).click()
    const editor = dialog.locator('.card-editing')
    await editor.locator('select').first().selectOption('once')
    await editor.locator('input[type="date"]').fill('2099-01-01')
    await page.screenshot({ path: testInfo.outputPath(`schedule-edit-${viewport.width}.png`) })
    await page.keyboard.press('Escape')
    const confirm = page.getByRole('dialog').filter({ hasText: 'Discard your unsaved changes?' })
    await expect(confirm).toBeVisible()
    expect(await confirm.evaluate(el => {
      const rect = el.getBoundingClientRect()
      return el.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2))
    })).toBe(true)
    await page.screenshot({ path: testInfo.outputPath(`schedule-discard-${viewport.width}.png`) })
    await page.keyboard.press('Escape')
    await expect(confirm).toHaveCount(0)
    await expect(editor.locator('input[type="date"]')).toHaveValue('2099-01-01')
    await page.goBack()
    await expect(confirm).toBeVisible()
    await confirm.getByRole('button', { name: 'Confirm' }).click()
    await expect(dialog).toHaveCount(0)
    await expect(page).toHaveURL(/\/chat\/alpha-chat-1$/)
    await expect(composer).toHaveValue('Unsent chat draft')
    const closedMetrics = await page.locator('.messages').evaluate(el => ({ top: el.scrollTop, height: el.scrollHeight, client: el.clientHeight }))
    expect(closedMetrics.height - closedMetrics.client - closedMetrics.top).toBe(beforeMetrics.height - beforeMetrics.client - beforeMetrics.top)
    await expect(link).toBeFocused()
    expect((await fixtureWrites(page)).filter(w => w.path.startsWith('/api/schedules/'))).toEqual([])

    const fresh = await page.context().newPage()
    await boot(fresh, '/schedules/alpha-daily-brief', 'text=Daily project briefing')
    await expect(fresh.getByRole('heading', { name: 'When' })).toBeVisible()
    await fresh.close()
  })

  test(`conflict keeps the edited date at ${viewport.width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize(viewport)
    await isolate(page, `schedule-conflict-${testInfo.testId}`)
    await seedInbox(page, { schedules: { 'alpha-daily-brief': { revision: 'r1' } } })
    await page.route('**/api/chats/alpha-chat-1/messages*', route => route.fulfill({ json: snapshot([
      { role: 'assistant', content: '[Open saved automation](/schedules/alpha-daily-brief)', turn_index: 0 },
    ]) }))
    const writes: Record<string, unknown>[] = []
    await page.route('**/api/schedules/alpha-daily-brief', async route => {
      if (route.request().method() !== 'PATCH') return route.continue()
      writes.push(route.request().postDataJSON())
      if (writes.length === 1) {
        await seedInbox(page, { schedules: { 'alpha-daily-brief': { revision: 'r2', daily_time_utc: '11:00' } } })
        await route.fulfill({ status: 409, json: { error: 'changed' } })
      } else {
        const rows = await (await page.request.get('/api/schedules')).json()
        const original = rows.find((row: { schedule_id: string }) => row.schedule_id === 'alpha-daily-brief')
        const patch = route.request().postDataJSON()
        await route.fulfill({ json: { ...original, ...patch, daily_time_utc: patch.time, timezone_name: patch.timezone, revision: 'r3' } })
      }
    })
    await boot(page, '/chat/alpha-chat-1', COMPOSER)
    await page.getByRole('link', { name: 'Open saved automation' }).click()
    const dialog = page.getByRole('dialog', { name: 'Automation', exact: true })
    await dialog.getByRole('button', { name: 'Edit schedule' }).click()
    const editor = dialog.locator('.card-editing')
    await editor.locator('select').first().selectOption('once')
    await editor.locator('input[type="date"]').fill('2099-01-01')
    await editor.getByRole('button', { name: 'Save' }).click()
    await expect(dialog.getByText(/This automation changed/)).toBeVisible()
    await expect(editor.locator('input[type="date"]')).toHaveValue('2099-01-01')
    await expect(editor.getByRole('button', { name: 'Save' })).toBeDisabled()
    expect(writes).toHaveLength(1)
    expect(writes[0]).toMatchObject({ revision: 'r1', frequency: 'once', run_at_date: '2099-01-01' })
    await page.screenshot({ path: testInfo.outputPath(`schedule-conflict-${viewport.width}.png`) })
    await editor.getByRole('button', { name: 'Cancel' }).click()
    await page.getByRole('dialog').filter({ hasText: 'Discard your unsaved changes?' }).getByRole('button', { name: 'Confirm' }).click()
    await dialog.getByRole('button', { name: 'Edit schedule' }).click()
    const retry = dialog.locator('.card-editing')
    await retry.locator('select').first().selectOption('once')
    await retry.locator('input[type="date"]').fill('2099-01-01')
    await retry.getByRole('button', { name: 'Save' }).click()
    await expect(retry).toHaveCount(0)
    expect(writes[1]).toMatchObject({ revision: 'r2', run_at_date: '2099-01-01' })
    await expect(page).toHaveURL(/\/chat\/alpha-chat-1$/)
  })

  test(`edits shared fields and saves once without navigating at ${viewport.width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize(viewport)
    await isolate(page, `schedule-save-${testInfo.testId}`)
    await seedInbox(page, { schedules: { 'alpha-daily-brief': { revision: 'r1' } } })
    await page.route('**/api/chats/alpha-chat-1/messages*', route => route.fulfill({ json: snapshot([
      { role: 'assistant', content: '[Open saved automation](/schedules/alpha-daily-brief)', turn_index: 0 },
    ]) }))
    const writes: Record<string, unknown>[] = []
    await page.route('**/api/schedules/alpha-daily-brief', async route => {
      if (route.request().method() !== 'PATCH') return route.continue()
      const patch = route.request().postDataJSON()
      writes.push(patch)
      const rows = await (await page.request.get('/api/schedules')).json()
      const original = rows.find((row: { schedule_id: string }) => row.schedule_id === 'alpha-daily-brief')
      await route.fulfill({ json: { ...original, ...patch, daily_time_utc: patch.time, timezone_name: patch.timezone, revision: 'r2' } })
    })
    await boot(page, '/chat/alpha-chat-1', COMPOSER)
    await page.locator(COMPOSER).fill('Still composing')
    await page.getByRole('link', { name: 'Open saved automation' }).click()
    const dialog = page.getByRole('dialog', { name: 'Automation', exact: true })
    await dialog.getByRole('button', { name: 'Edit delivery' }).click()
    await expect(dialog.locator('.card-editing select')).toHaveCount(2)
    await dialog.locator('.card-editing').getByRole('button', { name: 'Cancel' }).click()
    await dialog.getByRole('button', { name: 'Edit engine' }).click()
    await expect(dialog.locator('.card-editing .model-selector__trigger')).toBeVisible()
    await dialog.locator('.card-editing .model-selector__trigger').click()
    await expect(dialog.locator('.model-selector__popover')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(dialog.locator('.model-selector__popover')).toHaveCount(0)
    await page.keyboard.press('Escape')
    await expect(dialog.locator('.card-editing')).toHaveCount(0)
    await dialog.getByRole('button', { name: 'Edit schedule' }).click()
    const editor = dialog.locator('.card-editing')
    await editor.locator('select').first().selectOption('once')
    await editor.locator('input[type="date"]').fill('2099-01-01')
    await editor.getByRole('button', { name: 'Save' }).click()
    await expect(dialog.locator('.card-editing')).toHaveCount(0)
    expect(writes).toHaveLength(1)
    expect(writes[0]).toMatchObject({ revision: 'r1', frequency: 'once', run_at_date: '2099-01-01' })
    await expect(page).toHaveURL(/\/chat\/alpha-chat-1$/)
    const close = dialog.locator('button[aria-label="Close automation"]')
    await expect(close).toBeVisible()
    await close.click()
    await expect(page.locator(COMPOSER)).toHaveValue('Still composing')
  })

  test(`does not reveal a foreign automation at ${viewport.width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize(viewport)
    await isolate(page, `schedule-foreign-${testInfo.testId}`)
    await seedInbox(page, { schedules: { 'alpha-daily-brief': { workspace: 'beta', title: 'Foreign private routine' } } })
    await page.route('**/api/chats/alpha-chat-1/messages*', route => route.fulfill({ json: snapshot([
      { role: 'assistant', content: '[Open saved automation](/schedules/alpha-daily-brief)', turn_index: 0 },
    ]) }))
    await boot(page, '/chat/alpha-chat-1', COMPOSER)
    await page.getByRole('link', { name: 'Open saved automation' }).click()
    const dialog = page.getByRole('dialog', { name: 'Automation', exact: true })
    await expect(dialog.getByText('This automation is unavailable in this workspace.')).toBeVisible()
    await expect(dialog.getByText('Foreign private routine')).toHaveCount(0)
    await expect(page).toHaveURL(/\/chat\/alpha-chat-1$/)
  })
}
