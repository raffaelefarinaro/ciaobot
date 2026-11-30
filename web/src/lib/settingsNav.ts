// Ciaobot settings, the install-wide workspace registry, and the active
// workspace's settings. /settings remains the General tab.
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
    { to: '/settings/appearance', label: 'Appearance' },
    { to: '/settings/access', label: 'Access & devices' },
    { to: '/settings/providers', label: 'Providers' },
    { to: '/settings/keyboard', label: 'Keyboard shortcuts' },
  ] },
  { id: 'workspace', label: null, items: [
    { to: '/settings/workspace', label: 'Overview' },
    { to: '/settings/skills', label: 'Skills' },
    { to: '/settings/subagents', label: 'Subagents' },
    { to: '/settings/commands', label: 'Commands' },
    { to: '/settings/mcp', label: 'MCP servers' },
  ] },
]

export const WORKSPACES_NAV: SettingsNavItem = { to: '/settings/workspaces', label: 'Workspaces' }
export const WORKSPACE_HEALTH_ROUTE = '/settings/workspace#workspace-health'
export const SETTINGS_RESOURCES = [
  { label: 'What can Ciaobot do?', href: 'https://www.raffaelefarinaro.com/ciaobot/features.html' },
  { label: 'Tool pairing', href: 'https://www.raffaelefarinaro.com/ciaobot/companions.html' },
  { label: 'Open source releases', href: 'https://github.com/raffaelefarinaro/ciaobot/releases' },
] as const
export const SETTINGS_NAV: readonly SettingsNavItem[] = [
  ...SETTINGS_NAV_GROUPS[0].items, WORKSPACES_NAV, ...SETTINGS_NAV_GROUPS[1].items,
]

// The label of the tab a settings path shows, for the pane header. A path
// outside the list (an old or unknown tab) falls back to "Settings".
export function settingsTabLabel(path: string): string {
  return SETTINGS_NAV.find(item => item.to === path)?.label ?? 'Settings'
}
