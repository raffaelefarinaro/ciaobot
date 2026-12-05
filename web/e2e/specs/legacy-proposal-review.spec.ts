import { expect, test } from '@playwright/test'
import { boot, isolate } from '../support/app'

test('released review address opens its read-only result without deciding', async ({ page }, info) => {
  await isolate(page, `legacy-review-${info.workerIndex}`)
  let decisions = 0
  await page.route(/\/api\/memory\/proposals\?/, route => route.fulfill({ json: {
    workspace: 'alpha',
    item: { kind: 'people', target: 'Mo', text: 'Mo likes tea.', source: 'Chat', decider: '', reason: '', withheld: false },
  } }))
  await page.route('**/api/memory/proposal-decision', route => { decisions++; return route.abort() })
  await boot(page, `/memory/review?show=suggested&workspace=alpha&proposal=prv_${'a'.repeat(64)}`, 'text=Mo likes tea.')
  await expect(page.getByText(/shown read-only/)).toBeVisible()
  await expect(page.getByRole('button', { name: /approve|reject/i })).toHaveCount(0)
  expect(decisions).toBe(0)
})
