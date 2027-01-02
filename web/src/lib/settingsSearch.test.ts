// @vitest-environment jsdom
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useProjectStore } from '../stores/projects'
import { loadSettingsDetails, readMacControls, searchSettings, settingsControls, settingsPane } from './settingsSearch'
import { visibleSettingsGroups } from './settingsNav'

const { get } = vi.hoisted(() => ({ get: vi.fn() }))
vi.mock('./api', () => ({ api: { get } }))

let replies: Record<string, unknown>
beforeEach(() => {
  setActivePinia(createPinia())
  const store = useProjectStore()
  store.workspaces = ['home', 'studio'].map(name => ({ name, vault_root: name, default_provider: 'claude' }))
  store.activeWorkspace = 'studio'
  replies = {
    '/api/workspaces': { primary: 'home' }, '/api/settings/routines': {}, '/api/settings/providers': { connections: {} },
    '/api/admin/skills': { skills: [] }, '/api/agent-assets': { subagents: [], commands: [] },
    '/api/auth/settings': { on_host: true }, '/api/local/status': { restart_only: true }, '/api/package/status': {},
  }
  get.mockImplementation(async (url: string) => {
    const reply = replies[url.split('?')[0]]
    if (reply instanceof Error) throw reply
    return reply
  })
})
afterEach(() => { vi.unstubAllGlobals(); settingsPane.value = null })

const labels = (query: string, index = settingsControls(null)) => searchSettings(query, 'Studio', index).map(row => row.label)

it('lists every visible section without a query', () => {
  const rows = searchSettings('', 'Studio', settingsControls(null))
  const sections = visibleSettingsGroups('Studio').flatMap(group => group.items.map(item => item.id))
  expect(rows.filter(row => !row.external).map(row => row.section)).toEqual(sections)
  expect(rows.find(row => row.section === 'models')).toMatchObject({ context: 'Workspace · Studio', selector: '' })
})

it('finds controls by name, alias and section, with the section as context', () => {
  const font = searchSettings('  FoNT  ', 'Studio', settingsControls(null))
  expect(font).toHaveLength(4)
  expect(font[0]).toMatchObject({ label: 'Font size', context: 'Preferences › Appearance & language', to: '/settings#appearance', selector: '#font-size' })
  for (const term of ['Default harness', 'Thinking', 'Permission mode', 'Session insights']) expect(labels(term)).toContain(term)
  expect(labels('solarized')).toEqual(['Colour theme'])
  expect(labels('subagents')).toContain('Subagents')
  expect(searchSettings('documentation', '', {})[0]).toMatchObject({ external: true, label: 'Documentation' })
  expect(labels('zzz')).toEqual([])
})

it('offers Mac controls only where the app reports them', async () => {
  const terms = ['Keep this Mac awake', 'Hide Dock icon', 'Widget workspace']
  for (const term of [...terms, 'Show in menu bar', 'New chat from anywhere']) expect(labels(term)).toEqual([])
  vi.stubGlobal('__CIAOBOT_DESKTOP__', true)
  vi.stubGlobal('webkit', { messageHandlers: { ciaobotAppSettings: { postMessage: async () => ({
    v: 1, notifications: null, keepAwake: false, hideDockIcon: true, widgetWorkspace: { choices: ['home'], selected: null },
  }) } } })
  const index = settingsControls(await readMacControls())
  for (const term of terms) expect(labels(term, index)).toEqual([term])
  for (const term of ['New chat from anywhere', 'Install Updates Automatically']) expect(labels(term, index)).toEqual([])
})

it('reads the rows that depend on the engine and the workspace', async () => {
  replies['/api/auth/settings'] = { on_host: false }
  replies['/api/local/status'] = { restart_only: false, git_repo: true }
  replies['/api/admin/skills'] = { skills: [{ name: 'stock-one', label: 'stock' }, { name: 'monthly-summary', label: 'custom' }] }
  replies['/api/agent-assets'] = { subagents: [{ name: 'reviewer' }], commands: [{ name: 'brief' }] }
  replies['/api/settings/providers'] = { connections: {
    claude: { label: 'Claude', state: 'connected', ok: true, command: 'claude', mcp_command: 'claude mcp' },
    codex: { label: 'Codex', state: 'disabled' },
  } }
  const { rows, failed } = await loadSettingsDetails('studio')
  expect(failed).toBe(false)
  const index = settingsControls(null, rows)
  expect(searchSettings('monthly-summary', '', index)[0]).toMatchObject({ section: 'skills', selector: '#asset-customSkills-0' })
  for (const label of ['reviewer', '/brief', 'Current password', 'Sync with Remote', 'Archive this workspace',
    'Open MCP settings in Claude', 'Claude · Default model', 'Enable Codex']) expect(labels(label, index)).toContain(label)
  expect(labels('Codex · Default model', index)).toEqual([])
  expect(labels('Save changes', index)).toEqual([])
  expect(get).toHaveBeenCalledWith('/api/admin/skills?workspace=studio')

  settingsPane.value = { unsaved: () => true, showsDefaults: () => false }
  const open = settingsControls(null, (await loadSettingsDetails('studio')).rows)
  expect(labels('Save changes', open)).toEqual(['Save changes'])
  expect(labels('Claude · Default model', open)).toEqual([])
})

it('keeps the other rows and reports the failure when one source cannot be read', async () => {
  replies['/api/admin/skills'] = new Error('offline')
  replies['/api/agent-assets'] = { subagents: [{ name: 'reviewer' }, null], commands: 'broken' }
  const { rows, failed } = await loadSettingsDetails('home')
  expect(failed).toBe(true)
  expect(rows.subagents).toEqual([['reviewer', '#asset-subagentAssets-0']])
  expect(rows.commands).toEqual([])
  expect(rows.workspace).toEqual([])
})
