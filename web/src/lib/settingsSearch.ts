import { shallowRef } from 'vue'
import { t } from '../i18n'
import { useHousekeepingStore } from '../stores/housekeeping'
import { useProjectStore } from '../stores/projects'
import { api } from './api'
import { claudeTrimDomId } from './claudeTrim'
import { SHORTCUT_LABELS } from './keyboardShortcuts'
import { readMacAppSettings, type MacAppSettings } from './macAppSettings'
import { nativeAppForDevice } from './nativeApps'
import { packageUpdatable } from './packageUpdate'
import { isMissingInstall } from './providerState'
import { isDesktopClient, isIosClient, isNativeMobileClient, isPhone } from './pwaPlatform'
import { SETTINGS_RESOURCES, visibleSettingsGroups } from './settingsNav'
import type { LocalStatus, PackageStatus, ProviderConfigSettings, RoutineSettings, SkillInventoryItem } from './types'
import { dictationHandler, hasVoiceModels } from './voiceModelBridge'
import { workspaceLabel } from './workspaceLabel'

export type SearchControl = [label: string, selector: string, aliases?: string]
export type SearchIndex = Record<string, SearchControl[]>

// Facts only an open Settings page knows: unsaved edits, and which provider
// cards show their defaults. Everything else is read by `loadSettingsDetails`.
export const settingsPane = shallowRef<{ unsaved: () => boolean; showsDefaults: (provider: string) => boolean } | null>(null)

// Selectors are authored here, never read from the query or URL. Read native
// capabilities without invoking a permission prompt or starting a provider.
export function settingsControls(mac: MacAppSettings | null, details: SearchIndex = {}): SearchIndex {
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
  if (dictationHandler()) index.voice.push(['Dictation', 'section[aria-labelledby="dictation-title"]', androidClient ? 'Android' : 'Apple'], ['Fluid Speech Pro', '#dictation-picker, [data-dictation-op="download"]', 'Download'], ['Cohere Nano', '#dictation-picker', 'Download'])
  if (mac?.newChatShortcut) index.keyboard.unshift(['New chat from anywhere', '#mac-global-shortcut', 'New chat shortcut global quick entry hotkey'])
  if (mac?.hideDockIcon != null) index.mac.push(['Hide Dock icon', '#mac-dock-detail'])
  if (mac?.keepAwake != null) index.mac.push(['Keep this Mac awake', '#mac-awake-detail'])
  if (mac?.widgetWorkspace) index.mac.push(['Widget workspace', '.widget-row'])
  if (mac?.updates) index.updates.unshift(['Check for Updates…', '.mac-updates-actions'], ['Install Updates Automatically', '.mac-updates-switch'])
  for (const id of ['skills', 'commands', 'subagents']) {
    index[id].push(['Ask Ciao to write one', `#${id} .settings-card-header-actions .set-link`])
  }
  for (const [id, rows] of Object.entries(details)) index[id].push(...rows)
  // Aliases match in the interface language too; the English words keep working.
  for (const rows of Object.values(index)) {
    for (const row of rows) {
      const words = row[2] && t(row[2])
      if (words && words !== row[2]) row[2] += ` ${words}`
    }
  }
  return index
}

export type SettingResult = {
  id: string
  label: string
  context: string
  to: string
  section: string
  selector: string
  /** A help link that leaves the app. */
  external?: boolean
}

export async function readMacControls(): Promise<MacAppSettings | null> {
  return isDesktopClient() ? readMacAppSettings() : null
}

/** Sections and controls matching every word of the query, or all sections without one. */
export function searchSettings(query: string, workspace: string, index: SearchIndex): SettingResult[] {
  const term = query.trim().toLocaleLowerCase()
  const words = term.split(/\s+/)
  const matches = (text: string) => words.every(word => text.toLocaleLowerCase().includes(word))
  const results = visibleSettingsGroups(workspace).flatMap(group => {
    const rows = group.items.flatMap((entry): SettingResult[] => {
      const row = { to: entry.to, section: entry.id }
      const hits = term ? (index[entry.id] ?? []).flatMap(([key, selector, aliases]) => {
        const label = t(key)
        return matches(`${label} ${key} ${aliases ?? ''}`)
          ? [{ ...row, id: `${entry.id}:${selector}:${key}`, label, context: `${group.title} › ${entry.label}`, selector }] : []
      }) : []
      if (hits.length) return hits
      return matches(`${group.title} ${entry.label} ${entry.name}`)
        ? [{ ...row, id: entry.id, label: entry.label, context: group.title, selector: '' }] : []
    })
    if (group.id === 'help') {
      for (const { label, href } of SETTINGS_RESOURCES) {
        if (matches(label)) rows.push({ id: href, label, context: group.title, to: href, section: '', selector: '', external: true })
      }
    }
    return rows
  })
  // A name match outranks a match in a control's hidden search words.
  const named = (row: SettingResult) => Number(row.label.toLocaleLowerCase().includes(term))
  return results.sort((a, b) => named(b) - named(a))
}

/** Read the capabilities that add controls. Only GETs the Settings pages already
 *  make: searching never refreshes a model list or writes. A source that fails
 *  leaves its own rows out. */
