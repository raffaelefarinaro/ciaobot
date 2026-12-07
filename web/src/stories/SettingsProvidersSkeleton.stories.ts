import type { Meta, StoryObj } from '@storybook/vue3-vite'
import { expect } from 'storybook/test'
import SettingsProvidersSkeleton from '../components/settings/SettingsProvidersSkeleton.vue'
import { settingsScope } from './settingsScope'

/**
 * The Providers page's first-load placeholder, beside the loaded page's own
 * stories (`ProviderInventory`, `ProviderSignInGuidance`). It is the card's
 * real shape — header, verify note, one row per provider with the state pill,
 * Verify and ⋯, OpenCode's inventory, and each provider's inline defaults —
 * built on settingsPanels.css's own row boxes.
 */
const meta = {
  decorators: [settingsScope],
  id: 'settings-providers-skeleton',
  title: 'Settings/Providers skeleton',
  component: SettingsProvidersSkeleton,
  tags: ['!autodocs'],
  parameters: { controls: { disable: true } },
} satisfies Meta<typeof SettingsProvidersSkeleton>
export default meta
type Story = StoryObj<typeof meta>

export const Loading: Story = {
  play: async ({ canvas, canvasElement }) => {
    expect(canvas.getByRole('status', { name: 'Loading providers' })).toBeTruthy()
    // One card, three provider rows, each with the loaded row's right-hand group.
    expect(canvasElement.querySelectorAll('.card')).toHaveLength(1)
    const providers = [...canvasElement.querySelectorAll('[data-sk-provider]')]
    expect(providers).toHaveLength(3)
    for (const provider of providers) {
      expect(provider.querySelector('[data-sk-status]')).not.toBeNull()
      for (const selector of ['[data-sk-verify]', '[data-sk-provider-reconnect]', '[data-sk-overflow]']) {
        const control = provider.querySelector(selector) as HTMLElement
        expect(control).not.toBeNull()
        // Loaded provider-action controls carry the 44px --touch minimum.
        expect(control.getBoundingClientRect().height).toBeGreaterThanOrEqual(44)
      }
      expect(provider.querySelectorAll('[data-sk-default]')).toHaveLength(2)
    }
    // OpenCode is the second provider row; only it carries the inventory:
    // three rows, each with Reconnect, then Connect provider.
    expect(providers[0].querySelector('[data-sk-inventory]')).toBeNull()
    const opencodeInventory = providers[1].querySelector('[data-sk-inventory]')
    expect(opencodeInventory).not.toBeNull()
    expect(providers[2].querySelector('[data-sk-inventory]')).toBeNull()
    expect(opencodeInventory!.querySelectorAll('[data-sk-inventory-row]')).toHaveLength(3)
    for (const row of opencodeInventory!.querySelectorAll('[data-sk-inventory-row]')) {
      const reconnect = row.querySelector('[data-sk-reconnect]') as HTMLElement
      expect(reconnect).not.toBeNull()
      expect(reconnect.getBoundingClientRect().height).toBeGreaterThanOrEqual(44)
    }
    expect(opencodeInventory!.querySelectorAll('[data-sk-connect]')).toHaveLength(1)
    expect((opencodeInventory!.querySelector('[data-sk-connect] .sk-btn') as HTMLElement).getBoundingClientRect().height).toBeGreaterThanOrEqual(44)
    // The shapes are one hidden group behind the status.
    expect(canvasElement.querySelector('.skeleton-shapes')?.getAttribute('aria-hidden')).toBe('true')
  },
}

/** The same shape in the phone pane: the card and row heads stay within 390px. */
export const Narrow: Story = {
  decorators: [() => ({ template: '<div style="max-width: 390px"><story /></div>' })],
  play: async ({ canvas, canvasElement }) => {
    expect(canvas.getByRole('status', { name: 'Loading providers' })).toBeTruthy()
    expect(canvasElement.querySelector('.card')!.getBoundingClientRect().width).toBeLessThanOrEqual(390)
    expect(canvasElement.querySelectorAll('[data-sk-provider]')).toHaveLength(3)
  },
}
