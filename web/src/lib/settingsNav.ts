import { t } from '../i18n'

// Ciaobot settings and the active workspace's settings. /settings remains the
// General tab.
export type SettingsNavItem = { readonly to: string; readonly label: string }
export type SettingsNavGroup = {
  readonly id: 'engine' | 'workspace'
  // null: the sidebar shows the active workspace's name and tile instead.
  readonly label: string | null
  readonly items: readonly SettingsNavItem[]
}

export const SETTINGS_NAV_GROUPS: readonly SettingsNavGroup[] = [
  { id: 'engine', label: 'Ciaobot', items: [
    { to: '/settings', get label() { return t('General') } },
    { to: '/settings/devices', get label() { return t('Devices') } },
    { to: '/settings/providers', get label() { return t('Providers') } },
    { to: '/settings/advanced', get label() { return t('Advanced') } },
  ] },
  { id: 'workspace', label: null, items: [
    { to: '/settings/workspace', get label() { return t('Workspace') } },
    { to: '/settings/extensions', get label() { return t('Extensions') } },
  ] },
]

export const SETTINGS_NAV: readonly SettingsNavItem[] = SETTINGS_NAV_GROUPS.flatMap(group => group.items)

/** The sections of the Extensions page, in page order. Each id is the
 *  section's anchor and the hash an old per-type address redirects to. */
export const EXTENSION_SECTIONS = [
  { id: 'skills', get label() { return t('Skills') } },
  { id: 'subagents', get label() { return t('Subagents') } },
  { id: 'commands', get label() { return t('Commands') } },
  { id: 'mcp', get label() { return t('MCP servers') } },
] as const
export type ExtensionSectionId = typeof EXTENSION_SECTIONS[number]['id']

// Settings scrolling and in-app Markdown navigation share these destinations.
export const TAB_ANCHORS: Record<string, string[]> = {
  home: ['#install-app', '#updates', '#settings-this-mac', '#appearance', '#settings-keyboard-shortcuts'],
  devices: ['#other-devices', '#password'],
  advanced: ['#restart-host', '#voice-models', '#settings-source-checkout'],
  workspace: ['#workspace-health', '#settings-memory-backup'],
  extensions: EXTENSION_SECTIONS.map(section => `#${section.id}`),
}

// The label of the tab a settings path shows, for the pane header. A path
// outside the list (an old or unknown tab) falls back to "Settings".
export function settingsTabLabel(path: string): string {
  return SETTINGS_NAV.find(item => item.to === path)?.label ?? t('Settings')
}

export const WORKSPACE_HEALTH_ROUTE = '/settings/workspace#workspace-health'
export const SETTINGS_RESOURCES = [
  { get label() { return t('What can Ciaobot do?') }, href: 'https://www.raffaelefarinaro.com/ciaobot/features.html' },
  { get label() { return t('Tool pairing') }, href: 'https://www.raffaelefarinaro.com/ciaobot/companions.html' },
  { get label() { return t('Open source releases') }, href: 'https://github.com/raffaelefarinaro/ciaobot/releases' },
] as const
