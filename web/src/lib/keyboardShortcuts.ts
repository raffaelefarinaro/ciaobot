import { t } from '../i18n'
import { isApplePlatform } from './platform'
import { isDesktopClient } from './pwaPlatform'

export type ShortcutId = 'quickActions' | 'newChat' | 'archiveChat' | 'toggleSidebar' | 'modelPicker' | 'fontIncrease' | 'fontDecrease' | 'closeChat' | 'previousChat' | 'nextChat' | 'recentChats' | 'splitChat' | 'focusPaneLeft' | 'focusPaneRight' | `workspace${1|2|3|4|5|6|7|8|9}`
export type SendMode = 'modifier' | 'enter'
/** `browser` is a browser off Apple; `apple-browser` includes the installed PWA. */
export type ShortcutProfile = 'browser' | 'apple-browser' | 'mac-app' | 'mac-app-legacy'

export function currentShortcutProfile(): ShortcutProfile {
  if (!isDesktopClient()) return isApplePlatform() ? 'apple-browser' : 'browser'
  return (globalThis as { __CIAOBOT_DESKTOP_COMMAND_M__?: unknown }).__CIAOBOT_DESKTOP_COMMAND_M__ === true
    ? 'mac-app' : 'mac-app-legacy'
}

export function isAppleProfile(profile: ShortcutProfile): boolean {
  return profile !== 'browser'
}

export function isMacAppProfile(profile: ShortcutProfile): boolean {
  return profile === 'mac-app' || profile === 'mac-app-legacy'
}

export interface KeyboardSettings {
  keyboard_shortcuts: Record<string, string>
  keyboard_send_mode: SendMode
  revision: string
}

export const DEFAULT_SHORTCUTS: Record<ShortcutId, string> = {
  quickActions: 'Mod+KeyK',
  newChat: 'Alt+KeyN',
  archiveChat: 'Alt+Backspace',
  toggleSidebar: 'Alt+KeyS',
  modelPicker: 'Alt+KeyM',
  fontIncrease: 'Alt+Equal',
  fontDecrease: 'Alt+Minus',
  closeChat: 'Escape',
  previousChat: 'Alt+ArrowLeft', nextChat: 'Alt+ArrowRight', recentChats: 'Alt+KeyR',
  splitChat: 'Mod+Backslash', focusPaneLeft: 'Mod+Alt+BracketLeft', focusPaneRight: 'Mod+Alt+BracketRight',
  workspace1: 'Digit1', workspace2: 'Digit2', workspace3: 'Digit3',
  workspace4: 'Digit4', workspace5: 'Digit5', workspace6: 'Digit6',
  workspace7: 'Digit7', workspace8: 'Digit8', workspace9: 'Digit9',
}

export const SHORTCUT_LABELS: Record<ShortcutId, string> = {
  quickActions: 'Quick actions',
  newChat: 'New chat',
  archiveChat: 'Archive chat',
  toggleSidebar: 'Show or hide the sidebar',
  modelPicker: 'Open the model picker',
  fontIncrease: 'Increase font size',
  fontDecrease: 'Decrease font size',
  closeChat: 'Close the open chat',
  previousChat: 'Previous chat', nextChat: 'Next chat', recentChats: 'Open recently opened chats',
  splitChat: 'Open or close a chat side by side', focusPaneLeft: 'Focus the left chat', focusPaneRight: 'Focus the right chat',
  workspace1: 'Switch to workspace 1', workspace2: 'Switch to workspace 2',
  workspace3: 'Switch to workspace 3', workspace4: 'Switch to workspace 4',
  workspace5: 'Switch to workspace 5', workspace6: 'Switch to workspace 6',
  workspace7: 'Switch to workspace 7', workspace8: 'Switch to workspace 8',
  workspace9: 'Switch to workspace 9',
}

