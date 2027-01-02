// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import RestartNotice from '../RestartNotice.vue'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  localStorage.removeItem('ciao:restart-notice-pos')
})

it('pauses the spinner as motion preferences change and stops entry motion when moved', async () => {
  vi.useFakeTimers()
  const motion = Object.assign(new EventTarget(), { matches: true })
  vi.stubGlobal('matchMedia', () => motion)
  const wrapper = mount(RestartNotice)
  const spinner = wrapper.get('.restart-spinner')
  const first = spinner.text()
  await vi.advanceTimersByTimeAsync(100)
  expect(spinner.text()).toBe(first)
  motion.matches = false
  motion.dispatchEvent(new Event('change'))
  await vi.advanceTimersByTimeAsync(100)
  expect(spinner.text()).not.toBe(first)
  const last = spinner.text()
  motion.matches = true
  motion.dispatchEvent(new Event('change'))
  await vi.advanceTimersByTimeAsync(100)
  expect(spinner.text()).toBe(last)
  const card = wrapper.get('.restart-card')
  await card.trigger('keydown', { key: 'ArrowRight' })
  expect(card.classes()).toContain('restart-card--placed')
  wrapper.unmount()
  motion.matches = false
  motion.dispatchEvent(new Event('change'))
  expect(vi.getTimerCount()).toBe(0)
})
