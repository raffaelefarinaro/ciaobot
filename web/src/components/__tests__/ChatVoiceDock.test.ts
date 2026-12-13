// @vitest-environment jsdom
import { flushPromises, mount } from '@vue/test-utils'
import { expect, it } from 'vitest'
import ChatVoiceDock from '../ChatVoiceDock.vue'

const props = {
  phase: 'listening' as const, caption: '', muted: false, sound: true, output: 'phonon' as const,
  follow: true, language: 'auto', rate: 1, levels: { mic: [] as number[], output: [] as number[] },
}

it('renders separate live input and output traces and clears the mic when muted', async () => {
  const dock = mount(ChatVoiceDock, { props: { ...props, phase: 'speaking' } })
  const trace = (name: string) => dock.get(`.waves .${name}`).attributes('d')
  const silent = trace('mic')
  await dock.setProps({ levels: { mic: [0.4], output: [0.9] } })
  expect(trace('mic')).not.toBe(silent)
  const output = trace('output')
  await dock.setProps({ muted: true })
  expect(trace('mic')).toBe(silent)
  expect(trace('output')).toBe(output)
  await dock.setProps({ phase: 'listening', muted: false })
  expect(dock.find('.waves .output').exists()).toBe(false)
  dock.unmount()
})

it('can finish capture before the first partial and interrupt a turn independently of mute', async () => {
  const dock = mount(ChatVoiceDock, { props })
  const send = dock.get('[aria-label="Send"]')
  await send.trigger('click')
  expect(dock.emitted('submit')).toEqual([[]])
  await dock.setProps({ phase: 'thinking' })
  expect(dock.find('[aria-label="Send"]').exists()).toBe(false)
  await dock.get('[aria-label="Stop response"]').trigger('click')
  expect(dock.emitted('interrupt')).toHaveLength(1)
  await dock.setProps({ phase: 'speaking' })
  await dock.get('[aria-label="Interrupt"]').trigger('click')
  await dock.get('[aria-label="Mute replies"]').trigger('click')
  await dock.get('[aria-label="Mute"]').trigger('click')
  expect(dock.emitted('interrupt')).toHaveLength(2)
  for (const event of ['sound', 'mute']) expect(dock.emitted(event)).toEqual([[]])
  await dock.setProps({ phase: 'paused', muted: true, sound: false })
  expect(dock.text()).toContain('Unmute to continue')
  expect(dock.find('[aria-label="Send"]').exists()).toBe(false)
  await dock.get('[aria-label="Unmute"]').trigger('click')
  await dock.get('[aria-label="Enable replies"]').trigger('click')
  expect(dock.emitted('mute')).toHaveLength(2)
  expect(dock.emitted('sound')).toHaveLength(2)
  await dock.get('button.end').trigger('click')
  expect(dock.emitted('end')).toEqual([[]])
})

it('offers Use text and Cancel instead of conversation controls when dictating', async () => {
  const dock = mount(ChatVoiceDock, { props: { ...props, phase: 'dictating', caption: 'Hello' } })
  expect(dock.text()).not.toContain('End voice mode')
  expect(dock.find('[aria-label="Mute replies"]').exists()).toBe(false)
  await dock.get('[aria-label="Use text"]').trigger('click')
  await dock.get('[aria-label="Cancel"]').trigger('click')
  expect(dock.emitted('submit')).toEqual([[]])
  expect(dock.emitted('end')).toEqual([[]])
})

it('keeps a visible exit and explanation when paused or blocked', async () => {
  const dock = mount(ChatVoiceDock, { props: { ...props, phase: 'paused' } })
  expect(dock.text()).toContain('Paused')
  await dock.get('[aria-label="Resume"]').trigger('click')
  await dock.setProps({ phase: 'error', caption: 'Allow microphone access' })
  expect(dock.text()).toContain('Allow microphone access')
  expect(dock.text()).toContain('End voice mode')
  expect(dock.find('[aria-label="Send"]').exists()).toBe(false)
  await dock.get('[aria-label="Try again"]').trigger('click')
  expect(dock.emitted('submit')).toHaveLength(2)
})

it('opens on-device preferences, emits typed updates and closes without ending voice', async () => {
  const dock = mount(ChatVoiceDock, { props, attachTo: document.body })
  try {
    await dock.get('[aria-label="Voice settings"]').trigger('click')
    await flushPromises()
    const dialog = document.querySelector('[role="dialog"]')!
    expect(dialog.textContent).toContain('Apple')
    expect(dialog.textContent).toContain('103 MB')
    const output = dialog.querySelector<HTMLSelectElement>('[aria-label="Output"]')!
    expect(output.value).toBe('phonon')
    expect(Array.from(output.options, option => option.text)).toEqual(['Phonon · Toby (English)', 'Apple'])
    output.value = 'apple'
    output.dispatchEvent(new Event('change'))
    expect(dock.emitted('update:output')).toEqual([['apple']])
    const language = dialog.querySelector<HTMLSelectElement>('[aria-label="Language"]')!
    expect(language.value).toBe('auto')
    language.value = 'it-IT'
    language.dispatchEvent(new Event('change'))
    const rate = dialog.querySelector<HTMLSelectElement>('[aria-label="Speech rate"]')!
    rate.value = '1.25'
    rate.dispatchEvent(new Event('change'))
    dialog.querySelector<HTMLButtonElement>('[role="switch"]')!.click()
    expect(dock.emitted('update:language')).toEqual([['it-IT']])
    expect(dock.emitted('update:rate')).toEqual([[1.25]])
    expect(dock.emitted('update:follow')).toEqual([[false]])
    dialog.querySelector<HTMLButtonElement>('button')!.click()
    await flushPromises()
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(dock.emitted('end')).toBeUndefined()
  } finally {
    dock.unmount()
  }
})
