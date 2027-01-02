// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest'
import { enableAutoUnmount, mount } from '@vue/test-utils'
import { defineComponent, nextTick } from 'vue'
import { vDraftMentions, type DraftMentions } from './draftMentions'

enableAutoUnmount(afterEach)
const text = 'see @chat/chat-0123abcd now'
const value: DraftMentions = { text, items: [{ start: 4, end: 23, label: '<b>Navigation</b>' }] }
const Field = defineComponent({
  directives: { draftMentions: vDraftMentions },
  props: { value: { type: Object, required: true } },
  template: '<div class="composer-surface"><textarea v-draft-mentions="value" :value="value.text" /></div>',
})

it('covers the token with inert text, leaves the field alone, and clears with the draft', async () => {
  const wrapper = mount(Field, { props: { value }, attachTo: document.body })
  const field = wrapper.get('textarea').element
  const layer = wrapper.get('.draft-mentions')
  expect(layer.attributes('aria-hidden')).toBe('true')
  expect(layer.get('.draft-mention b').text()).toBe('<b>Navigation</b>')
  expect(field.value).toBe(text)
  await wrapper.setProps({ value: { text: '', items: [] } })
  expect(wrapper.find('.draft-mentions').exists()).toBe(false)
})

it('shows the raw token while the caret or selection is inside it', async () => {
  const wrapper = mount(Field, { props: { value }, attachTo: document.body })
  const field = wrapper.get('textarea').element
  const raw = (from: number, to = from) => {
    field.setSelectionRange(from, to)
    document.dispatchEvent(new Event('selectionchange'))
    return wrapper.get('.draft-mention').classes().includes('is-raw')
  }
  expect(raw(10)).toBe(false)
  field.focus()
  expect(raw(10)).toBe(true)
  expect(raw(4)).toBe(false)
  expect(raw(23)).toBe(false)
  expect(raw(0, 27)).toBe(true)
  field.blur()
  expect(wrapper.get('.draft-mention').classes()).not.toContain('is-raw')
})

it('hides stale names while the field is ahead of the draft, as in composition', async () => {
  const wrapper = mount(Field, { props: { value }, attachTo: document.body })
  const field = wrapper.get('textarea').element
  field.value = `x${text}`
  field.dispatchEvent(new Event('input'))
  expect(wrapper.get<HTMLElement>('.draft-mentions').element.hidden).toBe(true)
  await wrapper.setProps({ value: { text: field.value, items: [{ start: 5, end: 24, label: 'Navigation' }] } })
  await nextTick()
  expect(wrapper.get<HTMLElement>('.draft-mentions').element.hidden).toBe(false)
})
