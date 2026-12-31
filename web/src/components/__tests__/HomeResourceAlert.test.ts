// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createMemoryHistory, createRouter } from 'vue-router'
import HomeResourceAlert from '../HomeResourceAlert.vue'

const get = vi.hoisted(() => vi.fn())
vi.mock('../../lib/api', () => ({ api: { get } }))

const cpu = { platform: 'macos', alerts: ['cpu_high'], cpu_percent: 96 }
let view: VueWrapper

async function openHome() {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/', component: {} }, { path: '/settings/advanced', component: {} }],
  })
  await router.push('/')
  view = mount(HomeResourceAlert, { global: { plugins: [router] } })
  await flushPromises()
  await vi.dynamicImportSettled()
  return router
}

beforeEach(() => {
  get.mockReset()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
})
afterEach(() => {
  view?.unmount()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('Home resource warning', () => {
  it('links the active reading to Server health without reading notification settings', async () => {
    get.mockResolvedValue(cpu)
    const router = await openHome()
    expect(get).toHaveBeenCalledExactlyOnceWith('/api/server/health', expect.any(AbortSignal))
    expect(view.get('[aria-live="polite"]').text()).toContain('High CPU usage')
    expect(view.get('a').text()).toContain('Mac · CPU 96%')
    await view.get('a').trigger('click')
    await flushPromises()
    expect(router.currentRoute.value.fullPath).toBe('/settings/advanced')
  })

  it('shows only the highest active utilisation, updates readings and clears on recovery', async () => {
    const server = {
      platform: 'linux', cpu_percent: 99, memory: { used: 94, total: 100 },
      disk: { used: 97 * 1024 ** 3, total: 100 * 1024 ** 3 },
    }
    get.mockResolvedValueOnce({ ...server, alerts: ['memory_high', 'disk_low'] })
      .mockResolvedValueOnce({ ...server, alerts: ['memory_high'] })
      .mockResolvedValueOnce({ ...server, alerts: ['memory_high'], memory: { used: 95, total: 100 } })
      .mockResolvedValueOnce({ ...server, alerts: ['service_unhealthy'] })
    await openHome()
    expect(view.findAll('a')).toHaveLength(1)
    expect(view.text()).toContain('Low disk space')
    expect(view.text()).toContain('Server · 3 GB free')
    await vi.advanceTimersByTimeAsync(30_000)
    expect(view.text()).toContain('High memory usage')
    expect(view.text()).toContain('Server · Memory 94%')
    await vi.advanceTimersByTimeAsync(30_000)
    expect(view.text()).toContain('Memory 95%')
    await vi.advanceTimersByTimeAsync(30_000)
    expect(view.text()).toBe('')
  })

  it('omits unsupported, unknown and denied readings and retries visible Home', async () => {
    get.mockResolvedValueOnce({ ...cpu, platform: 'other' })
      .mockResolvedValueOnce({ ...cpu, alerts: 'cpu_high' })
      .mockResolvedValueOnce({ ...cpu, cpu_percent: null, alerts: ['cpu_high', 'disk_low'], disk: { used: 0, total: 0 } })
      .mockResolvedValueOnce(cpu)
      .mockRejectedValueOnce({ status: 403 })
      .mockResolvedValueOnce(cpu)
    await openHome()
    expect(view.text()).toBe('')
    for (const expected of ['', '', 'High CPU usage', '', 'High CPU usage']) {
      await vi.advanceTimersByTimeAsync(30_000)
      if (expected) expect(view.text()).toContain(expected)
      else expect(view.text()).toBe('')
    }
  })

  it('stops background reads and ignores results from before resume', async () => {
    let resolve!: (value: typeof cpu) => void
    get.mockReturnValueOnce(new Promise(done => { resolve = done })).mockResolvedValue({ alerts: [] })
    await openHome()
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    document.dispatchEvent(new Event('visibilitychange'))
    expect(get.mock.calls[0][1].aborted).toBe(true)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(get).toHaveBeenCalledTimes(1)
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    document.dispatchEvent(new Event('visibilitychange'))
    await flushPromises()
    resolve(cpu)
    await flushPromises()
    expect(get).toHaveBeenCalledTimes(2)
    expect(view.text()).toBe('')
  })
})
