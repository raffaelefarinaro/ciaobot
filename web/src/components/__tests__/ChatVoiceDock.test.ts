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
  await dock.get('[aria-label="Dictate follow-up"]').trigger('click')
  expect(dock.emitted('followUp')).toEqual([[]])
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
  const dock = mount(ChatVoiceDock, { props: { ...props, phase, followUp: phase === 'dictating', caption: 'One thought', countdown: 2100 } })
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

it.each(['dictating', 'listening'] as const)('smoothly follows %s until manual scroll, resumes at bottom', async phase => {
  vi.useFakeTimers()
  const dock = mount(ChatVoiceDock, { props: { ...props, phase, followUp: phase === 'dictating', caption: 'start' } })
  try {
    await dock.vm.$nextTick()
    const caption = dock.get<HTMLElement>('.caption')
    const el = caption.element
    let height = 100
    Object.defineProperties(el, { scrollHeight: { get: () => height }, clientHeight: { value: 40 } })
    await dock.setProps({ caption: 'more' })
    vi.advanceTimersByTime(48)
    expect(el.scrollTop).toBeGreaterThan(0)
    expect(el.scrollTop).toBeLessThan(60)
    el.scrollTop = 5
    await caption.trigger('scroll')
    height = 120
    await dock.setProps({ caption: 'more words', countdown: 3000 })
    vi.advanceTimersByTime(500)
    expect(el.scrollTop).toBe(5)
    el.scrollTop = 80
    await caption.trigger('scroll')
    height = 140
    await dock.setProps({ caption: 'more words now' })
    vi.advanceTimersByTime(500)
    expect(el.scrollTop).toBe(100)
    await dock.get('.transcript').trigger('keydown', { key: 'Home' })
    await dock.setProps({ caption: 'still reading' })
    expect(el.scrollTop).toBe(0)
    await dock.get('.transcript').trigger('keydown', { key: 'End' })
    expect(el.scrollTop).toBe(100)
    await dock.setProps({ phase: 'speaking', caption: 'reply' })
    expect(dock.get('.caption').element.scrollTop).toBe(0)
    dock.get('.caption').element.scrollTop = 100
    await dock.setProps({ caption: 'Next spoken chunk' })
    expect(dock.get('.caption').element.scrollTop).toBe(0)
  } finally {
    dock.unmount()
    vi.useRealTimers()
  }
})

it('still offers explicit editing and resume for a follow-up', async () => {
  const dock = mount(ChatVoiceDock, { props: { ...props, phase: 'dictating', followUp: true, caption: 'More' } })
  await dock.get('[aria-label="Edit transcript"]').trigger('click')
  expect(dock.emitted('edit')).toEqual([[]])
  await dock.setProps({ editing: true, reviewing: true })
  await dock.get('[aria-label="Continue dictating"]').trigger('click')
  expect(dock.emitted('resume')).toEqual([[]])
  dock.unmount()
})

it('follows immediately with reduced motion', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: true }))
  const dock = mount(ChatVoiceDock, { props: { ...props, caption: 'start' } })
  try {
    await dock.vm.$nextTick()
    const el = dock.get('.caption').element
    Object.defineProperties(el, { scrollHeight: { value: 100 }, clientHeight: { value: 40 } })
    await dock.setProps({ caption: 'more' })
    expect(el.scrollTop).toBe(60)
  } finally {
    dock.unmount()
    vi.unstubAllGlobals()
  }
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

it('keeps the Mac model picker in Advanced without a competing output override', async () => {
  vi.stubGlobal('ciaobotSingleVoiceModel', true)
  vi.stubGlobal('webkit', { messageHandlers: { ciaobotVoiceModels: { postMessage: vi.fn() } } })
  const dock = mount(ChatVoiceDock, { props, attachTo: document.body })
  try {
    await dock.get('[aria-label="Voice settings"]').trigger('click')
    await flushPromises()
    const dialog = document.querySelector('[role="dialog"]')!
    expect(dialog.textContent).toContain('Settings → Advanced')
    expect(dialog.querySelector('select[aria-label="Output"]')).toBeNull()
    expect(dialog.querySelector('option[value="ja-JP"]')).not.toBeNull()
  } finally {
    dock.unmount()
    vi.unstubAllGlobals()
  }
})

it('opens on-device preferences, emits typed updates and closes without ending voice', async () => {
  const dock = mount(ChatVoiceDock, { props, attachTo: document.body })
  try {
    expect(dock.find('[aria-label="Mute replies"]').exists()).toBe(false)
    await dock.get('[aria-label="Voice settings"]').trigger('click')
    await flushPromises()
    const dialog = document.querySelector('[role="dialog"]')!
    expect(dialog.querySelector('[aria-label="Transcription"]')).toBeNull()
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
