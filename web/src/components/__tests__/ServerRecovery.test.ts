// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import ServerRecovery from '../settings/ServerRecovery.vue'

const apiGet = vi.hoisted(() => vi.fn())
const apiPostForm = vi.hoisted(() => vi.fn())
const writeClipboard = vi.hoisted(() => vi.fn())

vi.mock('../../lib/api', () => ({
  api: {
    get: apiGet,
    postForm: apiPostForm,
    post: vi.fn(),
    patch: vi.fn(),
    del: vi.fn(),
  },
}))

vi.mock('../../lib/codeCopy', () => ({ writeClipboard }))

function status(overrides: Record<string, unknown> = {}) {
  return {
    supported: true,
    busy: false,
    busy_reason: '',
    restore_root: '/home/storybook/Ciaobot Restore',
    min_password_chars: 12,
    max_password_chars: 512,
    max_archive_bytes: 524288000,
    backup_suffix: '.ciaobak',
    ...overrides,
  }
}

function binaryResponse(options: {
  status?: number
  body?: string
  headers?: Record<string, string>
} = {}) {
  const lower = new Map(
    Object.entries(options.headers ?? {}).map(([key, value]) => [key.toLowerCase(), value]),
  )
  const code = options.status ?? 200
  const body = options.body ?? 'encrypted-backup'
  return {
    ok: code >= 200 && code < 300,
    status: code,
    statusText: code === 200 ? 'OK' : 'Error',
    type: 'basic',
    headers: { get: (name: string) => lower.get(name.toLowerCase()) ?? null },
    blob: vi.fn(async () => new Blob([body], { type: 'application/octet-stream' })),
    text: vi.fn(async () => body),
  } as unknown as Response
}

function jsonResponse(body: unknown, code: number) {
  return binaryResponse({
    status: code,
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json' },
  })
}

function restoreResult(overrides: Record<string, unknown> = {}) {
  return {
    ok: true,
    restore_id: 'restore-1',
    restored_to: '/home/storybook/Ciaobot Restore/restore-1',
    file_count: 12,
    total_bytes: 2 * 1024 * 1024,
    steps: [
      'Ciaobot is still running from the current workspace; nothing was changed there.',
      'Quit Ciaobot completely before moving folders.',
    ],
    guide: 'Ciaobot portable backup recovery\n\n1. Quit Ciaobot.',
    ...overrides,
  }
}

const mounted: VueWrapper[] = []
let originalMatchMedia: typeof window.matchMedia
let originalUserAgent: PropertyDescriptor | undefined
let originalShare: PropertyDescriptor | undefined
let originalCanShare: PropertyDescriptor | undefined
const originalCreateObjectURL = URL.createObjectURL
const originalRevokeObjectURL = URL.revokeObjectURL
let createObjectURL: ReturnType<typeof vi.fn>
let revokeObjectURL: ReturnType<typeof vi.fn>
let fetchMock: ReturnType<typeof vi.fn>

