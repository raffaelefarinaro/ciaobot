// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { nextTick } from 'vue'
import DictationField from '../DictationField.vue'

const postMessage = vi.fn()
async function field(tag = 'textarea', native = true) {
  if (native) vi.stubGlobal('webkit', { messageHandlers: { ciaoVoice: { postMessage } } })
  const wrapper = mount({
    components: { DictationField },
    data: () => ({ text: 'Before after' }),
    template: `<DictationField><${tag} v-model="text" /></DictationField>`,
  }, { attachTo: document.body, global: { plugins: [createPinia()] } })
  await flushPromises()
  return wrapper
}
async function speak(type: string, text: string) {
  const { id } = postMessage.mock.calls.find(([op]) => op.op === 'listen')![0]
  window.dispatchEvent(new CustomEvent('ciao-voice', { detail: { id, type, text } }))
  await nextTick()
}
afterEach(() => { vi.unstubAllGlobals(); postMessage.mockClear() })

it('leaves the original field alone in a browser', async () => {
  const w = await field('textarea', false)
  expect(w.find('button').exists()).toBe(false)
  expect(w.find('.dictation-field').exists()).toBe(false)
  w.unmount()
})

it.each(['input','textarea'])('dictates into the selected %s, waits for final and keeps edits', async tag => {
  const w = await field(tag)
  const el = w.get(tag).element as HTMLTextAreaElement
  el.focus()
  el.setSelectionRange(7, 12)
  await vi.waitFor(() => expect(w.find('[aria-label="Dictate"]').exists()).toBe(true))
  await w.get('[aria-label="Dictate"]').trigger('click')
  await speak('partial', 'lunch')
  expect(w.vm.text).toBe('Before lunch')
  await w.get(tag).setValue('By ' + el.value)
  const done = w.getComponent(DictationField).vm.finish()
  await speak('final', 'dinner')
  expect(await done).toBe(true)
  expect(w.vm.text).toBe('By Before dinner')
  expect(postMessage.mock.calls.filter(([op]) => op.op === 'finish')).toHaveLength(1)
  w.unmount()
})

it('rejects a click after a failed pointerdown finish until the user edits the draft', async () => {
  const w = await field()
  await w.get('[aria-label="Dictate"]').trigger('click')
  await speak('partial', 'unfinished')
  document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }))
  await speak('error', 'Interrupted')
  const mic = w.getComponent(DictationField).vm
  expect(await mic.finish()).toBe(false)
  await w.get('textarea').setValue('Reviewed instructions')
  expect(await mic.finish()).toBe(true)
  w.unmount()
})

it('leaves focus in the next field while the last recognition arrives', async () => {
  const w = await field()
  const next = document.body.appendChild(document.createElement('input'))
  const el = w.get('textarea').element
  el.focus()
  await w.get('[aria-label="Dictate"]').trigger('click')
  await speak('partial', 'lunch')
  next.focus()
  await speak('final', 'dinner')
  expect(document.activeElement).toBe(next)
  next.remove()
  w.unmount()
})

it('protects the untouched suffix at the character limit', async () => {
  const w = await field()
  const el = w.get('textarea').element
  el.maxLength = 14
  el.focus()
  el.setSelectionRange(7, 7)
  await w.get('[aria-label="Dictate"]').trigger('click')
  await speak('partial', 'long insertion')
  expect(el.value).toBe('Before after')
  expect(w.vm.text).toBe('Before after')
  w.unmount()
})

it('finishes an unfocused recording on outside interaction and rejects a missing final', async () => {
  const w = await field()
  await w.get('[aria-label="Dictate"]').trigger('click')
  await speak('partial', 'a draft')
  vi.useFakeTimers()
  try {
    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }))
    expect(postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ op: 'finish' }))
    const done = w.getComponent(DictationField).vm.finish()
    await vi.advanceTimersByTimeAsync(9000)
    expect(await done).toBe(false)
    expect(w.vm.text).toContain('a draft')
    expect(w.find('[aria-label="Dictate"]').exists()).toBe(true)
  } finally {
    vi.useRealTimers()
    w.unmount()
  }
})
