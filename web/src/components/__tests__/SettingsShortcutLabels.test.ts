// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { flushPromises, mount } from '@vue/test-utils'
import { createMemoryHistory, createRouter } from 'vue-router'
import { defineComponent, h } from 'vue'
import { api } from '../../lib/api'
import SettingsView from '../SettingsView.vue'
import SettingsKeyboardShortcuts from '../settings/SettingsKeyboardShortcuts.vue'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  delete (navigator as unknown as Record<string, unknown>).platform
})

async function shortcutLabels(platform: string): Promise<string[]> {
  Object.defineProperty(navigator, 'platform', { value: platform, configurable: true })
  setActivePinia(createPinia())
  const stub = defineComponent({ render: () => h('div') })
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/settings', component: stub }] })
  await router.push('/settings#settings-keyboard-shortcuts')
  await router.isReady()
  vi.spyOn(api, 'get').mockRejectedValue(new Error('Unrelated settings data unavailable in this test'))
  const wrapper = mount(SettingsView, { global: { plugins: [router], stubs: { Teleport: true } } })
  try {
    await flushPromises()
    return wrapper.findAll('.shortcut-setting-row kbd').map(k => k.text())
  } finally {
    wrapper.unmount()
  }
}

it('shows the Option glyph for browser shortcuts on Apple platforms', async () => {
  const labels = await shortcutLabels('MacIntel')
  expect(labels).toEqual(expect.arrayContaining(['⌘K', '⌥N', '⌥⌫', '⌥S', '⌥M', '⌥=', '⌥-', '⌥←', '⌥→', '⌥R', '⌘\\', '⌘⌥[', '⌘⌥]']))
  expect(labels.some(l => l.startsWith('Alt+'))).toBe(false)
})

it('shows Command shortcuts in the native Mac app', async () => {
  vi.stubGlobal('__CIAOBOT_DESKTOP__', true)
  vi.stubGlobal('__CIAOBOT_DESKTOP_COMMAND_M__', true)
  const labels = await shortcutLabels('MacIntel')
  expect(labels).toEqual(expect.arrayContaining(['⌘N', '⌘⌫', '⌘S', '⌘M', '⌘=', '⌘-', '⌘⇧[', '⌘⇧]', '⌘R', '⌘1', '⌘9']))
})

it.each(['Win32', 'Linux x86_64'])('shows Alt labels for browser shortcuts on %s', async (platform) => {
  const labels = await shortcutLabels(platform)
  expect(labels).toEqual(expect.arrayContaining(['Ctrl+K', 'Alt+N', 'Alt+Backspace', 'Alt+S', 'Alt+M', 'Alt+=', 'Alt+-', 'Alt+←', 'Alt+→', 'Alt+R', 'Ctrl+\\', 'Ctrl+Alt+[', 'Ctrl+Alt+]']))
  expect(labels.some(l => l.includes('⌥'))).toBe(false)
})

it('groups all bindings on General', async () => {
  Object.defineProperty(navigator, 'platform', { value: 'MacIntel', configurable: true })
  setActivePinia(createPinia())
  const stub = defineComponent({ render: () => h('div') })
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/settings', component: stub }] })
  await router.push('/settings#settings-keyboard-shortcuts')
  await router.isReady()
  vi.spyOn(api, 'get').mockRejectedValue(new Error('Unrelated settings data unavailable in this test'))
  const wrapper = mount(SettingsView, { global: { plugins: [router], stubs: { Teleport: true } } })
  try {
    await flushPromises()
    expect(wrapper.findAll('.shortcut-setting-row')).toHaveLength(23)
    expect(wrapper.get('.shortcut-send-setting').text()).toContain('Send a message with')
    expect(wrapper.findAll('.shortcut-disclosure').map(group => group.attributes('open'))).toEqual(['', undefined, undefined, undefined])
    expect(wrapper.findAll('button').map(button => button.text())).toContain('Restore all defaults')
  } finally {
    wrapper.unmount()
  }
})

it('does not capture or cancel an IME composition, then captures an Option arrow', async () => {
  const settings = { keyboard_shortcuts: {}, keyboard_send_mode: 'modifier', revision: '' }
  vi.spyOn(api, 'get').mockResolvedValue(settings)
  const save = vi.spyOn(api, 'patch').mockResolvedValue(settings)
  const wrapper = mount(SettingsKeyboardShortcuts)
  try {
    await flushPromises()
    const previous = wrapper.findAll('.shortcut-setting-row').find(row => row.text().includes('Previous chat'))!
    await previous.find('button').trigger('click')
    const composing = new KeyboardEvent('keydown', { key: 'x', code: 'KeyX', altKey: true, isComposing: true, bubbles: true, cancelable: true })
    window.dispatchEvent(composing)
    expect(composing.defaultPrevented).toBe(false)
    expect(save).not.toHaveBeenCalled()
    const legacyIME = new KeyboardEvent('keydown', { key: 'x', code: 'KeyX', keyCode: 229, altKey: true, bubbles: true, cancelable: true })
    window.dispatchEvent(legacyIME)
    expect(legacyIME.defaultPrevented).toBe(false)
    expect(save).not.toHaveBeenCalled()
    const arrow = new KeyboardEvent('keydown', { key: 'ArrowLeft', code: 'ArrowLeft', altKey: true, bubbles: true, cancelable: true })
    window.dispatchEvent(arrow)
    await flushPromises()
    expect(arrow.defaultPrevented).toBe(true)
    expect(save).toHaveBeenCalledWith('/api/settings/keyboard', expect.objectContaining({ keyboard_shortcuts: { previousChat: 'Alt+ArrowLeft' } }))
  } finally { wrapper.unmount() }
})

