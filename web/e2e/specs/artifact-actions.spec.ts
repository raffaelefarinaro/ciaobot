import { readFileSync } from 'node:fs'
import { expect, test, type Page } from '@playwright/test'
import { sentRun, snapshot } from '../../src/test/agUiFixtures'
import { boot, COMPOSER, isolate, TOUCH_FLOOR } from '../support/app'

const path = '/fixture/work/memory-vault/Artifacts/active/trip/index.html'
const source = readFileSync(new URL('../../../ciao/web/artifact_bridge.py', import.meta.url), 'utf8')
const bridge = source.match(/BRIDGE_SCRIPT = r"""([\s\S]*?)"""/)![1]
const template = 'a'.repeat(64)
const html = `<!doctype html>
<style>body{font:16px system-ui;padding:16px;background:white}button,input{font:inherit;padding:12px}input{display:block;margin:12px 0}</style>
<script type="application/json" id="artifact-data">{"budget":42}</script>
<script data-template="${template}">\n${bridge}\n</script>
<h1>Trip planner</h1><p>Nightly budget: $<output>42</output></p>
<label>Destination<input></label>
<button onclick="window.ciao.setContext({budget:42})">Share budget</button>
<button onclick="window.ciao.send('Find hotels',{budget:42})">Find hotels</button>
<script>window.ciao.onUpdate(data => document.querySelector('output').value = data.budget)</script>`

async function openTrip(page: Page) {
  await page.route('**/api/chats/alpha-chat-1/messages*', route => route.fulfill({ json: snapshot([
    { role: 'user', content: 'Help me plan a trip.', turn_index: 0 },
    { role: 'assistant', content: 'Open the [trip planner](memory-vault/Artifacts/active/trip/index.html).', turn_index: 0 },
  ]) }))
  await page.route('**/api/chats/alpha-chat-1/file-path?*', route => route.fulfill({ json: { path } }))
  // The fixture stores chat settings but does not apply pin writes.
  await page.route('**/api/chats/alpha-chat-1', async route => {
    if (route.request().method() !== 'PATCH') return route.fallback()
    const response = await route.fetch()
    const pin = route.request().postDataJSON().pin
    await route.fulfill({ response, json: {
      ...await response.json(), pinned_file_path: pin.path, pin_revision: pin.expected_revision + 1,
    } })
  })
  await page.route('**/api/workspace-file?*', route => route.fulfill({ body: html, contentType: 'text/plain' }))
  await page.route('**/api/workspace-html?*', route => route.fulfill({
    body: route.request().resourceType() === 'fetch' ? html.replace('{"budget":42}', '{"budget":63}') : html, contentType: 'text/html',
    headers: { 'X-Artifact-Template': template, 'Content-Security-Policy': "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'" },
  }))
  await boot(page, '/chat/alpha-chat-1', COMPOSER)
  await page.locator('a[data-file-path="memory-vault/Artifacts/active/trip/index.html"]').click()
}

for (const phone of [false, true]) {
  const surface = phone ? 'phone modal' : 'desktop pin'
  test.describe(surface, () => {
    test.use({
      viewport: phone ? { width: 390, height: 844 } : { width: 1280, height: 900 },
      isMobile: phone, hasTouch: phone,
    })

    test('only Send dispatches the reviewed artifact request', async ({ page }, info) => {
      await isolate(page, `artifact-actions-${phone}-${info.workerIndex}`)
      const runs: { chat: string; text: string }[] = []
      let runId = ''
      page.on('websocket', socket => {
        const chat = new URL(socket.url()).pathname
        if (!chat.startsWith('/ws/chat/')) return
        socket.on('framesent', ({ payload }) => {
          const frame = JSON.parse(String(payload))
          if (frame.runId) {
            runId = frame.runId
            runs.push({ chat, text: sentRun(frame).text })
          }
        })
      })
      await openTrip(page)
      const viewer = page.locator(phone ? '.fv-modal' : '.pinned-file-panel')
      const frame = viewer.locator('.hav-frame').contentFrame()
      const review = viewer.locator('.hav-request')
      const draft = review.locator('textarea')
      const cancel = review.getByRole('button', { name: 'Cancel', exact: true })
      const send = review.getByRole('button', { name: 'Send', exact: true })

      await frame.getByLabel('Destination').fill('Zurich')
      await frame.getByRole('button', { name: 'Share budget' }).click()
      await expect(draft).toHaveValue(/"budget":\s*42/)
      await cancel.click()
      await expect(review).toBeHidden()
      expect(runs).toEqual([])

      await frame.getByRole('button', { name: 'Find hotels' }).click()
      await expect(draft).toHaveValue(/^Find hotels[\s\S]*"budget":\s*42/)
      const edited = (await draft.inputValue()).replace('Find hotels', 'Find hotels near the station')
      await draft.focus()
      await draft.evaluate((el: HTMLTextAreaElement) => {
        const end = el.value.indexOf('\n')
        el.setSelectionRange(end, end)
      })
      await page.keyboard.insertText(' near the station')
      await expect(draft).toHaveValue(edited)
      for (const control of [draft, cancel, send]) {
        await expect(control).toBeInViewport({ ratio: 1 })
        if (phone) {
          const box = (await control.boundingBox())!
          expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(TOUCH_FLOOR)
        }
      }
      await page.screenshot({ path: info.outputPath('artifact-review.png') })
      expect(runs).toEqual([])
      if (phone) await send.tap()
      else await send.click()
      await expect(review).toBeHidden()
      await expect.poll(() => runs).toEqual([{ chat: '/ws/chat/alpha-chat-1', text: edited }])
      await page.request.post('/__fixture__/chat-frame', { data: {
        chat_id: 'alpha-chat-1',
        frames: [{ type: 'RUN_FINISHED', threadId: 'alpha-chat-1', runId, result: { text: 'Updated the budget.' } }],
      } })
      await expect(frame.locator('output')).toHaveText('63')
      await expect(frame.getByLabel('Destination')).toHaveValue('Zurich')
    })
  })
}
