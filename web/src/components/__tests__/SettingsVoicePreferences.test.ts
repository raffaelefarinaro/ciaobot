// @vitest-environment jsdom
import { mount } from '@vue/test-utils'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import SettingsVoicePreferences from '../settings/SettingsVoicePreferences.vue'

beforeEach(() => {
  localStorage.clear()
  vi.stubGlobal('webkit', { messageHandlers: { ciaoVoice: { postMessage: vi.fn() } } })
})
afterEach(() => {
  localStorage.clear()
  vi.unstubAllGlobals()
})

it('stays hidden where the native voice bridge is absent', () => {
  vi.stubGlobal('webkit', {})
  const wrapper = mount(SettingsVoicePreferences)
  expect(wrapper.find('#voice-settings').exists()).toBe(false)
})

it.each([{}, { platform: 'android' }, { platform: 'android', phonon: false }, { platform: 'ios', phonon: true }])(
  'omits the Android model picker for %o', native => {
    vi.stubGlobal('ciaobotNative', native)
    const wrapper = mount(SettingsVoicePreferences)
    expect(wrapper.find('#voice-output').exists()).toBe(false)
    expect(wrapper.get('#voice-language option[value="auto"]').text()).toBe('Auto (device language)')
  },
)

it('defaults to Toby and detects reply language with either Android output', async () => {
  vi.stubGlobal('ciaobotNative', { platform: 'android', phonon: true })
  vi.stubGlobal('ciaoManualVoice', true)
  const wrapper = mount(SettingsVoicePreferences)
  expect(wrapper.find('[aria-label="Listen after replies"]').exists()).toBe(false)
  expect(wrapper.get('#voice-language option:checked').text()).toBe('Auto (detect reply language)')
  expect(wrapper.get('label[for="voice-output"]').text()).toBe('Model')
  const picker = wrapper.get<HTMLSelectElement>('#voice-output')
  expect(Array.from(picker.element.options, option => option.text)).toEqual(['Phonon 31M · Toby (English)', 'Android'])
  expect(picker.element.value).toBe('phonon')
  await picker.setValue('android')
  expect(localStorage.getItem('ciao.voice.output')).toBe('android')
  wrapper.unmount()
  const remounted = mount(SettingsVoicePreferences)
  const restored = remounted.get<HTMLSelectElement>('#voice-output')
  expect(restored.element.value).toBe('android')
  expect(remounted.get('#voice-language option:checked').text()).toBe('Auto (detect reply language)')
  await restored.setValue('phonon')
  expect(localStorage.getItem('ciao.voice.output')).toBe('phonon')
})

it('keeps persistent voice preferences in Settings and saves each choice', async () => {
  vi.stubGlobal('ciaoVoiceTurns', true)
  const wrapper = mount(SettingsVoicePreferences)
  expect(wrapper.text()).not.toContain('Send automatically')
  expect(wrapper.get('#voice-settings-title').text()).toBe('Voice settings')
  const sound = wrapper.get<HTMLButtonElement>('[aria-label="Spoken replies"]')
  expect(sound.attributes('aria-checked')).toBe('true')
  await sound.trigger('click')
  expect(localStorage.getItem('ciao.voice.sound')).toBe('false')
  const follow = wrapper.get<HTMLButtonElement>('[aria-label="Listen after replies"]')
  await follow.trigger('click')
  expect(localStorage.getItem('ciao.voice.follow')).toBe('false')
  const language = wrapper.get<HTMLSelectElement>('#voice-language')
  expect(language.element.value).toBe('auto')
  await language.setValue('it-IT')
  expect(localStorage.getItem('ciao.voice.language')).toBe('it-IT')
  const rate = wrapper.get<HTMLSelectElement>('#voice-rate')
  await rate.setValue('1.25')
  expect(localStorage.getItem('ciao.voice.rate')).toBe('1.25')
})

it('offers automatic sending only on capable voice bridges and persists explicit opt-in', async () => {
  vi.stubGlobal('ciaoManualVoice', true)
  vi.stubGlobal('ciaoVoiceAutoSend', true)
  const wrapper = mount(SettingsVoicePreferences)
  const toggle = wrapper.get('[aria-label="Send automatically (experimental)"]')
  expect(toggle.attributes('aria-checked')).toBe('false')
  await toggle.trigger('click')
  expect(localStorage.getItem('ciao.voice.autoSend')).toBe('true')
  wrapper.unmount()
  expect(mount(SettingsVoicePreferences).get('[aria-describedby="auto-send-hint"]').attributes('aria-checked')).toBe('true')
})

it('hides Listen after replies when the app cannot reopen the microphone, and restores saved values', () => {
  localStorage.setItem('ciao.voice.sound', 'false')
  localStorage.setItem('ciao.voice.language', 'de-DE')
  localStorage.setItem('ciao.voice.rate', '2')
  const wrapper = mount(SettingsVoicePreferences)
  expect(wrapper.find('[aria-label="Listen after replies"]').exists()).toBe(false)
  expect(wrapper.get('[aria-label="Spoken replies"]').attributes('aria-checked')).toBe('false')
  expect(wrapper.get<HTMLSelectElement>('#voice-language').element.value).toBe('de-DE')
  expect(wrapper.get<HTMLSelectElement>('#voice-rate').element.value).toBe('2')
})
