import type { Meta, StoryObj } from '@storybook/vue3-vite'
import { expect, waitFor } from 'storybook/test'
import { onUnmounted } from 'vue'
import ServerHealth from '../components/settings/ServerHealth.vue'
import type { FixtureRoute } from './fixtureBoundary'
import { connectedRender } from './settingsGeneralFixture'
import { held, json, route } from './settingsAccessFixture'
import { settingsScope } from './settingsScope'

const HEALTH = {
  platform: 'linux',
  cpu_percent: 18.4,
  memory: { used: 3.2 * 1024 ** 3, total: 8 * 1024 ** 3 },
  disk: { used: 42.5 * 1024 ** 3, total: 120 * 1024 ** 3 },
  uptime_seconds: 3 * 86400 + 7 * 3600 + 22 * 60,
  version: '2.0.1',
  checks: [
    { id: 'service', status: 'ok', label: 'Service', detail: 'Ciaobot is running and responding.' },
    { id: 'disk', status: 'ok', label: 'Disk space', detail: '42.5 GB used of 120 GB.' },
    { id: 'push', status: 'warning', label: 'Push notifications', detail: 'No browser subscription is registered yet.' },
    { id: 'backup', status: 'unknown', label: 'Memory backup', detail: 'Backup state could not be read.' },
  ],
  events: [
    { time: '2026-12-29T09:15:00Z', level: 'info', message: 'Ciaobot started on the Linux server.' },
    { time: '2026-12-29T09:20:00Z', level: 'warning', message: 'Disk usage passed 40 percent.' },
    { time: '2026-12-29T09:24:00Z', level: 'info', message: 'Health check completed in 120 ms.' },
  ],
  alerts: ['backup_needs_attention', 'disk_low', 'provider_signed_out'],
}

const ALERTS = { enabled: false, available: true, web_push: false }

function storyHealth(
  options: {
    health?: () => Response | Promise<never>
    alerts?: () => Response
    postAlerts?: () => Response
    width?: number
  } = {},
): Pick<Story, 'parameters' | 'render'> {
  const routes: FixtureRoute[] = [
    route('GET', '/api/server/health', options.health ?? (() => json(HEALTH))),
    route('GET', '/api/server/alerts', options.alerts ?? (() => json(ALERTS))),
  ]
  if (options.postAlerts) routes.push(route('POST', '/api/server/alerts', options.postAlerts))
  return {
    parameters: { fixture: { routes } },
    render: () => connectedRender({ component: ServerHealth, width: options.width }),
  }
}

const meta = {
  decorators: [settingsScope],
  id: 'server-health',
  title: 'Settings general/ServerHealth',
  component: ServerHealth,
  tags: ['!autodocs'],
  parameters: {
    docs: { disable: true, story: { inline: false } },
    controls: { disable: true },
  },
} satisfies Meta<typeof ServerHealth>
export default meta
type Story = StoryObj<typeof meta>

export const Loaded: Story = {
  ...storyHealth(),
  play: async ({ canvas, canvasElement }) => {
    expect(await canvas.findByRole('heading', { level: 2, name: 'Server health' })).toBeTruthy()
    expect(await canvas.findByText('18.4%')).toBeTruthy()
    expect(canvas.getByText('3.2 GB / 8 GB')).toBeTruthy()
    expect(canvas.getByText('3d 7h')).toBeTruthy()
    expect(canvas.getByText('Since server started')).toBeTruthy()
    expect(canvas.getByText('Memory backup needs attention')).toBeTruthy()
    expect(canvas.getByText('Low disk space')).toBeTruthy()
    expect(canvas.getByText('A provider is signed out')).toBeTruthy()
    expect(canvasElement.textContent).not.toContain('disk_low')
    expect(canvasElement.querySelectorAll('.server-check')).toHaveLength(4)
    const details = canvasElement.querySelector('details.server-health-events') as HTMLDetailsElement
    expect(details.open).toBe(false)
    expect(details.querySelector('summary')?.textContent).toContain('Recent events')
    expect(details.querySelector('summary')?.textContent).toContain('3')
    expect(details.querySelectorAll('.server-event')).toHaveLength(3)
    await waitFor(() => expect(canvas.getByRole('switch', { name: 'Health alerts' })).toBeEnabled())
    expect(canvas.getByText('Settings → Notifications')).toBeTruthy()
    for (const button of canvasElement.querySelectorAll('button')) {
      expect(button.getBoundingClientRect().height).toBeGreaterThanOrEqual(44)
    }
  },
}

