import { expect, test } from '@playwright/test'
import { boot, horizontalOverflow, isolate, TOUCH_FLOOR } from '../support/app'

test('missing-provider install instructions retain the row’s body text', async ({ page }, testInfo) => {
  await isolate(page, `missing-provider-${testInfo.workerIndex}`)
  await page.route('**/api/settings/providers', route => route.fulfill({ json: { connections: {
    claude: {
      name: 'claude', label: 'Claude Code', ok: false, state: 'not_installed', auth: 'not_installed',
      detail: 'Claude Code is not installed.', command: 'claude-install', terminal_action: 'claude-install',
    },
  } } }))
  await page.route('**/api/host/terminal', route => route.fulfill({ json: {
    available: true, platform: 'mac', actions: ['claude-install'],
  } }))
  await boot(page, '/settings/providers', '.provider-connections')
  const instructions = page.locator('p').filter({ hasText: 'Install it with' })
  const action = page.locator('p').filter({ has: page.getByRole('button', { name: 'Install Claude Code in Terminal' }) })
  await expect(action).toBeVisible()
  for (const paragraph of [instructions, action]) {
    const body = await paragraph.evaluate(el => {
      const style = getComputedStyle(el.parentElement!)
      return { fontSize: style.fontSize, color: style.color, lineHeight: style.lineHeight }
    })
    await expect(paragraph).toHaveCSS('font-size', body.fontSize)
    await expect(paragraph).toHaveCSS('color', body.color)
    await expect(paragraph).toHaveCSS('line-height', body.lineHeight)
  }
})

