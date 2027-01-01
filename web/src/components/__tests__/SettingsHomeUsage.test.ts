// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { createMemoryHistory, createRouter } from 'vue-router'
import { api } from '../../lib/api'
import { useOpenUsageStore, type OpenUsagePrefs } from '../../stores/openUsage'
import { useProjectStore } from '../../stores/projects'
import OpenUsageOffer from '../OpenUsageOffer.vue'
import SettingsHomeUsage from '../settings/SettingsHomeUsage.vue'

enableAutoUnmount(afterEach)
afterEach(() => vi.restoreAllMocks())
beforeEach(() => {
  setActivePinia(createPinia())
  useProjectStore().activeWorkspace = 'work'
})

async function setup(overrides: Partial<OpenUsagePrefs> = {}) {
  const prefs: OpenUsagePrefs = {
    supported: true, installed: true, connected: false, dismissed: false,
    home: false, today: true, selected: null, ...overrides,
  }
  const accounts = [{ key: 'one', label: 'Claude 1' }, { key: 'two', label: 'Claude 2' }]
  const get = vi.spyOn(api, 'get').mockImplementation(async url => {
    if (url.startsWith('/api/openusage/limits?')) {
      prefs.selected ??= accounts.map(a => a.key)
      return { accounts: [...accounts], selected: prefs.selected } as never
    }
    return { ...prefs } as never
  })
  const patch = vi.spyOn(api, 'patch').mockImplementation(async (_, data) => {
    if (data && typeof data === 'object' && 'account' in data && 'enabled' in data) {
      const keys = new Set(prefs.selected)
      if (data.enabled) keys.add(String(data.account))
      else keys.delete(String(data.account))
      prefs.selected = [...keys]
    } else Object.assign(prefs, data)
    return { ...prefs } as never
  })
  const router = createRouter({
    history: createMemoryHistory(),
    routes: ['/settings', '/stats'].map(path => ({ path, component: SettingsHomeUsage })),
  })
  await router.push('/settings#home-usage')
  const global = { plugins: [router] }
  const wrapper = mount(SettingsHomeUsage, { global })
  expect(wrapper.get('[role="status"]').attributes('aria-label')).toBe('Loading Home settings')
  await flushPromises()
  const offer = (placement: 'home' | 'usage') => mount(OpenUsageOffer, { props: { placement }, global })
  return { wrapper, offer, router, patch, get, prefs, accounts, store: useOpenUsageStore() }
}

it('dismisses only the Home offer and opts into both views without changing Today', async () => {
  const { wrapper, offer, get, patch } = await setup()
  const home = offer('home')
  expect(home.findAll('button').map(b => b.text())).toEqual(['Show on Home', 'Not now'])
  expect(wrapper.get('[aria-labelledby="home-limits-label"]').attributes('disabled')).toBeDefined()
  await home.findAll('button')[1].trigger('click')
  await flushPromises()
  expect(patch).toHaveBeenCalledWith('/api/openusage?workspace=work', { dismissed: true })
  expect(home.text()).toBe('')
  expect(get).toHaveBeenCalledTimes(1)
  const usage = offer('usage')
  expect(usage.text()).toContain('Use on Usage only')
  await wrapper.get('.openusage-offer .btn-primary').trigger('click')
  await flushPromises()
  expect(patch).toHaveBeenLastCalledWith('/api/openusage?workspace=work', { connected: true, home: true, dismissed: true })
  expect(usage.text()).toBe('')
  expect(wrapper.find('.openusage-offer').exists()).toBe(false)
})

it('opens Today from Settings only after Usage-only opt-in succeeds', async () => {
  const { wrapper, patch, router } = await setup({ dismissed: true })
  const only = wrapper.findAll('.openusage-offer button')[1]
  patch.mockRejectedValueOnce(new Error())
  await only.trigger('click')
  await flushPromises()
  expect(wrapper.get('[role="alert"]').text()).toContain('Could not save')
  expect(router.currentRoute.value.path).toBe('/settings')
  await only.trigger('click')
  await flushPromises()
  expect(patch).toHaveBeenLastCalledWith('/api/openusage?workspace=work', { connected: true, home: false, dismissed: true })
  expect(router.currentRoute.value.fullPath).toBe('/stats?range=today')
})

