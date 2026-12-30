// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import ServerHealth from '../settings/ServerHealth.vue'
import { installI18n, languagePreference } from '../../i18n'

const apiGet = vi.hoisted(() => vi.fn())
const apiPost = vi.hoisted(() => vi.fn())

vi.mock('../../lib/api', () => ({
  api: { get: apiGet, post: apiPost, patch: vi.fn(), del: vi.fn() },
}))

function health(overrides: Record<string, unknown> = {}) {
  return {
    platform: 'linux',
    cpu_percent: 12.5,
    memory: { used: 2 * 1024 ** 3, total: 8 * 1024 ** 3 },
    disk: { used: 24 * 1024 ** 3, total: 100 * 1024 ** 3 },
    uptime_seconds: 3 * 86400 + 4 * 3600,
    version: '2.0.1',
    checks: [
      { id: 'disk', status: 'ok', label: 'Disk space', detail: 'Enough free space.' },
      { id: 'service', status: 'warning', label: 'Service', detail: 'Restarts are pending.' },
      { id: 'push', status: 'unknown', label: 'Push', detail: 'Not configured.' },
    ],
    events: [
      { time: '2026-12-29T09:15:00Z', level: 'info', message: 'Started Ciaobot.' },
      { time: '2026-12-29T09:20:00Z', level: 'warning', message: 'Slow health check.' },
    ],
    alerts: ['disk_low'],
    ...overrides,
  }
}

function alerts(overrides: Record<string, unknown> = {}) {
  return { enabled: false, available: true, web_push: false, ...overrides }
}

const mounted: VueWrapper[] = []

async function mountPanel(props: Record<string, unknown> = {}) {
  const view = mount(ServerHealth, { props })
  mounted.push(view)
  await flushPromises()
  return view
}

function button(view: VueWrapper, label: string) {
  const found = view.findAll('button').find((item) => item.text() === label)
  if (!found) throw new Error(`no button labelled ${label}`)
  return found
}

function setVisibility(state: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
  document.dispatchEvent(new Event('visibilitychange'))
}

beforeEach(() => {
  apiGet.mockReset().mockImplementation(async (path: string) => {
    if (path === '/api/server/health') return health()
    if (path === '/api/server/alerts') return alerts()
    throw new Error(`unexpected GET ${path}`)
  })
  apiPost.mockReset().mockResolvedValue(alerts({ enabled: true }))
  setVisibility('visible')
})

