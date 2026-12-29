// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import MacManagement from '../settings/MacManagement.vue'

const apiGet = vi.hoisted(() => vi.fn())
const apiPost = vi.hoisted(() => vi.fn())
vi.mock('../../lib/api', () => ({ api: { get: apiGet, post: apiPost } }))

interface ResponseShape {
  v: 1
  host: 'mac_os' | 'other'
  available: boolean
  reason: string
  native: {
    keepAwake: boolean | null
    startAtSignIn: { enabled: boolean | null; detail: string; retry: boolean | null } | null
    updates: { available: boolean; automatic: boolean; canCheck: boolean; reason: string } | null
  } | null
  lastSeen: string | null
  pending: { id: string; action: string; on: boolean | null; since: string } | null
  lastAction: {
    id: string
    action: string
    ok: boolean
    code: 'ok' | 'failed' | 'timeout' | 'disconnected'
    detail: string
    hostPrompt: string
    at: string
  } | null
}

function connected(over: Partial<ResponseShape> = {}): ResponseShape {
  return {
    v: 1,
    host: 'mac_os',
    available: true,
    reason: '',
    native: {
      keepAwake: false,
      startAtSignIn: { enabled: false, detail: '', retry: null },
      updates: { available: true, automatic: true, canCheck: true, reason: '' },
    },
    lastSeen: '2026-12-29T10:00:00+00:00',
    pending: null,
    lastAction: null,
    ...over,
  }
}

const mounted: VueWrapper[] = []
async function mountCard(response: ResponseShape | Error = connected()) {
  if (response instanceof Error) apiGet.mockRejectedValueOnce(response)
  else apiGet.mockResolvedValueOnce(response)
  const view = mount(MacManagement)
  mounted.push(view)
  await flushPromises()
  return view
}

function switchFor(view: VueWrapper, label: string) {
  return view.get(`[role="switch"][aria-label="${label}"]`)
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers()
  apiPost.mockResolvedValue({ ok: true, queued: true })
})

afterEach(() => {
  for (const view of mounted.splice(0)) view.unmount()
  document.body.innerHTML = ''
  vi.useRealTimers()
})

