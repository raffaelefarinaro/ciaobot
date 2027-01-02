// @vitest-environment jsdom
import { mount } from '@vue/test-utils'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import ChatVoiceText from '../ChatVoiceText.vue'

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

const mac = { turns: false, holding: false, preparing: false, finishing: false, idle: false }
const base = { phase: 'listening' as const, caption: '', muted: false, levels: { mic: [], output: [] } }

it('times a manual turn from recording until Send, and restarts for the next one', async () => {
  const wrapper = mount(ChatVoiceText, { props: { ...base, mac: { ...mac, preparing: true } } })
  const pill = () => wrapper.find('.recording-pill')
  expect(pill().exists()).toBe(false)

  await wrapper.setProps({ mac: { ...mac, recordingSince: performance.now() } })
  expect(pill().attributes('data-elapsed')).toBe('0:00')
  vi.advanceTimersByTime(65_000)
  expect(pill().attributes('data-elapsed')).toBe('1:05')
  // The ticking clock must stay out of the announced status.
  expect(wrapper.get('[role="status"]').find('.recording-pill').exists()).toBe(false)
  expect(pill().attributes('aria-hidden')).toBe('true')

  await wrapper.setProps({ mac: { ...mac, finishing: true, recordingSince: undefined } })
  expect(pill().exists()).toBe(false)
  expect(wrapper.get('.dictation-wave.processing').findAll('path')).toHaveLength(25)
  expect(wrapper.get('[role="status"]').classes()).toContain('sr-only')
  expect(wrapper.get('[role="status"]').text()).toBe('Transcribing audio')
  expect(vi.getTimerCount()).toBe(0)

  await wrapper.setProps({ mac: { ...mac, recordingSince: performance.now() } })
  expect(pill().attributes('data-elapsed')).toBe('0:00')
  wrapper.unmount()
  expect(vi.getTimerCount()).toBe(0)
})

it('keeps the held signal through release while the recognizer finishes', async () => {
  const wrapper = mount(ChatVoiceText, { props: { ...base, mac: { ...mac, holding: true } } })
  const wave = wrapper.get('.dictation-wave').element
  expect(wrapper.get('.hold-hint').text()).toBe('Release to send')
  await wrapper.setProps({ mac: { ...mac, finishing: true } })
  expect(wrapper.get('.dictation-wave.processing').element).toBe(wave)
  expect(wrapper.find('.hold-hint').exists()).toBe(false)
  wrapper.unmount()
})
