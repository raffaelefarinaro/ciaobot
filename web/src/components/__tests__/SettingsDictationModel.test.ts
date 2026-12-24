// @vitest-environment jsdom
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { languagePreference } from '../../i18n'
import SettingsDictationModel from '../settings/SettingsDictationModel.vue'
import type { DictationHandler, DictationStatus } from '../../lib/voiceModels'

enableAutoUnmount(afterEach)
beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }) })
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

function status(state: DictationStatus['state'], progress = 0) { return { state, progress } }
function setup() {
  const postMessage = vi.fn<DictationHandler['postMessage']>()
  const render = () => mount(SettingsDictationModel, { props: { handler: { postMessage } } })
  return { render, postMessage }
}

it('changes the active engine without removing the model and respects a declined switch', async () => {
  const { render, postMessage } = setup()
  const apple = { ...status('installed'), engine: 'apple' as const }
  const fluid = { ...apple, engine: 'fluid' as const }
  postMessage.mockResolvedValueOnce(fluid).mockResolvedValueOnce(fluid).mockResolvedValueOnce(apple).mockResolvedValueOnce(fluid)
  const wrapper = render()
  await flushPromises()
  const button = (op: string) => wrapper.get(`[data-dictation-op="${op}"]`)
  expect(button('fluid').attributes('aria-pressed')).toBe('true')
  await button('apple').trigger('click')
  await flushPromises()
  expect(button('fluid').attributes('aria-pressed')).toBe('true')
  await button('apple').trigger('click')
  await flushPromises()
  expect(button('apple').attributes('aria-pressed')).toBe('true')
  expect(button('remove').attributes('aria-label')).toBe('Remove Fluid Speech Pro')
  await button('fluid').trigger('click')
  await flushPromises()
  expect(button('fluid').attributes('aria-pressed')).toBe('true')
  expect(postMessage.mock.calls.map(([{ op }]) => op)).toEqual(['status', 'apple', 'apple', 'fluid'])
})

it('keeps Apple active until an explicit download succeeds', async () => {
  const { render, postMessage } = setup()
  postMessage.mockResolvedValueOnce({ ...status('absent'), engine: 'apple' })
    .mockResolvedValueOnce({ ...status('installed'), engine: 'fluid' })
  const wrapper = render()
  await flushPromises()
  const card = wrapper.get('.dictation-choices [data-dictation-op="download"]')
  expect(card.text()).toContain('Fluid Speech Pro')
  expect(card.find('svg').exists()).toBe(true)
  expect(wrapper.find('.model-actions [data-dictation-op="download"]').exists()).toBe(false)
  await card.trigger('click')
  await flushPromises()
  expect(wrapper.get('[data-dictation-op="fluid"]').attributes('aria-pressed')).toBe('true')
  expect(postMessage.mock.calls.map(([{ op }]) => op)).toEqual(['status', 'download'])
})

it('fills the same Fluid card and lets the user retry a failed transfer', async () => {
  const { render, postMessage } = setup()
  const apple = { engine: 'apple' as const, macSource: true, available: true }
  postMessage.mockResolvedValueOnce({ ...apple, ...status('absent') })
    .mockResolvedValueOnce({ ...apple, ...status('downloading', 0.4) })
    .mockResolvedValueOnce({ ...apple, ...status('error') })
    .mockResolvedValueOnce({ ...apple, ...status('absent') })
  const wrapper = render()
  await flushPromises()
  const card = wrapper.get('.dictation-choices [data-dictation-op="download"]')
  await card.trigger('click')
  await flushPromises()
  expect(card.get<HTMLElement>('.upload-water').element.style.getPropertyValue('--fill')).toBe('40%')
  expect(card.text()).toContain('40%')
  expect(card.attributes('disabled')).toBeDefined()
  expect(wrapper.get('[data-dictation-op="apple"]').attributes('aria-pressed')).toBe('true')
  expect(wrapper.get('progress').classes()).toContain('sr-only')
  expect(wrapper.get('[data-dictation-op="cancel"]').text()).toBe('Cancel')
  await vi.advanceTimersByTimeAsync(1000)
  expect(card.text()).toContain('Retry')
  await card.trigger('click')
  await flushPromises()
  expect(card.find('.upload-water').exists()).toBe(false)
  expect(postMessage.mock.calls.map(([{ op }]) => op)).toEqual(['status', 'download', 'status', 'download'])
})