describe('MacManagement', () => {
  it('hides itself on a non-Mac host and when the route is missing', async () => {
    const other = await mountCard({ ...connected(), host: 'other', reason: 'not_mac_host', native: null })
    expect(other.text()).toBe('')
    apiGet.mockRejectedValueOnce(Object.assign(new Error('missing'), { status: 404 }))
    const missing = mount(MacManagement)
    mounted.push(missing)
    await flushPromises()
    expect(missing.text()).toBe('')
  })

  it('shows the truthful unavailable state when the Mac app is not connected', async () => {
    const view = await mountCard({
      ...connected(),
      available: false,
      reason: 'mac_app_not_connected',
      native: null,
    })
    expect(view.text()).toContain('Mac remote administration')
    expect(view.text()).toContain('Ciaobot for Mac is not connected to this server')
    expect(view.findAll('[role="switch"]').length).toBe(0)
  })

  it('renders the native state and writes the fixed actions', async () => {
    const view = await mountCard()
    expect(view.text()).toContain('Keep this Mac awake')
    expect(view.text()).toContain('Start at sign-in')
    expect(view.text()).toContain('Installs updates automatically')
    expect(view.text()).toContain('Update checks open in Ciaobot for Mac on this Mac.')
    expect(switchFor(view, 'Keep this Mac awake').attributes('aria-checked')).toBe('false')

    apiGet.mockResolvedValueOnce(connected({ native: { ...connected().native!, keepAwake: true } }))
    await switchFor(view, 'Keep this Mac awake').trigger('click')
    await flushPromises()
    expect(apiPost).toHaveBeenCalledWith('/api/mac/management', { action: 'setKeepAwake', on: true })
    expect(switchFor(view, 'Keep this Mac awake').attributes('aria-checked')).toBe('true')

    apiGet.mockResolvedValueOnce(connected({
      native: { ...connected().native!, startAtSignIn: { enabled: true, detail: '', retry: null } },
    }))
    await switchFor(view, 'Start at sign-in').trigger('click')
    await flushPromises()
    expect(apiPost).toHaveBeenLastCalledWith('/api/mac/management', { action: 'setStartAtSignIn', on: true })
    expect(switchFor(view, 'Start at sign-in').attributes('aria-checked')).toBe('true')

    apiGet.mockResolvedValueOnce(connected({
      native: { ...connected().native!, updates: { available: true, automatic: false, canCheck: true, reason: '' } },
    }))
    await switchFor(view, 'Install Updates Automatically').trigger('click')
    await flushPromises()
    expect(apiPost).toHaveBeenLastCalledWith('/api/mac/management', { action: 'setAutomaticUpdates', on: false })
    expect(view.text()).toContain('Asks before installing updates')

    const check = view.findAll('button').find((b) => b.text().includes('Check for Updates'))!
    apiGet.mockResolvedValueOnce(connected({
      native: { ...connected().native!, updates: { available: true, automatic: true, canCheck: false, reason: '' } },
    }))
    await check.trigger('click')
    await flushPromises()
    expect(apiPost).toHaveBeenLastCalledWith('/api/mac/management', { action: 'checkForUpdates' })
    expect(view.text()).toContain('Checking for updates')
  })

  it('shows a login item that needs approval and offers the retry action', async () => {
    const view = await mountCard(connected({
      native: {
        ...connected().native!,
        startAtSignIn: { enabled: null, detail: 'macOS needs your approval in Login Items.', retry: true },
      },
    }))
    expect(view.text()).toContain('macOS needs your approval in Login Items.')
    expect(view.find('[role="switch"][aria-label="Start at sign-in"]').exists()).toBe(false)
    const setup = view.findAll('button').find((b) => b.text() === 'Set up sign-in')!
    apiGet.mockResolvedValueOnce(connected())
    await setup.trigger('click')
    await flushPromises()
    expect(apiPost).toHaveBeenCalledWith('/api/mac/management', { action: 'setStartAtSignIn', on: true })
  })

  it('disables controls while an action is pending and surfaces host prompts and failures', async () => {
    const view = await mountCard(connected({
      pending: { id: 'op-1', action: 'setKeepAwake', on: true, since: '2026-12-29T10:00:00+00:00' },
    }))
    expect(view.text()).toContain('Waiting for Ciaobot for Mac')
    expect(switchFor(view, 'Keep this Mac awake').attributes('disabled')).toBeDefined()
    expect(view.findAll('button').find((b) => b.text().includes('Check for Updates'))!.attributes('disabled')).toBeDefined()

    const promptView = await mountCard(connected({
      lastAction: {
        id: 'op-2', action: 'checkForUpdates', ok: true, code: 'ok', detail: '',
        hostPrompt: 'Download and install a verified Ciaobot update.', at: '2026-12-29T10:00:01+00:00',
      },
    }))
    expect(promptView.get('[role="status"]').text()).toContain('Download and install a verified Ciaobot update.')

    const timeoutView = await mountCard(connected({
      lastAction: {
        id: 'op-3', action: 'setKeepAwake', ok: false, code: 'timeout', detail: '',
        hostPrompt: '', at: '2026-12-29T10:00:02+00:00',
      },
    }))
    expect(timeoutView.get('[role="alert"]').text()).toContain('did not respond in time')
  })

  it('disables updates and shows the native reason when Sparkle is unavailable', async () => {
    const view = await mountCard(connected({
      native: {
        ...connected().native!,
        updates: { available: false, automatic: false, canCheck: false, reason: 'Updates are unavailable in a debug build.' },
      },
    }))
    expect(view.text()).toContain('Updates are unavailable')
    expect(view.text()).toContain('Updates are unavailable in a debug build.')
    expect(switchFor(view, 'Install Updates Automatically').attributes('disabled')).toBeDefined()
    expect(view.findAll('button').find((b) => b.text().includes('Check for Updates'))!.attributes('disabled')).toBeDefined()
  })

  it('reports a refused request and keeps the last good snapshot', async () => {
    apiPost.mockRejectedValueOnce(new Error('busy'))
    const view = await mountCard()
    apiGet.mockResolvedValueOnce(connected())
    await switchFor(view, 'Keep this Mac awake').trigger('click')
    await flushPromises()
    expect(view.get('[role="alert"]').text()).toContain('The Mac app did not change this setting.')
    expect(switchFor(view, 'Keep this Mac awake').attributes('aria-checked')).toBe('false')
  })
})