it('restore defaults sends only shortcuts and send mode', async () => {
  const settings = { keyboard_shortcuts: {}, keyboard_send_mode: 'modifier', revision: '' }
  vi.spyOn(api, 'get').mockResolvedValue(settings)
  const save = vi.spyOn(api, 'patch').mockResolvedValue(settings)
  const wrapper = mount(SettingsKeyboardShortcuts)
  try {
    await flushPromises()
    expect(wrapper.text()).not.toContain('While a reply is running')
    await wrapper.findAll('button').find(button => button.text() === 'Restore all defaults')!.trigger('click')
    await flushPromises()
    expect(save).toHaveBeenCalledTimes(1)
    const body = save.mock.calls[0][1] as Record<string, unknown>
    expect(Object.keys(body).sort()).toEqual(['keyboard_send_mode', 'keyboard_shortcuts', 'revision'])
  } finally { wrapper.unmount() }
})

it('lists Open recently opened chats in the Chats group', async () => {
  const settings = { keyboard_shortcuts: {}, keyboard_send_mode: 'modifier', revision: '' }
  vi.spyOn(api, 'get').mockResolvedValue(settings)
  const wrapper = mount(SettingsKeyboardShortcuts)
  try {
    await flushPromises()
    const chats = wrapper.findAll('.shortcut-disclosure').find(group => group.text().includes('Chats') && group.text().includes('Previous chat'))!
    expect(chats.findAll('.shortcut-setting-row').some(row => row.text().includes('Open recently opened chats'))).toBe(true)
  } finally { wrapper.unmount() }
})

it('says when a saved Option chord also fires while typing, and Reset and Enable remove the override', async () => {
  Object.defineProperty(navigator, 'platform', { value: 'MacIntel', configurable: true })
  const settings = { keyboard_shortcuts: { archiveChat: 'Alt+KeyK', newChat: 'disabled' }, keyboard_send_mode: 'modifier', revision: '' }
  vi.spyOn(api, 'get').mockResolvedValue(settings)
  const save = vi.spyOn(api, 'patch').mockResolvedValue(settings)
  const wrapper = mount(SettingsKeyboardShortcuts)
  try {
    await flushPromises()
    const notes = wrapper.findAll('.shortcut-typing-note')
    expect(notes).toHaveLength(1)
    expect(wrapper.get('#shortcut-archiveChat').text()).toContain('Also works while you type')
    await wrapper.get('#shortcut-archiveChat').findAll('button')[2].trigger('click')
    await flushPromises()
    expect(save).toHaveBeenLastCalledWith('/api/settings/keyboard', expect.objectContaining({ keyboard_shortcuts: { newChat: 'disabled' } }))
    await wrapper.get('#shortcut-newChat').findAll('button')[1].trigger('click')
    await flushPromises()
    expect(save).toHaveBeenLastCalledWith('/api/settings/keyboard', expect.objectContaining({ keyboard_shortcuts: { archiveChat: 'Alt+KeyK' } }))
    await wrapper.get('.shortcut-heading select').setValue('pc')
    expect(wrapper.find('.shortcut-typing-note').exists()).toBe(false)
  } finally { wrapper.unmount() }
})

it('records Control separately from Command on Apple', async () => {
  Object.defineProperty(navigator, 'platform', { value: 'MacIntel', configurable: true })
  const settings = { keyboard_shortcuts: {}, keyboard_send_mode: 'modifier', revision: '' }
  vi.spyOn(api, 'get').mockResolvedValue(settings)
  const save = vi.spyOn(api, 'patch').mockResolvedValue({ ...settings, keyboard_shortcuts: { newChat: 'Ctrl+KeyK' } })
  const wrapper = mount(SettingsKeyboardShortcuts)
  try {
    await flushPromises()
    await wrapper.get('#shortcut-newChat').find('button').trigger('click')
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', ctrlKey: true, bubbles: true, cancelable: true }))
    await flushPromises()
    expect(save).toHaveBeenCalledWith('/api/settings/keyboard', expect.objectContaining({ keyboard_shortcuts: { newChat: 'Ctrl+KeyK' } }))
    expect(wrapper.get('#shortcut-newChat kbd').text()).toBe('⌃K')
  } finally { wrapper.unmount() }
})

it('records a replacement for Quick actions', async () => {
  const settings = { keyboard_shortcuts: {}, keyboard_send_mode: 'modifier', revision: '' }
  vi.spyOn(api, 'get').mockResolvedValue(settings)
  const save = vi.spyOn(api, 'patch').mockResolvedValue({ ...settings, keyboard_shortcuts: { quickActions: 'Alt+KeyQ' } })
  const wrapper = mount(SettingsKeyboardShortcuts)
  try {
    await flushPromises()
    const row = wrapper.findAll('.shortcut-setting-row').find(row => row.text().includes('Quick actions'))!
    await row.get('button').trigger('click')
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'q', code: 'KeyQ', altKey: true, cancelable: true }))
    await flushPromises()
    expect(save).toHaveBeenCalledWith('/api/settings/keyboard', expect.objectContaining({ keyboard_shortcuts: { quickActions: 'Alt+KeyQ' } }))
    expect(row.get('kbd').text()).toBe('Alt+Q')
  } finally { wrapper.unmount() }
})
