// @vitest-environment jsdom
import { mount } from '@vue/test-utils'
import { afterEach, expect, it, vi } from 'vitest'
import ChatVoiceControls from '../ChatVoiceControls.vue'
import ChatVoiceText from '../ChatVoiceText.vue'

const mac = { manual: true, turns: false, holding: false, handsFree: false, preparing: false, finishing: false, idle: true }
afterEach(() => vi.unstubAllGlobals())

function render(ios: boolean, idle = true) {
  if (ios) vi.stubGlobal('ciaobotNative', { platform: 'ios' })
  const shared = { mac: { ...mac, idle }, phase: 'paused' as const, caption: '', muted: false }
  return {
    controls: mount(ChatVoiceControls, { props: { ...shared, sound: true, follow: true, language: 'auto', rate: 1, output: 'phonon' } }),
    text: mount(ChatVoiceText, { props: { ...shared, levels: { mic: [], output: [] } } }),
  }
}

it('offers a microphone for the next turn on iOS', async () => {
  const { controls, text } = render(true)
  expect(text.text()).toContain('Tap the microphone to speak')
  await controls.get('button[aria-label="Speak"]').trigger('click')
  expect(controls.emitted('submit')).toHaveLength(1)
  expect(controls.find('button[aria-label="Resume"]').exists()).toBe(false)
})

it('keeps Resume after iOS leaves the page, and keyboard hints on Mac', () => {
  expect(render(true, false).controls.find('button[aria-label="Resume"]').exists()).toBe(true)
  vi.unstubAllGlobals()
  const { controls, text } = render(false)
  expect(controls.find('button[aria-label="Resume"]').exists()).toBe(true)
  expect(text.text()).toContain('Enter or Space to speak')
})

it('records while the follow-up button is held, and leaves clicks to the keyboard', async () => {
  const wrapper = mount(ChatVoiceControls, { props: { mac: { ...mac, turns: true, idle: false }, phase: 'thinking' as const,
    caption: '', muted: false, sound: true, follow: true, language: 'auto', rate: 1, output: 'phonon' } })
  const button = wrapper.get('button[aria-label="Dictate follow-up"]')
  expect(button.attributes('data-voice-hold')).toBe('')
  await button.trigger('pointerdown', { button: 0, isPrimary: true })
  expect(wrapper.emitted('hold')).toEqual([[true]])
  // The recording changes the phase. The held button must not go away.
  await wrapper.setProps({ phase: 'listening' })
  expect(wrapper.find('button[aria-label="Dictate follow-up"]').exists()).toBe(true)
  expect(wrapper.find('button[aria-label="Send"]').exists()).toBe(false)
  await button.trigger('pointerup')
  expect(wrapper.emitted('hold')).toEqual([[true], [false]])
  expect(wrapper.find('button[aria-label="Send"]').exists()).toBe(true)
  await wrapper.setProps({ phase: 'thinking' })
  const again = wrapper.get('button[aria-label="Dictate follow-up"]')
  await again.trigger('pointerdown', { button: 0, isPrimary: true })
  await again.trigger('pointercancel')
  await again.trigger('click')
  expect(wrapper.emitted('hold')!.slice(2)).toEqual([[true], [null]])
  expect(wrapper.emitted('followUp')).toBeUndefined()
  await again.trigger('click')
  expect(wrapper.emitted('followUp')).toHaveLength(1)
})

it('does not lose a keyboard click after a hold whose own click never came', async () => {
  vi.useFakeTimers({ toFake: ['performance'] })
  const wrapper = mount(ChatVoiceControls, { props: { mac: { ...mac, turns: true, idle: false }, phase: 'thinking' as const,
    caption: '', muted: false, sound: true, follow: true, language: 'auto', rate: 1, output: 'phonon' } })
  const button = wrapper.get('button[aria-label="Dictate follow-up"]')
  await button.trigger('pointerdown', { button: 0, isPrimary: true })
  await button.trigger('pointerup')
  vi.advanceTimersByTime(3000)
  await button.trigger('click')
  expect(wrapper.emitted('followUp')).toHaveLength(1)
  vi.useRealTimers()
})
