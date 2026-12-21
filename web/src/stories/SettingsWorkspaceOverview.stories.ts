import type { Meta, StoryObj } from '@storybook/vue3-vite'
import { expect } from 'storybook/test'
import SettingsWorkspaceOverviewSkeleton from '../components/settings/SettingsWorkspaceOverviewSkeleton.vue'
import { settingsScope } from './settingsScope'

/**
 * Each workspace page waits for the registry. General shows the workspace
 * tile, name and accent swatches. Chats & models and Shared brains each
 * show a single field while waiting for their workspace.
 */
const meta = {
  decorators: [settingsScope],
  id: 'settings-workspace-overview',
  title: 'Settings/Workspace overview skeleton',
  component: SettingsWorkspaceOverviewSkeleton,
  tags: ['!autodocs'],
  parameters: { controls: { disable: true } },
} satisfies Meta<typeof SettingsWorkspaceOverviewSkeleton>
export default meta
type Story = StoryObj<typeof meta>

function loadingCard(status: HTMLElement) {
  const cards = status.querySelectorAll('.card')
  expect(cards).toHaveLength(1)
  const card = cards[0]
  expect(card.querySelector('.settings-card-header .section-title .sk-line')).not.toBeNull()
  expect(card.querySelectorAll('.set-subrow .sk-input')).toHaveLength(1)
  return card
}

export const Loading: Story = {
  args: { page: 'workspace' },
  play: async ({ canvas }) => {
    const card = loadingCard(canvas.getByRole('status', { name: 'Loading workspace' }))
    expect(card.querySelector('.overview-title .sk-tile')).not.toBeNull()
    expect(card.querySelectorAll('.overview-body .set-subrow')).toHaveLength(2)
    expect(card.querySelectorAll('.sk-swatches .sk-dot')).toHaveLength(5)
  },
}

const checkSingleField: Story['play'] = async ({ canvas }) => {
  const card = loadingCard(canvas.getByRole('status', { name: 'Loading workspace' }))
  expect(card.querySelectorAll('.set-subrow')).toHaveLength(1)
  expect(card.querySelector('.sk-tile, .sk-swatches, .overview-body')).toBeNull()
}

export const ChatsAndModels: Story = {
  args: { page: 'models' },
  play: checkSingleField,
}

export const SharedBrains: Story = {
  args: { page: 'brains' },
  play: checkSingleField,
}

export const Narrow: Story = {
  decorators: [() => ({ template: '<div style="max-width: 390px"><story /></div>' })],
  play: async ({ canvas }) => {
    const card = loadingCard(canvas.getByRole('status', { name: 'Loading workspace' }))
    expect(card.getBoundingClientRect().width).toBeLessThanOrEqual(390)
  },
}
