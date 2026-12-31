import { expect, test } from '@playwright/test'
import { boot, COMPOSER, isolate } from '../support/app'

test('Home opens the chat before showing answer controls', async ({ page }, testInfo) => {
  await isolate(page, `home-answer-${testInfo.workerIndex}`)
  await page.addInitScript(() => {
    localStorage.setItem('ciao-setup-card-dismissed', '1')
    localStorage.setItem('ciao-theme', 'dark')
    Object.assign(window, { webkit: { messageHandlers: { ciaoVoice: { postMessage() {} } } } })
  })
  expect((await page.request.post('/__fixture__/chat-action', { data: {
    chat_id: 'alpha-chat-1', kind: 'request_input', params: {}, revision: 'synthetic-revision',
    input: {
      question: 'What were we working on before the restart? A few words or the original chat title will help me find it.',
      fields: [{ id: 'title', label: 'Task or chat title', kind: 'text', required: true }],
    },
  } })).ok()).toBeTruthy()
  await page.setViewportSize({ width: 1120, height: 900 })
  await boot(page, '/', '.home-tier--needsYou .home-chat-item')
  const tier = page.locator('.home-tier--needsYou')
  const row = tier.locator('.home-chat-item').filter({ hasText: 'alpha first conversation' })
  await expect(row).toContainText('waiting for you')
  await expect(tier.locator('form, input, textarea, .home-answer')).toHaveCount(0)
  await expect(tier).not.toContainText('Task or chat title')
  await page.screenshot({ path: testInfo.outputPath('answer-desktop.png') })
  await page.setViewportSize({ width: 360, height: 780 })
  await page.evaluate(() => {
    document.documentElement.classList.add('theme-light')
    document.documentElement.style.setProperty('--font-scale', '1.35')
  })
  await row.scrollIntoViewIfNeeded()
  expect(await page.locator('#home-intake-prompt').evaluate(el => el.scrollHeight <= el.clientHeight + 1)).toBe(true)
  await expect(tier.locator('form, input, textarea, .home-answer')).toHaveCount(0)
  await page.screenshot({ path: testInfo.outputPath('answer-phone.png') })
  await row.click()
  const form = page.locator('.needs-you-card .input-request')
  const input = form.getByRole('textbox', { name: /Task or chat title/ })
  await expect(input).toHaveAttribute('required', '')
  await expect(form.locator('.required')).not.toHaveCSS('margin-inline-start', '0px')
  await expect(form.locator('.field-mic')).toBeVisible()
  await input.fill('Planning')
  expect(await form.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
  await page.screenshot({ path: testInfo.outputPath('answer-chat.png') })
  const sent = page.waitForRequest(req => req.url().endsWith('/answer') && req.method() === 'POST')
  await input.press('Enter')
  expect((await sent).postDataJSON().answers).toEqual({ title: 'Planning' })
})

test('keeps a drafted answer while the originating turn finishes', async ({ page }, testInfo) => {
  await isolate(page, `input-streaming-${testInfo.workerIndex}`)
  expect((await page.request.post('/__fixture__/streams', { data: { chat_ids: ['alpha-chat-1'] } })).ok()).toBeTruthy()
  expect((await page.request.post('/__fixture__/chat-action', { data: {
    chat_id: 'alpha-chat-1', kind: 'request_input', params: {}, revision: 'synthetic-revision',
    input: { question: 'Add a note', fields: [{ id: 'note', label: 'Note', kind: 'text', required: true }] },
  } })).ok()).toBeTruthy()
  await boot(page, '/chat/alpha-chat-1', COMPOSER)
  const card = page.locator('.needs-you-card')
  const answer = card.getByLabel('Note')
  await answer.fill('Draft answer')
  await expect(card.getByRole('button', { name: 'Submit answer' })).toBeDisabled()
  await expect(card.getByRole('status')).toHaveText('You can submit when this turn finishes.')
  expect((await page.request.post('/__fixture__/streams', { data: { chat_ids: [] } })).ok()).toBeTruthy()
  await expect(card.getByRole('button', { name: 'Submit answer' })).toBeEnabled()
  await expect(answer).toHaveValue('Draft answer')
  const request = page.waitForRequest(req => req.url().endsWith('/answer') && req.method() === 'POST')
  await card.getByRole('button', { name: 'Submit answer' }).click()
  expect((await request).postDataJSON()).toEqual({ revision: 'synthetic-revision', answers: { note: 'Draft answer' } })
})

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
