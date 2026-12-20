import { t } from '../i18n'
import type { AppIconName } from '../components/AppIcon.vue'

type Scope = 'device' | 'install' | 'workspace' | 'providers' | 'host' | 'all' | 'about'

function item(id: string, to: string, name: string, icon: AppIconName, scope: Scope, keywords: string[]) {
  const [path] = to.split('#')
  const tab = path.slice('/settings/'.length) || 'home'
  return { id, to, path, tab, get label() { return t(name) }, icon, scope, keywords }
}

export const WORKSPACE_HEALTH_ROUTE = '/settings/workspace#workspace-health'
export const SETTINGS_NAV_GROUPS = [
  { id: 'preferences', get label() { return t('Preferences') }, items: [
    item('appearance', '/settings#appearance', 'Appearance', 'spark', 'install', ['Theme', 'Font size', 'Text size', 'Light', 'Dark', 'Text contrast', 'Custom colours', 'Colors', 'Body font']),
    item('notifications', '/settings#settings-notifications', 'Notifications', 'activity', 'device', ['Chat notifications', 'Sound', 'Push']),
    item('language', '/settings#interface-language', 'Language', 'doc', 'device', ['Interface language']),
    item('keyboard', '/settings#settings-keyboard-shortcuts', 'Keyboard shortcuts', 'terminal', 'install', ['Send with Enter', 'Recent chats', 'Key bindings']),
    item('voice', '/settings/advanced#voice-models', 'Voice', 'activity', 'device', ['Voice models', 'Dictation', 'Fluid Speech Pro', 'Download', 'Apple']),
  ] },
  { id: 'tools', get label() { return t('AI & tools') }, items: [
    item('providers', '/settings/providers', 'Providers', 'model', 'providers', ['Claude Code', 'OpenCode', 'Codex', 'Antigravity', 'Models', 'Effort', 'Permissions', 'Claude context trimming']),
    item('skills', '/settings/extensions#skills', 'Skills', 'skill', 'workspace', ['Installed skills', 'New skill', 'Upload zip']),
    item('mcp', '/settings/extensions#mcp', 'MCP servers', 'plug', 'workspace', ['CLI', 'Connectors']),
    item('subagents', '/settings/extensions#subagents', 'Subagents', 'comment', 'workspace', ['New subagent']),
    item('commands', '/settings/extensions#commands', 'Commands', 'code', 'workspace', ['Slash commands', 'New command']),
  ] },
  { id: 'workspace', get label() { return t('Workspace') }, items: [
    item('workspace', '/settings/workspace', 'General', 'folder', 'workspace', ['Workspace name', 'Accent', 'Archive this workspace', 'Shared brains', 'Chats and models', 'Default harness', 'Default model', 'Thinking', 'Permission mode', 'Session insights']),
    item('backup', '/settings/workspace#settings-memory-backup', 'Memory & backup', 'doc', 'all', ['Memory backup', 'GitHub', 'Snapshot']),
    item('health', WORKSPACE_HEALTH_ROUTE, 'Workspace health', 'check', 'all', ['Scan', 'Vault', 'Health issues']),
  ] },
  { id: 'system', get label() { return t('System') }, items: [
    item('devices', '/settings/devices', 'Devices & access', 'shield', 'host', ['Password', 'Pair a device', 'iPhone', 'HTTPS', 'Wi-Fi', 'Install app']),
    item('workspaces', '/settings/workspace#settings-all-workspaces', 'Workspaces', 'folder', 'all', ['New workspace', 'Archived workspaces', 'Restore', 'Reorder']),
    item('updates', '/settings#updates', 'Updates', 'refresh', 'host', ['Check for updates', 'Install Updates Automatically', 'Release notes', 'Version']),
    item('advanced', '/settings/advanced', 'Advanced', 'terminal', 'host', ['Start at sign-in', 'Show in menu bar', 'Hide Dock icon', 'Keep this Mac awake', 'New chat shortcut', 'Widget workspace', 'Restart host', 'Developer', 'Ciaobot folder', 'Deploy', 'Source checkout']),
    item('about', '/settings#settings-open-source', 'About Ciaobot', 'question', 'about', ['Open source', 'What can Ciaobot do?', 'Star on GitHub', 'Tool pairing']),
  ] },
]

export const SETTINGS_NAV = SETTINGS_NAV_GROUPS.flatMap(group => group.items)