function setNarrow(narrow: boolean) {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: vi.fn((query: string) => ({
      matches: narrow && query.includes('max-width'),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  })
}

function setUserAgent(userAgent: string) {
  Object.defineProperty(navigator, 'userAgent', {
    configurable: true,
    get: () => userAgent,
  })
}

function setShare(share?: (data: { files: File[]; title?: string }) => Promise<void>, canShare?: (data?: { files?: File[] }) => boolean) {
  if (share) {
    Object.defineProperty(navigator, 'share', { configurable: true, value: share })
  } else {
    Reflect.deleteProperty(navigator, 'share')
  }
  if (canShare) {
    Object.defineProperty(navigator, 'canShare', { configurable: true, value: canShare })
  } else {
    Reflect.deleteProperty(navigator, 'canShare')
  }
}

async function mountPanel(options: { narrow?: boolean; statusValue?: unknown } = {}) {
  setNarrow(options.narrow ?? false)
  apiGet.mockResolvedValue(options.statusValue ?? status())
  const view = mount(ServerRecovery)
  mounted.push(view)
  await flushPromises()
  return view
}

function button(view: VueWrapper, label: string) {
  const match = view.findAll('button').find((item) => item.text().trim() === label)
  if (!match) throw new Error(`no button labelled ${label}`)
  return match
}

function setFile(view: VueWrapper, file: File) {
  const input = view.get('input[type="file"]')
  Object.defineProperty(input.element, 'files', {
    configurable: true,
    value: [file],
  })
  return input.trigger('change')
}

async function fillBackup(view: VueWrapper) {
  const inputs = view.findAll('input[name="backup-password"], input[name="backup-password-repeat"]')
  await inputs[0].setValue('correct horse battery staple')
  await inputs[1].setValue('correct horse battery staple')
  await view.findAll('input[type="checkbox"]')[0].setValue(true)
}

async function fillRestore(view: VueWrapper) {
  await setFile(view, new File(['archive'], 'backup.ciaobak', { type: 'application/octet-stream' }))
  await view.get('input[name="restore-password"]').setValue('correct horse battery staple')
  await view.findAll('input[type="checkbox"]')[1].setValue(true)
}

beforeEach(() => {
  originalMatchMedia = window.matchMedia
  originalUserAgent = Object.getOwnPropertyDescriptor(navigator, 'userAgent')
  originalShare = Object.getOwnPropertyDescriptor(navigator, 'share')
  originalCanShare = Object.getOwnPropertyDescriptor(navigator, 'canShare')
  setNarrow(false)
  setUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36')
  setShare()
  apiGet.mockReset().mockResolvedValue(status())
  apiPostForm.mockReset().mockResolvedValue(restoreResult())
  writeClipboard.mockReset().mockResolvedValue(true)
  createObjectURL = vi.fn(() => 'blob:backup')
  revokeObjectURL = vi.fn()
  URL.createObjectURL = createObjectURL as unknown as typeof URL.createObjectURL
  URL.revokeObjectURL = revokeObjectURL as unknown as typeof URL.revokeObjectURL
  fetchMock = vi.fn().mockResolvedValue(binaryResponse({
    headers: {
      'content-type': 'application/octet-stream',
      'content-disposition': 'attachment; filename="ciaobot-backup-test.ciaobak"',
      'x-ciaobot-backup-files': '42',
      'x-ciaobot-backup-bytes': '1258291',
    },
  }))
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  while (mounted.length) mounted.pop()!.unmount()
  document.body.innerHTML = ''
  Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true, value: originalMatchMedia })
  if (originalUserAgent) Object.defineProperty(navigator, 'userAgent', originalUserAgent)
  else Reflect.deleteProperty(navigator, 'userAgent')
  if (originalShare) Object.defineProperty(navigator, 'share', originalShare)
  else Reflect.deleteProperty(navigator, 'share')
  if (originalCanShare) Object.defineProperty(navigator, 'canShare', originalCanShare)
  else Reflect.deleteProperty(navigator, 'canShare')
  URL.createObjectURL = originalCreateObjectURL
  URL.revokeObjectURL = originalRevokeObjectURL
  vi.unstubAllGlobals()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('ServerRecovery loading, errors and support', () => {
  it('shows a layout-matched skeleton while checking status, then the loaded card', async () => {
    let resolveStatus: (value: unknown) => void = () => {}
    apiGet.mockReturnValue(new Promise((resolve) => { resolveStatus = resolve }))
    const view = mount(ServerRecovery)
    mounted.push(view)
    await flushPromises()

    expect(apiGet).toHaveBeenCalledWith('/api/local/server-recovery/status')
    expect(view.get('[role="status"]').attributes('aria-label')).toBe('Checking backup status')
    expect(view.find('[data-sk-server-recovery]').exists()).toBe(true)
    expect(view.findAll('.recovery-section')).toHaveLength(2)
    expect(view.text()).not.toContain('Back up this install')

    resolveStatus(status())
    await flushPromises()
    expect(view.find('[data-sk-server-recovery]').exists()).toBe(false)
    expect(view.get('#server-recovery-title').text()).toBe('Portable backup and recovery')
    expect(view.text()).toContain('Back up this install')
    expect(view.text()).toContain('Restore a backup')
  })

  it('shows an error with retry, and shows the skeleton again while retrying', async () => {
    apiGet.mockRejectedValueOnce(new Error('engine offline'))
    const view = mount(ServerRecovery)
    mounted.push(view)
    await flushPromises()

    expect(view.get('[role="alert"]').text()).toContain('Could not read the backup status: engine offline')
    let resolveRetry: (value: unknown) => void = () => {}
    apiGet.mockReturnValueOnce(new Promise((resolve) => { resolveRetry = resolve }))
    await button(view, 'Check again').trigger('click')
    await flushPromises()

    expect(view.find('form').exists()).toBe(false)
    expect(view.find('[data-sk-server-recovery]').exists()).toBe(true)
    expect(view.get('[role="status"]').attributes('aria-label')).toBe('Checking backup status')

    resolveRetry(status())
    await flushPromises()
    expect(view.find('[data-sk-server-recovery]').exists()).toBe(false)
    expect(view.text()).toContain('Back up this install')
  })

  it('keeps the last known status when a refresh fails', async () => {
    const view = await mountPanel()
    apiGet.mockRejectedValueOnce(new Error('temporary network failure'))
    await button(view, 'Check again').trigger('click')
    await flushPromises()

    expect(view.text()).toContain('Back up this install')
    const alert = view.get('.hint--warn')
    expect(alert.text()).toContain('temporary network failure')
    expect(alert.text()).toContain('Showing the last known status.')
  })

  it('rejects an unreadable status response without claiming support', async () => {
    apiGet.mockResolvedValue({ supported: true })
    const view = mount(ServerRecovery)
    mounted.push(view)
    await flushPromises()

    expect(view.get('[role="alert"]').text()).toContain(
      'the route answered with a status this page cannot read',
    )
    expect(view.find('form').exists()).toBe(false)
  })

  it('shows an unsupported state with no backup or restore controls', async () => {
    const view = await mountPanel({ statusValue: { supported: false, busy: false } })

    expect(view.get('[role="status"]').text()).toBe('Portable backup is not available on this server.')
    expect(view.find('form').exists()).toBe(false)
    expect(view.text()).not.toContain('Back up this install')
    expect(view.text()).not.toContain('Restore a backup')
  })

  it('shows the busy reason and disables backup without hiding restore', async () => {
    const view = await mountPanel({
      statusValue: status({ busy: true, busy_reason: 'a chat is still running' }),
    })

    const warning = view.get('.recovery-warning')
    expect(warning.text()).toContain('Ciaobot is busy: a chat is still running.')
    expect(view.get('input[name="backup-password"]').attributes('disabled')).toBeDefined()
    expect(view.get('input[name="backup-password-repeat"]').attributes('disabled')).toBeDefined()
    expect(view.findAll('input[type="checkbox"]')[0].attributes('disabled')).toBeDefined()
    expect(button(view, 'Download encrypted backup').attributes('disabled')).toBeDefined()
    expect(view.get('input[name="restore-password"]').attributes('disabled')).toBeUndefined()
  })
})

describe('ServerRecovery copy and disclosure', () => {
  it('names chat history in the included copy and consent without listing transcripts as excluded', async () => {
    const view = await mountPanel()

    const text = view.text()
    expect(text).toContain('Includes notes, chat history and logs, workspace assets and settings.')
    expect(text).toContain(
      'Secrets pasted into notes or chats remain in the backup.',
    )
    expect(text).toContain('Notes, chat history, Ciaobot logs, separate vaults, workspace assets, archived workspaces and safe install state.')
    expect(text).toContain(
      'Provider credentials and native provider sessions, .env files, secrets, caches, dependency trees and temporary files.',
    )
    expect(text).not.toContain('transcripts')

    const backupConfirm = view.findAll('.recovery-confirm')[0]
    expect(backupConfirm.text()).toContain(
      'I understand this file contains my private notes, chat history, logs and settings, encrypted with this password.',
    )
    expect(view.findAll('.recovery-confirm')[1].text()).toContain(
      'I understand restore creates a separate folder and leaves this workspace unchanged.',
    )
  })

  it('opens advanced details by default on desktop and collapses them on mobile', async () => {
    const desktop = await mountPanel({ narrow: false })
    expect(viewToggle(desktop).attributes('aria-expanded')).toBe('true')
    expect(desktop.find('#server-recovery-advanced').exists()).toBe(true)
    desktop.unmount()

    const mobile = await mountPanel({ narrow: true })
    const toggle = viewToggle(mobile)
    expect(toggle.attributes('aria-expanded')).toBe('false')
    expect(toggle.attributes('aria-controls')).toBe('server-recovery-advanced')
    expect(mobile.find('#server-recovery-advanced').exists()).toBe(false)

    await toggle.trigger('click')
    expect(toggle.attributes('aria-expanded')).toBe('true')
    expect(toggle.text()).toBe('Hide details')
    expect(mobile.find('#server-recovery-advanced').exists()).toBe(true)

    await toggle.trigger('click')
    expect(toggle.attributes('aria-expanded')).toBe('false')
    expect(toggle.text()).toBe('Details')
    expect(mobile.find('#server-recovery-advanced').exists()).toBe(false)
  })
})

function viewToggle(view: VueWrapper) {
  const match = view.findAll('button').find((item) => ['Details', 'Hide details'].includes(item.text().trim()))
  if (!match) throw new Error('no details toggle')
  return match
}

describe('ServerRecovery backup', () => {
  it('validates password length, match and confirmation before enabling backup', async () => {
    const view = await mountPanel()
    const password = view.get('input[name="backup-password"]')
    const repeat = view.get('input[name="backup-password-repeat"]')
    const confirm = view.findAll('input[type="checkbox"]')[0]
    const submit = button(view, 'Download encrypted backup')

    expect(password.attributes('type')).toBe('password')
    expect(password.attributes('autocomplete')).toBe('new-password')
    expect(password.attributes('spellcheck')).toBe('false')
    expect(password.attributes('minlength')).toBe('12')
    expect(password.attributes('maxlength')).toBe('512')
    expect(repeat.attributes('autocomplete')).toBe('new-password')
    expect(submit.attributes('disabled')).toBeDefined()

    await password.setValue('short')
    await repeat.setValue('short')
    await confirm.setValue(true)
    expect(submit.attributes('disabled')).toBeDefined()
    expect(view.text()).not.toContain('Passwords do not match.')

    await password.setValue('correct horse battery staple')
    await repeat.setValue('different password value')
    expect(view.text()).toContain('Passwords do not match.')
    expect(repeat.attributes('aria-invalid')).toBe('true')
    expect(submit.attributes('disabled')).toBeDefined()

    await repeat.setValue('correct horse battery staple')
    expect(view.text()).not.toContain('Passwords do not match.')
    expect(submit.attributes('disabled')).toBeUndefined()
  })

  it('downloads a same-origin encrypted backup, clears the password and revokes the blob URL', async () => {
    const clicked: Array<{ href: string; download: string }> = []
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push({ href: this.href, download: this.download })
    })
    const view = await mountPanel()
    await fillBackup(view)
    await view.findAll('form')[0].trigger('submit')
    await flushPromises()

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('/api/local/server-recovery/backup')
    expect(init).toMatchObject({
      method: 'POST',
      credentials: 'same-origin',
      redirect: 'manual',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
    })
    expect(JSON.parse(init.body)).toEqual({
      password: 'correct horse battery staple',
      confirm: true,
    })

    expect(clicked).toEqual([{
      href: 'blob:backup',
      download: 'ciaobot-backup-test.ciaobak',
    }])
    expect(createObjectURL).toHaveBeenCalledTimes(1)
    const blob = createObjectURL.mock.calls[0][0] as Blob
    expect(blob.type).toBe('application/octet-stream')
    expect(view.get('[role="status"]').text()).toContain(
      'Encrypted backup ready: 42 files, 1.2 MB. Download started.',
    )
    expect((view.get('input[name="backup-password"]').element as HTMLInputElement).value).toBe('')
    expect((view.get('input[name="backup-password-repeat"]').element as HTMLInputElement).value).toBe('')
    expect((view.findAll('input[type="checkbox"]')[0].element as HTMLInputElement).checked).toBe(false)

    view.unmount()
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:backup')
  })

  it('keeps the blob URL alive for 60 seconds so native downloads can read it', async () => {
    vi.useFakeTimers()
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    const view = await mountPanel()
    await fillBackup(view)
    await view.findAll('form')[0].trigger('submit')
    await flushPromises()

    expect(click).toHaveBeenCalledTimes(1)
    expect(revokeObjectURL).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(59_000)
    expect(revokeObjectURL).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:backup')
  })

  it('shows the server error and keeps the password for retry when backup fails', async () => {
    fetchMock.mockResolvedValue(jsonResponse(
      { error: 'Ciaobot is busy: a chat is still running.', code: 'busy' },
      409,
    ))
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    const view = await mountPanel()
    await fillBackup(view)
    await view.findAll('form')[0].trigger('submit')
    await flushPromises()

    expect(view.get('[role="alert"]').text()).toContain('Ciaobot is busy: a chat is still running.')
    expect((view.get('input[name="backup-password"]').element as HTMLInputElement).value).toBe(
      'correct horse battery staple',
    )
    expect(button(view, 'Download encrypted backup').attributes('disabled')).toBeUndefined()
    expect(click).not.toHaveBeenCalled()
    expect(createObjectURL).not.toHaveBeenCalled()
  })

  it('reports a redirect or stale route instead of saving an error page as a backup', async () => {
    fetchMock.mockResolvedValueOnce(binaryResponse({
      status: 404,
      body: '<!doctype html><html><body>Not found</body></html>',
      headers: { 'content-type': 'text/html' },
    }))
    const view = await mountPanel()
    await fillBackup(view)
    await view.findAll('form')[0].trigger('submit')
    await flushPromises()

    expect(view.get('[role="alert"]').text()).toContain(
      'API route /api/local/server-recovery/backup is not available on the running server yet.',
    )

    fetchMock.mockResolvedValueOnce({ ...binaryResponse(), status: 0, ok: false, type: 'opaqueredirect' })
    await view.findAll('form')[0].trigger('submit')
    await flushPromises()
    expect(view.get('[role="alert"]').text()).toContain(
      'The backup request was redirected. Sign in again and retry.',
    )
  })

  it('uses the iOS share sheet for file backup when available', async () => {
    setUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148')
    const share = vi.fn().mockResolvedValue(undefined)
    const canShare = vi.fn(() => true)
    setShare(share, canShare)
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    fetchMock.mockResolvedValue(binaryResponse({
      headers: {
        'content-disposition': 'attachment; filename="ciaobot-backup-ios.ciaobak"',
        'x-ciaobot-backup-files': '5',
        'x-ciaobot-backup-bytes': '2048',
      },
    }))
    const view = await mountPanel()
    await fillBackup(view)
    await view.findAll('form')[0].trigger('submit')
    await flushPromises()

    expect(canShare).toHaveBeenCalledTimes(1)
    expect(share).toHaveBeenCalledTimes(1)
    const payload = share.mock.calls[0][0] as { files: File[]; title: string }
    expect(payload.title).toBe('ciaobot-backup-ios.ciaobak')
    expect(payload.files).toHaveLength(1)
    expect(payload.files[0].name).toBe('ciaobot-backup-ios.ciaobak')
    expect(payload.files[0].type).toBe('application/octet-stream')
    expect(click).not.toHaveBeenCalled()
    expect(view.get('[role="status"]').text()).toContain(
      'Encrypted backup ready: 5 files, 2 KB. Choose where to save it.',
    )
    expect((view.get('input[name="backup-password"]').element as HTMLInputElement).value).toBe('')
  })

  it('treats a canceled iOS share sheet as not saved, without erroring or downloading', async () => {
    setUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148')
    setShare(
      vi.fn().mockRejectedValue(new DOMException('cancelled', 'AbortError')),
      vi.fn(() => true),
    )
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    const view = await mountPanel()
    await fillBackup(view)
    await view.findAll('form')[0].trigger('submit')
    await flushPromises()

    expect(click).not.toHaveBeenCalled()
    expect(view.get('[role="status"]').text()).toBe('Backup not saved.')
    expect(view.find('[role="alert"]').exists()).toBe(false)
    expect(button(view, 'Download encrypted backup').attributes('disabled')).toBeDefined()
  })

  it('falls back to an anchor download on iOS when file sharing is unavailable', async () => {
    setUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148')
    setShare(vi.fn(), vi.fn(() => false))
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    const view = await mountPanel()
    await fillBackup(view)
    await view.findAll('form')[0].trigger('submit')
    await flushPromises()

    expect(click).toHaveBeenCalledTimes(1)
    expect(view.get('[role="status"]').text()).toContain('Download started.')
  })

  it('uses a fallback filename when content-disposition is missing', async () => {
    const clicked: Array<{ download: string }> = []
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push({ download: this.download })
    })
    fetchMock.mockResolvedValue(binaryResponse({ headers: {} }))
    const view = await mountPanel()
    await fillBackup(view)
    await view.findAll('form')[0].trigger('submit')
    await flushPromises()

    expect(clicked[0].download).toBe('ciaobot-backup.ciaobak')
    expect(view.get('[role="status"]').text()).toBe('Encrypted backup ready. Download started.')
  })
})

