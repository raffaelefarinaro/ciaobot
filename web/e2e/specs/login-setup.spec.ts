import { expect, test, type Page } from '@playwright/test'
import { boot, horizontalOverflow, isolate } from '../support/app'

const command = 'curl -fsSL https://claude.ai/install.sh | bash'

for (const width of [1280, 360]) {
  test(`biometric retry follows the sign-in skeleton at ${width}px`, async ({ page }, info) => {
    await isolate(page, info.testId)
    await page.setViewportSize({ width, height: 800 })
    await page.addInitScript(() => {
      let attempts = 0
      Object.assign(window, { ciaobotNative: {
        platform: 'ios', biometricLogin: async () => ++attempts === 1 ? 'Face ID' : '',
      } })
    })
    let releaseChunk!: () => void
    let releaseStatus!: () => void
    const chunk = new Promise<void>(resolve => { releaseChunk = resolve })
    const status = new Promise<void>(resolve => { releaseStatus = resolve })
    await page.route('**/LoginView-*.js', async route => {
      await chunk
      await route.continue()
    })
    await page.route('**/api/setup-status', async route => {
      await status
      await route.fulfill({ json: { bootstrap: false, configured: true } })
    })
    const requested = page.waitForRequest('**/api/setup-status')
    await page.goto('/login', { waitUntil: 'commit' })
    const skeleton = page.locator('.login-loading')
    await expect(skeleton).toBeVisible()
    releaseChunk()
    await requested
    await expect(skeleton).toBeVisible()
    releaseStatus()
    const retry = page.getByRole('button', { name: 'Use Face ID' })
    await expect(retry).toBeVisible()
    await page.locator('#login-token').focus()
    await page.keyboard.press('Tab')
    await expect(retry).toBeFocused()
    await expect(retry).toHaveCSS('outline-style', 'solid')
    for (const light of [false, true]) {
      await page.evaluate(light => {
        document.documentElement.classList.toggle('theme-light', light)
        document.documentElement.style.setProperty('--font-scale', light ? '1.25' : '1')
      }, light)
      const box = await retry.boundingBox()
      expect(box?.height).toBeGreaterThanOrEqual(44)
      expect(box?.width).toBeGreaterThanOrEqual(44)
      expect((await horizontalOverflow(page)).overflow).toBeLessThanOrEqual(0)
      await page.screenshot({ path: info.outputPath(`retry-${width}-${light ? 'light' : 'dark'}.png`) })
    }
    await page.setViewportSize({ width: width / 2, height: 400 })
    await expect(retry).toBeVisible()
    await page.keyboard.press('Enter')
    await expect(retry).toHaveCount(0)
    await expect(page.locator('#login-token')).toBeEnabled()
  })
}

async function setup(page: Page) {
  await isolate(page, `native-login-setup-${test.info().testId}`)
  await page.route('**/api/setup-status', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
    configured: false, bootstrap: true, mode: 'bootstrap', workspace_root: '/fixture/workspace',
    vault_root: '/fixture/workspace/memory-vault', checks: [],
    providers: { claude: { name: 'claude', ok: false, auth: 'not_installed', command,
      path_command: 'echo \'export PATH="$HOME/.local/bin:$PATH"\' >> ~/.zshrc && source ~/.zshrc', detail: 'Claude Code not installed' } },
    provider_ready: false,
  }) }))
  await page.route('**/api/setup/inspect-folder?*', route => route.fulfill({ json: { notes_resolved: '/Users/me/Reading Notes', notes_identity: 'fixture' } }))
  await boot(page, '/login', '#setup-password')
}

test('host setup selects one vault through the Mac picker', async ({ page }, info) => {
  await page.addInitScript(() => {
    Object.assign(window, { __CIAOBOT_DESKTOP__: true })
    const paths = ['/Users/me/Reading Notes', null]
    Object.defineProperty(window, 'webkit', { value: { messageHandlers: {
      ciaobotFolderPicker: { postMessage: async () => paths.shift() },
    } } })
  })
  await setup(page)
  await expect(page.locator('#setup-workspace, .notes-choice')).toHaveCount(0)
  await page.locator('#setup-vault-browse').click()
  await expect(page.locator('#setup-vault')).toHaveValue('/Users/me/Reading Notes')
  await page.locator('#setup-vault-browse').click()
  await expect(page.locator('#setup-vault')).toHaveValue('/Users/me/Reading Notes')
  await page.locator('.form-group').filter({ has: page.locator('#setup-vault') }).screenshot({ path: info.outputPath('setup-folders.png') })
  await page.screenshot({ path: info.outputPath('vault-desktop.png') })
  await page.setViewportSize({ width: 360, height: 800 })
  expect((await horizontalOverflow(page)).overflow).toBeLessThanOrEqual(0)
  await page.screenshot({ path: info.outputPath('vault-phone.png') })
})

test('setup keeps the chosen language through automatic startup and onboarding', async ({ page }, info) => {
  await page.addInitScript(() => Object.assign(window, { __CIAOBOT_DESKTOP__: true }))
  await page.route('**/api/setup/finish', route => route.fulfill({ json: { ok: true } }))
  await setup(page)
  const picker = page.locator('#setup-language')
  await expect(picker).toHaveValue('auto')
  await picker.selectOption('it')
  await expect(picker).toHaveAccessibleName('Lingua dell’interfaccia')
  await page.locator('#setup-vault').fill('/Users/me/Reading Notes')
  await page.locator('#setup-password').fill('fixture')
  await page.locator('#setup-password-confirm').fill('fixture')
  await page.locator('.setup-wizard [type=submit]').click()
  const mark = page.locator('.restarting-body .ciao-mark g')
  await expect(mark).toBeVisible()
  const rotation = await mark.getAttribute('transform')
  await expect.poll(() => mark.getAttribute('transform')).not.toBe(rotation)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await expect(mark).toHaveAttribute('transform', /^rotate\(0 /)
  await expect(page.getByText('ciao service start')).toHaveCount(0)
  await page.screenshot({ path: info.outputPath('setup-connecting.png') })
  await page.route('**/api/onboarding', route => route.fulfill({ json: {
    schema: 1, revision: 2, installation: { status: 'in_progress', step: 'location' }, workspaces: {},
  } }))
  await page.goto('/onboarding')
  const language = page.locator('#onboarding-language')
  await expect(language).toHaveValue('it')
  await expect(language).toHaveAccessibleName('Lingua dell’interfaccia')
  await page.screenshot({ path: info.outputPath('onboarding-language.png') })
  await page.setViewportSize({ width: 360, height: 780 })
  await language.selectOption('de')
  await expect(language).toHaveAccessibleName('Sprache der Benutzeroberfläche')
  expect((await horizontalOverflow(page)).overflow).toBeLessThanOrEqual(0)
  await page.screenshot({ path: info.outputPath('onboarding-phone.png') })
})

test('native setup reflows at 200 percent zoom', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 })
  await setup(page)
  await page.setViewportSize({ width: 640, height: 450 })
  await expect(page.locator('#setup-password')).toBeVisible()
  expect((await horizontalOverflow(page)).overflow).toBeLessThanOrEqual(0)
})
