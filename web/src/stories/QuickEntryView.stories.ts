import type { Meta, StoryObj } from '@storybook/vue3-vite'
import { expect } from 'storybook/test'
import QuickEntryView from '../components/QuickEntryView.vue'
import { json } from './homeWindowsFixture'
import type { FixtureRoute } from './fixtureBoundary'
import { intakeProjectId, intakeRoutes, intakeWorkspace, promptBox, renderSeeded } from './homeIntakeFixture'

const meta = {
  id: 'quick-entry-view',
  title: 'Home intake and review/Quick entry panel',
  component: QuickEntryView,
  tags: ['!autodocs'],
  parameters: {
    docs: { disable: true, story: { inline: false } },
    controls: { disable: true },
  },
} satisfies Meta<typeof QuickEntryView>
export default meta
type Story = StoryObj<typeof meta>

/** The page's own boot: the session probe, keyboard settings, and the composer-only registry reads. */
function quickRoutes(): FixtureRoute[] {
  return [
    { method: 'GET', path: '/api/auth/check', respond: () => json({ authenticated: true }) },
    { method: 'GET', path: '/api/settings/keyboard', respond: () => json({}) },
    {
      method: 'GET',
      path: '/api/workspaces',
      respond: () => json({ workspaces: [{ name: intakeWorkspace, default_provider: 'claude', vault_root: '' }], active: intakeWorkspace }),
    },
    {
      method: 'GET',
      path: '/api/projects',
      respond: () => json([{ project_id: intakeProjectId, name: 'General', workspace: intakeWorkspace, context: '', created_at: '', order: 0, vault_folder: '' }]),
    },
    ...intakeRoutes(),
  ]
}

// The /quick page Ciaobot for Mac shows as its floating New Chat panel: a quiet
// wordmark header (the image's alt is its one accessible name, nothing in it
// takes focus) above Home's composer alone.
export const Default: Story = {
  parameters: { fixture: { routes: quickRoutes() } },
  render: () => renderSeeded(QuickEntryView, { label: 'Synthetic quick entry panel' }),
  play: async ({ canvas, canvasElement }) => {
    expect(await canvas.findByRole('textbox', { name: 'Ask Ciao to do something' })).toBeTruthy()
    const header = canvasElement.querySelector('.quick-entry-header')!
    expect(header.parentElement?.firstElementChild).toBe(header)
    expect(canvas.getByRole('img', { name: 'Ciaobot' }).closest('.quick-entry-header')).toBe(header)
    expect(header.querySelectorAll('a, button, input, [tabindex]')).toHaveLength(0)
    expect(promptBox(canvas).value).toBe('')
    expect((canvas.getByRole('button', { name: 'Send' }) as HTMLButtonElement).disabled).toBe(true)
    expect(canvas.queryByRole('alert')).toBeNull()
  },
}
