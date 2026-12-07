import type { Meta, StoryObj } from '@storybook/vue3-vite'
import { expect, waitFor } from 'storybook/test'
import SettingsDevices from '../components/settings/SettingsDevices.vue'
import { held, json, ownerPanel, route, settled } from './settingsAccessFixture'
import { settingsScope } from './settingsScope'

/**
 * SettingsDevices (the `components-settings-settings-devices` inventory row,
 * #3307): the Devices page: one pairing card when an HTTPS address exists, the three Tailscale steps when none does. It reads `/api/addresses` once on mount
 * through the #3267 boundary, so every story declares that one read and
 * nothing else. Addresses are synthetic (documentation and reserved ranges).
 */
const meta = {
  decorators: [settingsScope],
  id: 'settings-devices',
  title: 'Settings access and memory/SettingsDevices',
  component: SettingsDevices,
  tags: ['!autodocs'],
  parameters: {
    docs: { disable: true, story: { inline: false } },
    controls: { disable: true },
  },
} satisfies Meta<typeof SettingsDevices>
export default meta
type Story = StoryObj<typeof meta>

const trusted = {
  url: 'https://storybook-alpha.example.invalid:8443/',
  kind: 'trusted',
  source: 'tailscale',
  secure: true,
  loopback: false,
}
const lan = { url: 'http://192.0.2.10:8443/', kind: 'lan', secure: false, loopback: false }
const loopback = { url: 'http://127.0.0.1:8443/', kind: 'loopback', secure: false, loopback: true }

const listing = (addresses: unknown[]) => ({ port: 8443, addresses })

const addresses = (respond: () => Response | Promise<never>) => [route('GET', '/api/addresses', respond)]

const panel = () => ownerPanel({ label: 'SettingsDevices', component: SettingsDevices, clipboard: true })

export const Default: Story = {
  parameters: { fixture: { routes: addresses(() => json(listing([trusted, lan, loopback]))) } },
  render: panel,
  play: async ({ canvasElement }) => {
    await settled(canvasElement)
    await waitFor(() => expect(canvasElement.querySelector('.devices-pair')).toBeTruthy())
    expect(canvasElement.querySelector('.devices-qr-code svg')).toBeTruthy()
    expect(canvasElement.querySelector('.devices-qr-mark .ciao-mark')).toBeTruthy()
    expect(canvasElement.textContent).toContain('Scan with the Ciaobot iPhone app')
    expect(canvasElement.textContent).toContain('Any browser on your Tailscale network')
    expect((canvasElement.querySelector('details.devices-local') as HTMLDetailsElement).open).toBe(false)
    expect(canvasElement.textContent).not.toContain('tailscale serve --bg')
  },
}

export const NoHttps: Story = {
  parameters: { fixture: { routes: addresses(() => json(listing([lan, loopback]))) } },
  render: panel,
  play: async ({ canvasElement }) => {
    await settled(canvasElement)
    await waitFor(() => expect(canvasElement.textContent).toContain('Connect your iPhone in three steps'))
    expect(canvasElement.textContent).toContain('sets up private HTTPS automatically')
    expect(canvasElement.textContent).toContain('Same Wi-Fi, in a browser')
    expect(canvasElement.querySelectorAll('.device-row[data-kind="lan"]').length).toBe(1)
    expect(canvasElement.querySelector('.devices-qr-code')).toBeNull()
  },
}

export const WifiAddressesOpen: Story = {
  parameters: { fixture: { routes: addresses(() => json(listing([trusted, lan, loopback]))) } },
  render: panel,
  play: async ({ canvasElement, userEvent }) => {
    await settled(canvasElement)
    await waitFor(() => expect(canvasElement.querySelector('.devices-pair')).toBeTruthy())
    const summary = canvasElement.querySelector('.devices-summary') as HTMLElement
    await userEvent.click(summary)
    expect((summary.closest('details') as HTMLDetailsElement).open).toBe(true)
    expect(canvasElement.querySelectorAll('.devices-local .device-row').length).toBe(2)
  },
}

export const Copied: Story = {
  parameters: { fixture: { routes: addresses(() => json(listing([trusted, lan, loopback]))) } },
  render: panel,
  play: async ({ canvasElement, userEvent }) => {
    await settled(canvasElement)
    await waitFor(() => expect(canvasElement.querySelector('.devices-pair')).toBeTruthy())
    const copy = canvasElement.querySelector('.devices-address button') as HTMLButtonElement
    expect(copy.textContent?.trim()).toBe('Copy')
    await userEvent.click(copy)
    await waitFor(() => expect(copy.textContent?.trim()).toBe('Copied'))
  },
}

export const Loading: Story = {
  parameters: { fixture: { routes: addresses(held) } },
  render: panel,
  play: async ({ canvasElement }) => {
    await settled(canvasElement)
    await waitFor(() => expect(canvasElement.textContent).toContain('Looking up addresses'))
    expect(canvasElement.querySelector('.devices-pair')).toBeNull()
    expect(canvasElement.querySelector('[role="alert"]')).toBeNull()
  },
}

export const Failed: Story = {
  parameters: {
    fixture: { routes: addresses(() => json({ error: 'Synthetic address lookup refused' }, 500)) },
  },
  render: panel,
  play: async ({ canvasElement }) => {
    await settled(canvasElement)
    await waitFor(() => expect(canvasElement.querySelector('[role="alert"]')?.textContent)
      .toContain('Could not read addresses: Synthetic address lookup refused'))
    expect(canvasElement.querySelector('.devices-pair')).toBeNull()
  },
}

export const Empty: Story = {
  parameters: { fixture: { routes: addresses(() => json(listing([]))) } },
  render: panel,
  play: async ({ canvasElement }) => {
    await settled(canvasElement)
    await waitFor(() => expect(canvasElement.textContent).toContain('Connect your iPhone in three steps'))
    expect(canvasElement.textContent).toContain('No network address found.')
  },
}
