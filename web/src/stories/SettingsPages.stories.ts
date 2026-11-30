import type { Meta, StoryObj } from '@storybook/vue3-vite'
import { expect, within } from 'storybook/test'
import { defineComponent, h, onBeforeUnmount, onMounted, ref } from 'vue'
import SettingsView from '../components/SettingsView.vue'
import { appearanceFixturePayload, seedAppearance } from './appearanceFixture'
import { assertNoFixtureViolations, type FixtureRoute } from './fixtureBoundary'
import { mountConnected, type ConnectedFixture } from './mountConnected'
import { json, route, seedWorkspace, WORKSPACE } from './settingsAccessFixture'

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
  server_defaults: { pwa_host: '127.0.0.1', log_level: 'info', log_levels: ['info', 'debug'] },
  server_running: { pwa_host: '0.0.0.0', log_level: 'info' },
  workspace_context: { workspace_root: '/storybook', vault_root: workspace.vault_root },
})
const providers = read('/api/settings/providers', { connections: {
  claude: { name: 'claude', label: 'Claude Code', state: 'ready', ok: true, auth: 'ok', command: 'claude', mcp_command: 'claude', mcp_slash: '/mcp' },
  opencode: { name: 'opencode', label: 'OpenCode', state: 'not_installed', ok: false, command: 'opencode' },
} })
const hostTerminal = read('/api/host/terminal', { available: false, actions: [] })
const appearance = appearanceFixturePayload({ text_contrast: 'soft', body_font: 'serif' })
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

function page(tab: string, title: string, fact: string, routes: FixtureRoute[] = [], width?: number, hash = ''): Story {
  const path = `${tab ? `/settings/${tab}` : '/settings'}${hash}`
  return {
    parameters: { fixture: { routes } },
    render: () => defineComponent({
      setup() {
        const host = ref<HTMLElement>()
        let fixture: ConnectedFixture | undefined
        let restoreAppearance: (() => void) | undefined
        onMounted(() => {
          if (tab === 'appearance') restoreAppearance = seedAppearance(appearance)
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
      const rail = within(await canvas.findByRole('complementary', { name: tab ? 'About this page' : 'Settings summary' }))
      const window = within(rail.getByRole('region', { name: title }))
      expect(await window.findByText(fact)).toBeVisible()
      assertNoFixtureViolations()
    },
  }
}

const generalRoutes = [
  read('/api/package/status', { mode: 'dev', current_version: '2.0.0', latest_version: '2.0.1', update_available: true }),
  read('/api/service/login', { supported: true, installed: true, enabled: true, can_change: true }),
  read('/api/auth/settings', { password_configured: true, on_host: true }),
]
export const General: Story = page('', 'Current engine', 'Update available', generalRoutes)
export const GeneralNarrow: Story = page('', 'Current engine', 'Update available', generalRoutes, 390)
export const KeyboardShortcuts: Story = {
  ...page('keyboard', '', '', [
    read('/api/settings/keyboard', { keyboard_shortcuts: {}, keyboard_send_mode: 'modifier', revision: 'storybook-1' }),
  ]),
  play: async ({ canvas, userEvent }) => {
    expect(await canvas.findByRole('heading', { name: 'Keyboard shortcuts', level: 1 })).toBeVisible()
    const chats = canvas.getByText('Chats', { exact: true, selector: 'summary > span:first-child' })
    const binding = canvas.getByText('New chat', { exact: true })
    expect(binding).not.toBeVisible()
    await userEvent.click(chats)
    expect(binding).toBeVisible()
    assertNoFixtureViolations()
  },
}
export const Appearance: Story = page('appearance', 'Current appearance', 'Serif', [read('/api/settings/appearance', appearance)])
export const AccessAndDevices: Story = page('access', 'Access', 'All interfaces', [
  routines,
  read('/api/auth/settings', { password_configured: true, on_host: false }),
  read('/api/addresses', { port: 8443, addresses: [{ kind: 'trusted', url: 'https://storybook-alpha.example.invalid', secure: true, loopback: false }] }),
])
export const Providers: Story = page('providers', 'Provider status', 'Claude Code', [
  providers, workspaces, routines, hostTerminal,
  read(`/api/models?workspace=${WORKSPACE}`, { models: [], providers: [] }),
])
export const EngineMaintenance: Story = page('', 'Current engine', 'This computer', [
  ...generalRoutes, routines,
  read('/api/local/status', { git_repo: true, branch: 'develop', dirty: true, restart_only: false }),
  read('/api/workspace-move', { workspace_root: '/storybook', operation: null }),
], undefined, '#engine-maintenance')
export const Workspaces: Story = page('workspaces', 'Workspace registry', '1', [
  workspaces, read('/api/workspaces/archived', { archived: [] }),
])
export const WorkspaceOverview: Story = page('workspace', 'Workspace tools', 'Skills', [
  workspaces, read(`/api/workspaces/${WORKSPACE}/shared-brains`, { shared_brains: [], revision: 'storybook-1' }),
  read('/api/housekeeping', { actions: [] }),
  read('/api/workspace-health', { status: 'ok', checks: [] }),
  read('/api/local/backup', { state: 'not_configured', enabled: false }),
])
export const Skills: Story = page('skills', 'Skills', '1', [
  hostTerminal,
  read(`/api/admin/skills?workspace=${WORKSPACE}`, { skills: [{ ...asset, label: 'custom', installed_targets: [] }] }),
])
export const SkillsReadFailed: Story = page('skills', 'Skills', 'Could not read skills.', [
  hostTerminal,
  route('GET', `/api/admin/skills?workspace=${WORKSPACE}`, () => json({ error: 'Synthetic read failure' }, 503)),
])
export const Subagents: Story = page('subagents', 'Subagents', '1', [assets])
export const Commands: Story = page('commands', 'Commands', '1', [
  assets, read(`/api/commands?workspace=${WORKSPACE}`, { commands: [] }),
])
export const McpServers: Story = page('mcp', 'Managed by each CLI', 'Read in the CLI', [providers])
