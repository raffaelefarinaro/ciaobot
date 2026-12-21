// @vitest-environment jsdom
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, expect, it, vi } from 'vitest'
import SettingsVoiceModels from '../settings/SettingsVoiceModels.vue'
import { pendingConfirm } from '../../lib/confirm'

const english = 'phonon-31m-en'
const multi = 'phonon-40m-multilingual'
const library = {
  cli: 'missing',
  selectedModel: english,
  hasGlobalChoice: false,
  selections: {},
  models: [
    { id: english, installed: true, bytes: 62000000, languages: ['en'] },
    { id: multi, installed: false, bytes: 80000000, languages: ['en', 'fr'] },
  ],
}
const ready = { ...library, cli: 'ready' }
const installed = { ...ready, models: library.models.map(m => ({ ...m, installed: true })) }

async function setup(reply: typeof library) {
  vi.stubGlobal('ciaobotSingleVoiceModel', true)
  const postMessage = vi.fn().mockResolvedValue(reply)
  vi.stubGlobal('webkit', { messageHandlers: { ciaobotVoiceModels: { postMessage } } })
  const wrapper = mount(SettingsVoiceModels)
  await flushPromises()
  const click = async (text: string) => {
    const button = wrapper.findAll('button').find(b => (b.attributes('aria-label') ?? b.text()) === text)
    expect(button, text).toBeDefined()
    await button!.trigger('click')
    await flushPromises()
  }
  return { postMessage, wrapper, click }
}

afterEach(() => { vi.unstubAllGlobals(); localStorage.clear() })

it('hides the library outside the native bridge', () => {
  expect(mount(SettingsVoiceModels).find('#voice-models').exists()).toBe(false)
})

it('offers only Mac-sourced downloads on iOS and keeps local choices offline', async () => {
  vi.stubGlobal('ciaobotNative', { platform: 'ios' })
  const offline = { ...library, macSource: true, models: library.models.map(m => ({ ...m, available: false })) }
  const online = { ...offline, models: library.models.map(m => ({ ...m, available: true })) }
  const { wrapper, click, postMessage } = await setup(offline)
  expect(wrapper.find('#voice-speaker-picker').exists()).toBe(false)
  const picker = wrapper.get('#voice-model-picker')
  expect(wrapper.text()).not.toContain('Preview')
  expect(wrapper.find('a').exists()).toBe(false)
  await picker.setValue(multi)
  expect(wrapper.text()).toContain('80 MB')
  expect(wrapper.text()).toContain('CC BY-NC')
  expect(wrapper.text()).not.toMatch(/Hugging Face|Terminal/)
  expect(wrapper.get('[data-voice-op="download"]').attributes('disabled')).toBeDefined()
  expect(wrapper.text()).toContain('download this model there first')
  postMessage.mockResolvedValueOnce(online)
  await click('Recheck')
  postMessage.mockResolvedValueOnce({ ...online, error: 'cancelled' })
  await click('Download and use')
  expect(wrapper.find('[role=alert]').exists()).toBe(false)
  expect(wrapper.get('select').element.value).toBe(multi)
  postMessage.mockResolvedValueOnce({ ...offline, error: 'source' })
  await click('Download and use')
  expect(postMessage).toHaveBeenLastCalledWith({ action: 'download', model: multi })
  expect(wrapper.get('[role=alert]').text()).toContain('Mac')
  postMessage.mockResolvedValueOnce(online)
  await click('Recheck')
  postMessage.mockResolvedValueOnce({ ...installed, selectedModel: multi, macSource: true })
  await click('Download and use')
  expect(wrapper.text()).not.toContain('Preview')
  expect(wrapper.get('[data-voice-op="remove"]').attributes('data-model')).toBe(multi)
  await click('Remove')
  expect(pendingConfirm.value).toBeNull()
  expect(postMessage).toHaveBeenLastCalledWith({ action: 'remove', model: multi })
  await picker.setValue('apple')
  await flushPromises()
  expect(postMessage).toHaveBeenLastCalledWith({ action: 'choose', model: 'apple' })
})

