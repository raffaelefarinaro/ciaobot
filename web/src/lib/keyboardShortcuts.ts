import { t } from '../i18n'
import { isDesktopClient } from './pwaPlatform'

export type ShortcutId = 'newChat' | 'archiveChat' | 'toggleSidebar' | 'modelPicker' | 'fontIncrease' | 'fontDecrease' | 'closeChat' | 'previousChat' | 'nextChat' | 'recentChats' | 'splitChat' | 'focusPaneLeft' | 'focusPaneRight' | `workspace${1|2|3|4|5|6|7|8|9}`
export type SendMode = 'modifier' | 'enter'
export type ShortcutProfile = 'browser' | 'mac-app' | 'mac-app-legacy'

export function currentShortcutProfile(): ShortcutProfile {
  if (!isDesktopClient()) return 'browser'
  return (globalThis as { __CIAOBOT_DESKTOP_COMMAND_M__?: unknown }).__CIAOBOT_DESKTOP_COMMAND_M__ === true
    ? 'mac-app' : 'mac-app-legacy'
}

export interface KeyboardSettings {
  keyboard_shortcuts: Record<string, string>
  keyboard_send_mode: SendMode
  revision: string
}

export const DEFAULT_SHORTCUTS: Record<ShortcutId, string> = {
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
  if (profile === 'browser') return binding
  // Older Mac clients let the Window menu consume plain Command+M.
  if (id === 'modelPicker' && profile === 'mac-app-legacy') return 'Mod+Shift+KeyM'
  if (binding.startsWith('Alt+')) return `Mod+${binding.slice(4)}`
  if (id.startsWith('workspace')) return `Mod+${binding}`
  return binding
}

export function effectiveBinding(settings: KeyboardSettings, id: ShortcutId, profile: ShortcutProfile = 'browser'): string {
  const saved = settings.keyboard_shortcuts[id]
  if (saved !== undefined) return saved
  const fallback = defaultBinding(id, profile)
  // Defaults introduced on Mac must yield to existing shared bindings.
  if (fallback !== DEFAULT_SHORTCUTS[id] && Object.values(settings.keyboard_shortcuts).includes(fallback)) return 'disabled'
  return fallback
}

export function keyboardMatches(event: KeyboardEvent, binding: string, commandOnly = false): boolean {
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
  const wantsAlt = parts.includes('Alt')
  const wantsShift = parts.includes('Shift')
  const mod = event.metaKey || event.ctrlKey
  if (commandOnly && event.ctrlKey) return false
  return mod === wantsMod && event.altKey === wantsAlt && event.shiftKey === wantsShift
}

export function bindingFromEvent(event: KeyboardEvent, allowBareDigit = false, nativeMac = false): string | null {
  if (event.isComposing || ['Alt', 'Control', 'Meta', 'Shift'].includes(event.key)) return null
  if (['Tab', 'Enter', ' ', 'Backspace', 'Delete', 'Escape'].includes(event.key)
    && !(event.metaKey || event.ctrlKey || event.altKey || event.shiftKey)) return null
  const code = event.code || (allowBareDigit && /^[1-9]$/.test(event.key) ? `Digit${event.key}` : '')
  if (!code || code === 'Unidentified') return null
  const modifiers = [
    ...(event.metaKey || event.ctrlKey ? ['Mod'] : []),
    ...(event.altKey ? ['Alt'] : []),
    ...(event.shiftKey ? ['Shift'] : []),
  ]
  const browserOwned = new Set(['Mod+KeyT', 'Mod+KeyW', 'Mod+KeyR', 'Mod+KeyL', 'Mod+KeyS', 'Mod+BracketLeft', 'Mod+BracketRight', 'Mod+Equal', 'Mod+NumpadAdd'])
  const canonical = [...modifiers, code].join('+')
  if (browserOwned.has(canonical) && !(nativeMac && ['Mod+KeyS', 'Mod+Equal', 'Mod+KeyR'].includes(canonical))) return null
  if (!modifiers.length) return allowBareDigit && /^Digit[1-9]$/.test(code) ? code : null
  return canonical
}

export function matchesConfiguredShortcut(event: KeyboardEvent, settings: KeyboardSettings, id: ShortcutId, profile: ShortcutProfile): boolean {
  const binding = effectiveBinding(settings, id, profile)
  const commandOnly = settings.keyboard_shortcuts[id] === undefined && binding !== DEFAULT_SHORTCUTS[id]
  return keyboardMatches(event, binding, commandOnly)
}

export function ariaBinding(binding: string, apple: boolean): string | undefined {
  if (binding === 'disabled') return undefined
  const keys: Record<string, string> = {
    Mod: apple ? 'Meta' : 'Control', Equal: '=', Minus: '-', Backslash: '\\', BracketLeft: '[', BracketRight: ']',
  }
  return binding.split('+').map(part => keys[part] ?? part.replace(/^(?:Key|Digit)/, '')).join('+')
}

export function displayBinding(binding: string, apple: boolean): string {
  if (binding === 'disabled') return t('Off')
  const symbols: Record<string, string> = apple
    ? { Mod: '⌘', Alt: '⌥', Shift: '⇧', Backspace: '⌫', Equal: '=', Minus: '-', Backslash: '\\', BracketLeft: '[', BracketRight: ']', ArrowLeft: '←', ArrowRight: '→' }
    : { Mod: 'Ctrl+', Alt: 'Alt+', Shift: 'Shift+', Backspace: 'Backspace', Equal: '=', Minus: '-', Backslash: '\\', BracketLeft: '[', BracketRight: ']', ArrowLeft: '←', ArrowRight: '→' }
  if (binding === 'Escape') return 'Esc'
  if (/^Digit[1-9]$/.test(binding)) return binding.slice(-1)
  return binding.split('+').map(part => symbols[part] ?? part.replace(/^(?:Key|Digit)/, '')).join('')
}
