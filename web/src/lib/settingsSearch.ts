import { shallowRef } from 'vue'
import { t } from '../i18n'
import { SHORTCUT_LABELS } from './keyboardShortcuts'
import { MAC_APP_SETTINGS_CHANGED, readMacAppSettings, type MacAppSettings } from './macAppSettings'
import { nativeAppForDevice } from './nativeApps'
import { isDesktopClient, isIosClient, isNativeMobileClient } from './pwaPlatform'
import { dictationHandler, hasVoiceModels } from './voiceModelBridge'

export type SearchControl = [label: string, selector: string, aliases?: string]
export type SearchIndex = Record<string, SearchControl[]>

// The detail pane owns the loaded server state, while the desktop index
// lives in a separate sidebar. Publish only search metadata for this visit.
export const detailControls = shallowRef<{ rows: () => SearchIndex; load: () => void } | null>(null)

export function observeMacControls(update: (value: MacAppSettings | null) => void, signal: AbortSignal) {
  if (!isDesktopClient() || signal.aborted) return
  let revision = 0
  async function refresh() {
    const request = ++revision
    const snapshot = await readMacAppSettings()
    if (request === revision && !signal.aborted) update(snapshot)
  }
  void refresh()
  window.addEventListener(MAC_APP_SETTINGS_CHANGED, refresh, { signal })
}

// Selectors are authored here, never read from the query or URL. Read native
// capabilities without invoking a permission prompt or starting a provider.
export function settingsControls(mac: MacAppSettings | null): SearchIndex {
  const index: SearchIndex = {
    appearance: [
      ['Theme', '.theme-control', 'Light Dark System'],
      ['Interface language', '#interface-language'],
      ['Home', '#home-usage', 'At a glance Today activity usage remaining OpenUsage accounts'],
      ['Font size', '#font-size', 'Text size zoom'],
      ['Colour theme', '#colour-theme', 'color palette scheme custom colours colors hex body font serif mono text contrast soft Solarized Gruvbox Dracula Nord Catppuccin Tokyo Night Rosé Pine One Matrix Amber Terminal Synthwave Cyberpunk Hot Dog Stand Eight-Bit'],
    ],
    notifications: [['Chat notifications', '.notif-rows', 'Push']],
    keyboard: [
      ['Send a message with', '.shortcut-send-setting', 'Send with Enter Return'],
      ['Show keys for', '.shortcut-heading', 'platform Mac browser Windows Linux'],
      ...Object.entries(SHORTCUT_LABELS).map(([id, label]): SearchControl => [
        id.startsWith('workspace') ? t('Switch to workspace {number}').replace('{number}', id.slice(9)) : label,
        `#shortcut-${id}`, 'shortcut binding',
      ]),
      ['Restore all defaults', 'button.shortcut-note', 'Reset'],
    ],
    mac: [
      ['Start at sign-in', '#mac-login-detail'],
      ['Show in menu bar', '#mac-menu-bar-detail'],
    ],
    voice: [],
    providers: [],
    skills: [
      ['New skill', '#skills .settings-card-header-actions button[aria-expanded]'],
      ['Upload zip', '#skills input[type="file"] + button'],
    ],
    commands: [['New command', '#commands .settings-card-header-actions button[aria-expanded]']],
    subagents: [['New subagent', '#subagents .settings-card-header-actions button[aria-expanded]']],
    mcp: [['Ask Ciao to add one', '#mcp .set-link--quiet', 'MCP servers connectors']],
    workspace: [['Workspace name', '#workspace-name-input'], ['Accent', '#settings-workspace div.set-subrow', 'colour color']],
    models: [
      ['Default harness', '#default-harness'], ['Default model', '#default-model'],
      ['Thinking', '#workspace-thinking', 'effort'], ['Permission mode', '#workspace-permission'],
      ['Session insights', '#workspace-insights'],
    ],
    brains: [['Choose folder', '#settings-shared-brains .shared-brain-form', 'folder link connect']],
    workspaces: [
      ['New workspace', '#settings-all-workspaces .settings-card-header-actions button'],
      ['Archived workspaces', '.archived-workspaces', 'Restore'],
    ],
    devices: [
      ['Password', '#password input'],
      ['Pair a device', '.devices-pair, .devices-setup', 'iPhone HTTPS QR'],
      ['Wi-Fi', '.devices-local, #settings-same-wi-fi-in-a-browser'],
    ],
    health: [['Workspace health', '#workspace-health', 'Scan Vault issues']],
    backup: [['Memory backup', '#settings-memory-backup .settings-card-header-actions, #settings-memory-backup .backup-setup', 'GitHub']],
    updates: [['Version', '#updates', 'server update']],
    advanced: [
      ['Server health', '#server-health-title', 'CPU memory disk uptime diagnostic report events systemd proxy'],
      ['Health alerts', '#server-alerts-setting-title', 'notifications server'],
      ['Portable backup and recovery', '#settings-server-recovery', 'encrypted download restore'],
      ['Restart', '#restart-host', 'Restart host Deploy'],
      ['Developer', '.developer-toggle'],
      ['Source checkout', '.checkout-field input', 'Developer'],
    ],
    about: [['Open source', '#settings-open-source'], ['What can Ciaobot do?', '#settings-what-can-ciaobot-do']],
  }
  const mobileClient = isNativeMobileClient()
  const androidClient = mobileClient && !isIosClient()
  if (!isDesktopClient() && !mobileClient) {
    const app = nativeAppForDevice()
    index.devices.push([app === 'mac' ? 'Get Ciaobot for Mac' : app === 'ios' ? 'Get the iPhone app' : app === 'android' ? 'Get Ciaobot for Android' : 'Use Ciaobot as an app',
      app ? '#install-app' : '.install-platforms', 'Install app'])
  }
  if (!androidClient && hasVoiceModels()) index.voice.push(['Text-to-speech', '[aria-labelledby="voice-models-title"]', 'Download Apple Voice models'])
  if (dictationHandler()) index.voice.push(['Dictation', 'section[aria-labelledby="dictation-title"]', androidClient ? 'Android' : 'Apple'], ['Fluid Speech Pro', '#dictation-picker, [data-dictation-op="download"]', 'Download'])
  if (mac?.newChatShortcut) index.keyboard.unshift(['New chat from anywhere', '#mac-global-shortcut', 'New chat shortcut global quick entry hotkey'])
  if (mac?.hideDockIcon != null) index.mac.push(['Hide Dock icon', '#mac-dock-detail'])
  if (mac?.keepAwake != null) index.mac.push(['Keep this Mac awake', '#mac-awake-detail'])
  if (mac?.widgetWorkspace) index.mac.push(['Widget workspace', '.widget-row'])
  if (mac?.updates) index.updates.unshift(['Check for Updates…', '.mac-updates-actions'], ['Install Updates Automatically', '.mac-updates-switch'])
  for (const id of ['skills', 'commands', 'subagents']) {
    index[id].push(['Ask Ciao to write one', `#${id} .settings-card-header-actions .set-link`])
  }
  for (const [id, rows] of Object.entries(detailControls.value?.rows() ?? {})) index[id].push(...rows)
  // Aliases match in the interface language too; the English words keep working.
  for (const rows of Object.values(index)) {
    for (const row of rows) {
      const words = row[2] && t(row[2])
      if (words && words !== row[2]) row[2] += ` ${words}`
    }
  }
  return index
}

