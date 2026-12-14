// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { bindingFromEvent, DEFAULT_SHORTCUTS, displayBinding, effectiveBinding, keyboardMatches, matchesConfiguredShortcut } from './keyboardShortcuts'

it('keeps Command defaults distinct from browser defaults and saved bindings', () => {
  const defaults = { keyboard_shortcuts: {}, keyboard_send_mode: 'modifier' as const, revision: '' }
  expect(effectiveBinding(defaults, 'modelPicker', 'mac-app')).toBe('Mod+KeyM')
  expect(effectiveBinding(defaults, 'modelPicker', 'mac-app-legacy')).toBe('Mod+Shift+KeyM')
  expect(effectiveBinding(defaults, 'modelPicker')).toBe('Alt+KeyM')
  expect(effectiveBinding(defaults, 'workspace2', 'mac-app')).toBe('Mod+Digit2')
  expect(effectiveBinding({ ...defaults, keyboard_shortcuts: { modelPicker: 'disabled' } }, 'modelPicker', 'mac-app')).toBe('disabled')
  expect(keyboardMatches(new KeyboardEvent('keydown', { code: 'Digit2', ctrlKey: true }), 'Mod+Digit2', true)).toBe(false)
})

it('gives a saved binding priority over a new Mac default and retains Control matching', () => {
  const settings = { keyboard_shortcuts: { previousChat: 'Mod+Digit2' }, keyboard_send_mode: 'modifier' as const, revision: '' }
  const command = new KeyboardEvent('keydown', { code: 'Digit2', metaKey: true })
  const control = new KeyboardEvent('keydown', { code: 'Digit2', ctrlKey: true })
  expect(matchesConfiguredShortcut(command, settings, 'workspace2', 'mac-app')).toBe(false)
  expect(matchesConfiguredShortcut(command, settings, 'previousChat', 'mac-app')).toBe(true)
  expect(matchesConfiguredShortcut(control, settings, 'previousChat', 'mac-app')).toBe(true)
})

describe('keyboard shortcuts', () => {
  it('uses defaults and supports disabled/custom bindings', () => {
    expect(effectiveBinding({ keyboard_shortcuts: {}, keyboard_send_mode: 'modifier', revision: '' }, 'archiveChat')).toBe(DEFAULT_SHORTCUTS.archiveChat)
    expect(effectiveBinding({ keyboard_shortcuts: { archiveChat: 'disabled' }, keyboard_send_mode: 'modifier', revision: '' }, 'archiveChat')).toBe('disabled')
  })

  it('matches physical codes and exact modifiers', () => {
    const event = new KeyboardEvent('keydown', { code: 'KeyK', metaKey: true })
    expect(keyboardMatches(event, 'Mod+KeyK')).toBe(true)
    expect(keyboardMatches(event, 'Alt+KeyK')).toBe(false)
  })

  it('captures modified chords and workspace digit slots', () => {
    expect(bindingFromEvent(new KeyboardEvent('keydown', { code: 'KeyK', ctrlKey: true }))).toBe('Mod+KeyK')
    expect(bindingFromEvent(new KeyboardEvent('keydown', { code: 'Digit3' }), true)).toBe('Digit3')
    expect(bindingFromEvent(new KeyboardEvent('keydown', { code: 'KeyA' }))).toBeNull()
  })

  it('labels shared bindings for the local keyboard', () => {
    expect(displayBinding('Alt+KeyN', true)).toBe('⌥N')
    expect(displayBinding('Alt+KeyN', false)).toBe('Alt+N')
  })

  it('defaults previous/next chat to Alt+arrows, which can be captured and displayed', () => {
    expect(DEFAULT_SHORTCUTS.previousChat).toBe('Alt+ArrowLeft')
    expect(DEFAULT_SHORTCUTS.nextChat).toBe('Alt+ArrowRight')
    expect(bindingFromEvent(new KeyboardEvent('keydown', { code: 'ArrowLeft', altKey: true }))).toBe('Alt+ArrowLeft')
    expect(displayBinding('Alt+ArrowLeft', true)).toBe('⌥←')
    expect(displayBinding('Alt+ArrowRight', false)).toBe('Alt+→')
  })

  it('labels brackets', () => {
    expect(displayBinding('Alt+BracketLeft', true)).toBe('⌥[')
    expect(displayBinding('Alt+BracketRight', false)).toBe('Alt+]')
  })

  it('matches the bracket chord', () => {
    expect(keyboardMatches(new KeyboardEvent('keydown', { code: 'BracketRight', altKey: true }), 'Alt+BracketRight')).toBe(true)
  })

  it('captures it in Settings', () => {
    expect(bindingFromEvent(new KeyboardEvent('keydown', { code: 'BracketLeft', altKey: true }))).toBe('Alt+BracketLeft')
  })

  it('labels the side-by-side chords for each keyboard', () => {
    expect(displayBinding('Mod+Backslash', true)).toBe('⌘\\')
    expect(displayBinding('Mod+Alt+BracketRight', true)).toBe('⌘⌥]')
    expect(displayBinding('Mod+Alt+BracketLeft', false)).toBe('Ctrl+Alt+[')
  })

  it('captures and matches the side-by-side chords', () => {
    expect(bindingFromEvent(new KeyboardEvent('keydown', { code: 'Backslash', metaKey: true }))).toBe('Mod+Backslash')
    expect(keyboardMatches(new KeyboardEvent('keydown', { code: 'BracketLeft', ctrlKey: true, altKey: true }), DEFAULT_SHORTCUTS.focusPaneLeft)).toBe(true)
    expect(keyboardMatches(new KeyboardEvent('keydown', { code: 'BracketLeft', ctrlKey: true }), DEFAULT_SHORTCUTS.focusPaneLeft)).toBe(false)
  })
})