function defaultBinding(id: ShortcutId, profile: ShortcutProfile): string {
  const binding = DEFAULT_SHORTCUTS[id]
  if (!isMacAppProfile(profile)) return binding
  // Older Mac clients let the Window menu consume plain Command+M.
  if (id === 'modelPicker' && profile === 'mac-app-legacy') return 'Mod+Shift+KeyM'
  // Command+arrows move to the start or end of a line in text.
  if (id === 'previousChat') return 'Mod+Shift+BracketLeft'
  if (id === 'nextChat') return 'Mod+Shift+BracketRight'
  if (binding.startsWith('Alt+')) return `Mod+${binding.slice(4)}`
  if (id.startsWith('workspace')) return `Mod+${binding}`
  return binding
}

/** A binding recorded with Ctrl on a Mac is the same key as Mod elsewhere. */
function savedBinding(binding: string, profile: ShortcutProfile): string {
  return profile === 'browser' && binding.startsWith('Ctrl+') && !binding.includes('Mod+')
    ? `Mod+${binding.slice(5)}` : binding
}

function savedBindings(settings: KeyboardSettings, profile: ShortcutProfile): string[] {
  return Object.values(settings.keyboard_shortcuts).map(binding => savedBinding(binding, profile))
}

export function effectiveBinding(settings: KeyboardSettings, id: ShortcutId, profile: ShortcutProfile = 'browser'): string {
  const saved = settings.keyboard_shortcuts[id]
  if (saved !== undefined) return savedBinding(saved, profile)
  const fallback = defaultBinding(id, profile)
  // Overrides are shared across clients, so one can equal another action's
  // default on this client. The saved binding wins and that default is off.
  return savedBindings(settings, profile).includes(fallback) ? 'disabled' : fallback
}

export function keyboardMatches(event: KeyboardEvent, binding: string, apple = false): boolean {
  if (binding === 'disabled' || event.isComposing) return false
  const parts = binding.split('+')
  const code = parts.pop()
  const actualCode = event.code || (event.key.length === 1 && /^[1-9]$/.test(event.key)
    ? `Digit${event.key}`
    : event.key === 'Escape' ? 'Escape'
      : event.key === 'Backspace' ? 'Backspace'
        : event.key === '=' || event.key === '+' ? 'Equal'
          : event.key === '-' || event.key === '_' ? 'Minus'
            : /^[a-z]$/i.test(event.key) ? `Key${event.key.toUpperCase()}` : '')
  if (!code || actualCode !== code) return false
  const wantsMod = parts.includes('Mod')
  const wantsCtrl = parts.includes('Ctrl')
  // Command and Ctrl are separate keys on Apple. Elsewhere either one is Mod.
  const commandMatches = apple || wantsCtrl
    ? event.metaKey === wantsMod && event.ctrlKey === wantsCtrl
    : (event.metaKey || event.ctrlKey) === wantsMod
  return commandMatches && event.altKey === parts.includes('Alt') && event.shiftKey === parts.includes('Shift')
}

export function bindingFromEvent(event: KeyboardEvent, allowBareDigit = false, profile: ShortcutProfile = 'browser'): string | null {
  if (event.isComposing || ['Alt', 'Control', 'Meta', 'Shift'].includes(event.key)) return null
  if (['Tab', 'Enter', ' ', 'Backspace', 'Delete', 'Escape'].includes(event.key)
    && !(event.metaKey || event.ctrlKey || event.altKey || event.shiftKey)) return null
  const code = event.code || (allowBareDigit && /^[1-9]$/.test(event.key) ? `Digit${event.key}` : '')
  if (!code || code === 'Unidentified') return null
  const apple = isAppleProfile(profile)
  const modifiers = [
    ...(apple && event.ctrlKey ? ['Ctrl'] : []),
    ...(event.metaKey || (!apple && event.ctrlKey) ? ['Mod'] : []),
    ...(event.altKey ? ['Alt'] : []),
    ...(event.shiftKey ? ['Shift'] : []),
  ]
  const browserOwned = new Set(['Mod+KeyT', 'Mod+KeyW', 'Mod+KeyR', 'Mod+KeyL', 'Mod+KeyS', 'Mod+BracketLeft', 'Mod+BracketRight', 'Mod+Equal', 'Mod+NumpadAdd'])
  const canonical = [...modifiers, code].join('+')
  if (browserOwned.has(canonical) && !(isMacAppProfile(profile) && ['Mod+KeyS', 'Mod+Equal', 'Mod+KeyR'].includes(canonical))) return null
  if (!modifiers.length) return allowBareDigit && /^Digit[1-9]$/.test(code) ? code : null
  return canonical
}

