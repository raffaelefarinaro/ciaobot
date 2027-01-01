import type { Meta, StoryObj } from '@storybook/vue3-vite'
import { expect } from 'storybook/test'
import { defineComponent, h, onBeforeUnmount, onMounted, ref } from 'vue'
import SettingsView from '../components/SettingsView.vue'
import { openUsageRoute } from './homeTodayStatsFixture'
import { appearanceFixturePayload, seedAppearance } from './appearanceFixture'
import { assertNoFixtureViolations, type FixtureRoute } from './fixtureBoundary'
import { mountConnected, type ConnectedFixture } from './mountConnected'
import { held, json, route, seedWorkspace, WORKSPACE } from './settingsAccessFixture'

const meta = {
  id: 'settings-pages',
  title: 'Settings/Pages',
  component: SettingsView,
  tags: ['!autodocs'],
  parameters: { docs: { disable: true, story: { inline: false } }, controls: { disable: true } },
} satisfies Meta<typeof SettingsView>
export default meta
type Story = StoryObj<typeof meta>

const read = (path: string, body: unknown) => route('GET', path, () => json(body))
const emptyRoute = defineComponent({ render: () => null })
const workspace = { name: WORKSPACE, vault_root: '/storybook/alpha', default_provider: 'claude' }
const workspaces = read('/api/workspaces', { workspaces: [workspace], primary: WORKSPACE })
const routines = read('/api/settings/routines', {
  model_options: { anthropic: [] },
  workspace_context: { workspace_root: '/storybook', vault_root: workspace.vault_root },
})
const providers = read('/api/settings/providers', { connections: {
  claude: { name: 'claude', label: 'Claude Code', state: 'ready', ok: true, auth: 'ok', command: 'claude', mcp_command: 'claude', mcp_slash: '/mcp' },
  opencode: { name: 'opencode', label: 'OpenCode', state: 'not_installed', ok: false, command: 'opencode' },
} })
const hostTerminal = read('/api/host/terminal', { available: false, actions: [] })
const appearance = appearanceFixturePayload({ color_theme: 'nord' })
const asset = {
  name: 'review-notes', description: 'Review open questions in meeting notes.',
  source: `${WORKSPACE}/review-notes.md`, scope: 'custom', editable: true,
  path: '/storybook/alpha/review-notes.md', vault_path: 'review-notes.md', content: 'Look for open questions.',
}
const assets = read(`/api/agent-assets?workspace=${WORKSPACE}`, {
  health: { status: 'ok', checks: [] },
  subagents: [asset],
  commands: [{ ...asset, argument_hint: '' }],
})

function page(tab: string, title: string, routes: FixtureRoute[] = [], width?: number): Story {
  const path = tab.startsWith('#') ? `/settings${tab}` : `/settings/${tab}`
  return {
    parameters: { fixture: { routes } },
    render: () => defineComponent({
      setup() {
        const host = ref<HTMLElement>()
        let fixture: ConnectedFixture | undefined
        let restoreAppearance: (() => void) | undefined
        onMounted(() => {
          if (tab === '#appearance') restoreAppearance = seedAppearance(appearance)
          fixture = mountConnected(host.value!, {
            component: SettingsView,
            entry: { path: '/settings/:tab?', location: path },
            routerRoutes: [{ path: '/', component: emptyRoute }],
            seed: seedWorkspace,
          })
        })
        onBeforeUnmount(() => {
          fixture?.dispose()
          restoreAppearance?.()
        })
        return () => h('div', {
          ref: host,
          style: { container: 'chat-pane / inline-size', height: 'min(840px, 100dvh)', maxWidth: width ? `${width}px` : undefined },
        })
      },
    }),
    play: async ({ canvas }) => {
      expect(await canvas.findByRole('heading', { level: 1, name: new RegExp(`^${title}`) })).toBeVisible()
      expect(canvas.queryByRole('complementary', { name: 'About this page' })).toBeNull()
      assertNoFixtureViolations()
    },
  }
}

