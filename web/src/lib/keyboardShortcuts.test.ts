// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { ariaBinding, bindingFromEvent, DEFAULT_SHORTCUTS, displayBinding, effectiveBinding, keyboardMatches, matchesConfiguredShortcut, replacesTypedKey, type ShortcutId, type ShortcutProfile } from './keyboardShortcuts'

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
  expect(matchesConfiguredShortcut(control, settings, 'previousChat', 'mac-app')).toBe(false)
  expect(matchesConfiguredShortcut(control, settings, 'previousChat', 'browser')).toBe(true)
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
  expect(bindingFromEvent(new KeyboardEvent('keydown', { code: 'KeyR', metaKey: true }), false, 'mac-app')).toBe('Mod+KeyR')
  expect(bindingFromEvent(new KeyboardEvent('keydown', { code: 'KeyR', altKey: true }))).toBe('Alt+KeyR')
  expect(bindingFromEvent(new KeyboardEvent('keydown', { code: 'KeyW', metaKey: true }), false, 'mac-app')).toBeNull()
})

it('labels the recent chats chord', () => {
  expect(displayBinding('Alt+KeyR', true)).toBe('⌥R')
  expect(displayBinding('Alt+KeyR', false)).toBe('Alt+R')
  expect(displayBinding('Mod+KeyR', true)).toBe('⌘R')
})

const withOverrides = (keyboard_shortcuts: Record<string, string> = {}) =>
  ({ keyboard_shortcuts, keyboard_send_mode: 'modifier' as const, revision: '' })
const press = (init: KeyboardEventInit) => new KeyboardEvent('keydown', init)
const fires = (event: KeyboardEvent, id: ShortcutId, profile: ShortcutProfile, typing: boolean, saved = {}) =>
  matchesConfiguredShortcut(event, withOverrides(saved), id, profile, typing)

const OPTION_DEFAULTS: [ShortcutId, string][] = [
  ['newChat', 'KeyN'], ['archiveChat', 'Backspace'], ['toggleSidebar', 'KeyS'], ['modelPicker', 'KeyM'],
  ['fontIncrease', 'Equal'], ['fontDecrease', 'Minus'], ['previousChat', 'ArrowLeft'], ['nextChat', 'ArrowRight'],
  ['recentChats', 'KeyR'],
]

describe('typing rule', () => {
  it.each(OPTION_DEFAULTS)('keeps the Option default for %s out of text fields on Apple only', (id, code) => {
    const event = press({ code, altKey: true })
    expect(fires(event, id, 'apple-browser', false)).toBe(true)
    expect(fires(event, id, 'apple-browser', true)).toBe(false)
    expect(fires(event, id, 'browser', true)).toBe(true)
    expect(fires(event, id, 'mac-app', false)).toBe(false)
  })

  it.each([
    ['newChat', { code: 'KeyN' }], ['toggleSidebar', { code: 'KeyS' }], ['modelPicker', { code: 'KeyM' }],
    ['previousChat', { code: 'BracketLeft', shiftKey: true }], ['nextChat', { code: 'BracketRight', shiftKey: true }],
    ['recentChats', { code: 'KeyR' }], ['workspace2', { code: 'Digit2' }],
    ['fontIncrease', { code: 'Equal', key: '=' }], ['fontDecrease', { code: 'Minus', key: '-' }],
  ] as [ShortcutId, KeyboardEventInit][])('fires the Command default for %s while typing in the Mac app', (id, init) => {
    expect(fires(press({ ...init, metaKey: true }), id, 'mac-app', true)).toBe(true)
  })

  it('archives with Command+Backspace outside text fields only, and leaves Command+arrows alone', () => {
    const archive = press({ code: 'Backspace', metaKey: true })
    expect(fires(archive, 'archiveChat', 'mac-app', false)).toBe(true)
    expect(fires(archive, 'archiveChat', 'mac-app', true)).toBe(false)
    expect(fires(press({ code: 'ArrowLeft', metaKey: true }), 'previousChat', 'mac-app', false)).toBe(false)
  })

  it('lets a saved binding fire while typing, even one equal to the default', () => {
    const option = press({ code: 'Backspace', altKey: true })
    expect(fires(option, 'archiveChat', 'apple-browser', true, { archiveChat: 'Alt+Backspace' })).toBe(true)
    expect(fires(option, 'archiveChat', 'mac-app', true, { archiveChat: 'Alt+Backspace' })).toBe(true)
    const command = press({ code: 'Backspace', metaKey: true })
    expect(fires(command, 'archiveChat', 'mac-app', true, { archiveChat: 'Mod+Backspace' })).toBe(true)
    expect(fires(command, 'archiveChat', 'apple-browser', true, { archiveChat: 'Mod+Backspace' })).toBe(false)
  })

  it('flags only saved plain Option chords', () => {
    expect(replacesTypedKey(withOverrides({ archiveChat: 'Alt+KeyK' }), 'archiveChat')).toBe(true)
    expect(replacesTypedKey(withOverrides({ archiveChat: 'Mod+Alt+KeyK' }), 'archiveChat')).toBe(false)
    expect(replacesTypedKey(withOverrides(), 'archiveChat')).toBe(false)
  })
})