export async function loadSettingsDetails(workspace: string): Promise<{ rows: SearchIndex; failed: boolean }> {
  const scope = `?workspace=${encodeURIComponent(workspace)}`
  let failed = false
  async function read<T>(path: string): Promise<T | null> {
    try {
      const value = await api.get<T & { error?: string }>(path)
      if (value && typeof value === 'object') return value
    } catch { /* Reported through `failed`. */ }
    failed = true
    return null
  }
  const [registry, routines, providers, skills, assets, auth, local, status] = await Promise.all([
    read<{ primary?: string }>('/api/workspaces'),
    read<RoutineSettings>('/api/settings/routines'),
    read<ProviderConfigSettings>('/api/settings/providers'),
    read<{ skills?: SkillInventoryItem[] }>(`/api/admin/skills${scope}`),
    read<{ subagents?: { name: string }[]; commands?: { name: string }[] }>(`/api/agent-assets${scope}`),
    read<{ on_host?: boolean }>('/api/auth/settings'),
    read<LocalStatus>('/api/local/status'),
    read<PackageStatus>('/api/package/status'),
  ])
  const store = useProjectStore()
  const housekeeping = useHousekeepingStore()
  const names = store.workspaces.map(item => item.name)
  const extra: SearchIndex = {
    workspace: [], workspaces: [], advanced: [], providers: [], about: [], mcp: [],
    skills: [], subagents: [], commands: [], devices: [], health: [], updates: [],
  }
  for (const name of names) {
    if (/^[a-z0-9_-]+$/i.test(name)) extra.workspaces.push([workspaceLabel(name), `#workspace-row-${name}`, 'Workspace order reorder'])
  }
  if (settingsPane.value?.unsaved()) {
    extra.workspace.push(['Save changes', '.workspace-save'], ['Discard', '.workspace-discard'])
  }
  if (registry && names.length > 1 && workspace !== registry.primary) {
    extra.workspace.push(['Archive this workspace', '#settings-archive-this-workspace'])
  }
  if (auth) {
    if (!auth.on_host) extra.devices.push(['Current password', '#auth-current-password'])
    extra.devices.push(['New password', '#password [autocomplete="new-password"]'])
  }
  if (housekeeping.health?.status !== 'ok' && housekeeping.healthIssueCount) extra.health.push(['Fix issues', '#workspace-health-fix'])
  if (housekeeping.actions.some(action => action.id === 'github-star')) extra.about.push(['★ Star on GitHub', '.open-source-actions'])
  if (status?.linux_update) extra.updates.push(['Automatic updates', '#linux-auto', 'Linux'])
  if (packageUpdatable(status)) {
    extra.updates.push([`${t('Update to')} ${status?.latest_version}`, '#updates .settings-card-header-actions button', 'Release notes'])
  }
  // Settings numbers its rows within each list, in the order the engine sends.
  const assetRows = (list: unknown, prefix: string, slash = ''): SearchControl[] => Array.isArray(list)
    ? list.flatMap((item, i): SearchControl[] => typeof item?.name === 'string' ? [[`${slash}${item.name}`, `#asset-${prefix}-${i}`]] : []) : []
  const inventory = Array.isArray(skills?.skills) ? skills.skills : []
  extra.skills.push(...assetRows(inventory.filter(item => item?.label === 'custom'), 'customSkills'),
    ...assetRows(inventory.filter(item => item?.label === 'stock'), 'stockSkills'))
  extra.subagents.push(...assetRows(assets?.subagents, 'subagentAssets'))
  extra.commands.push(...assetRows(assets?.commands, 'commandAssets', '/'))
  if (routines?.workspace_context) extra.advanced.push(['Ciaobot folder', '#settings-ciaobot-folder'])
  if (status?.mode === 'bundled_app') {
    extra.advanced.push(['Mac remote administration', '#settings-mac-management', 'Keep awake sleep Start at sign-in Sparkle updates'])
  } else if (!isPhone()) extra.advanced.push(['Start at sign-in', '#settings-start-at-sign-in'])
  if (local?.restart_only === false) extra.advanced.push([local.git_repo ? 'Sync with Remote' : 'Git Snapshot', '#program-sync', 'Developer'])
  const connections = providers?.connections
  if (connections?.claude && connections.claude.state !== 'disabled' && names.includes(workspace) && store.claudeTrimOptions.length) {
    extra.providers.push(['Claude context trimming', '#settings-claude-context-trimming'], ['Extra denied tools', '.trim-extra'])
    for (const option of store.claudeTrimOptions) {
      extra.providers.push([option.label, `[aria-labelledby="${claudeTrimDomId(option.key)}-label"]`, 'Claude context trimming'])
    }
  }
  const rows = connections
    ? Object.entries(connections).map(([key, conn]) => ({ key, label: conn.label || key, conn }))
    : store.workspaceProviderOptions.map(p => ({ key: p.value, label: p.short_label || p.label, conn: null }))
  for (const { key, label, conn } of rows) {
    if (!/^[a-z0-9_-]+$/i.test(key)) continue
    if (conn?.mcp_command) extra.mcp.push([t('Open MCP settings in {provider}').replace('{provider}', () => label), `#mcp-${key}`])
    if (!conn) extra.providers.push([label, `#connection-${key}`])
    else {
      extra.providers.push([`${conn.state === 'disabled' ? t('Enable') : t('Disable')} ${label}`, `#connection-${key} .provider-action`])
      if (conn.state === 'disabled') continue
      extra.providers.push([`${t('Verify')} ${label}`, `#connection-${key} [aria-describedby="provider-verify-note"]`])
      if (key !== 'opencode' && !isMissingInstall(conn.state) && conn.command && conn.auth !== 'unsupported_version') {
        extra.providers.push([`${conn.ok ? t('Reconnect') : t('Connect')} ${label}`, `#connection-${key} .provider-disclosure`])
      }
      if (settingsPane.value && !settingsPane.value.showsDefaults(key)) continue
    }
    for (const [name, field] of [['Default model', 'model'], ['Permission mode', 'permission'], ['Default thinking', 'thinking'], ['Session insights', 'insights']]) {
      extra.providers.push([`${label} · ${t(name)}`, `#connection-${key} [data-default="${field}"]`, name])
    }
  }
  return { rows: extra, failed }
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
