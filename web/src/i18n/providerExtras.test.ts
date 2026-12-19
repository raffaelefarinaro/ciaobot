// @vitest-environment jsdom
import { mount } from '@vue/test-utils'
import { expect, it, vi } from 'vitest'
import ProviderInventory from '../components/settings/ProviderInventory.vue'
import { installI18n, languagePreference } from './index'

vi.mock('../stores/terminal', () => ({ useTerminalStore: () => ({}) }))

it('translates provider guidance and accessible names while leaving provider data and commands intact', async () => {
  const wrapper = mount(ProviderInventory, {
    global: { plugins: [installI18n] },
    props: {
      workspace: 'test', command: 'opencode auth login',
      inventory: { status: 'complete', providers: [
        { id: 'one', name: 'Settings $&', auth_types: ['api_key'], configured: true, verified: null },
      ] },
    },
  })
  try {
    languagePreference.value = 'it'
    await vi.dynamicImportSettled()
    expect(wrapper.get('.inventory-status').text()).toBe('Chiave API · Configurato')
    expect(wrapper.get('.provider-disclosure').attributes('aria-label')).toBe('Riconnetti Settings $& (one)')
    expect(wrapper.get('.guidance code').text()).toBe('opencode auth login')
    expect(wrapper.get('.guidance button').attributes('aria-label')).toContain('Settings $& (one)')
  } finally {
    languagePreference.value = 'auto'
    wrapper.unmount()
  }
})
