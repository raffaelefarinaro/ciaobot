// @vitest-environment jsdom
import { createPinia, setActivePinia } from 'pinia'
import { effectScope, nextTick, ref, type EffectScope } from 'vue'
import { flushPromises } from '@vue/test-utils'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useOpenUsage, type OpenUsagePrefs } from './openUsage'
import { useProjectStore } from './projects'
import { api } from '../lib/api'

vi.mock('../lib/api', () => ({ api: { get: vi.fn(), patch: vi.fn() } }))
vi.mock('./projects', async () => {
  const { defineStore } = await import('pinia')
  return { useProjectStore: defineStore('projects', { state: () => ({ activeWorkspace: 'one' }) }) }
})

const defaults: OpenUsagePrefs = {
  supported: true, installed: true, connected: true, today: true,
  home: true, dismissed: true, selected: ['first'],
}
const limits = { accounts: [{ key: 'first' }, { key: 'second' }], selected: ['first'] }
const get = vi.mocked(api.get)
let scope: EffectScope
let prefs: OpenUsagePrefs
beforeEach(() => {
  setActivePinia(createPinia())
  scope = effectScope()
  prefs = { ...defaults }
  get.mockImplementation(async path => path.includes('/limits') ? limits : prefs)
})
afterEach(() => {
  scope.stop()
  vi.resetAllMocks()
  vi.useRealTimers()
})

it('reads only when expanded, caches across returns and refreshes on the five-minute boundary', async () => {
  vi.useFakeTimers({ toFake: ['performance', 'setInterval', 'clearInterval'] })
  const open = ref(false)
  const store = scope.run(() => useOpenUsage('home', () => open.value))!
  await flushPromises()
  expect(get).toHaveBeenCalledTimes(1)
  open.value = true
  await flushPromises()
  expect(store.visibleAccounts).toEqual([{ key: 'first' }])
  document.dispatchEvent(new Event('visibilitychange'))
  await flushPromises()
  const reads = () => get.mock.calls.filter(([url]) => url.includes('/limits'))
  expect(reads()).toHaveLength(1)
  await vi.advanceTimersByTimeAsync(300000)
  expect(reads()).toHaveLength(2)
  scope.stop()
  await vi.advanceTimersByTimeAsync(300000)
  expect(reads()).toHaveLength(2)
})

it('hides independently, retains Usage access and applies selection immediately', async () => {
  prefs.home = false
  const store = scope.run(() => useOpenUsage('home'))!
  await flushPromises()
  expect(get).toHaveBeenCalledTimes(1)
  scope.run(() => useOpenUsage('usage'))
  await flushPromises()
  expect(store.visibleAccounts).toHaveLength(1)
  vi.mocked(api.patch).mockResolvedValue({ ...prefs, selected: [] })
  await store.save({ account: 'first', enabled: false })
  expect(store.visibleAccounts).toEqual([])
  expect(store.prefs?.today).toBe(true)
  expect(api.patch).toHaveBeenCalledWith('/api/openusage?workspace=one', { account: 'first', enabled: false })
})

it('discards a late limits response after switching workspaces', async () => {
  let resolve!: (value: unknown) => void
  get.mockResolvedValueOnce(prefs).mockReturnValueOnce(new Promise(r => { resolve = r }))
  const store = scope.run(() => useOpenUsage('usage'))!
  await flushPromises()
  expect(store.loading).toBe(true)
  prefs = { ...defaults, connected: false, selected: null }
  useProjectStore().activeWorkspace = 'two'
  await nextTick()
  resolve(limits)
  await flushPromises()
  expect(store.accounts).toEqual([])
  expect(store.prefs).toEqual(prefs)
  expect(get).toHaveBeenCalledTimes(3)
})

it('keeps prior values on errors and lets retry bypass the cache', async () => {
  const store = scope.run(() => useOpenUsage('settings'))!
  await flushPromises()
  get.mockResolvedValueOnce(prefs).mockRejectedValueOnce(new Error())
  await store.retry()
  expect(store.error).toBe(true)
  expect(store.visibleAccounts).toHaveLength(1)
  await store.retry()
  expect(store.error).toBe(false)
  expect(get.mock.calls.at(-1)?.[0]).toBe('/api/openusage/limits?workspace=one&retry=1')
})

it('never reads before consent, including on retry, and does not enable on a failed save', async () => {
  prefs.connected = false
  const store = scope.run(() => useOpenUsage('usage'))!
  await flushPromises()
  await store.retry()
  vi.mocked(api.patch).mockRejectedValueOnce(new Error())
  expect(await store.save({ connected: true })).toBe(false)
  expect(store.saveError).toBe(true)
  expect(store.prefs?.connected).toBe(false)
  expect(get.mock.calls.every(([path]) => !path.includes('/limits'))).toBe(true)
  vi.mocked(api.patch).mockResolvedValueOnce({ ...prefs, connected: true })
  expect(await store.save({ connected: true })).toBe(true)
  await flushPromises()
  expect(store.visibleAccounts).toHaveLength(1)
  expect(store.saveError).toBe(false)
})

it('does not apply a late selection save to another workspace', async () => {
  const store = scope.run(() => useOpenUsage('settings'))!
  await flushPromises()
  let resolve!: (result: OpenUsagePrefs) => void
  vi.mocked(api.patch).mockReturnValueOnce(new Promise(r => { resolve = r }))
  const saved = store.save({ account: 'first', enabled: false })
  useProjectStore().activeWorkspace = 'two'
  await flushPromises()
  resolve({ ...prefs, selected: [] })
  expect(await saved).toBe(false)
  expect(store.visibleAccounts).toHaveLength(1)
  expect(store.saving).toBe(false)
})
