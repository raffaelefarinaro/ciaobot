// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { installI18n, languagePreference } from '../../../i18n'
import { mount } from '@vue/test-utils'
import OnboardingSummary from '../OnboardingSummary.vue'

describe('OnboardingSummary', () => {
  it('updates setup labels and states in place without translating workspace names', async () => {
    const previous = languagePreference.value
    const wrapper = mount(OnboardingSummary, {
      global: { plugins: [installI18n] },
      props: { loading: false, items: [
        { id: 'location', label: 'Folder and workspace', value: 'Care', state: 'unknown' },
      ] },
    })
    try {
      languagePreference.value = 'it'
      await vi.dynamicImportSettled()
      expect(wrapper.get('.summary-label').text()).toBe('Cartella e spazio di lavoro')
      expect(wrapper.get('.summary-value').text()).toBe('Care')
      expect(wrapper.get('.summary-state').text()).toBe('sconosciuto')
    } finally {
      languagePreference.value = previous
      wrapper.unmount()
    }
  })

  it('renders observed, deferred, and unknown values as plain text', () => {
    const wrapper = mount(OnboardingSummary, { props: { loading: false, items: [
      { id: 'location', label: 'Folder', value: 'Configured', state: 'ready' },
      { id: 'backup', label: 'Backup', value: 'Not set up', state: 'deferred' },
      { id: 'care', label: 'Care', value: '<b>Unread</b>', state: 'unknown' },
    ] } })
    expect(wrapper.text()).toContain('Configured')
    expect(wrapper.text()).toContain('<b>Unread</b>')
    expect(wrapper.find('b').exists()).toBe(false)
    expect(wrapper.text()).toContain('deferred')
  })
})
