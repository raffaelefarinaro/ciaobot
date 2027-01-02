// @vitest-environment jsdom
import { mount } from '@vue/test-utils'
import { expect, test } from 'vitest'
import ListenControls from '../ListenControls.vue'

test('keeps Stop available on native apps without pause support', async () => {
  const wrapper = mount(ListenControls, { props: { paused: false, canPause: false } })
  expect(wrapper.findAll('button')).toHaveLength(1)
  await wrapper.get('[aria-label="Stop reading"]').trigger('click')
  expect(wrapper.emitted('stop')).toHaveLength(1)
})

test('Pause changes to Play without replacing the focused control', async () => {
  const wrapper = mount(ListenControls, { props: { paused: false, canPause: true }, attachTo: document.body })
  try {
    const toggle = wrapper.get<HTMLButtonElement>('.listen-toggle')
    const pauseIcon = toggle.get('svg').element
    toggle.element.focus()
    expect(toggle.text()).toBe('Pause')
    await toggle.trigger('click')
    expect(wrapper.emitted('toggle')).toHaveLength(1)
    await wrapper.setProps({ paused: true })
    expect(toggle.text()).toBe('Play')
    expect(toggle.get('svg').element).not.toBe(pauseIcon)
    expect(document.activeElement).toBe(toggle.element)
    expect(wrapper.get('[role="status"]').text()).toBe('Paused')
  } finally {
    wrapper.unmount()
  }
})
