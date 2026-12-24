// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { installI18n, languagePreference } from '../../i18n'
import OnboardingShell from '../onboarding/OnboardingShell.vue'

const context = { target: { kind: 'installation' as const }, workspace: 'studio', revision: 2, provisioned: true }

describe('OnboardingShell', () => {
  it('switches language in place from the first step and shares the device preference with Settings', async () => {
    const previous = languagePreference.value
    const device = vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['it-IT'])
    const wrapper = mount(OnboardingShell, {
      props: { context, step: 'location', busy: false, error: null, conflict: false, canContinue: true },
      global: { plugins: [installI18n] },
    })
    try {
      await vi.dynamicImportSettled()
      const picker = wrapper.get<HTMLSelectElement>('header select')
      expect(picker.element.value).toBe('auto')
      expect(picker.element.labels?.[0]?.textContent).toBe('Lingua dell’interfaccia')
      expect(wrapper.get('h1').text()).toBe('La tua cartella')
      await picker.setValue('en')
      expect(wrapper.get('h1').text()).toBe('Your folder')
      expect(languagePreference.value).toBe('en')
      expect(localStorage.getItem('ciao-interface-language')).toBe('en')
      await wrapper.setProps({ step: 'runtime', context: { ...context, journey: 'short' } })
      expect(wrapper.get<HTMLSelectElement>('header select').element.value).toBe('en')
      await picker.setValue('auto')
      expect(wrapper.get('button.continue').text()).toBe('Continua')
      expect(localStorage.getItem('ciao-interface-language')).toBeNull()
      expect(wrapper.emitted('continue')).toBeUndefined()
    } finally {
      device.mockRestore()
      window.dispatchEvent(new Event('languagechange'))
      languagePreference.value = previous
      wrapper.unmount()
    }
  })

  it('renders stage, summary and navigation without domain side effects', async () => {
    const wrapper = mount(OnboardingShell, { props: { context, step: 'runtime', busy: false, error: null, conflict: false, canContinue: true }, slots: { stage: '<button>Stage action</button>', summary: '<p>Ready</p>' } })
    expect(wrapper.text()).toContain('Stage action')
    expect(wrapper.text()).toContain('Ready')
    await wrapper.get('button.continue').trigger('click')
    await wrapper.get('button.back').trigger('click')
    await wrapper.get('button.leave').trigger('click')
    expect(wrapper.emitted('continue')).toHaveLength(1)
    expect(wrapper.emitted('back')).toHaveLength(1)
    expect(wrapper.emitted('leave')).toHaveLength(1)
    expect(wrapper.emitted('complete')).toBeUndefined()
  })

  it('has one footer row, no kicker and no focus outline rule for the heading', () => {
    const wrapper = mount(OnboardingShell, { props: { context, step: 'finish', busy: false, error: null, conflict: false, canContinue: true } })
    expect(wrapper.findAll('footer')).toHaveLength(1)
    expect(wrapper.findAll('footer button')).toHaveLength(3)
    expect(wrapper.get('button.continue').text()).toBe('Finish setup')
    expect(wrapper.find('.onboarding-kicker').exists()).toBe(false)
    expect(wrapper.get('h1').attributes('tabindex')).toBe('-1')
  })

  it('announces errors and disables navigation while pending', () => {
    const wrapper = mount(OnboardingShell, { props: { context, step: 'access_memory', busy: true, error: 'Save failed', conflict: true, canContinue: false } })
    expect(wrapper.get('[role="alert"]').text()).toContain('Save failed')
    expect(wrapper.text()).toContain('changed elsewhere')
    expect(wrapper.get('button.continue').attributes('disabled')).toBeDefined()
    expect(wrapper.get('button.back').attributes('disabled')).toBeDefined()
  })

  it('has no Back on the first step of the journey', () => {
    const full = mount(OnboardingShell, { props: { context, step: 'location', busy: false, error: null, conflict: false, canContinue: true } })
    expect(full.find('button.back').exists()).toBe(false)
    const short = mount(OnboardingShell, { props: { context: { ...context, journey: 'short' as const }, step: 'runtime', busy: false, error: null, conflict: false, canContinue: true } })
    expect(short.find('button.back').exists()).toBe(false)
    expect(short.findAll('nav li')).toHaveLength(3)
  })
})
