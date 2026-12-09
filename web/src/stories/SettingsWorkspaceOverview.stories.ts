import type { Meta, StoryObj } from '@storybook/vue3-vite'
import { expect } from 'storybook/test'
import SettingsWorkspaceOverviewSkeleton from '../components/settings/SettingsWorkspaceOverviewSkeleton.vue'
import { settingsScope } from './settingsScope'

/**
 * Workspace page's first load. The page reads the workspace registry
 * before any card can be drawn, so the placeholder is the cards themselves:
 * the workspace card with its tile, name and Accent swatches, then the model
 * cards. The loaded page is the app's own Settings › Overview.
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

export const Loading: Story = {
  play: async ({ canvas, canvasElement }) => {
    expect(canvas.getByRole('status', { name: 'Loading workspace' })).toBeTruthy()
    const cards = [...canvasElement.querySelectorAll('.card')]
    expect(cards).toHaveLength(3)
    expect(cards[0].querySelector('.overview-title .sk-tile')).not.toBeNull()
    expect(cards[0].querySelectorAll('.set-subrow')).toHaveLength(2)
    expect(cards[0].querySelectorAll('.sk-dot')).toHaveLength(5)
  },
}

export const Narrow: Story = {
  decorators: [() => ({ template: '<div style="max-width: 390px"><story /></div>' })],
  play: async ({ canvas, canvasElement }) => {
    expect(canvas.getByRole('status', { name: 'Loading workspace' })).toBeTruthy()
    for (const card of canvasElement.querySelectorAll('.card')) {
      expect(card.getBoundingClientRect().width).toBeLessThanOrEqual(390)
    }
  },
}
