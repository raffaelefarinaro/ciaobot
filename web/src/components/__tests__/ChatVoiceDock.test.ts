// @vitest-environment jsdom
import { flushPromises, mount } from '@vue/test-utils'
import { expect, it, vi } from 'vitest'
import ChatVoiceDock from '../ChatVoiceDock.vue'

const props = {
  phase: 'listening' as const, caption: '', muted: false, sound: true, output: 'phonon' as const,
  follow: true, language: 'auto', rate: 1, levels: { mic: [] as number[], output: [] as number[] },
}

it('renews the deadline while held and stops on release or phase change', async () => {
  vi.useFakeTimers()
  const dock = mount(ChatVoiceDock, { props: { ...props, caption: 'Before', countdown: 2100 } })
  try {
    const field = dock.get('.transcript')
    expect(field.text()).toContain('Speak or hold here')
    field.element.dispatchEvent(new PointerEvent('pointerdown', { isPrimary: true }))
    vi.advanceTimersByTime(2400)
    expect(dock.emitted('extend')).toHaveLength(4)
    await field.trigger('pointerup')
    vi.advanceTimersByTime(1600)
    expect(dock.emitted('extend')).toHaveLength(5)
    field.element.dispatchEvent(new PointerEvent('pointerdown', { isPrimary: true }))
    await dock.setProps({ phase: 'thinking' })
    vi.advanceTimersByTime(1600)
    expect(dock.emitted('extend')).toHaveLength(6)
  } finally {
    dock.unmount()
    vi.useRealTimers()
  }
})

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
  expect(dock.find('.caption').exists()).toBe(false)
  expect(dock.find('.actions').exists()).toBe(false)
  const send = dock.get('.top button[aria-label="Send"]')
  await send.trigger('click')
  expect(dock.emitted('submit')).toEqual([[]])
  await dock.setProps({ phase: 'thinking', caption: 'Old transcript', levels: { mic: [1], output: [0] } })
  expect(dock.get('[role="status"]').text()).toBe('Thinking Mic paused')
  expect(dock.find('.waves').exists()).toBe(false)
  expect(dock.find('.caption').exists()).toBe(false)
  expect(dock.find('[aria-label="Mute"]').exists()).toBe(false)
  expect(dock.find('[aria-label="Stop response"]').exists()).toBe(false)
  expect(dock.get('[aria-label="End voice mode"]').text()).toBe('End')
  expect(dock.find('[aria-label="Send"]').exists()).toBe(false)
  await dock.setProps({ caption: 'Checking now', levels: { mic: [1], output: [0.8] } })
  expect(dock.get('.caption').text()).toBe('Checking now')
  expect(dock.find('.waves .output').exists()).toBe(true)
  expect(dock.find('.waves .mic').exists()).toBe(false)
  await dock.setProps({ phase: 'speaking' })
  expect(dock.get('[aria-label="Interrupt"]').text()).toBe('Skip')
  await dock.get('[aria-label="Interrupt"]').trigger('click')
  await dock.get('[aria-label="Mute"]').trigger('click')
  expect(dock.emitted('interrupt')).toHaveLength(1)
  expect(dock.emitted('mute')).toEqual([[]])
  await dock.setProps({ phase: 'paused', muted: true, sound: false })
  expect(dock.text()).toContain('Unmute to continue')
  expect(dock.find('[aria-label="Send"]').exists()).toBe(false)
  await dock.get('[aria-label="Unmute"]').trigger('click')
  expect(dock.emitted('mute')).toHaveLength(2)
  await dock.get('.top [aria-label="End voice mode"]').trigger('click')
  expect(dock.emitted('end')).toEqual([[]])
  dock.unmount()
})

it('offers Skip rather than a second exit during speech preparation', async () => {
  const dock = mount(ChatVoiceDock, { props: { ...props, phase: 'speaking', caption: 'Preparing Phonon · Toby…' } })
  expect(dock.get('[role="status"]').text()).toContain('Mic paused')
  expect(dock.text()).toContain('Preparing Phonon')
  expect(dock.get('[aria-label="Interrupt"]').text()).toBe('Skip')
  expect(dock.find('.waves').exists()).toBe(false)
  expect(dock.find('[aria-label="Mute"]').exists()).toBe(false)
  await dock.get('[aria-label="Interrupt"]').trigger('click')
  expect(dock.emitted('interrupt')).toEqual([[]])
  dock.unmount()
})

