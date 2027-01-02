// @vitest-environment jsdom
import { mount } from '@vue/test-utils'
import { afterEach, expect, it, vi } from 'vitest'
import ChatVoiceControls from '../ChatVoiceControls.vue'
import ChatVoiceDock from '../ChatVoiceDock.vue'
import ChatVoiceText from '../ChatVoiceText.vue'

afterEach(() => vi.unstubAllGlobals())

const mac = { turns: true, holding: false, preparing: false, finishing: false, idle: false }
const textBase = { phase: 'listening' as const, caption: '', muted: false, levels: { mic: [] as number[], output: [] as number[] } }
const controlBase = { phase: 'listening' as const, caption: '', muted: false, mac }

it('keeps status mounted and animates the phase once across caption and level updates', async () => {
  const text = mount(ChatVoiceText, { props: { ...textBase, mac } })
  const status = text.get<HTMLElement>('[role="status"]').element
  const animate = vi.fn(() => ({ cancel: vi.fn() } as unknown as Animation))
  status.animate = animate
  await text.setProps({ phase: 'thinking' })
  await text.setProps({ caption: 'A little more text', levels: { mic: [.4], output: [] } })
  expect(text.get('[role="status"]').element).toBe(status)
  expect(animate).toHaveBeenCalledTimes(1)
  vi.stubGlobal('matchMedia', () => ({ matches: true }))
  await text.setProps({ phase: 'paused' })
  expect(animate).toHaveBeenCalledTimes(1)
  expect(status.textContent).toBe('Paused')
  text.unmount()
})

it('draws only the agent voice while it speaks and only the microphone while listening', async () => {
  const text = mount(ChatVoiceText, { props: { ...textBase, mac, phase: 'speaking' } })
  const trace = (name: string) => text.get(`.waves .${name}`).attributes('d')
  const silent = trace('output')
  await text.setProps({ levels: { mic: [0.4], output: [0.9] } })
  expect(trace('output')).not.toBe(silent)
  expect(text.findAll('.waves path')).toHaveLength(1)
  await text.setProps({ phase: 'listening' })
  expect(trace('mic')).not.toBe(silent)
  expect(text.findAll('.waves path')).toHaveLength(1)
  text.unmount()
})

it('keeps the exit before the signal and the primary actions after it', async () => {
  const textTarget = document.createElement('div')
  const actionsTarget = document.createElement('div')
  const dock = mount(ChatVoiceDock, { props: { ...textBase, mac, textTarget, actionsTarget } })
  const close = textTarget.querySelector<HTMLButtonElement>('[aria-label="End voice mode"]')!
  expect(close.nextElementSibling?.classList.contains('voice-text')).toBe(true)
  expect(actionsTarget.querySelector('[aria-label="Send"]')).not.toBeNull()
  close.click()
  expect(dock.emitted('end')).toEqual([[]])
  dock.unmount()
})

it('keeps the status and hint accessible while the signal fills the field', async () => {
  const text = mount(ChatVoiceText, { props: { ...textBase, mac } })
  expect(text.get('.chat-input').text()).toContain('Listening…')
  expect(text.get('.chat-input').text()).toContain('Enter or Space to send')
  expect(text.find('.caption').exists()).toBe(false)
  const controls = mount(ChatVoiceControls, { props: { ...controlBase, embedded: true } })
  expect(controls.find('[aria-label="Voice settings"]').exists()).toBe(false)
  expect(text.get('[role="status"]').classes()).toContain('sr-only')
  expect(controls.find('[aria-label="Mute"]').exists()).toBe(false)
  const send = controls.get('button[aria-label="Send"]')
  await send.trigger('click')
  expect(controls.emitted('submit')).toEqual([[]])
  await controls.setProps({ phase: 'thinking', caption: 'Old transcript' })
  expect(controls.find('button[aria-label="Send"]').exists()).toBe(false)
  await text.setProps({ phase: 'thinking', caption: 'Old transcript' })
  expect(text.get('[role="status"]').text()).toBe('Thinking')
  await controls.get('[aria-label="Dictate follow-up"]').trigger('click')
  expect(controls.emitted('followUp')).toEqual([[]])
  await controls.setProps({ phase: 'speaking', caption: 'Checking now' })
  await controls.get('[aria-label="Interrupt"]').trigger('click')
  expect(controls.emitted('interrupt')).toHaveLength(1)
  controls.unmount()
  text.unmount()
});

it('shows the thinking status and the spoken words while speaking', async () => {
  const text = mount(ChatVoiceText, { props: { ...textBase, mac, phase: 'thinking', caption: 'Working' } })
  expect(text.get('[role="status"]').text()).toBe('Thinking')
  expect(text.find('.caption').exists()).toBe(false)
  expect(text.text()).toContain('Hold Space to talk')
  await text.setProps({ phase: 'speaking', caption: 'Checking now' })
  expect(text.get('.caption').text()).toBe('Checking now')
  await text.setProps({ marking: true })
  expect(text.find('.caption').exists()).toBe(false)
  text.unmount()
});