// Keys stay in the source language even when the displayed match is translated.
export const SETTINGS_SEARCH_TARGETS: Record<string, string> = {
  'Voice models': '[aria-labelledby="voice-models-title"]', Dictation: '#dictation-title', 'Fluid Speech Pro': '#dictation-title',
  'Font size': '#font-size', 'Text size': '#font-size', 'Text contrast': '#text-contrast',
  'Body font': '#body-font', 'Custom colours': '#custom-colours', Colors: '#custom-colours',
  Password: '#password input', 'Install app': '#install-app',
  'Wi-Fi': '#settings-other-ways-in, #settings-same-wi-fi-in-a-browser',
  'Workspace name': '#workspace-name-input', Accent: '#settings-workspace .set-subrow',
  'Archive this workspace': '#settings-archive-this-workspace', 'Shared brains': '#settings-shared-brains',
  'Chats and models': '#settings-chats-and-models', 'Default harness': '#default-harness',
  'Default model': '#default-model', Thinking: '#workspace-thinking',
  'Permission mode': '#workspace-permission', 'Session insights': '#workspace-insights',
  'Archived workspaces': '#archived-workspaces-title', Restore: '#archived-workspaces-title',
  'New workspace': '#settings-all-workspaces .settings-card-header-actions button',
  'Install Updates Automatically': '.mac-updates-switch',
  'Show in menu bar': '[aria-describedby="mac-menu-bar-detail"]',
  'Hide Dock icon': '[aria-describedby="mac-dock-detail"]',
  'Keep this Mac awake': '[aria-describedby="mac-awake-detail"]',
  'Widget workspace': '[aria-labelledby="mac-widget-title"]',
  'New chat shortcut': '[aria-describedby="mac-new-chat-shortcut-detail"]',
  'Start at sign-in': '#settings-this-mac, #settings-start-at-sign-in',
  'Restart host': '#restart-host', Deploy: '#restart-host', 'Ciaobot folder': '#settings-ciaobot-folder',
  Developer: '.developer-toggle', 'Source checkout': '.developer-toggle',
  'Claude context trimming': '#settings-claude-context-trimming summary',
  'Open source': '#settings-open-source', 'Star on GitHub': '#settings-open-source',
}

// Keep bookmarked hashes and query strings intact. Bare parent paths select
// their first section; links to individual controls select their owner.
export function settingsSection(path: string, hash = '') {
  const base = path === '/settings/home' ? '/settings' : path
  const alias: Record<string, string> = {
    '#new-workspace': 'workspaces', '#settings-what-can-ciaobot-do': 'about',
    '#install-app': 'devices', '#settings-this-mac': 'advanced', '#settings-start-at-sign-in': 'advanced',
  }
  return SETTINGS_NAV.find(entry => entry.to === base + hash || entry.id === alias[hash])
    ?? SETTINGS_NAV.find(entry => entry.to === base)
    ?? SETTINGS_NAV.find(entry => entry.path === base)
    ?? SETTINGS_NAV[0]
}

export const EXTENSION_SECTIONS = [
  { id: 'skills', get label() { return t('Skills') } },
  { id: 'subagents', get label() { return t('Subagents') } },
  { id: 'commands', get label() { return t('Commands') } },
  { id: 'mcp', get label() { return t('MCP servers') } },
] as const
export type ExtensionSectionId = typeof EXTENSION_SECTIONS[number]['id']

// Settings scrolling and in-app Markdown navigation share these destinations.
export const TAB_ANCHORS: Record<string, string[]> = {
  home: ['#install-app', '#updates', '#appearance', '#settings-keyboard-shortcuts'],
  devices: ['#other-devices', '#password'],
  advanced: ['#settings-this-mac', '#restart-host', '#voice-models', '#settings-source-checkout'],
  workspace: ['#workspace-health', '#settings-memory-backup'],
  extensions: EXTENSION_SECTIONS.map(section => `#${section.id}`),
}

// The label of the tab a settings path shows, for the pane header. A path
// outside the list (an old or unknown tab) falls back to "Settings".
export function settingsTabLabel(path: string): string {
  return (SETTINGS_NAV.find(item => item.to === path)
    ?? SETTINGS_NAV.find(item => item.path === path))?.label ?? t('Settings')
}

export const SETTINGS_RESOURCES = [
  { get label() { return t('What can Ciaobot do?') }, href: 'https://www.raffaelefarinaro.com/ciaobot/features.html' },
  { get label() { return t('Tool pairing') }, href: 'https://www.raffaelefarinaro.com/ciaobot/companions.html' },
  { get label() { return t('Open source releases') }, href: 'https://github.com/raffaelefarinaro/ciaobot/releases' },
] as const