afterEach(() => {
  while (mounted.length) mounted.pop()!.unmount()
  document.body.innerHTML = ''
  const globals = globalThis as Record<string, unknown>
  delete globals.ciaobotNative
  delete globals.__CIAOBOT_DESKTOP__
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('ServerHealth', () => {
  it('localizes server summaries on language changes and preserves unknown text literally', async () => {
    const unknown = '<b>New diagnostic</b>'
    const checks = [
      ['Systemd service', 'Ciaobot systemd service is active.'],
      ['Background service', 'The Ciaobot LaunchAgent is running.'],
      ['Reverse proxy', 'Installed reverse proxy is not active: Caddy, nginx.'],
      ['Reverse proxy', 'nginx is active; routing to Ciaobot is not verified.'],
      ['Memory backup', 'Memory backup is configured and ready.'],
      ['Provider sign-in', 'Signed out after being connected: Claude Code, Codex, OpenCode.'],
      [unknown, unknown],
    ].map(([label, detail], i) => ({ id: String(i), status: 'ok', label, detail }))
    const events = [
      'Engine warning recorded', 'Engine error recorded', 'Background job failed', 'Memory backup failed', unknown,
    ].map((message, i) => ({ time: '2026-12-29T09:15:00Z', level: i ? 'error' : 'warning', message }))
    apiGet.mockResolvedValueOnce(health({ checks, events }))
    const previous = languagePreference.value
    const view = mount(ServerHealth, { global: { plugins: [installI18n] } })
    mounted.push(view)
    try {
      await flushPromises()
      languagePreference.value = 'it'
      await vi.waitFor(() => expect(view.get('.server-check-label').text()).toBe('Servizio systemd'))
      expect(view.findAll('.server-check-detail').map(row => row.text())).toEqual([
        'Il servizio systemd di Ciaobot è attivo.',
        'Il LaunchAgent di Ciaobot è in esecuzione.',
        'Proxy inverso installato ma inattivo: Caddy, nginx.',
        'In esecuzione: nginx. Instradamento verso Ciaobot non verificato.',
        'Il backup della memoria è configurato e pronto.',
        'Disconnessione dopo un accesso riuscito: Claude Code, Codex, OpenCode.',
        unknown,
      ])
      expect(view.findAll('.server-event-message').map(row => row.text())).toEqual([
        'Registrato un avviso del motore', 'Registrato un errore del motore',
        'Attività in background non riuscita', 'Backup della memoria non riuscito', unknown,
      ])
      expect(view.findAll('.server-event-level').map(row => row.text())).toEqual([
        'Avviso', 'Errore', 'Errore', 'Errore', 'Errore',
      ])
      expect(view.find('b').exists()).toBe(false)
      expect(apiGet).toHaveBeenCalledTimes(2)
    } finally {
      languagePreference.value = previous
    }
  })

  it('shows a layout-matched skeleton while the first health read is pending', async () => {
    let resolveHealth: (value: unknown) => void = () => {}
    apiGet.mockImplementation((path: string) => {
      if (path === '/api/server/health') return new Promise((resolve) => { resolveHealth = resolve })
      if (path === '/api/server/alerts') return Promise.resolve(alerts())
      throw new Error(`unexpected GET ${path}`)
    })
    const view = mount(ServerHealth)
    mounted.push(view)
    await flushPromises()

    expect(view.get('[role="status"]').text()).toContain('Checking server health')
    const skeleton = view.get('[data-sk-server-health]')
    expect(skeleton.findAll('.server-metric--sk')).toHaveLength(4)
    expect(skeleton.findAll('.server-check--sk')).toHaveLength(3)
    expect(view.text()).not.toContain('CPU')

    resolveHealth(health())
    await flushPromises()
    expect(view.find('[data-sk-server-health]').exists()).toBe(false)
    expect(view.text()).toContain('12.5%')
  })

  it('renders readable metrics, checks, events, server alerts and metadata', async () => {
    const view = await mountPanel()
    const text = view.text()

    expect(apiGet).toHaveBeenCalledWith('/api/server/health')
    expect(apiGet).toHaveBeenCalledWith('/api/server/alerts')
    expect(text).toContain('Linux')
    expect(text).toContain('Version 2.0.1')
    expect(text).toContain('Last checked')
    expect(text).toContain('12.5%')
    expect(text).toContain('25%')
    expect(text).toContain('2 GB / 8 GB')
    expect(text).toContain('24%')
    expect(text).toContain('24 GB / 100 GB')
    expect(text).toContain('3d 4h')
    expect(text).toContain('Since server started')
    expect(text).not.toContain('Since last boot')
    expect(text).toContain('Active alerts')
    expect(text).toContain('Low disk space')
    expect(text).not.toContain('disk_low')
    expect(text).toContain('Disk space')
    expect(text).toContain('OK')
    expect(text).toContain('Warning')
    expect(text).toContain('Unknown')
    expect(text).toContain('Restarts are pending.')
    expect(text).toContain('Started Ciaobot.')
    expect(text).toContain('Slow health check.')
    const events = view.get('details.server-health-events')
    expect(events.attributes('open')).toBeUndefined()
    expect(events.get('summary').text()).toContain('Recent events')
    expect(events.get('summary').text()).toContain('2')
    expect(events.findAll('.server-event')).toHaveLength(2)

    const checks = view.findAll('.server-check')
    expect(checks[0].classes()).toContain('server-check--ok')
    expect(checks[1].classes()).toContain('server-check--warning')
    expect(checks[2].classes()).toContain('server-check--unknown')

    expect(view.find('a[href="/settings#settings-notifications"]').exists()).toBe(true)
    expect(view.find('a[href="/settings/providers"]').exists()).toBe(true)
    expect(view.find('a[href="/settings#updates"]').exists()).toBe(true)
    expect(view.find('a[href="/settings/workspace#settings-memory-backup"]').exists()).toBe(true)
  })

  it('translates every server alert code into human language', async () => {
    const labels: Array<[string, string]> = [
      ['cpu_high', 'High CPU usage'],
      ['memory_high', 'High memory usage'],
      ['disk_low', 'Low disk space'],
      ['service_unhealthy', 'Ciaobot service is unhealthy'],
      ['reverse_proxy_unhealthy', 'Reverse proxy is unhealthy'],
      ['update_failed', 'Ciaobot update failed'],
      ['update_rolled_back', 'Update was rolled back to the previous version'],
      ['backup_offline', 'Memory backup is offline'],
      ['backup_needs_attention', 'Memory backup needs attention'],
      ['provider_signed_out', 'A provider is signed out'],
    ]
    apiGet.mockImplementation(async (path: string) => {
      if (path === '/api/server/health') return health({ alerts: labels.map(([code]) => code) })
      if (path === '/api/server/alerts') return alerts()
      throw new Error('unexpected')
    })
    const view = await mountPanel()
    expect(view.findAll('.server-alert').map((item) => item.text())).toEqual(labels.map(([, label]) => label))
    for (const [code] of labels) expect(view.text()).not.toContain(code)
  })

  it('handles missing metrics and empty lists without inventing values', async () => {
    apiGet.mockImplementation(async (path: string) => {
      if (path === '/api/server/health') {
        return health({
          platform: 'other', cpu_percent: null, memory: null, disk: { used: 0, total: 0 },
          uptime_seconds: 45, version: '', checks: [], events: [], alerts: [],
        })
      }
      if (path === '/api/server/alerts') return alerts()
      throw new Error('unexpected')
    })
    const view = await mountPanel()
    const text = view.text()

    expect(text).toContain('Other')
    expect(text).toContain('Unavailable')
    expect(text).toContain('Not reported')
    expect(text).toContain('45s')
    expect(text).not.toContain('Active alerts')
    expect(text).toContain('No health checks reported.')
    expect(text).toContain('No recent events.')
  })

  it('shows a first-load failure with Retry, then recovers', async () => {
    apiGet.mockImplementation(async (path: string) => {
      if (path === '/api/server/health') throw new Error('engine offline')
      if (path === '/api/server/alerts') return alerts()
      throw new Error('unexpected')
    })
    const view = await mountPanel()
    expect(view.get('[role="alert"]').text()).toContain('engine offline')
    expect(view.find('[data-sk-server-health]').exists()).toBe(false)

    apiGet.mockImplementation(async (path: string) => {
      if (path === '/api/server/health') return health()
      if (path === '/api/server/alerts') return alerts()
      throw new Error('unexpected')
    })
    await button(view, 'Retry').trigger('click')
    await flushPromises()

    expect(view.text()).toContain('12.5%')
    expect(view.find('[role="alert"]').exists()).toBe(false)
  })

  it('shows a retry instead of crashing when the health payload is incomplete', async () => {
    apiGet.mockImplementation(async (path: string) => {
      if (path === '/api/server/health') return {}
      if (path === '/api/server/alerts') return alerts()
      throw new Error('unexpected')
    })
    const view = await mountPanel()
    expect(view.get('[role="alert"]').text()).toContain('The server returned an invalid health response.')
    expect(view.find('.server-metric').exists()).toBe(false)
    expect(button(view, 'Retry').attributes('disabled')).toBeUndefined()

    apiGet.mockImplementation(async (path: string) => {
      if (path === '/api/server/health') return health()
      if (path === '/api/server/alerts') return alerts()
      throw new Error('unexpected')
    })
    await button(view, 'Retry').trigger('click')
    await flushPromises()
    expect(view.text()).toContain('12.5%')
    expect(view.find('[role="alert"]').exists()).toBe(false)
  })

  it('keeps the last valid health when a later response is malformed', async () => {
    const view = await mountPanel()
    apiGet.mockImplementation(async (path: string) => {
      if (path === '/api/server/health') return { platform: 'linux', alerts: 'not-a-list' }
      if (path === '/api/server/alerts') return alerts()
      throw new Error('unexpected')
    })
    await button(view, 'Refresh').trigger('click')
    await flushPromises()
    expect(view.text()).toContain('12.5%')
    expect(view.get('.server-health-stale').text()).toContain('The server returned an invalid health response.')
  })

  it('reports invalid alert settings without crashing the health panel', async () => {
    apiGet.mockImplementation(async (path: string) => {
      if (path === '/api/server/health') return health()
      if (path === '/api/server/alerts') return {}
      throw new Error('unexpected')
    })
    const view = await mountPanel()
    expect(view.text()).toContain('12.5%')
    expect(view.get('[role="alert"]').text()).toContain('The server returned invalid alert settings.')
    expect(view.get('[role="switch"]').attributes('disabled')).toBeDefined()
  })

  it('refreshes without blanking data and keeps the last reading when a refresh fails', async () => {
    const view = await mountPanel()
    let resolveRefresh: (value: unknown) => void = () => {}
    apiGet.mockImplementation((path: string) => {
      if (path === '/api/server/health') return new Promise((resolve) => { resolveRefresh = resolve })
      if (path === '/api/server/alerts') return Promise.resolve(alerts())
      throw new Error('unexpected')
    })
    await button(view, 'Refresh').trigger('click')
    await flushPromises()
    // Previous values remain while the refresh is in flight.
    expect(view.text()).toContain('12.5%')
    expect(view.find('[data-sk-server-health]').exists()).toBe(false)
    expect(button(view, 'Refreshing…').attributes('disabled')).toBeDefined()

    resolveRefresh(health({ cpu_percent: 44 }))
    await flushPromises()
    expect(view.text()).toContain('44%')

    apiGet.mockImplementation(async (path: string) => {
      if (path === '/api/server/health') throw new Error('poll refused')
      if (path === '/api/server/alerts') return alerts()
      throw new Error('unexpected')
    })
    await button(view, 'Refresh').trigger('click')
    await flushPromises()
    expect(view.text()).toContain('44%')
    const stale = view.get('.server-health-stale')
    expect(stale.text()).toContain('poll refused')
    expect(stale.text()).toContain('Showing the last known health.')
  })

  it('polls while visible and pauses when the document is hidden', async () => {
    vi.useFakeTimers()
    apiGet.mockClear()
    apiGet.mockImplementation(async (path: string) => {
      if (path === '/api/server/health') return health()
      if (path === '/api/server/alerts') return alerts()
      throw new Error('unexpected')
    })
    const view = mount(ServerHealth)
    mounted.push(view)
    await vi.advanceTimersByTimeAsync(0)
    const healthCalls = () => apiGet.mock.calls.filter((call) => call[0] === '/api/server/health').length
    expect(healthCalls()).toBe(1)

    await vi.advanceTimersByTimeAsync(30_000)
    expect(healthCalls()).toBe(2)

    setVisibility('hidden')
    await vi.advanceTimersByTimeAsync(90_000)
    expect(healthCalls()).toBe(2)

    setVisibility('visible')
    await vi.advanceTimersByTimeAsync(0)
    expect(healthCalls()).toBe(3)
  })

  it('pauses polling when the parent marks the card inactive', async () => {
    vi.useFakeTimers()
    apiGet.mockClear()
    apiGet.mockImplementation(async (path: string) => {
      if (path === '/api/server/health') return health()
      if (path === '/api/server/alerts') return alerts()
      throw new Error('unexpected')
    })
    const view = mount(ServerHealth, { props: { active: true } })
    mounted.push(view)
    await vi.advanceTimersByTimeAsync(0)
    const healthCalls = () => apiGet.mock.calls.filter((call) => call[0] === '/api/server/health').length
    expect(healthCalls()).toBe(1)

    await view.setProps({ active: false })
    await vi.advanceTimersByTimeAsync(90_000)
    expect(healthCalls()).toBe(1)
  })

  it('toggles alerts opt-in and keeps web_push=false usable', async () => {
    apiPost.mockResolvedValue(alerts({ enabled: true, web_push: false }))
    const view = await mountPanel()
    const toggle = view.get('[role="switch"]')
    expect(toggle.attributes('aria-checked')).toBe('false')
    expect(toggle.attributes('disabled')).toBeUndefined()
    expect(view.text()).toContain('No active browser push subscriptions.')
    expect(view.text()).toContain('Settings → Notifications')

    let resolvePost: (value: unknown) => void = () => {}
    apiPost.mockReturnValue(new Promise((resolve) => { resolvePost = resolve }))
    await toggle.trigger('click')
    await flushPromises()
    expect(apiPost).toHaveBeenCalledWith('/api/server/alerts', { enabled: true })
    expect(view.get('[role="switch"]').attributes('disabled')).toBeDefined()

    resolvePost(alerts({ enabled: true, web_push: false }))
    await flushPromises()
    expect(view.get('[role="switch"]').attributes('aria-checked')).toBe('true')
    expect(view.text()).toContain('Alerts are on.')
  })

  it('keeps the previous alert state and reports a failed save', async () => {
    apiPost.mockRejectedValue(new Error('write refused'))
    const view = await mountPanel()
    await view.get('[role="switch"]').trigger('click')
    await flushPromises()

    expect(view.get('[role="switch"]').attributes('aria-checked')).toBe('false')
    expect(view.get('[role="alert"]').text()).toContain('Could not save alert settings: write refused')
  })

  it('disables alerts when server alerts are unavailable', async () => {
    apiGet.mockImplementation(async (path: string) => {
      if (path === '/api/server/health') return health()
      if (path === '/api/server/alerts') return alerts({ available: false, enabled: false })
      throw new Error('unexpected')
    })
    const view = await mountPanel()
    expect(view.get('[role="switch"]').attributes('disabled')).toBeDefined()
    expect(view.text()).toContain('Health alerts are not available on this server.')
    expect(view.text()).not.toContain('Push notifications are not configured')
    expect(view.find('a[href="/settings#settings-notifications"]').exists()).toBe(false)
  })

  it('shows the browser push status and opt-in link in a browser', async () => {
    apiGet.mockImplementation(async (path: string) => {
      if (path === '/api/server/health') return health()
      if (path === '/api/server/alerts') return alerts({ enabled: true, web_push: true })
      throw new Error('unexpected')
    })
    const view = await mountPanel()
    expect(view.text()).toContain('Active browser push subscriptions.')
    expect(view.text()).toContain('Device notifications are opt-in in')
    expect(view.find('a[href="/settings#settings-notifications"]').exists()).toBe(true)
  })

  it('does not call the iPhone app delivery a browser push subscription', async () => {
    (globalThis as Record<string, unknown>).ciaobotNative = { platform: 'ios' }
    apiGet.mockImplementation(async (path: string) => {
      if (path === '/api/server/health') return health()
      if (path === '/api/server/alerts') return alerts({ enabled: true, web_push: false })
      throw new Error('unexpected')
    })
    const view = await mountPanel()
    expect(view.text()).toContain('The Ciaobot app delivers health alerts when notifications are on in')
    expect(view.text()).toContain('Settings → Notifications')
    expect(view.text()).not.toContain('browser push')
    expect(view.text()).not.toContain('Device notifications are opt-in')
    expect(view.find('a[href="/settings#settings-notifications"]').exists()).toBe(true)
    expect(view.get('[role="switch"]').attributes('aria-checked')).toBe('true')
  })

  it('does not show browser push status in the Mac app', async () => {
    (globalThis as Record<string, unknown>).__CIAOBOT_DESKTOP__ = true
    apiGet.mockImplementation(async (path: string) => {
      if (path === '/api/server/health') return health()
      if (path === '/api/server/alerts') return alerts({ enabled: true, web_push: true })
      throw new Error('unexpected')
    })
    const view = await mountPanel()
    expect(view.text()).toContain('Ciaobot for Mac delivers health alerts when notifications are on in')
    expect(view.text()).not.toContain('browser push')
    expect(view.text()).not.toContain('Device notifications are opt-in')
    expect(view.find('a[href="/settings#settings-notifications"]').exists()).toBe(true)
  })

  it('states that the Android app does not receive health alerts', async () => {
    (globalThis as Record<string, unknown>).ciaobotNative = { platform: 'android' }
    apiGet.mockImplementation(async (path: string) => {
      if (path === '/api/server/health') return health()
      if (path === '/api/server/alerts') return alerts({ enabled: true, web_push: false })
      throw new Error('unexpected')
    })
    const view = await mountPanel()
    expect(view.text()).toContain('Alerts are on. This Android app does not receive health alerts;')
    expect(view.text()).not.toContain('browser push')
    expect(view.text()).not.toContain('Device notifications are opt-in')
    expect(view.text()).not.toContain('Settings → Notifications')
    expect(view.find('a[href="/settings#settings-notifications"]').exists()).toBe(false)
    expect(view.get('[role="switch"]').attributes('aria-checked')).toBe('true')

    apiGet.mockImplementation(async (path: string) => {
      if (path === '/api/server/health') return health()
      if (path === '/api/server/alerts') return alerts({ enabled: false, available: true, web_push: false })
      throw new Error('unexpected')
    })
    const off = mount(ServerHealth)
    mounted.push(off)
    await flushPromises()
    expect(off.text()).toContain('Alerts are off. This Android app does not receive health alerts;')
  })

  it('downloads a sanitized report with only known fields', async () => {
    apiGet.mockImplementation(async (path: string) => {
      if (path === '/api/server/health') {
        return {
          ...health(),
          secret_token: 'do-not-export',
          checks: [{ id: 'disk', status: 'ok', label: 'Disk\u0000', detail: 'Fine', hidden: 'secret' }],
          events: [{ time: '2026-12-29T09:15:00Z', level: 'info', message: 'Line\nnext', extra: 'secret' }],
          alerts: ['disk_low', 'Disk\u0007 warning'],
        }
      }
      if (path === '/api/server/alerts') return alerts({ enabled: true, web_push: true })
      throw new Error('unexpected')
    })
    const blobs: Blob[] = []
    const createObjectURL = vi.fn((blob: Blob) => { blobs.push(blob); return 'blob:report' })
    const revokeObjectURL = vi.fn()
    const previousCreate = URL.createObjectURL
    const previousRevoke = URL.revokeObjectURL
    URL.createObjectURL = createObjectURL
    URL.revokeObjectURL = revokeObjectURL
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    try {
      const view = await mountPanel()
      await button(view, 'Download report').trigger('click')
      await flushPromises()

      expect(createObjectURL).toHaveBeenCalledTimes(1)
      expect(click).toHaveBeenCalledTimes(1)
      expect(view.text()).toContain('Report downloaded.')
      const text = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(String(reader.result))
        reader.onerror = () => reject(reader.error)
        reader.readAsText(blobs[0])
      })
      expect(text).not.toContain('secret')
      expect(text).not.toContain('do-not-export')
      expect(text).not.toContain('\u0000')
      expect(text).not.toContain('\u0007')
      const parsed = JSON.parse(text)
      expect(parsed.platform).toBe('linux')
      expect(parsed.version).toBe('2.0.1')
      expect(parsed.cpu_percent).toBe(12.5)
      expect(parsed.memory).toEqual({ used: 2 * 1024 ** 3, total: 8 * 1024 ** 3 })
      expect(parsed.checks[0].label).toBe('Disk')
      expect(parsed.events[0]).not.toHaveProperty('extra')
      expect(parsed.alerts).toEqual(['Low disk space', 'Unrecognized server alert'])
    } finally {
      URL.createObjectURL = previousCreate
      URL.revokeObjectURL = previousRevoke
    }
  })
})
