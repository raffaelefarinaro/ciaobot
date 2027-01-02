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
  await vi.dynamicImportSettled()
  await flushPromises()
  return wrapper
}
async function speak(type: string, text: string) {
  const { id } = postMessage.mock.calls.find(([op]) => op.op === 'listen')![0]
  window.dispatchEvent(new CustomEvent('ciao-voice', { detail: { id, type, text } }))
  await nextTick()
}
afterEach(() => { vi.unstubAllGlobals(); postMessage.mockClear() })

it.each([false, true])('paints only the accepted final at the rebased marker (reduced motion: %s)', async reduced => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  vi.stubGlobal('matchMedia', () => ({ matches: reduced }))
  const w = await field()
  const input = w.get('textarea')
  input.element.focus()
  input.element.setSelectionRange(7, 12)
  await w.get('[aria-label="Dictate"]').trigger('click')
  await input.setValue('By Before after')
  await w.get('[aria-label="Stop dictation"]').trigger('click')
  await speak('recording', '')
  expect(w.get('[role="status"]').text()).toBe('Transcribing audio')
  expect(w.get('[role="status"]').classes()).toContain('sr-only')
  expect(w.find('.dictation-wave.processing').exists()).toBe(true)
  expect(w.find('.recording-pill').exists()).toBe(false)
  const animate = vi.fn(() => ({}))
  const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'animate')
  Object.defineProperty(HTMLElement.prototype, 'animate', { configurable: true, value: animate })
  try {
    await speak('final', 'dinner')
    await flushPromises()
    expect(input.element.value).toBe('By Before dinner')
    expect(w.find('.live-ink, .dictation-wave').exists()).toBe(false)
    if (reduced) {
      expect(animate).not.toHaveBeenCalled()
    } else {
      expect(w.get('.dictation-highlight > span').text()).toBe('dinner')
      expect(animate).toHaveBeenCalledWith(expect.any(Array), expect.objectContaining({ duration: 175 }))
      await input.setValue('Edited')
      expect(w.find('.dictation-highlight').exists()).toBe(false)
    }
  } finally {
    if (original) Object.defineProperty(HTMLElement.prototype, 'animate', original)
    else Reflect.deleteProperty(HTMLElement.prototype, 'animate')
    w.unmount()
  }
})

it.each(['input', 'textarea'])('can stop a paused Mac %s without resuming', async tag => {
  vi.stubGlobal('ciaoBackgroundVoice', true)
  const w = await field(tag)
  await w.get('[aria-label="Dictate"]').trigger('click')
  await speak('paused', '')
  expect(w.find('.field-mic [aria-label="Resume"]').exists()).toBe(true)
  expect(w.find('.recording, .waves, .speech-caret').exists()).toBe(false)
  await w.get('[aria-label="Stop dictation"]').trigger('click')
  expect(postMessage.mock.calls.map(([m]) => m.op)).toEqual(['listen', 'finish'])
  await speak('final', 'lunch')
  expect(w.vm.text).toBe('Before after lunch')
  w.unmount()
})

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
  expect(el.value).toBe('Before after')
  expect(w.vm.text).toBe('Before after')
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
  const done = w.getComponent(DictationField).vm.finish()
  await speak('final', 'long insertion')
  expect(await done).toBe(false)
  expect(el.value).toBe('Before after')
  expect(w.vm.text).toBe('Before after')
  w.unmount()
})

it('offers only Cancel while preparing a Mac field and blocks submission on blur', async () => {
  vi.stubGlobal('__CIAOBOT_DESKTOP__', true)
  const w = await field('input')
  await w.get('[aria-label="Dictate"]').trigger('click')
  await speak('preparing', '')
  expect(w.get('.dictation-preparing').text()).toBe('Preparing dictation…')
  expect(w.find('.waves, [aria-label="Stop dictation"]').exists()).toBe(false)
  expect(w.find('[title="Cancel dictation"]').exists()).toBe(true)
  await w.get('input').trigger('focusout')
  expect(await w.getComponent(DictationField).vm.finish()).toBe(false)
  expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ op: 'cancel' }))
  w.unmount()
})

it.each(['before', 'after'])('requires a fresh submission when composition begins %s finish', async when => {
  vi.stubGlobal('__CIAOBOT_DESKTOP__', true)
  const w = await field()
  const input = w.get('textarea')
  input.element.focus()
  input.element.setSelectionRange(7, 7)
  await w.get('[aria-label="Dictate"]').trigger('click')
  const mic = w.getComponent(DictationField).vm
  if (when === 'before') await input.trigger('compositionstart')
  const done = mic.finish()
  if (when === 'after') await input.trigger('compositionstart')
  input.element.value = 'Before after明日'
  await input.trigger('input')
  await speak('final', 'during')
  expect(w.vm.text).toBe('Before after')
  await input.trigger('compositionend')
  await flushPromises()
  expect(w.vm.text).toBe('Before during after明日')
  expect(await done).toBe(false)
  expect(await mic.finish()).toBe(true)
  w.unmount()
})

it('can cancel a stalled Mac finish, ignore a late result and start a fresh recording', async () => {
  vi.stubGlobal('__CIAOBOT_DESKTOP__', true)
  const w = await field()
  await w.get('[aria-label="Dictate"]').trigger('click')
  await w.get('[aria-label="Stop dictation"]').trigger('click')
  const done = w.getComponent(DictationField).vm.finish()
  await w.get('[title="Cancel dictation"]').trigger('click')
  expect(await done).toBe(false)
  expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ op: 'cancel' }))
  await speak('final', 'Too late')
  expect(w.vm.text).toBe('Before after')
  await w.get('[aria-label="Dictate"]').trigger('click')
  expect(postMessage.mock.calls.filter(([m]) => m.op === 'listen')).toHaveLength(2)
  w.unmount()
})

it('does not approve a field when the native final contains no speech', async () => {
  const w = await field()
  await w.get('[aria-label="Dictate"]').trigger('click')
  const done = w.getComponent(DictationField).vm.finish()
  await speak('final', '')
  expect(await done).toBe(false)
  w.unmount()
})

it.each(['mac', 'ios'])('waits for slow %s inference without cancelling or losing the edited suffix', async platform => {
  if (platform === 'mac') vi.stubGlobal('__CIAOBOT_DESKTOP__', true)
  else vi.stubGlobal('ciaobotNative', { platform: 'ios' })
  const w = await field()
  const el = w.get('textarea').element
  el.focus()
  el.setSelectionRange(7, 7)
  await vi.waitFor(() => expect(w.find('[aria-label="Dictate"]').exists()).toBe(true))
  await w.get('[aria-label="Dictate"]').trigger('click')
  await speak('recording', 'fluid')
  await w.get('textarea').setValue('Before afterwards')
  vi.useFakeTimers()
  try {
    const done = w.getComponent(DictationField).vm.finish()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ op: 'finish' }))
    await speak('final', 'during')
    expect(await done).toBe(true)
    expect(el.value).toBe('Before during afterwards')
    expect(el.selectionStart).toBe(el.value.length)
  } finally {
    vi.useRealTimers()
    w.unmount()
  }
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
    await w.get('[title="Cancel dictation"]').trigger('click')
    expect(await done).toBe(false)
    expect(w.vm.text).toBe('Before after')
    expect(w.find('[aria-label="Dictate"]').exists()).toBe(true)
  } finally {
    vi.useRealTimers()
    w.unmount()
  }
})
