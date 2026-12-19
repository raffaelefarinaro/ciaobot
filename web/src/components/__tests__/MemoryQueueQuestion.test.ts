// @vitest-environment jsdom

import { flushPromises, mount } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'
import MemoryQueueQuestion from '../MemoryQueueQuestion.vue'
import { installI18n, languagePreference } from '../../i18n'

const question = 'Should we keep the prep notes as a historical reference?'
const choices = [
  { id: 'keep', label: 'Keep as a historical reference' },
  { id: 'check', label: 'Check the replacement first' },
]

describe('MemoryQueueQuestion', () => {
  it('switches languages in place without translating the question, choices or draft', async () => {
    const previous = languagePreference.value
    const wrapper = mount(MemoryQueueQuestion, {
      props: { question: 'Notes', choices: [{ id: 'a', label: 'Edit' }], submit: vi.fn() },
      global: { plugins: [installI18n] },
    })
    try {
      await wrapper.get('textarea').setValue('Save')
      languagePreference.value = 'it'
      await vi.dynamicImportSettled()
      await flushPromises()
      expect(wrapper.get('legend').text()).toBe('Scegli una risposta')
      expect(wrapper.get('h4').text()).toBe('Notes')
      expect(wrapper.get('fieldset label').text()).toBe('Edit')
      expect(wrapper.get('textarea').element.value).toBe('Save')
    } finally {
      languagePreference.value = previous
      wrapper.unmount()
    }
  })

  it('sends a choice and optional context without offering approval', async () => {
    const submit = vi.fn().mockResolvedValue(undefined)
    const wrapper = mount(MemoryQueueQuestion, { props: { question, choices, submit } })
    expect(wrapper.get('h4').text()).toBe(question)
    expect(wrapper.text()).not.toContain('Approve')
    expect(wrapper.get('button[type="submit"]').attributes('disabled')).toBeDefined()

    await wrapper.get('input[value="keep"]').setValue(true)
    await wrapper.get('textarea').setValue('  The replacement covers the current process.  ')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(submit).toHaveBeenCalledExactlyOnceWith({
      choiceId: 'keep', comment: 'The replacement covers the current process.',
    })
    expect(wrapper.get('[role="status"]').text()).toContain('Answer sent')
  })

  it('keeps an open-text answer editable when sending fails', async () => {
    const submit = vi.fn().mockRejectedValueOnce(new Error('Connection lost')).mockResolvedValue(undefined)
    const wrapper = mount(MemoryQueueQuestion, { props: { question, submit } })
    await wrapper.get('textarea').setValue('Please compare both versions first.')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(wrapper.get('[role="alert"]').text()).toContain('Connection lost')
    expect(wrapper.get('textarea').element.value).toBe('Please compare both versions first.')

    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(submit).toHaveBeenLastCalledWith({ choiceId: '', comment: 'Please compare both versions first.' })
  })

  it('allows a written answer without a suggested choice and opens evidence independently', async () => {
    const submit = vi.fn().mockResolvedValue(undefined)
    const openSource = vi.fn()
    const wrapper = mount(MemoryQueueQuestion, {
      props: { question, choices, sources: [{ path: 'Projects/prep.md', label: 'Prep notes' }], submit },
      attrs: { onOpenSource: openSource },
    })
    await wrapper.get('button[title="Projects/prep.md"]').trigger('click')
    expect(openSource).toHaveBeenCalledWith('Projects/prep.md')
    expect(submit).not.toHaveBeenCalled()
    await wrapper.get('textarea').setValue('Neither option quite fits.')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(submit).toHaveBeenCalledExactlyOnceWith({ choiceId: '', comment: 'Neither option quite fits.' })
  })

  it('shows the recorded answer when reopened without offering to send it again', () => {
    const submit = vi.fn()
    const wrapper = mount(MemoryQueueQuestion, {
      props: { question, choices, answer: { choiceId: 'check', comment: 'Ask the maintainer.' }, submit },
    })
    expect(wrapper.text()).toContain('Check the replacement first')
    expect(wrapper.text()).toContain('Ask the maintainer.')
    expect(wrapper.find('form').exists()).toBe(false)
    expect(submit).not.toHaveBeenCalled()
  })

  it('does not offer to answer a question whose original finding changed', () => {
    const submit = vi.fn()
    const wrapper = mount(MemoryQueueQuestion, { props: { question, choices, sourceChanged: true, submit } })
    expect(wrapper.get('[role="status"]').text()).toContain('no longer accepts an answer')
    expect(wrapper.find('form').exists()).toBe(false)
    expect(submit).not.toHaveBeenCalled()
  })
})