it('links to the release, cancels without enabling and rechecks installation without reading accounts', async () => {
  const { wrapper, prefs, patch, get } = await setup({ installed: false })
  const project = wrapper.get('.openusage-offer p a')
  expect(project.text()).toBe('OpenUsage')
  expect(project.attributes('href')).toBe('https://github.com/robinebers/openusage')
  const download = wrapper.get('.offer-actions a')
  expect(download.attributes('href')).toBe('https://github.com/robinebers/openusage/releases/latest')
  download.element.addEventListener('click', event => event.preventDefault())
  await download.trigger('click')
  expect(wrapper.text()).toContain('Finish setup')
  expect(wrapper.get('.openusage-offer p').text()).toBe(
    'Install OpenUsage on the Mac running Ciaobot, open it and add an account. Then check again.')
  await wrapper.findAll('.openusage-offer button')[1].trigger('click')
  expect(wrapper.text()).not.toContain('Finish setup')
  await wrapper.get('.openusage-offer button').trigger('click')
  await flushPromises()
  expect(wrapper.get('[role="status"]').text()).toContain('not found')
  prefs.installed = true
  await wrapper.get('.openusage-offer button').trigger('click')
  await flushPromises()
  expect(wrapper.text()).toContain('OpenUsage detected')
  expect(get.mock.calls.every(([url]) => url === '/api/openusage?workspace=work')).toBe(true)
  expect(patch).not.toHaveBeenCalled()
})

it('keeps Today on unsupported hosts and omits setup everywhere', async () => {
  const { wrapper, offer } = await setup({ supported: false, installed: false })
  expect(wrapper.findAll('[role="switch"]')).toHaveLength(1)
  expect(wrapper.text()).not.toContain('OpenUsage')
  expect(offer('home').text()).toBe('')
  expect(offer('usage').text()).toBe('')
})

it('persists each Home switch independently and restores both', async () => {
  const { wrapper, patch, prefs } = await setup({ connected: true, home: true })
  const [today, home] = wrapper.findAll('[role="switch"]')
  for (const button of [today, home, today, home]) {
    await button.trigger('click')
    await flushPromises()
  }
  expect(patch.mock.calls.map(call => call[1])).toEqual([{ today: false }, { home: false }, { today: true }, { home: true }])
  expect(prefs.connected).toBe(true)
  expect(prefs.selected).toEqual(['one', 'two'])
})

it('checks current accounts, leaves later arrivals off and retains prior selections on failure', async () => {
  const { wrapper, store, patch, accounts } = await setup({ connected: true })
  const inputs = () => wrapper.findAll('input')
  const states = () => inputs().map(input => input.element.checked)
  expect(states()).toEqual([true, true])
  accounts.push({ key: 'three', label: 'Codex' })
  await store.retry()
  expect(states()).toEqual([true, true, false])
  await inputs()[0].trigger('click')
  await flushPromises()
  expect(patch).toHaveBeenLastCalledWith('/api/openusage?workspace=work', { account: 'one', enabled: false })
  expect(states()).toEqual([false, true, false])
  patch.mockRejectedValueOnce(new Error())
  await inputs()[2].trigger('click')
  await flushPromises()
  expect(states()).toEqual([false, true, false])
  expect(wrapper.get('[role="alert"]').text()).toContain('Could not save')
})

it('keeps accounts visible when refresh fails and retries an empty account list', async () => {
  const { wrapper, store, get, accounts } = await setup({ connected: true })
  get.mockResolvedValueOnce(store.prefs).mockRejectedValueOnce(new Error())
  await store.retry()
  await flushPromises()
  expect(wrapper.text()).toContain('Claude 1')
  expect(wrapper.text()).toContain('Could not load OpenUsage accounts')
  accounts.length = 0
  await wrapper.get('.set-link').trigger('click')
  await flushPromises()
  expect(wrapper.text()).toContain('Add an account')
})
