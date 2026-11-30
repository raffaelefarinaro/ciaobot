import { expect, test } from '@playwright/test'
import { boot, COMPOSER, isolate } from '../support/app'

test('answer and dismiss requests without losing the composer draft', async ({ page }, testInfo) => {
  await isolate(page, `input-question-${testInfo.workerIndex}`)
  const raise = async () => {
    const response = await page.request.post('/__fixture__/chat-action', { data: {
      chat_id: 'alpha-chat-1', kind: 'request_input', params: {}, revision: 'synthetic-revision',
      input: { question: 'Choose a route', fields: [
        { id: 'route', label: 'Route', kind: 'single', required: true, choices: [{ id: 'north', label: 'North' }, { id: 'south', label: 'South' }] },
        { id: 'notes', label: 'Notes', kind: 'text', required: false },
      ] },
    } })
    expect(response.ok()).toBeTruthy()
  }
  await raise()
  await boot(page, '/chat/alpha-chat-1', COMPOSER)
  const composer = page.locator(COMPOSER)
  await composer.fill('Keep this draft')
  const card = page.locator('.needs-you-card')
  await card.getByLabel('North').check()
  await card.getByLabel('Notes').fill('Synthetic answer')
  const request = page.waitForRequest(req => req.url().endsWith('/answer') && req.method() === 'POST')
  await card.getByRole('button', { name: 'Submit answer' }).click()
  expect((await request).postDataJSON()).toEqual({ revision: 'synthetic-revision', answers: { route: 'north', notes: 'Synthetic answer' } })
  await expect(card).toHaveCount(0)
  await expect(composer).toHaveValue('Keep this draft')
  await raise()
  await expect(card).toBeVisible()
  await card.getByRole('button', { name: 'Dismiss' }).click()
  await expect(card).toHaveCount(0)
  await expect(composer).toHaveValue('Keep this draft')
})