it.each(['iPhone', 'iPad'])('identifies local Fluid transcription on %s only while selected', async device => {
  vi.stubGlobal('navigator', { userAgent: device })
  const { render, postMessage } = setup()
  postMessage.mockResolvedValueOnce({ ...status('installed'), macSource: true, engine: 'fluid' })
    .mockResolvedValueOnce({ ...status('installed'), macSource: true, engine: 'apple' })
  const wrapper = render()
  await flushPromises()
  expect(wrapper.text()).toContain(`transcribes offline on your ${device}`)
  expect(wrapper.text()).not.toContain('Download models')
  await wrapper.get('[data-dictation-op="apple"]').trigger('click')
  await flushPromises()
  expect(wrapper.text()).not.toContain('transcribes offline')
})

it('keeps removal but never calls the legacy iOS vendor download, including retry', async () => {
  vi.stubGlobal('ciaobotNative', { platform: 'ios' })
  const { render, postMessage } = setup()
  postMessage.mockResolvedValueOnce(status('installed')).mockResolvedValueOnce(status('absent'))
    .mockResolvedValueOnce({ ...status('error'), canRemove: true })
  const wrapper = render()
  await flushPromises()
  expect(wrapper.text()).toContain('transcribes offline')
  await wrapper.get('[data-dictation-op="remove"]').trigger('click')
  await flushPromises()
  expect(wrapper.text()).toContain('Update the Ciaobot iOS app')
  expect(wrapper.find('[data-dictation-op="download"]').exists()).toBe(false)
  window.dispatchEvent(new Event('focus'))
  await flushPromises()
  expect(wrapper.find('[data-dictation-op="download"]').exists()).toBe(false)
  expect(wrapper.find('[data-dictation-op="remove"]').exists()).toBe(true)
  expect(postMessage.mock.calls.map(([{ op }]) => op)).toEqual(['status', 'remove', 'status'])
})

it('shows progress without offering to cancel another server’s download', async () => {
  const { render, postMessage } = setup()
  postMessage.mockResolvedValueOnce({ ...status('downloading', 0.4), macSource: true, canCancel: false })
  const wrapper = render()
  await flushPromises()
  expect(wrapper.get('progress').attributes('value')).toBe('0.4')
  expect(wrapper.find('[data-dictation-op="cancel"]').exists()).toBe(false)
})

it('requires explicit Mac availability before an iOS dictation download', async () => {
  vi.stubGlobal('ciaobotNative', { platform: 'ios' })
  const { render, postMessage } = setup()
  const missing = { ...status('absent'), macSource: true }
  postMessage.mockResolvedValueOnce(missing).mockResolvedValueOnce({ ...missing, available: true })
    .mockResolvedValueOnce({ ...missing, available: false, state: 'error' })
  const wrapper = render()
  await flushPromises()
  const download = () => wrapper.get('[data-dictation-op="download"]')
  expect(download().attributes('disabled')).toBeDefined()
  await wrapper.get('button').trigger('click')
  await flushPromises()
  expect(download().attributes('disabled')).toBeUndefined()
  await download().trigger('click')
  await flushPromises()
  expect(postMessage).toHaveBeenLastCalledWith({ op: 'download' })
  expect(download().attributes('disabled')).toBeDefined()
  expect(wrapper.text()).toContain('The connected Mac doesn’t have this model yet')
})

it('uses native confirmation results and polls checking, progress and removal until settled', async () => {
  const { render, postMessage } = setup()
  postMessage.mockResolvedValueOnce(status('checking')).mockResolvedValueOnce(status('absent'))
    .mockResolvedValueOnce(status('absent')).mockResolvedValueOnce(status('downloading'))
    .mockResolvedValueOnce(status('downloading', 0.45)).mockResolvedValueOnce(status('installed'))
    .mockResolvedValueOnce(status('removing')).mockResolvedValueOnce(status('absent'))
  const wrapper = render()
  await flushPromises()
  expect(wrapper.text()).toContain('Checking…')
  await vi.advanceTimersByTimeAsync(1000)
  const download = wrapper.get('[data-dictation-op="download"]')
  await download.trigger('click')
  expect(wrapper.text()).toContain('Not installed')
  await download.trigger('click')
  await vi.advanceTimersByTimeAsync(1000)
  expect(wrapper.get('progress').attributes('value')).toBe('0.45')
  expect(wrapper.text()).toContain('45%')
  await vi.advanceTimersByTimeAsync(1000)
  await wrapper.get('[data-dictation-op="remove"]').trigger('click')
  expect(wrapper.text()).toContain('Removing…')
  await vi.advanceTimersByTimeAsync(5000)
  expect(wrapper.text()).toContain('Not installed')
  expect(postMessage.mock.calls.map(([{ op }]) => op)).toEqual([
    'status', 'status', 'download', 'download', 'status', 'status', 'remove', 'status',
  ])
})