const healthRoutes = [
  read('/api/workspace-health', { status: 'ok', checks: [] }),
  read('/api/housekeeping', { actions: [] }),
]
const generalRoutes = [
  openUsageRoute(WORKSPACE),
  read('/api/package/status', { mode: 'dev', current_version: '2.0.0', latest_version: '2.0.1', update_available: true }),
  read('/api/service/login', { supported: true, installed: true, enabled: true, can_change: true }),
  read('/api/settings/keyboard', { keyboard_shortcuts: {}, keyboard_send_mode: 'modifier', revision: 'storybook-1' }),
  read('/api/settings/appearance', appearance),
]
export const Updates: Story = page('#updates', 'Updates', generalRoutes)
export const UpdatesLoading: Story = page('#updates', 'Updates', [
  route('GET', '/api/package/status', held),
], 390)
const linuxRelease = {
  mode: 'uv_tool', current_version: '2.0.0', latest_version: '2.0.1', update_available: true,
  linux_update: { automatic: false, phase: 'idle', version: '' },
}
export const LinuxUpdates: Story = page('#updates', 'Updates', [
  read('/api/package/status', linuxRelease),
  read('/api/package/changelog', { commits: [{ subject: 'Keep chat drafts across restarts.' }] }),
  route('POST', '/api/package/linux-update', () => json({ error: 'Insufficient disk space.' }, 409)),
])
export const LinuxWaiting: Story = page('#updates', 'Updates', [
  read('/api/package/status', { ...linuxRelease, linux_update: { automatic: true, phase: 'waiting', version: '2.0.1' } }),
], 390)
export const Language: Story = page('#interface-language', 'Appearance & language', generalRoutes)
export const General: Story = page('#appearance', 'Appearance', generalRoutes)
export const GeneralNarrow: Story = page('#appearance', 'Appearance', generalRoutes, 390)
export const Devices: Story = page('devices', 'Devices & access', [
  read('/api/auth/settings', { password_configured: true, on_host: false }),
  read('/api/addresses', { port: 8443, addresses: [{ kind: 'trusted', url: 'https://storybook-alpha.example.invalid', secure: true, loopback: false }] }),
])
export const Providers: Story = page('providers', 'Providers', [
  providers, workspaces, routines, hostTerminal,
  read(`/api/models?workspace=${WORKSPACE}`, { models: [], providers: [] }),
])
const serverBaseRoutes = [
  routines, assets, ...healthRoutes, ...generalRoutes,
  read('/api/local/status', { git_repo: true, branch: 'develop', dirty: true, restart_only: false }),
  read('/api/workspace-move', { workspace_root: '/storybook', operation: null }),
]
const serverRoutes = [
  ...serverBaseRoutes,
  read('/api/server/health', {
    platform: 'linux', version: '2.3.1', cpu_percent: 12.5, uptime_seconds: 381600,
    memory: { used: 2113929216, total: 4294967296 }, disk: { used: 19327352832, total: 85899345920 },
    checks: [{ id: 'systemd', status: 'ok', label: 'System service', detail: 'Running' }],
    events: [{ time: '2026-12-27T09:30:00Z', level: 'info', message: 'Server started' }], alerts: [],
  }),
  read('/api/server/alerts', { enabled: false, available: true, web_push: true, latest: null }),
  read('/api/mac/management', { v: 1, host: 'other', available: false, reason: 'not_mac_host' }),
  read('/api/local/server-recovery/status', {
    supported: true, busy: false, busy_reason: '', restore_root: '/home/demo/Ciaobot Restore',
    min_password_chars: 12, max_password_chars: 512, max_archive_bytes: 524288000,
    backup_suffix: '.ciaobak', scope: {},
  }),
]
export const Advanced: Story = page('advanced', 'Server', serverRoutes)
export const ServerPhone: Story = page('advanced', 'Server', serverRoutes, 390)
export const ServerLoading: Story = page('advanced', 'Server', [
  route('GET', '/api/server/health', held), route('GET', '/api/server/alerts', held),
  route('GET', '/api/local/server-recovery/status', held), route('GET', '/api/mac/management', held),
  ...serverBaseRoutes,
], 390)
const workspaceRoutes = [
  ...healthRoutes, read('/api/local/backup', { state: 'not_configured', enabled: false }),
  workspaces, routines, read('/api/workspaces/archived', { archived: [] }),
  read(`/api/models?workspace=${WORKSPACE}`, { models: [], providers: [] }),
  read(`/api/workspaces/${WORKSPACE}/shared-brains`, { shared_brains: [], revision: 'storybook-1' }),
]
export const Workspace: Story = page('workspace', 'General', workspaceRoutes)
export const Models: Story = page('workspace#settings-chats-and-models', 'Chats & models', workspaceRoutes)
export const Brains: Story = page('workspace#settings-shared-brains', 'Shared brains', workspaceRoutes)
const skills = read(`/api/admin/skills?workspace=${WORKSPACE}`, { skills: [{ ...asset, label: 'custom', installed_targets: [] }] })
const commands = read(`/api/commands?workspace=${WORKSPACE}`, { commands: [] })
export const Extensions: Story = page('extensions#skills', 'Skills', [
  hostTerminal, skills, assets, commands, providers,
])
export const ExtensionsSkillsReadFailed: Story = page('extensions#skills', 'Skills', [
  hostTerminal, assets, commands, providers,
  route('GET', `/api/admin/skills?workspace=${WORKSPACE}`, () => json({ error: 'Synthetic read failure' }, 503)),
])
