// @vitest-environment jsdom
import { mount } from '@vue/test-utils'
import { defineComponent, h, withDirectives } from 'vue'
import { afterEach, expect, it, vi } from 'vitest'
import { firstTextSample, vFirstText } from './turnTiming'
import { turnTiming } from './chatHistory'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it('keeps only finite, nonnegative server intervals and ignores extra payloads', () => {
  const raw = { context_ms: 0, memory_ms: -1, stream_ms: Infinity, text: 'private', tools_ms: 42 }
  expect(turnTiming(raw)).toEqual({ context_ms: 0, tools_ms: 42 })
  expect(turnTiming({ first_text_ms: NaN })).toBeUndefined()
  expect(turnTiming({})).toBeUndefined()
})

function renderStep(top = 10) {
  const frames: FrameRequestCallback[] = []
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback))
  const clock = vi.spyOn(performance, 'now').mockReturnValue(100)
  const sample = firstTextSample()!
  const wrapper = mount(defineComponent({
    render: () => h('div', { class: 'messages' }, [withDirectives(h('p'), [[vFirstText, sample]])]),
  }), { attachTo: document.body })
  const step = wrapper.get('p').element
  Object.defineProperty(step, 'innerText', { value: 'rendered' })
  vi.spyOn(step, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, top, 100, 20))
  vi.spyOn(wrapper.element, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 200, 100))
  return { wrapper, sample, frames, clock }
}

it('waits for a frame after rendering and records only elapsed milliseconds', () => {
  const { wrapper, sample, frames, clock } = renderStep()
  frames.shift()!(110)
  expect(sample.ms).toBeUndefined()
  clock.mockReturnValue(137)
  frames.shift()!(137)
  expect(sample).toEqual({ ms: 37 })
  wrapper.unmount()
})

it('drops a backgrounded frame and does not measure an offscreen step', () => {
  const { wrapper, sample, frames } = renderStep()
  frames.shift()!(110)
  document.dispatchEvent(new Event('visibilitychange'))
  frames.shift()!(130)
  expect(sample.ms).toBeUndefined()
  wrapper.unmount()
  const other = renderStep(200)
  other.frames.shift()!(110)
  expect(other.frames).toHaveLength(0)
  expect(other.sample.ms).toBeUndefined()
  other.wrapper.unmount()
})