export const Narrow: Story = {
  ...storyHealth({ width: 390 }),
  play: async ({ canvas, canvasElement, userEvent }) => {
    expect(await canvas.findByText('18.4%')).toBeTruthy()
    const metrics = [...canvasElement.querySelectorAll('.server-metric')]
    expect(metrics).toHaveLength(4)
    const boxes = metrics.map((item) => item.getBoundingClientRect())
    // 2x2 grid at a normal phone width, not four squeezed columns or one tall stack.
    expect(Math.round(boxes[0].top)).toBe(Math.round(boxes[1].top))
    expect(Math.round(boxes[2].top)).toBe(Math.round(boxes[3].top))
    expect(boxes[2].top).toBeGreaterThan(boxes[0].top)
    expect(canvasElement.scrollWidth).toBeLessThanOrEqual(canvasElement.clientWidth + 1)
    for (const button of canvasElement.querySelectorAll('button')) {
      expect(button.getBoundingClientRect().height).toBeGreaterThanOrEqual(44)
    }
    const details = canvasElement.querySelector('details.server-health-events') as HTMLDetailsElement
    expect(details.open).toBe(false)
    await userEvent.click(details.querySelector('summary')!)
    expect(details.open).toBe(true)
    expect(canvas.getByText('Ciaobot started on the Linux server.')).toBeVisible()
  },
}

export const Loading: Story = {
  ...storyHealth({ health: held }),
  play: async ({ canvas, canvasElement }) => {
    expect(await canvas.findByRole('status', { name: 'Checking server health' })).toBeTruthy()
    expect(canvasElement.querySelectorAll('.server-metric--sk')).toHaveLength(4)
    expect(canvasElement.querySelectorAll('.server-check--sk')).toHaveLength(3)
    expect(canvas.queryByText('18.4%')).toBeNull()
  },
}

export const Failed: Story = {
  ...storyHealth({ health: () => json({ error: 'Synthetic health refused' }, 503) }),
  play: async ({ canvas }) => {
    const alert = await canvas.findByRole('alert')
    expect(alert.textContent).toContain('Synthetic health refused')
    expect(canvas.getByRole('button', { name: 'Retry' })).toBeTruthy()
  },
}

export const AlertsUnavailable: Story = {
  ...storyHealth({ alerts: () => json({ enabled: false, available: false, web_push: false }) }),
  play: async ({ canvas }) => {
    expect(await canvas.findByText('Health alerts are not available on this server.')).toBeTruthy()
    expect(canvas.getByRole('switch', { name: 'Health alerts' })).toBeDisabled()
    expect(canvas.queryByRole('link', { name: 'Settings → Notifications' })).toBeNull()
  },
}

function nativePlatform(platform: 'ios' | 'android', options: Parameters<typeof storyHealth>[0] = {}) {
  const base = storyHealth(options)
  return {
    ...base,
    render: () => ({
      components: { ServerHealth },
      setup() {
        const g = globalThis as { ciaobotNative?: unknown }
        const previous = g.ciaobotNative
        g.ciaobotNative = { platform }
        onUnmounted(() => {
          if (previous === undefined) delete g.ciaobotNative
          else g.ciaobotNative = previous
        })
      },
      template: '<ServerHealth />',
    }),
  }
}

export const AlertsIOSApp: Story = {
  ...nativePlatform('ios', { alerts: () => json({ enabled: true, available: true, web_push: false }) }),
  play: async ({ canvas, canvasElement }) => {
    expect(await canvas.findByText(/The Ciaobot app delivers health alerts/)).toBeTruthy()
    expect(canvas.getByRole('link', { name: 'Settings → Notifications' })).toBeTruthy()
    expect(canvasElement.textContent).not.toMatch(/browser push/i)
    expect(canvasElement.textContent).not.toContain('Device notifications are opt-in')
  },
}

export const AlertsAndroidApp: Story = {
  ...nativePlatform('android', { alerts: () => json({ enabled: true, available: true, web_push: false }) }),
  play: async ({ canvas, canvasElement }) => {
    expect(await canvas.findByText(/This Android app does not receive health alerts/)).toBeTruthy()
    expect(canvas.queryByRole('link', { name: 'Settings → Notifications' })).toBeNull()
    expect(canvasElement.textContent).not.toMatch(/browser push/i)
  },
}

export const AlertsToggle: Story = {
  ...storyHealth({
    alerts: () => json({ enabled: false, available: true, web_push: true }),
    postAlerts: () => json({ enabled: true, available: true, web_push: true }),
  }),
  play: async ({ canvas, userEvent }) => {
    const toggle = await canvas.findByRole('switch', { name: 'Health alerts' })
    await waitFor(() => expect(toggle).toBeEnabled())
    expect(toggle).toHaveAttribute('aria-checked', 'false')
    await userEvent.click(toggle)
    await waitFor(() => expect(toggle).toHaveAttribute('aria-checked', 'true'))
    expect(canvas.getByText('Active browser push subscriptions.')).toBeTruthy()
  },
}