it.each(['dictating', 'listening'] as const)('extends %s only through the field, not its controls', async phase => {
  const dock = mount(ChatVoiceDock, { props: { ...props, phase, caption: 'One thought', countdown: 2100 } })
  expect(dock.find('.countdown').exists()).toBe(true)
  await dock.get('.caption').trigger('click')
  expect(dock.emitted('extend')).toHaveLength(1)
  await dock.get(phase === 'listening' ? '[aria-label="Send"]' : '[aria-label="Use text"]').trigger('click')
  expect(dock.emitted('submit')).toHaveLength(1)
  expect(dock.emitted('extend')).toHaveLength(1)
  await dock.setProps({ countdown: 0 })
  expect(dock.find('.countdown').exists()).toBe(false)
  expect(dock.find('.waves .mic').exists()).toBe(true)
  dock.unmount()
})

it('offers separate Use text, Send and Cancel actions when dictating', async () => {
  const dock = mount(ChatVoiceDock, { props: { ...props, phase: 'dictating', caption: 'Hello' } })
  expect(dock.find('[aria-label="End voice mode"]').exists()).toBe(false)
  expect(dock.find('[aria-label="Mute replies"]').exists()).toBe(false)
  await dock.get('[aria-label="Send"]').trigger('click')
  expect(dock.emitted('send')).toEqual([[]])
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
  expect(dock.get('[aria-label="End voice mode"]').text()).toBe('End')
  expect(dock.find('[aria-label="Send"]').exists()).toBe(false)
  await dock.get('[aria-label="Try again"]').trigger('click')
  expect(dock.emitted('submit')).toHaveLength(2)
})

it('opens on-device preferences, emits typed updates and closes without ending voice', async () => {
  const dock = mount(ChatVoiceDock, { props, attachTo: document.body })
  try {
    expect(dock.find('[aria-label="Mute replies"]').exists()).toBe(false)
    await dock.get('[aria-label="Voice settings"]').trigger('click')
    await flushPromises()
    const dialog = document.querySelector('[role="dialog"]')!
    expect(dialog.querySelector('[aria-label="Transcription"]')).toBeNull()
    await dock.setProps({ fluidAvailable: true, recognizer: 'fluid' })
    const recognizer = dialog.querySelector<HTMLSelectElement>('[aria-label="Transcription"]')!
    expect(recognizer.value).toBe('fluid')
    expect(dialog.querySelector('textarea')).toBeNull()
    expect(dialog.textContent).not.toContain('Memory Care')
    await dock.setProps({ textProcessing: true, boosting: true, projectName: 'CiaoBot', aliases: '' })
    expect(dialog.textContent).toContain('Memory Care')
    await dock.setProps({ language: 'it-IT' })
    expect(dialog.textContent).not.toContain('Memory Care')
    expect(dialog.querySelector('textarea')).not.toBeNull()
    await dock.setProps({ language: 'auto' })
    expect(dialog.textContent).toContain('Memory Care')
    const editor = dialog.querySelector('textarea')!
    for (const value of ['bad', `x = ${'x'.repeat(101)}`, Array.from({ length: 65 }, (_, i) => `${i} = a`).join('\n')]) {
      editor.value = value
      editor.dispatchEvent(new Event('input'))
      await flushPromises()
      expect(editor.getAttribute('aria-invalid')).toBe('true')
      expect(dock.emitted('update:aliases')).toBeUndefined()
    }
    editor.value = 'chow bot = CiaoBot'
    editor.dispatchEvent(new Event('input'))
    expect(dock.emitted('update:aliases')).toEqual([[editor.value]])
    recognizer.value = 'apple'
    recognizer.dispatchEvent(new Event('change'))
    expect(dock.emitted('update:recognizer')).toEqual([['apple']])
    expect(dialog.textContent).toContain('Apple')
    expect(dialog.textContent).toContain('65 MB')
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
    dialog.querySelector<HTMLButtonElement>('[aria-label="Mute replies"]')!.click()
    await dock.setProps({ sound: false })
    dialog.querySelector<HTMLButtonElement>('[aria-label="Enable replies"]')!.click()
    expect(dock.emitted('sound')).toHaveLength(2)
    dialog.querySelector<HTMLButtonElement>('[aria-label="Listen after replies"]')!.click()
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