describe('Ctrl on Apple', () => {
  const ctrlK = press({ code: 'KeyK', ctrlKey: true })
  it('is separate from Mod when matching and recording', () => {
    expect(keyboardMatches(ctrlK, 'Mod+KeyK', true)).toBe(false)
    expect(keyboardMatches(ctrlK, 'Ctrl+KeyK', true)).toBe(true)
    expect(keyboardMatches(press({ code: 'KeyK', metaKey: true }), 'Ctrl+KeyK', true)).toBe(false)
    expect(bindingFromEvent(ctrlK, false, 'apple-browser')).toBe('Ctrl+KeyK')
    expect(bindingFromEvent(press({ code: 'KeyS', ctrlKey: true, metaKey: true }), false, 'mac-app')).toBe('Ctrl+Mod+KeyS')
    expect(displayBinding('Ctrl+Mod+KeyS', true)).toBe('⌃⌘S')
    expect(ariaBinding('Ctrl+Mod+KeyS', true)).toBe('Control+Meta+S')
  })

  it('reads a Ctrl binding saved on a Mac as Ctrl elsewhere', () => {
    const settings = withOverrides({ newChat: 'Ctrl+KeyK' })
    expect(effectiveBinding(settings, 'newChat', 'browser')).toBe('Mod+KeyK')
    expect(matchesConfiguredShortcut(ctrlK, settings, 'newChat', 'browser')).toBe(true)
    expect(displayBinding(effectiveBinding(settings, 'newChat', 'browser'), false)).toBe('Ctrl+K')
  })
})

it('turns off a default that a saved binding equals on this client', () => {
  const settings = withOverrides({ newChat: 'Alt+KeyR' })
  expect(effectiveBinding(settings, 'recentChats', 'apple-browser')).toBe('disabled')
  expect(effectiveBinding(settings, 'recentChats', 'mac-app')).toBe('Mod+KeyR')
})

describe('Command zoom by character', () => {
  it.each([
    ['US =', 'fontIncrease', { code: 'Equal', key: '=' }],
    ['US +', 'fontIncrease', { code: 'Equal', key: '+', shiftKey: true }],
    ['Swiss and German =', 'fontIncrease', { code: 'Digit0', key: '=', shiftKey: true }],
    ['German +', 'fontIncrease', { code: 'BracketRight', key: '+' }],
    ['US -', 'fontDecrease', { code: 'Minus', key: '-' }],
    ['Swiss and German -', 'fontDecrease', { code: 'Slash', key: '-' }],
  ] as [string, ShortcutId, KeyboardEventInit][])('%s', (_name, id, init) => {
    expect(fires(press({ ...init, metaKey: true }), id, 'mac-app', true)).toBe(true)
  })

  it('ignores the US position on other layouts and yields to a saved chord', () => {
    expect(fires(press({ code: 'Minus', key: 'ß', metaKey: true }), 'fontDecrease', 'mac-app', false)).toBe(false)
    const shifted = press({ code: 'Equal', key: '+', shiftKey: true, metaKey: true })
    expect(fires(shifted, 'fontIncrease', 'mac-app', false, { fontDecrease: 'Mod+Shift+Equal' })).toBe(false)
  })
})

it('reserves Command+K on Apple and Ctrl+K elsewhere unless an existing shortcut owns it', () => {
  const settings = { keyboard_shortcuts: {}, keyboard_send_mode: 'modifier' as const, revision: '' }
  const command = new KeyboardEvent('keydown', { code: 'KeyK', metaKey: true })
  const control = new KeyboardEvent('keydown', { code: 'KeyK', ctrlKey: true })
  expect(matchesConfiguredShortcut(control, settings, 'quickActions', 'browser')).toBe(true)
  for (const profile of ['mac-app', 'mac-app-legacy', 'apple-browser'] as const) {
    expect(matchesConfiguredShortcut(command, settings, 'quickActions', profile)).toBe(true)
    expect(matchesConfiguredShortcut(control, settings, 'quickActions', profile)).toBe(false)
    expect(effectiveBinding({ ...settings, keyboard_shortcuts: { newChat: 'Mod+KeyK' } }, 'quickActions', profile)).toBe('disabled')
  }
})
