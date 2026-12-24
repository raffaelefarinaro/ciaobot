// @vitest-environment jsdom

import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import DecisionReason from '../DecisionReason.vue'

function mountReason(props: { modelValue?: string, disabled?: boolean, label?: string } = {}) {
  return mount(DecisionReason, { props: { modelValue: '', idPrefix: 'why', ...props } })
}

describe('DecisionReason', () => {
  it('renders the label and no quick-reason buttons', () => {
    const wrapper = mountReason()
    expect(wrapper.get('label').text()).toBe('Why? (optional)')
    expect(wrapper.findAll('button')).toHaveLength(0)
  })

  it('typing in the textarea emits and the field is capped at 1000', async () => {
    const wrapper = mountReason()
    const field = wrapper.get('textarea')
    expect(field.attributes('maxlength')).toBe('1000')
    expect(wrapper.get('label').attributes('for')).toBe(field.attributes('id'))
    await field.setValue('my words')
    expect(wrapper.emitted('update:modelValue')![0]).toEqual(['my words'])
  })

  it('disabled disables the textarea', () => {
    const wrapper = mountReason({ disabled: true })
    expect(wrapper.get('textarea').attributes('disabled')).toBeDefined()
  })
})