it('lets users remove a damaged installation without downloading it again', async () => {
  const { render, postMessage } = setup()
  postMessage.mockResolvedValueOnce({ ...status('error'), canRemove: true }).mockResolvedValueOnce(status('absent'))
  const wrapper = render()
  await flushPromises()
  expect(wrapper.text()).toContain('Retry')
  await wrapper.get('[data-dictation-op="remove"]').trigger('click')
  await flushPromises()
  expect(postMessage).toHaveBeenLastCalledWith({ op: 'remove' })
  expect(wrapper.find('[data-dictation-op="remove"]').exists()).toBe(false)
})

it('recovers from a refused read, retries on a click and ignores late progress after cancel', async () => {
  const { render, postMessage } = setup()
  let resolve!: (reply: DictationStatus) => void
  postMessage.mockRejectedValueOnce(new Error('private')).mockRejectedValueOnce(new Error('private'))
    .mockRejectedValueOnce(new Error('private')).mockResolvedValueOnce(status('error'))
    .mockResolvedValueOnce(status('downloading')).mockReturnValueOnce(new Promise(done => { resolve = done }))
    .mockResolvedValueOnce(status('absent')).mockResolvedValueOnce(status('downloading'))
  const wrapper = render()
  await flushPromises()
  await vi.advanceTimersByTimeAsync(3000)
  expect(postMessage).toHaveBeenCalledTimes(3)
  expect(wrapper.get('[role=alert]').text()).not.toContain('private')
  await wrapper.get('button').trigger('click')
  const retry = wrapper.get('[data-dictation-op="download"]')
  expect(retry.text()).toBe('Retry')
  await retry.trigger('click')
  await vi.advanceTimersByTimeAsync(1000)
  await wrapper.get('[data-dictation-op="cancel"]').trigger('click')
  expect(postMessage).toHaveBeenLastCalledWith({ op: 'cancel' })
  resolve(status('downloading', 0.6))
  await flushPromises()
  expect(wrapper.text()).toContain('Not installed')
  window.dispatchEvent(new Event('focus'))
  await flushPromises()
  expect(wrapper.find('progress').exists()).toBe(true)
  wrapper.unmount()
  await vi.advanceTimersByTimeAsync(2000)
  expect(postMessage).toHaveBeenCalledTimes(8)
})

it('rechecks a cold iOS page and never replays a refused download', async () => {
  const { render, postMessage } = setup()
  postMessage.mockRejectedValueOnce(new Error('not ready')).mockResolvedValueOnce(status('absent'))
    .mockRejectedValueOnce(new Error('refused'))
  const wrapper = render()
  await flushPromises()
  await vi.advanceTimersByTimeAsync(750)
  await wrapper.get('[data-dictation-op="download"]').trigger('click')
  await vi.advanceTimersByTimeAsync(3000)
  expect(wrapper.get('button').text()).toBe('Check again')
  expect(postMessage.mock.calls.map(([{ op }]) => op)).toEqual(['status', 'status', 'download'])
})

it.each([
  ['tr', 'fluid', true], ['tr', 'apple', false], ['it', 'fluid', false],
] as const)('says when Fluid Speech Pro lacks the interface language (%s, %s)', async (language, engine, shown) => {
  languagePreference.value = language
  const { render, postMessage } = setup()
  postMessage.mockResolvedValue({ ...status('installed'), engine })
  const wrapper = render()
  await flushPromises()
  expect(wrapper.find('.language-note').exists()).toBe(shown)
  languagePreference.value = 'auto'
})