// A result can point to a form that mounts after the host read. Wait only
// while focus stays on this visit's heading, never across another navigation.
export function focusSetting(pane: HTMLElement, heading: HTMLElement, selector: string) {
  let pending: MutationObserver | undefined
  function cancelFocus() {
    pending?.disconnect()
    pending = undefined
    document.removeEventListener('focusin', cancelFocus)
  }
  if (selector.startsWith('.checkout-field') || selector === '#program-sync') {
    pane.querySelector<HTMLButtonElement>('.developer-toggle[aria-expanded="false"]')?.click()
  }
  if (selector.startsWith('#skills input')) {
    pane.querySelector<HTMLButtonElement>('#skills .settings-card-header-actions [aria-expanded="false"]')?.click()
  }
  // Resolve the intended control before checking availability. Widening a
  // disabled Save to its parent or skipping ahead can land on Discard.
  const control = 'button:not([tabindex="-1"]), input:not([type="hidden"]), select, summary, a[href]'
  function disabled(target: HTMLElement) {
    return target.matches(':disabled') || !!target.closest('[aria-disabled="true"]')
  }
  function firstControl(row: HTMLElement) {
    const first = row.querySelector<HTMLElement>(control)
    if (!first || !disabled(first)) return first
    // Only alternatives for a single setting are interchangeable. Keep
    // mixed action rows and groups with no available choice waiting.
    const group = first.closest('.font-scale-row, .device-choices, [role="radiogroup"]')
    if (!group || !row.contains(group)) return first
    return Array.from(group.querySelectorAll<HTMLElement>(control)).find(item => !disabled(item)) ?? first
  }
  let waitingFor: HTMLElement | undefined
  const focusMatch = () => {
    const match = pane.querySelector<HTMLElement>(selector)
    if (!match || document.activeElement !== heading) return
    const row = match.closest<HTMLElement>('.device-row, .trim-row') ?? match
    for (let parent: HTMLElement | null = row; parent; parent = parent.parentElement) {
      if (parent instanceof HTMLDetailsElement) parent.open = true
    }
    // Asset rows expose their own details. Never click an action within them.
    const asset = row.matches('.skill-row')
    if (asset && !row.classList.contains('expanded')) row.click()
    const interactive = asset || match.matches('button, input, select, summary, a[href]') ? match : firstControl(row)
    if (!interactive && row.querySelector('[aria-busy="true"]')) return
    const target = interactive ?? row
    if (disabled(target)) {
      // Keep focus on the heading during a refresh. The observer can still
      // focus this control if it becomes available before the user moves on.
      if (waitingFor !== target) {
        waitingFor = target
        highlight(row)
        row.scrollIntoView?.({ block: 'center' })
      }
      return
    }
    if (!target.matches(control) && !target.hasAttribute('tabindex')) target.tabIndex = -1
    cancelFocus()
    highlight(row)
    row.scrollIntoView?.({ block: 'center' })
    target.focus({ preventScroll: true })
  }
  pending = new MutationObserver(focusMatch)
  pending.observe(pane, { childList: true, subtree: true, attributeFilter: ['disabled', 'aria-disabled', 'aria-busy'] })
  document.addEventListener('focusin', cancelFocus)

  let highlighted: HTMLElement | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  function clearHighlight() {
    clearTimeout(timer)
    highlighted?.classList.remove('settings-found')
    highlighted = undefined
  }
  function highlight(row: HTMLElement) {
    clearHighlight()
    highlighted = row
    row.classList.add('settings-found')
    timer = setTimeout(clearHighlight, 2400)
  }
  focusMatch()
  return () => {
    cancelFocus()
    clearHighlight()
  }
}
