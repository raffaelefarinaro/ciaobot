// @vitest-environment jsdom
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, expect, it, vi } from 'vitest'
import SettingsVoiceModels from '../settings/SettingsVoiceModels.vue'
import { pendingConfirm } from '../../lib/confirm'

const english = 'phonon-31m-en'
const multi = 'phonon-40m-multilingual'
const library = {
  cli: 'missing',
  selections: {},
  models: [
    { id: english, installed: true, bytes: 62000000, languages: ['en'] },
    { id: multi, installed: false, bytes: 80000000, languages: ['en', 'fr'] },
  ],
}
const ready = { ...library, cli: 'ready' }
const installed = { ...ready, models: library.models.map(m => ({ ...m, installed: true })) }

async function setup(reply: typeof library) {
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

afterEach(() => { vi.unstubAllGlobals() })

it('hides the library outside the Mac bridge', () => {
  expect(mount(SettingsVoiceModels).find('#voice-models').exists()).toBe(false)
})

it('filters native models, guides CLI setup and retries gated access without exposing credentials', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  const { wrapper, postMessage, click } = await setup(library)
  expect(wrapper.text()).toContain('Apache 2.0')
  expect(wrapper.text()).not.toContain('Remove')
  await wrapper.get('[aria-label="Filter by language"]').setValue('fr')
  expect(wrapper.find(`option[value="${english}"]`).exists()).toBe(false)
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
  await click('Download')
  expect(postMessage).toHaveBeenLastCalledWith({ action: 'download', model: multi })
  expect(wrapper.get('[role="alert"]').text()).toContain('access')
  postMessage.mockResolvedValueOnce(installed)
  await click('Download')
  expect(wrapper.text()).toContain('On this Mac')
  expect(wrapper.find('[role="alert"]').exists()).toBe(false)
})

it('shows a recoverable failure instead of a blank library after a rejected list', async () => {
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

it('previews and applies only on explicit clicks, confirms removal, and handles rejected requests', async () => {
  const { wrapper, postMessage, click } = await setup(installed)
  await wrapper.get('[aria-label="Filter by language"]').setValue('fr')
  let finish!: () => void
  postMessage.mockReturnValueOnce(new Promise(resolve => { finish = () => resolve({}) }))
  await click('Preview')
  expect(postMessage).toHaveBeenLastCalledWith({ action: 'preview', model: multi, language: 'fr' })
  postMessage.mockResolvedValueOnce({})
  await click('Stop')
  expect(postMessage).toHaveBeenLastCalledWith({ action: 'stop' })
  finish()
  await flushPromises()
  expect(wrapper.text()).not.toContain('Stop')
  postMessage.mockResolvedValueOnce({ ...installed, selections: { fr: multi } })
  await click('Use for French')
  expect(postMessage).toHaveBeenLastCalledWith({ action: 'select', model: multi, language: 'fr' })
  await click('Remove')
  pendingConfirm.value!.resolve(false)
  await flushPromises()
  expect(postMessage).toHaveBeenCalledTimes(4)
  await click('Remove')
  postMessage.mockRejectedValueOnce(new Error('private native details'))
  pendingConfirm.value!.resolve(true)
  await flushPromises()
  expect(postMessage).toHaveBeenLastCalledWith({ action: 'remove', model: multi })
  expect(wrapper.get('[role="alert"]').text()).not.toContain('private native details')
})

it('keeps browsing separate from assigning a multilingual model, Apple or the default', async () => {
  const { wrapper, postMessage, click } = await setup(installed)
  await wrapper.get('.pickers label:last-child select').setValue(multi)
  await wrapper.get('#voice-target').setValue('fr')
  expect(postMessage).toHaveBeenCalledTimes(1)
  postMessage.mockResolvedValueOnce({ ...installed, selections: { fr: multi } })
  await click('Use for French')
  postMessage.mockResolvedValueOnce({ ...installed, selections: { fr: 'apple' } })
  await click('Use Apple')
  expect(postMessage).toHaveBeenLastCalledWith({ action: 'select', model: 'apple', language: 'fr' })
  await click('Restore default')
  expect(postMessage).toHaveBeenLastCalledWith({ action: 'select', model: 'default', language: 'fr' })
  expect(wrapper.text()).toContain('Apple (default)')
})