describe('ServerRecovery restore', () => {
  it('requires file, password and confirmation before posting the same-origin restore form', async () => {
    const view = await mountPanel()
    const submit = button(view, 'Restore to a new folder')
    expect(submit.attributes('disabled')).toBeDefined()

    await setFile(view, new File(['archive'], 'backup.ciaobak', { type: 'application/octet-stream' }))
    await view.get('input[name="restore-password"]').setValue('short')
    await view.findAll('input[type="checkbox"]')[1].setValue(true)
    expect(submit.attributes('disabled')).toBeDefined()

    await view.get('input[name="restore-password"]').setValue('correct horse battery staple')
    expect(submit.attributes('disabled')).toBeUndefined()
    await view.findAll('input[type="checkbox"]')[1].setValue(false)
    expect(submit.attributes('disabled')).toBeDefined()

    await view.findAll('input[type="checkbox"]')[1].setValue(true)
    await view.findAll('form')[1].trigger('submit')
    await flushPromises()

    expect(apiPostForm).toHaveBeenCalledTimes(1)
    const [path, form] = apiPostForm.mock.calls[0]
    expect(path).toBe('/api/local/server-recovery/restore')
    const posted = form as FormData
    expect((posted.get('file') as File).name).toBe('backup.ciaobak')
    expect(posted.get('password')).toBe('correct horse battery staple')
    expect(posted.get('confirm')).toBe('true')
    expect([...posted.keys()].sort()).toEqual(['confirm', 'file', 'password'])
  })

  it('renders the restored folder, steps and cutover guide, clearing secrets and the form', async () => {
    apiPostForm.mockResolvedValue(restoreResult())
    const view = await mountPanel()
    await fillRestore(view)
    await view.findAll('form')[1].trigger('submit')
    await flushPromises()

    const result = view.get('.recovery-result')
    expect(result.text()).toContain('/home/storybook/Ciaobot Restore/restore-1')
    expect(result.text()).toContain('12 files, 2.0 MB.')
    expect(result.findAll('.recovery-steps li')).toHaveLength(2)
    expect(result.get('details summary').text()).toBe('Cutover guide')
    expect(result.get('pre').text()).toContain('Ciaobot portable backup recovery')
    expect(result.get('pre').attributes('tabindex')).toBe('0')
    expect((view.get('input[name="restore-password"]').element as HTMLInputElement).value).toBe('')
    expect((view.findAll('input[type="checkbox"]')[1].element as HTMLInputElement).checked).toBe(false)
    expect((view.get('input[type="file"]').element as HTMLInputElement).value).toBe('')
    expect(button(view, 'Restore to a new folder').attributes('disabled')).toBeDefined()
  })

  it('shows the server restore error and keeps the form ready to retry', async () => {
    apiPostForm.mockRejectedValue(Object.assign(new Error('bad request'), {
      payload: { error: 'Could not decrypt the backup. Check the password and file.' },
    }))
    const view = await mountPanel()
    await fillRestore(view)
    await view.findAll('form')[1].trigger('submit')
    await flushPromises()

    expect(view.get('[role="alert"]').text()).toContain(
      'Could not decrypt the backup. Check the password and file.',
    )
    expect(view.find('.recovery-result').exists()).toBe(false)
    expect(button(view, 'Restore to a new folder').attributes('disabled')).toBeUndefined()
  })

  it('rejects a restore response without a restored folder', async () => {
    apiPostForm.mockResolvedValue({ ok: true })
    const view = await mountPanel()
    await fillRestore(view)
    await view.findAll('form')[1].trigger('submit')
    await flushPromises()

    expect(view.get('[role="alert"]').text()).toContain(
      'the route answered without a restored folder',
    )
  })

  it('copies the cutover guide and reports a blocked clipboard', async () => {
    const view = await mountPanel()
    await fillRestore(view)
    await view.findAll('form')[1].trigger('submit')
    await flushPromises()

    writeClipboard.mockResolvedValueOnce(true)
    await button(view, 'Copy cutover guide').trigger('click')
    await flushPromises()
    expect(writeClipboard).toHaveBeenCalledWith(restoreResult().guide)
    expect(button(view, 'Copied').exists()).toBe(true)

    writeClipboard.mockResolvedValueOnce(false)
    await button(view, 'Copied').trigger('click')
    await flushPromises()
    expect(view.get('[role="alert"]').text()).toContain(
      'The browser blocked the copy. Select the guide text and copy it by hand.',
    )
  })
})