it('shows the thinking status and the spoken words while speaking', async () => {
  const text = mount(ChatVoiceText, { props: { ...textBase, mac, phase: 'thinking', caption: 'Working' } })
  expect(text.get('[role="status"]').text()).toBe('Thinking')
  expect(text.find('.caption').exists()).toBe(false)
  expect(text.text()).toContain('Hold Space to talk')
  await text.setProps({ phase: 'speaking', caption: 'Checking now' })
  expect(text.get('.caption').text()).toBe('Checking now')
  await text.setProps({ marking: true })
  expect(text.find('.caption').exists()).toBe(false)
  text.unmount()
})

it('shows Unmute directly when paused and never shows Send', async () => {
  const text = mount(ChatVoiceText, { props: { ...textBase, mac, phase: 'paused', muted: true } })
  expect(text.text()).toContain('Microphone muted')
  expect(text.text()).toContain('Unmute to continue.')
  const controls = mount(ChatVoiceControls, { props: { ...controlBase, phase: 'paused', muted: true } })
  expect(controls.find('button[aria-label="Send"]').exists()).toBe(false)
  await controls.get('[aria-label="Unmute"]').trigger('click')
  expect(controls.emitted('mute')).toEqual([[]])
  controls.unmount()
  text.unmount()
})

it('offers Skip while preparing speech', () => {
  const text = mount(ChatVoiceText, { props: { ...textBase, mac, phase: 'speaking', caption: 'Preparing Phonon · Toby…' } })
  expect(text.text()).toContain('Preparing Phonon')
  expect(text.find('.waves').exists()).toBe(false)
  const controls = mount(ChatVoiceControls, { props: { ...controlBase, phase: 'speaking', caption: 'Preparing Phonon · Toby…' } })
  expect(controls.get('[aria-label="Interrupt"]').attributes('title')).toBe('Skip narration')
  expect(controls.find('[aria-label="Mute"]').exists()).toBe(false)
  controls.unmount()
  text.unmount()
})

it('keeps a visible exit and explanation when paused or blocked', async () => {
  const text = mount(ChatVoiceText, { props: { ...textBase, mac, phase: 'paused' } })
  expect(text.text()).toContain('Paused')
  await text.setProps({ phase: 'error', caption: 'Allow microphone access' })
  expect(text.text()).toContain('Voice unavailable')
  expect(text.text()).toContain('Allow microphone access')
  const controls = mount(ChatVoiceControls, { props: { ...controlBase, phase: 'error' } })
  await controls.get('[aria-label="Try again"]').trigger('click')
  expect(controls.emitted('submit')).toHaveLength(1)
  controls.unmount()
  text.unmount()
})

it('records while the follow-up button is held, and leaves clicks to the keyboard', async () => {
  const controls = mount(ChatVoiceControls, { props: { ...controlBase, phase: 'thinking', embedded: true } })
  const button = controls.get('button[aria-label="Dictate follow-up"]')
  expect(button.attributes('data-voice-hold')).toBe('')
  await button.trigger('pointerdown', { button: 0, isPrimary: true })
  expect(controls.emitted('hold')).toEqual([[true]])
  // The recording changes the phase. The held button must not go away.
  await controls.setProps({ phase: 'listening' })
  expect(controls.find('button[aria-label="Dictate follow-up"]').exists()).toBe(true)
  expect(controls.find('button[aria-label="Send"]').exists()).toBe(false)
  await button.trigger('pointerup')
  expect(controls.emitted('hold')).toEqual([[true], [false]])
  expect(controls.find('button[aria-label="Send"]').exists()).toBe(true)
  await controls.setProps({ phase: 'thinking' })
  const again = controls.get('button[aria-label="Dictate follow-up"]')
  await again.trigger('pointerdown', { button: 0, isPrimary: true })
  await again.trigger('pointercancel')
  await again.trigger('click')
  expect(controls.emitted('hold')!.slice(2)).toEqual([[true], [null]])
  expect(controls.emitted('followUp')).toBeUndefined()
  await again.trigger('click')
  expect(controls.emitted('followUp')).toHaveLength(1)
  controls.unmount()
})

it('does not lose a keyboard click after a hold whose own click never came', async () => {
  vi.useFakeTimers({ toFake: ['performance'] })
  const controls = mount(ChatVoiceControls, { props: { ...controlBase, phase: 'thinking' } })
  const button = controls.get('button[aria-label="Dictate follow-up"]')
  await button.trigger('pointerdown', { button: 0, isPrimary: true })
  await button.trigger('pointerup')
  vi.advanceTimersByTime(3000)
  await button.trigger('click')
  expect(controls.emitted('followUp')).toHaveLength(1)
  controls.unmount()
  vi.useRealTimers()
})