it('recentChats defaults to Option/Alt+R in browsers and Command+R in the Mac app', () => {
  const defaults = { keyboard_shortcuts: {}, keyboard_send_mode: 'modifier' as const, revision: '' }
  expect(DEFAULT_SHORTCUTS.recentChats).toBe('Alt+KeyR')
  expect(effectiveBinding(defaults, 'recentChats')).toBe('Alt+KeyR')
  expect(effectiveBinding(defaults, 'recentChats', 'mac-app')).toBe('Mod+KeyR')
  expect(effectiveBinding(defaults, 'recentChats', 'mac-app-legacy')).toBe('Mod+KeyR')
})

it('the Mac Command+R default yields to a saved binding that already uses it', () => {
  const defaults = { keyboard_shortcuts: {}, keyboard_send_mode: 'modifier' as const, revision: '' }
  const settings = { ...defaults, keyboard_shortcuts: { archiveChat: 'Mod+KeyR' } }
  expect(effectiveBinding(settings, 'recentChats', 'mac-app')).toBe('disabled')
  expect(matchesConfiguredShortcut(new KeyboardEvent('keydown', { code: 'KeyR', ctrlKey: true }), defaults, 'recentChats', 'mac-app')).toBe(false)
  expect(matchesConfiguredShortcut(new KeyboardEvent('keydown', { code: 'KeyR', metaKey: true }), defaults, 'recentChats', 'mac-app')).toBe(true)
})

it('records Command+R only in the native Mac app', () => {
  expect(bindingFromEvent(new KeyboardEvent('keydown', { code: 'KeyR', metaKey: true }))).toBeNull()
  expect(bindingFromEvent(new KeyboardEvent('keydown', { code: 'KeyR', ctrlKey: true }))).toBeNull()
  expect(bindingFromEvent(new KeyboardEvent('keydown', { code: 'KeyR', metaKey: true }), false, true)).toBe('Mod+KeyR')
  expect(bindingFromEvent(new KeyboardEvent('keydown', { code: 'KeyR', altKey: true }))).toBe('Alt+KeyR')
  expect(bindingFromEvent(new KeyboardEvent('keydown', { code: 'KeyW', metaKey: true }), false, true)).toBeNull()
})

it('labels the recent chats chord', () => {
  expect(displayBinding('Alt+KeyR', true)).toBe('⌥R')
  expect(displayBinding('Alt+KeyR', false)).toBe('Alt+R')
  expect(displayBinding('Mod+KeyR', true)).toBe('⌘R')
})
