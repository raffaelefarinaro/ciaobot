// @vitest-environment jsdom
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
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

it('keeps removal but never calls the legacy iOS vendor download, including retry', async () => {
  vi.stubGlobal('ciaobotNative', { platform: 'ios' })
  const { render, postMessage } = setup()
  postMessage.mockResolvedValueOnce(status('installed')).mockResolvedValueOnce(status('absent'))
    .mockResolvedValueOnce({ ...status('error'), canRemove: true })
  const wrapper = render()
  await flushPromises()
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
  expect(wrapper.text()).toContain('download this model there first')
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