/** Whether a matched chord may fire while a text field has focus. */
function firesWhileTyping(event: KeyboardEvent, binding: string, saved: boolean, profile: ShortcutProfile): boolean {
  if (saved) return event.altKey || (isMacAppProfile(profile) && event.metaKey)
  if (!isAppleProfile(profile)) return event.altKey
  // An Apple default never takes a key that types a character or edits text:
  // Option chords, Command+Backspace and Command+arrows stay with the field.
  return event.metaKey && !/\+(?:Backspace|Arrow\w+)$/.test(binding)
}

export function matchesConfiguredShortcut(event: KeyboardEvent, settings: KeyboardSettings, id: ShortcutId, profile: ShortcutProfile, typing = false): boolean {
  const apple = isAppleProfile(profile)
  const saved = settings.keyboard_shortcuts[id] !== undefined
  const binding = effectiveBinding(settings, id, profile)
  if (binding === 'disabled' || (typing && !firesWhileTyping(event, binding, saved, profile))) return false
  if (saved) return keyboardMatches(event, binding, apple)
  if (savedBindings(settings, profile).some(other => keyboardMatches(event, other, apple))) return false
  // Swiss and German layouts type = and - with other physical keys, so the
  // Command zoom defaults follow the character. Command++ is zoom in as well.
  if (binding === 'Mod+Equal' || binding === 'Mod+Minus') {
    return !event.isComposing && event.metaKey && !event.ctrlKey && !event.altKey
      && (binding === 'Mod+Equal' ? ['=', '+'] : ['-']).includes(event.key)
  }
  return keyboardMatches(event, binding, apple)
}

/** A saved Option chord fires in text fields too, in place of what Option+key types there. */
export function replacesTypedKey(settings: KeyboardSettings, id: ShortcutId): boolean {
  return /^Alt\+/.test(settings.keyboard_shortcuts[id] ?? '')
}

export function ariaBinding(binding: string, apple: boolean): string | undefined {
  if (binding === 'disabled') return undefined
  const keys: Record<string, string> = {
    Ctrl: 'Control', Mod: apple || binding.includes('Ctrl+') ? 'Meta' : 'Control', Equal: '=', Minus: '-', Backslash: '\\', BracketLeft: '[', BracketRight: ']',
  }
  return binding.split('+').map(part => keys[part] ?? part.replace(/^(?:Key|Digit)/, '')).join('+')
}

export function displayBinding(binding: string, apple: boolean): string {
  if (binding === 'disabled') return t('Off')
  const symbols: Record<string, string> = apple
    ? { Ctrl: '⌃', Mod: '⌘', Alt: '⌥', Shift: '⇧', Backspace: '⌫', Equal: '=', Minus: '-', Backslash: '\\', BracketLeft: '[', BracketRight: ']', ArrowLeft: '←', ArrowRight: '→' }
    : { Ctrl: 'Ctrl+', Mod: binding.includes('Ctrl+') ? 'Meta+' : 'Ctrl+', Alt: 'Alt+', Shift: 'Shift+', Backspace: 'Backspace', Equal: '=', Minus: '-', Backslash: '\\', BracketLeft: '[', BracketRight: ']', ArrowLeft: '←', ArrowRight: '→' }
  if (binding === 'Escape') return 'Esc'
  if (/^Digit[1-9]$/.test(binding)) return binding.slice(-1)
  return binding.split('+').map(part => symbols[part] ?? part.replace(/^(?:Key|Digit)/, '')).join('')
}
