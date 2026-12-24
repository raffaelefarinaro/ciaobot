import { expect, test, type WebSocketRoute } from '@playwright/test'
import { boot, COMPOSER, isolate } from '../support/app'

test('tracked child stays visible through navigation and reconnect, then clears', async ({ page, request }, testInfo) => {
  const session = `agents-${testInfo.workerIndex}`
  await isolate(page, session)
  const headers = { cookie: `e2e_session=${session}` }
  let count = 1
  let socket: WebSocketRoute | undefined
  let connections = 0
  await page.routeWebSocket('**/ws/events', ws => {
    socket = ws
    connections++
    const server = ws.connectToServer()
    server.onMessage(message => {
      const frame = JSON.parse(String(message))
      if (frame.type === 'snapshot') frame.running_agents = count ? { 'alpha-chat-1': count } : {}
      ws.send(JSON.stringify(frame))
    })
  })
  await boot(page)
  const row = page.locator('.chat-item', { hasText: 'alpha first conversation' })
  await expect(row.locator('.chat-signal--working')).toHaveAttribute('aria-label', '1 subagent running')
  await expect(page.locator('.home-tier--working .home-chat-status')).toHaveText('1 subagent running')
  await row.click()
  await expect(page.locator(COMPOSER)).toBeVisible()
  await expect(page.locator('.trace-block.live')).toHaveCount(0)
  await expect(page.locator('.background-activity')).toHaveText('1 subagent running')
  await expect(page.locator('.background-activity .activity-glyph--working')).toBeVisible()
  await page.locator(COMPOSER).fill('A new message')
  await expect(page.getByRole('button', { name: 'Send message' })).toBeEnabled()
  await page.reload()
  await expect(page.locator('.background-activity')).toBeVisible()
  const before = connections
  await request.post('/__fixture__/drop-ws', { headers })
  await expect.poll(() => connections).toBeGreaterThan(before)
  await expect(page.locator('.background-activity')).toBeVisible()
  count = 0
  socket!.send(JSON.stringify({ type: 'chat_agents', chat_id: 'alpha-chat-1', project_id: 'alpha', running_agents: 0 }))
  await expect(page.locator('.background-activity')).toHaveCount(0)
  await request.post('/__fixture__/transcript', { headers, data: { shape: 'native-background' } })
  await page.reload()
  const notice = page.locator('.injected-card--background_run')
  await expect(notice).toBeVisible()
  await expect(notice.locator('.injected-card-toggle .injected-pill')).toHaveCount(0)
  await notice.locator('.injected-card-toggle').click()
  await expect(notice.locator('.injected-card-body')).toContainText('exit 3')
  await page.locator('a[href="/"]').first().click()
  await expect(page.locator('.home-tier--working')).toHaveCount(0)
  await expect(row.locator('.chat-signal--working')).toHaveCount(0)
})

test('mobile idle composer shows the live subagent count and remains keyboard usable', async ({ page }, testInfo) => {
  await isolate(page, `agents-mobile-${testInfo.workerIndex}`)
  await page.setViewportSize({ width: 390, height: 844 })
  let socket: WebSocketRoute | undefined
  let snapshotForwarded = false
  await page.routeWebSocket('**/ws/events', ws => {
    socket = ws
    const server = ws.connectToServer()
    server.onMessage(message => {
      ws.send(message)
      if (JSON.parse(String(message)).type === 'snapshot') snapshotForwarded = true
    })
  })
  await boot(page, '/chat/alpha-chat-1', COMPOSER)
  await expect.poll(() => snapshotForwarded).toBe(true)
  const counter = page.locator('.composer-activity-seg--agents')
  await expect(counter).toHaveCount(0)
  socket!.send(JSON.stringify({ type: 'chat_agents', chat_id: 'alpha-chat-1', project_id: 'alpha', running_agents: 1 }))
  await expect(page.locator('.background-activity')).toBeVisible()
  await expect(counter).toBeInViewport()
  await expect(counter).toHaveAccessibleName('1 agent running')
  await expect(counter.locator('.composer-activity-count')).toHaveText('1')
  await page.locator(COMPOSER).focus()
  await expect(page.locator(COMPOSER)).toBeFocused()
  await page.keyboard.type('Next message')
  const send = page.getByRole('button', { name: 'Send message' })
  await expect(send).toBeEnabled()
  const box = await send.boundingBox()
  expect(box!.width).toBeGreaterThanOrEqual(43.5)
  expect(box!.height).toBeGreaterThanOrEqual(43.5)
  await page.screenshot({ path: testInfo.outputPath('mobile-background.png') })
  socket!.send(JSON.stringify({ type: 'chat_agents', chat_id: 'alpha-chat-1', project_id: 'alpha', running_agents: 0 }))
  await expect(counter).toHaveCount(0)
})
