import { t } from '../i18n'
import type { AppIconName } from '../components/AppIcon.vue'
import { isDesktopClient, isPhone } from './pwaPlatform'
import { dictationHandler, hasVoiceModels } from './voiceModelBridge'

type Scope = 'device' | 'install' | 'workspace' | 'providers' | 'host' | 'all' | 'about'

function item(id: string, to: string, name: string, icon: AppIconName, scope: Scope) {
  const [path] = to.split('#')
  const tab = path.slice('/settings/'.length) || 'home'
  return { id, to, path, tab, name, get label() { return t(name) }, icon, scope }
}

export const WORKSPACE_HEALTH_ROUTE = '/settings/workspace#workspace-health'
export const SETTINGS_NAV_GROUPS = [
  { id: 'preferences', get label() { return t('Preferences') }, items: [
    item('appearance', '/settings#appearance', 'Appearance & language', 'spark', 'install'),
    item('notifications', '/settings#settings-notifications', 'Notifications', 'activity', 'device'),
    item('keyboard', '/settings#settings-keyboard-shortcuts', 'Keyboard shortcuts', 'terminal', 'install'),
    item('voice', '/settings/advanced#voice-models', 'Voice', 'activity', 'device'),
    item('mac', '/settings/advanced#settings-this-mac', 'This Mac', 'terminal', 'device'),
  ] },
  { id: 'tools', get label() { return t('AI & tools') }, items: [
    item('providers', '/settings/providers', 'Providers', 'model', 'providers'),
    item('skills', '/settings/extensions#skills', 'Skills', 'skill', 'workspace'),
    item('mcp', '/settings/extensions#mcp', 'Connections (MCP)', 'plug', 'workspace'),
    item('subagents', '/settings/extensions#subagents', 'Subagents', 'comment', 'workspace'),
    item('commands', '/settings/extensions#commands', 'Slash commands', 'code', 'workspace'),
  ] },
  { id: 'workspace', get label() { return t('Workspace') }, items: [
    item('workspace', '/settings/workspace', 'General', 'folder', 'workspace'),
    item('models', '/settings/workspace#settings-chats-and-models', 'Chats & models', 'model', 'workspace'),
    item('brains', '/settings/workspace#settings-shared-brains', 'Shared brains', 'folder', 'workspace'),
  ] },
  { id: 'system', get label() { return t('System') }, items: [
    item('workspaces', '/settings/workspace#settings-all-workspaces', 'Manage workspaces', 'folder', 'all'),
    item('devices', '/settings/devices', 'Devices & access', 'shield', 'host'),
    item('backup', '/settings/workspace#settings-memory-backup', 'Backup', 'doc', 'all'),
    item('health', WORKSPACE_HEALTH_ROUTE, 'Workspace health', 'check', 'all'),
    item('updates', '/settings#updates', 'Updates', 'refresh', 'host'),
    item('advanced', '/settings/advanced', 'Server', 'terminal', 'host'),
  ] },
  { id: 'help', get label() { return t('Help & resources') }, items: [
    item('about', '/settings#settings-open-source', 'About Ciaobot', 'question', 'about'),
  ] },
]

/** The groups and sections this device offers, with the workspace named in its group. */
export function visibleSettingsGroups(workspace: string) {
  return SETTINGS_NAV_GROUPS.map(group => ({
    id: group.id,
    title: group.id === 'workspace' && workspace ? `${group.label} · ${workspace}` : group.label,
    items: group.items.filter(({ id }) => {
      if (id === 'mac') return isDesktopClient()
      if (id === 'keyboard') return !isPhone()
      return id !== 'voice' || hasVoiceModels() || !!dictationHandler()
    }),
  }))
}

export const SETTINGS_NAV = SETTINGS_NAV_GROUPS.flatMap(group => group.items)

// Keep bookmarked hashes and query strings intact. Bare parent paths select
// their first section; links to individual controls select their owner.
export function settingsSection(path: string, hash = '') {
  const base = path === '/settings/home' ? '/settings' : path
  const alias: Record<string, string> = {
    '#new-workspace': 'workspaces', '#settings-what-can-ciaobot-do': 'about',
    '#install-app': 'devices', '#interface-language': 'appearance', '#home-usage': 'appearance',
    '#settings-this-mac': 'mac', '#settings-start-at-sign-in': 'advanced',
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

// Settings scrolling and in-app Markdown navigation share these destinations.
export const TAB_ANCHORS: Record<string, string[]> = {
  home: ['#interface-language', '#home-usage', '#settings-what-can-ciaobot-do', '#install-app', '#updates', '#appearance', '#settings-keyboard-shortcuts'],
  devices: ['#other-devices', '#password'],
  advanced: ['#settings-start-at-sign-in', '#settings-this-mac', '#restart-host', '#voice-models', '#settings-source-checkout'],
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
  { get label() { return t('Documentation') }, href: 'https://www.raffaelefarinaro.com/ciaobot/features.html' },
  { get label() { return t('Tool pairing') }, href: 'https://www.raffaelefarinaro.com/ciaobot/companions.html' },
  { get label() { return t('Open source releases') }, href: 'https://github.com/raffaelefarinaro/ciaobot/releases' },
] as const