for (const mobile of [false, true]) {
  test(`a harness update runs in the Ciaobot terminal on ${mobile ? 'touch' : 'desktop'}`, async ({ browser }, testInfo) => {
    const context = await browser.newContext({
      viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 900 },
      hasTouch: mobile, isMobile: mobile,
    })
    const page = await context.newPage()
    await isolate(page, `provider-update-${testInfo.workerIndex}-${mobile}`)
    const provider = mobile ? 'claude' : 'opencode'
    const tested = mobile ? '2.1.337' : '2.4.5'
    const installed = mobile ? '2.1.330' : '2.4.3'
    const command = mobile ? 'claude update' : `opencode upgrade ${tested}`
    const row = {
      name: provider, label: mobile ? 'Claude Code' : 'OpenCode', state: 'ready', auth: 'oauth', version: installed,
      release_check: { state: 'below_tested', installed, tested, command, terminal_action: `${provider}-update` },
    }
    let checks = 0
    await page.route('**/api/settings/providers', route => route.fulfill({ json: { connections: { [provider]: row } } }))
    await page.route(`**/api/settings/providers/${provider}/verify`, route => {
      checks++
      return route.fulfill({ json: row })
    })
    const input: string[] = []
    page.on('websocket', socket => socket.on('framesent', frame => {
      if (!socket.url().includes('/ws/terminal/')) return
      const event = JSON.parse(String(frame.payload))
      if (event.type === 'input') input.push(Buffer.from(event.data, 'base64').toString())
    }))
    await boot(page, '/settings/providers#chat-providers', '.provider-release-check')
    const button = page.getByRole('button', { name: 'Update in Ciaobot terminal' })
    await button.scrollIntoViewIfNeeded()
    await expect(page.locator('.startup-overlay')).toHaveCount(0)
    await page.screenshot({ path: testInfo.outputPath('harness-update.png') })
    expect((await horizontalOverflow(page)).overflow).toBeLessThanOrEqual(0)
    await button.click()
    await expect.poll(() => input).toEqual([`${command}\r`])
    expect(checks).toBe(1)
    await expect(button).toBeDisabled()
    await page.locator('.tp-close').click()
    await expect.poll(() => checks).toBe(2)
    await page.route('**/api/housekeeping', route => route.fulfill({ json: { actions: [{
      id: `provider-update:${provider}`, kind: 'provider-update', workspace: '', severity: 40,
      title: `Update ${row.label}`, detail: `${row.label} ${installed} is older than ${tested}, the version this Ciaobot release was tested with.`,
      command, terminal_action: `${provider}-update`, run_label: 'Check again', dismiss_label: 'Not now',
    }] } }))
    await boot(page, '/', '.needs-you-row')
    await expect(button).toBeVisible()
    await expect(page.locator('.startup-overlay')).toHaveCount(0)
    await page.screenshot({ path: testInfo.outputPath('home-update.png') })
    await button.click()
    await expect.poll(() => input).toEqual([`${command}\r`, `${command}\r`])
    await context.close()
  })

  test(`provider defaults and effort remain usable on ${mobile ? 'touch' : 'desktop'}`, async ({ browser }, testInfo) => {
    const context = await browser.newContext({
      viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 900 },
      hasTouch: mobile,
      isMobile: mobile,
    })
    const page = await context.newPage()
    await page.addInitScript((theme) => localStorage.setItem('ciao-theme', theme), mobile ? 'light' : 'dark')
    await isolate(page, `provider-settings-${testInfo.workerIndex}-${mobile}`)
    await page.route('**/api/models*', (route) => route.fulfill({ json: {
      models: ['haiku', 'sonnet', 'opus'],
      default: 'sonnet',
      provider_models: { claude: ['haiku', 'sonnet', 'opus'] },
      provider_defaults: { claude: 'sonnet' },
      thinking_levels: { claude: ['low', 'medium', 'high', 'xhigh', 'max'] },
    } }))
    let settings = {
      provider_default_models: { claude: 'sonnet' },
      provider_default_thinking: {},
      provider_insights_models: {},
      backends: { anthropic: true, opencode: false },
      model_options: { anthropic: ['haiku', 'sonnet', 'opus'] },
      workspace_context: { workspace_root: '/fixture/workspace', vault_root: '/fixture/vault' },
    }
    await page.route('**/api/settings/routines', async (route) => {
      if (route.request().method() === 'PATCH') {
        settings = { ...settings, ...route.request().postDataJSON() }
      }
      await route.fulfill({ json: settings })
    })
    await boot(page, '/settings/providers', '.provider-inline-defaults')
    await expect(page.locator('.startup-overlay')).toHaveCount(0)
    const defaults = page.locator('.provider-inline-defaults').first()
    // The picker names the model the way every picker does; the raw id is
    // what gets saved.
    await expect(defaults.locator('.model-selector__trigger').nth(0)).toContainText('Sonnet')
    await expect(defaults.locator('.model-selector__trigger').nth(1)).toContainText('Automatic — same as chat model')
    const effort = page.locator('select[aria-labelledby="thinking-label-claude"]')
    await effort.focus()
    await expect(effort).toBeFocused()
    await effort.selectOption('high')
    await expect(effort).toHaveValue('high')
    if (mobile) {
      const box = await effort.boundingBox()
      expect(box!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR)
    }
    await page.screenshot({ path: testInfo.outputPath('settings.png'), fullPage: true })
    if (!mobile) await page.setViewportSize({ width: 640, height: 450 })
    const { overflow } = await horizontalOverflow(page)
    expect(overflow).toBeLessThanOrEqual(0)
    await context.close()
  })

  test(`provider sign-in stays manual on ${mobile ? 'touch' : 'desktop'}`, async ({ browser }, testInfo) => {
    const context = await browser.newContext({
      viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 900 },
      hasTouch: mobile,
      isMobile: mobile,
    })
    const page = await context.newPage()
    const inputFrames: string[] = []
    const connects: string[] = []
    page.on('websocket', socket => socket.on('framesent', frame => {
      if (typeof frame.payload === 'string' && frame.payload.includes('"type":"input"')) inputFrames.push(frame.payload)
    }))
    page.on('request', request => {
      if (/\/api\/settings\/providers\/[^/]+\/connect$/.test(request.url())) connects.push(request.url())
    })
    await isolate(page, `provider-manual-${testInfo.workerIndex}-${mobile}`)
    await page.route('**/api/settings/providers', route => route.fulfill({ json: { connections: {
      claude: { name: 'claude', label: 'Claude Code', ok: true, state: 'ready', auth: 'oauth', command: 'claude auth login', account: 'Claude OAuth' },
      opencode: { name: 'opencode', label: 'OpenCode', ok: true, state: 'ready', auth: 'oauth', command: 'opencode auth login', credential_inventory: {
        status: 'complete', providers: [{ id: 'custom', name: 'Example', auth_types: ['oauth'], configured: true, verified: null }],
      } },
    } } }))
    await boot(page, '/settings/providers', '.provider-connections')
    await expect(page.getByText('OAuth · Configured')).toBeVisible()
    // Verify says what it checks in visible text, wired as its description.
    await expect(page.locator('#provider-verify-note')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Verify' }).first()).toHaveAccessibleDescription(/re-reads an enabled CLI's status and models without testing upstream credentials/)
    // Claude and OpenCode share one Reconnect button: same text, caret turns on open.
    const claudeDisclosure = page.getByRole('button', { name: 'Reconnect Claude Code', exact: true })
    await expect(claudeDisclosure).toHaveText('Reconnect')
    await claudeDisclosure.focus()
    await page.keyboard.press('Enter')
    await expect(claudeDisclosure).toHaveAttribute('aria-expanded', 'true')
    await expect(claudeDisclosure).toHaveAttribute('data-state', 'open')
    await page.keyboard.press('Space')
    await expect(claudeDisclosure).toHaveAttribute('aria-expanded', 'false')
    await expect(claudeDisclosure).toBeFocused()
    const disclosure = page.getByRole('button', { name: 'Reconnect Example (custom)', exact: true })
    const connect = page.getByRole('button', { name: 'Connect provider', exact: true })
    await expect(disclosure).toHaveText('Reconnect')
    await connect.click()
    await expect(connect).toHaveAttribute('aria-expanded', 'true')
    await expect(page.getByRole('button', { name: 'Copy sign-in command for a provider' })).toBeVisible()
    await connect.click()
    await expect(connect).toHaveAttribute('aria-expanded', 'false')
    await disclosure.focus()
    await page.keyboard.press('Enter')
    await expect(disclosure).toHaveAttribute('aria-expanded', 'true')
    await page.keyboard.press('Space')
    await expect(disclosure).toHaveAttribute('aria-expanded', 'false')
    await expect(disclosure).toBeFocused()
    await page.keyboard.press('Enter')
    const guidance = page.locator('.inventory li .guidance')
    await expect(guidance.locator('code')).toHaveText('opencode auth login')
    await expect(guidance).toContainText('choose the provider in OpenCode')
    const open = guidance.getByRole('button', { name: 'Open browser terminal for Example (custom)' })
    if (mobile) {
      const summaries = await page.locator('.provider-connections summary').all()
      // Reconnect sits at the end of its row, never as loose text at the start.
      const card = await page.locator('.provider-connections .credential-row').first().boundingBox()
      const claudeBox = await claudeDisclosure.boundingBox()
      expect(claudeBox!.x + claudeBox!.width).toBeGreaterThan(card!.x + card!.width * 0.6)
      const row = await page.locator('.inventory li').first().boundingBox()
      const opencodeBox = await disclosure.boundingBox()
      expect(opencodeBox!.x + opencodeBox!.width).toBeGreaterThan(row!.x + row!.width * 0.6)
      for (const target of [...summaries, claudeDisclosure, disclosure, connect, open, guidance.getByRole('button', { name: 'Copy sign-in command for Example (custom)' })]) {
        const box = await target.boundingBox()
        expect(box!.width).toBeGreaterThanOrEqual(TOUCH_FLOOR)
        expect(box!.height).toBeGreaterThanOrEqual(TOUCH_FLOOR)
      }
    }
    await page.screenshot({ path: testInfo.outputPath('provider-screen.png'), fullPage: true })
    if (!mobile) {
      await page.setViewportSize({ width: 640, height: 450 })
      expect((await horizontalOverflow(page)).overflow).toBeLessThanOrEqual(0)
      await page.setViewportSize({ width: 1280, height: 900 })
    }
    await open.click()
    await expect(page.locator('.terminal-pane--open')).toBeVisible()
    expect(inputFrames).toEqual([])
    expect(connects).toEqual([])
    await page.screenshot({ path: testInfo.outputPath('provider-manual.png'), fullPage: true })
    const { overflow } = await horizontalOverflow(page)
    expect(overflow).toBeLessThanOrEqual(0)
    await context.close()
  })
}
