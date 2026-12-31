// @vitest-environment jsdom
import { mount } from '@vue/test-utils'
import { expect, it } from 'vitest'
import ChatVoiceButtons from '../ChatVoiceButtons.vue'

it('keeps dictation and voice mode separate and respects availability', async () => {
  const wrapper = mount(ChatVoiceButtons, { props: { available: false } })
  const dictate = wrapper.get('[aria-label="Dictate"]')
  const start = wrapper.get('[aria-label="Start voice mode"]')
  await dictate.trigger('click')
  await start.trigger('click')
  expect(wrapper.emitted('dictate')).toBeUndefined()
  expect(wrapper.emitted('start')).toBeUndefined()
  await wrapper.setProps({ available: true })
  await dictate.trigger('click')
  expect(wrapper.emitted('start')).toBeUndefined()
  await start.trigger('click')
  expect(wrapper.emitted('dictate')).toEqual([[]])
  expect(wrapper.emitted('start')).toEqual([[]])
  await wrapper.setProps({ canStartVoice: false })
  expect(wrapper.find('[aria-label="Start voice mode"]').exists()).toBe(false)
  expect(wrapper.find('[aria-label="Dictate"]').exists()).toBe(true)
})
