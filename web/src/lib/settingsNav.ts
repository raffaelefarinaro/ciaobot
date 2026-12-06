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
    { to: '/settings', label: 'General' },
    { to: '/settings/devices', label: 'Devices' },
    { to: '/settings/providers', label: 'Providers' },
    { to: '/settings/advanced', label: 'Advanced' },
  ] },
  { id: 'workspace', label: null, items: [
    { to: '/settings/workspace', label: 'Workspace' },
    { to: '/settings/extensions', label: 'Extensions' },
  ] },
]

export const SETTINGS_NAV: readonly SettingsNavItem[] = SETTINGS_NAV_GROUPS.flatMap(group => group.items)

/** The sections of the Extensions page, in page order. Each id is the
 *  section's anchor and the hash an old per-type address redirects to. */
export const EXTENSION_SECTIONS = [
  { id: 'skills', label: 'Skills' },
  { id: 'subagents', label: 'Subagents' },
  { id: 'commands', label: 'Commands' },
  { id: 'mcp', label: 'MCP servers' },
] as const
export type ExtensionSectionId = typeof EXTENSION_SECTIONS[number]['id']

// The label of the tab a settings path shows, for the pane header. A path
// outside the list (an old or unknown tab) falls back to "Settings".
export function settingsTabLabel(path: string): string {
  return SETTINGS_NAV.find(item => item.to === path)?.label ?? 'Settings'
}

export const WORKSPACE_HEALTH_ROUTE = '/settings/workspace#workspace-health'
export const SETTINGS_RESOURCES = [
  { label: 'What can Ciaobot do?', href: 'https://www.raffaelefarinaro.com/ciaobot/features.html' },
  { label: 'Tool pairing', href: 'https://www.raffaelefarinaro.com/ciaobot/companions.html' },
  { label: 'Open source releases', href: 'https://github.com/raffaelefarinaro/ciaobot/releases' },
] as const