it('matches trusted iOS voice gestures offline without adding a remote preview', async () => {
  const id = 'phonon-4.5m-en-9voices'
  const named = { id, installed: true, languages: ['en'], bytes: 12000000, voices: ['First', 'Second'], selectedVoice: 'First' }
  const reply = { ...library, macSource: true, supportsVoicePicker: true, models: [...library.models, named] }
  const { wrapper, postMessage } = await setup(reply)
  const picker = wrapper.get<HTMLSelectElement>('#voice-speaker-picker')
  const option = picker.element.options[2]
  expect(option.dataset.model).toBe(id)
  expect(option.dataset.voice).toBe('Second')
  expect(picker.element.options[0].dataset.voice).toBeUndefined()
  await picker.setValue(option.value)
  await flushPromises()
  expect(postMessage).toHaveBeenLastCalledWith({ action: 'choose', model: id, voice: 'Second' })
  expect(wrapper.text()).not.toContain('Preview')
})

it('keeps mixed language settings distinct until a model is chosen', async () => {
  const { wrapper } = await setup({ ...installed, selectedModel: 'legacy' })
  expect(wrapper.get('select').element.value).toBe('legacy')
  expect(wrapper.get('option[value="legacy"]').attributes('disabled')).toBeDefined()
})

it('shows a completed native download even if the previous page closed with Apple active', async () => {
  localStorage.setItem('ciao.voice.output', 'apple')
  const { wrapper } = await setup({ ...installed, selectedModel: multi, hasGlobalChoice: true })
  expect(wrapper.get('select').element.value).toBe(multi)
})

it('does not send unsupported choices to older Mac builds', async () => {
  const { wrapper } = await setup({ ...library, selectedModel: '' })
  expect(wrapper.find('select').exists()).toBe(false)
  expect(wrapper.text()).toContain('Update Ciaobot')
})

it('guides setup only for missing models and retries gated access without exposing credentials', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  const { wrapper, postMessage, click } = await setup(library)
  expect(wrapper.text()).toContain('Apache 2.0')
  expect(wrapper.text()).not.toContain('Remove')
  await wrapper.get('select').setValue(multi)
  expect(wrapper.text()).toContain('80 MB')
  expect(wrapper.text()).toContain('CC BY-NC 4.0')
  expect(wrapper.text()).toContain('hf auth login')
  expect(wrapper.find('input').exists()).toBe(false)
  expect(wrapper.get(`a[href="https://huggingface.co/gradium/${multi}"]`).attributes('target')).toBe('_blank')
  await click('Copy install command')
  await click('Copy login command')
  expect(writeText.mock.calls).toEqual([
    ['curl -LsSf https://hf.co/cli/install.sh | HF_CLI_BIN_DIR="$HOME/.hf-cli/bin" bash -s -- --exclude-skill --no-modify-path'],
    ['~/.hf-cli/bin/hf auth login'],
  ])
  expect(postMessage.mock.calls).toEqual([[{ action: 'list' }]])
  postMessage.mockResolvedValueOnce({})
  await click('Open Terminal')
  expect(postMessage).toHaveBeenLastCalledWith({ action: 'terminal' })
  postMessage.mockResolvedValueOnce(ready)
  await click('Recheck')
  postMessage.mockResolvedValueOnce({ ...ready, error: 'access' })
  await click('Download and use')
  expect(postMessage).toHaveBeenLastCalledWith({ action: 'download', model: multi })
  expect(wrapper.get('[role="alert"]').text()).toContain('access')
  postMessage.mockResolvedValueOnce({ ...installed, selectedModel: multi })
  await click('Download and use')
  expect(wrapper.get('select').element.value).toBe(multi)
  expect(wrapper.text()).toContain('On this Mac')
  expect(wrapper.find('[role="alert"]').exists()).toBe(false)
})

it('shows a recoverable failure instead of a blank library after a rejected list', async () => {
  vi.stubGlobal('ciaobotSingleVoiceModel', true)
  const postMessage = vi.fn().mockRejectedValueOnce(new Error('private details')).mockResolvedValueOnce(library)
  vi.stubGlobal('webkit', { messageHandlers: { ciaobotVoiceModels: { postMessage } } })
  const wrapper = mount(SettingsVoiceModels)
  await flushPromises()
  expect(wrapper.get('[role="alert"]').text()).toContain('Recheck')
  await wrapper.get('button').trigger('click')
  await flushPromises()
  expect(wrapper.find('[role="alert"]').exists()).toBe(false)
  expect(wrapper.text()).toContain('On this Mac')
})

