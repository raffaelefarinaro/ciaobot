// @vitest-environment jsdom
import { mount } from '@vue/test-utils'
import { afterEach, expect, it, vi } from 'vitest'
import ChatVoiceControls from '../ChatVoiceControls.vue'
import ChatVoiceText from '../ChatVoiceText.vue'

const mac = { manual: true, handsFree: false, preparing: false, finishing: false, idle: true }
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
