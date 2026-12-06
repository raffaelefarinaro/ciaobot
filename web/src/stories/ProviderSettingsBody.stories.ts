import type { Meta, StoryObj } from '@storybook/vue3-vite'
import { expect } from 'storybook/test'
import NeedsYouCard from '../components/NeedsYouCard.vue'
import { ACTION_PATH, CHAT_ID, chatAction, renderBody } from './needsYouFixture'

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json' },
})
const cli = { chatId: CHAT_ID, action: chatAction('open', 'provider_settings', {
  destination: 'cli_mcp', provider: 'claude', workspace: 'fixture-workspace',
}) }
const hosted = { chatId: CHAT_ID, action: chatAction('open', 'provider_settings', {
  destination: 'claude_hosted_connectors', provider: 'claude', workspace: 'fixture-workspace',
}) }
const providers = { method: 'GET' as const, path: '/api/settings/providers',
  respond: () => json({ connections: { claude: { name: 'claude', label: 'Claude Code', mcp_command: 'claude', mcp_slash: '/mcp' } } }) }
const meta = { title: 'Chat activity/Provider settings', component: NeedsYouCard, args: cli, tags: ['!autodocs'] } satisfies Meta<typeof NeedsYouCard>
export default meta
type Story = StoryObj<typeof meta>

export const Host: Story = {
  parameters: { fixture: { routes: [
    providers,
    { method: 'GET', path: '/api/host/terminal', respond: () => json({ available: true, reason: '' }) },
    { method: 'POST', path: `${ACTION_PATH}/start`, respond: () => json({ error: 'not_on_host' }, 403) },
  ] } },
  render: () => renderBody(NeedsYouCard, cli, { narrow: true }),
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole('button', { name: 'Open MCP settings in Claude Code' }))
    expect(await canvas.findByRole('status')).toHaveTextContent('could not be authorized')
  },
}
export const Remote: Story = {
  parameters: { fixture: { routes: [
    providers,
    { method: 'GET', path: '/api/host/terminal', respond: () => json({ available: false, reason: 'not_on_host' }) },
  ] } },
  render: () => renderBody(NeedsYouCard, cli, { narrow: true }),
  play: async ({ canvas }) => {
    expect(await canvas.findByText('Continue on the computer running Ciaobot.')).toBeVisible()
    expect(canvas.queryByRole('button', { name: /Open MCP settings/ })).toBeNull()
  },
}
export const Hosted: Story = {
  parameters: { fixture: { routes: [
    { method: 'POST', path: `${ACTION_PATH}/continue`, respond: () => json({ actions: [], delivery: 'started' }) },
  ] } },
  render: () => renderBody(NeedsYouCard, hosted, { narrow: true }),
  play: async ({ canvas, userEvent }) => {
    const link = await canvas.findByRole('link', { name: 'Open Claude.ai account settings' })
    expect(link).toHaveAttribute('href', 'https://claude.ai/settings/connectors')
    expect(link).toHaveAttribute('rel', 'noopener noreferrer')
    link.addEventListener('click', event => event.preventDefault(), { once: true })
    await userEvent.click(link)
    const check = await canvas.findByRole('button', { name: 'Check connection' })
    expect(check).toBeEnabled()
    await userEvent.click(check)
  },
}