it('previews the saved model, confirms removal and handles rejected requests', async () => {
  const { wrapper, postMessage, click } = await setup({ ...installed, selectedModel: multi })
  expect(wrapper.find('#voice-speaker-picker').exists()).toBe(false)
  let finish!: () => void
  postMessage.mockReturnValueOnce(new Promise(resolve => { finish = () => resolve({}) }))
  await click('Preview')
  expect(postMessage).toHaveBeenLastCalledWith({ action: 'preview', model: multi, language: 'en' })
  postMessage.mockResolvedValueOnce({})
  await click('Stop')
  expect(postMessage).toHaveBeenLastCalledWith({ action: 'stop' })
  finish()
  await flushPromises()
  expect(wrapper.text()).not.toContain('Stop')
  await click('Remove')
  pendingConfirm.value!.resolve(false)
  await flushPromises()
  expect(postMessage).toHaveBeenCalledTimes(3)
  await click('Remove')
  postMessage.mockRejectedValueOnce(new Error('private native details'))
  pendingConfirm.value!.resolve(true)
  await flushPromises()
  expect(postMessage).toHaveBeenLastCalledWith({ action: 'remove', model: multi })
  expect(wrapper.get('[role="alert"]').text()).not.toContain('private native details')
})

it('applies a model immediately and rolls back a failed choice', async () => {
  localStorage.setItem('ciao.voice.output', 'apple')
  const { wrapper, postMessage } = await setup(installed)
  expect(wrapper.findAll('select')).toHaveLength(1)
  const picker = wrapper.get('select')
  expect(picker.element.value).toBe('apple')
  postMessage.mockResolvedValueOnce({ ...installed, selectedModel: multi })
  await picker.setValue(multi)
  await flushPromises()
  expect(postMessage).toHaveBeenLastCalledWith({ action: 'choose', model: multi })
  expect(localStorage.getItem('ciao.voice.output')).toBe('phonon')
  postMessage.mockRejectedValueOnce(new Error('refused'))
  await picker.setValue(english)
  await flushPromises()
  expect(picker.element.value).toBe(multi)
  postMessage.mockResolvedValueOnce({ ...installed, selectedModel: 'apple' })
  await picker.setValue('apple')
  await flushPromises()
  expect(postMessage).toHaveBeenLastCalledWith({ action: 'choose', model: 'apple' })
  expect(picker.element.value).toBe('apple')
  expect(wrapper.text()).not.toContain('Use Apple')
  expect(wrapper.text()).not.toContain('Preview')
})

it('switches to an installed voice and previews its model, rolling back a rejected change', async () => {
  const id = 'phonon-4.5m-en-9voices'
  const named = { id, installed: true, languages: ['en'], bytes: 12000000, voices: ['First', 'Second'], selectedVoice: 'Second' }
  const reply = { ...ready, supportsVoicePicker: true, models: [...ready.models, named] }
  const { wrapper, postMessage, click } = await setup(reply)
  const picker = wrapper.get<HTMLSelectElement>('#voice-speaker-picker')
  const options = Array.from(picker.element.options)
  expect(options.map(option => option.text)).toEqual(['Toby · Phonon 31M · English', 'First · Phonon 4.5M · English', 'Second · Phonon 4.5M · English'])
  postMessage.mockResolvedValueOnce({ ...reply, selectedModel: id })
  await picker.setValue(options[2].value)
  await flushPromises()
  expect(postMessage).toHaveBeenLastCalledWith({ action: 'choose', model: id, voice: 'Second' })
  expect(wrapper.get<HTMLSelectElement>('#voice-model-picker').element.value).toBe(id)
  postMessage.mockResolvedValueOnce({})
  await click('Preview')
  expect(postMessage).toHaveBeenLastCalledWith({ action: 'preview', model: id, language: 'en' })
  postMessage.mockRejectedValueOnce(new Error('offline'))
  await picker.setValue(options[1].value)
  await flushPromises()
  expect(picker.element.selectedIndex).toBe(2)
  await picker.setValue(options[0].value)
  await flushPromises()
  expect(postMessage).toHaveBeenLastCalledWith({ action: 'choose', model: english })
})
