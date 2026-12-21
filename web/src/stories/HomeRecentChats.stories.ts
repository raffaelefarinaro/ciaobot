import type { Meta, StoryObj } from '@storybook/vue3-vite'
import { expect } from 'storybook/test'
import type { Pinia } from 'pinia'
import HomeRecentChats from '../components/HomeRecentChats.vue'
import { useProjectStore } from '../stores/projects'
import { connectedRender } from './settingsGeneralFixture'

/**
 * Home's chat list. `Loading` is the pane's first mount (the skeleton the
 * composer sits over); `Loaded` is the same component after bootstrap with the
 * tier label and two chats. The pair is the loading-fidelity check for the
 * page: the rows' boxes and the time column are the same in both.
 */
const meta = {
  id: 'home-recent-chats',
  title: 'Home/HomeRecentChats',
  component: HomeRecentChats,
  tags: ['!autodocs'],
  parameters: { docs: { disable: true, story: { inline: false } }, controls: { disable: true } },
} satisfies Meta<typeof HomeRecentChats>
export default meta
type Story = StoryObj<typeof meta>

function seedLoaded(pinia: Pinia): void {
  const projects = useProjectStore(pinia)
  projects.bootstrapped = true
  projects.workspaces = ['personal'] as never
  projects.activeWorkspace = 'personal'
  projects.projects = [
    { project_id: 'story-project', name: 'General', workspace: 'personal', is_auto: true, color: 'orange' },
  ] as never
  projects.chats = [
    {
      chat_id: 'story-chat-1', project_id: 'story-project', title: 'Sketch the provider cards',
      archived: false, local: true, created_at: '2026-11-27T09:00:00Z', last_activity_at: '2026-11-27T09:30:00Z',
    },
    {
      chat_id: 'story-chat-2', project_id: 'story-project', title: 'Trim the memory guide',
      last_snippet: 'The shorter guide keeps the examples and removes repeated instructions.',
      archived: false, local: true, created_at: '2026-11-26T09:00:00Z', last_activity_at: '2026-11-26T16:00:00Z',
    },
  ] as never
}

const loading = () => connectedRender({ component: HomeRecentChats })
const loaded = () => connectedRender({ component: HomeRecentChats, seed: seedLoaded })

export const Loading: Story = {
  render: loading,
  play: async ({ canvas, canvasElement }) => {
    expect(await canvas.findByRole('status', { name: 'Loading chats' })).toBeTruthy()
    expect(canvasElement.querySelectorAll('[data-sk-chat-row]')).toHaveLength(3)
    expect(canvas.queryByText('Sketch the provider cards')).toBeNull()
  },
}

/** The phone pane: the skeleton keeps the row height and the end column. */
export const LoadingNarrow: Story = {
  decorators: [() => ({ template: '<div style="max-width: 390px"><story /></div>' })],
  render: loading,
  play: async ({ canvas, canvasElement }) => {
    expect(await canvas.findByRole('status', { name: 'Loading chats' })).toBeTruthy()
    expect(canvasElement.querySelectorAll('[data-sk-chat-row]')).toHaveLength(3)
    expect(canvasElement.querySelector('.home-recent')!.getBoundingClientRect().width).toBeLessThanOrEqual(390)
  },
}

export const Loaded: Story = {
  render: loaded,
  play: async ({ canvas }) => {
    expect(await canvas.findByText('Sketch the provider cards')).toBeTruthy()
    expect(canvas.getByText('Trim the memory guide')).toBeTruthy()
    expect(canvas.getByText(/The shorter guide keeps/)).toBeTruthy()
    expect(canvas.queryByRole('status', { name: 'Loading chats' })).toBeNull()
  },
}
