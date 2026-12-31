import type { Meta, StoryObj } from '@storybook/vue3-vite'
import { expect } from 'storybook/test'
import ServerRecovery from '../components/settings/ServerRecovery.vue'
import type { FixtureRoute } from './fixtureBoundary'
import { connectedRender } from './settingsGeneralFixture'
import { held, json, route } from './settingsAccessFixture'
import { settingsScope } from './settingsScope'

const STATUS = {
  supported: true,
  platforms: ['macos', 'linux'],
  busy: false,
  busy_reason: '',
  restore_root: '/home/storybook/Ciaobot Restore',
  min_password_chars: 12,
  max_password_chars: 512,
  max_archive_bytes: 500 * 1024 * 1024,
  backup_suffix: '.ciaobak',
  scope: {},
}

const RESTORED = {
  ok: true,
  restore_id: 'restore-20261229-120000-abc123',
  restored_to: '/home/storybook/Ciaobot Restore/restore-20261229-120000-abc123',
  file_count: 42,
  total_bytes: 1258291,
  steps: [
    'Ciaobot is still running from the current workspace; nothing was changed there.',
    'Quit Ciaobot completely before moving folders.',
    'Move the restored install folder into place when you are ready to switch.',
  ],
  guide: 'Ciaobot portable backup recovery\n\n1. Quit Ciaobot.\n2. Move the restored install folder into place.\n',
}

function backupResponse(): Response {
  return new Response(new Blob(['synthetic encrypted backup'], { type: 'application/octet-stream' }), {
    status: 200,
    headers: {
      'content-type': 'application/octet-stream',
      'content-disposition': 'attachment; filename="ciaobot-backup-20261229-120000.ciaobak"',
      'x-ciaobot-backup-files': '42',
      'x-ciaobot-backup-bytes': '1258291',
    },
  })
}

function recoveryRoutes(
  options: {
    status?: () => Response | Promise<never>
    backup?: () => Response | Promise<never>
    restore?: () => Response | Promise<never>
  } = {},
): FixtureRoute[] {
  return [
    route('GET', '/api/local/server-recovery/status', options.status ?? (() => json(STATUS))),
    route('POST', '/api/local/server-recovery/backup', options.backup ?? backupResponse),
    route('POST', '/api/local/server-recovery/restore', options.restore ?? (() => json(RESTORED))),
  ]
}

function storyRecovery(
  options: {
    status?: () => Response | Promise<never>
    backup?: () => Response | Promise<never>
    restore?: () => Response | Promise<never>
    narrow?: boolean
  } = {},
): Pick<Story, 'parameters' | 'render' | 'globals'> {
  return {
    parameters: {
      fixture: { routes: recoveryRoutes(options) },
      ...(options.narrow ? { viewport: { defaultViewport: 'narrow' } } : {}),
    },
    ...(options.narrow ? { globals: { viewport: { value: 'narrow' } } } : {}),
    render: () => connectedRender({ component: ServerRecovery, width: options.narrow ? undefined : 726 }),
  }
}

const meta = {
  decorators: [settingsScope],
  id: 'server-recovery',
  title: 'Settings general/ServerRecovery',
  component: ServerRecovery,
  tags: ['!autodocs'],
  parameters: {
    docs: { disable: true, story: { inline: false } },
    controls: { disable: true },
  },
} satisfies Meta<typeof ServerRecovery>
export default meta
type Story = StoryObj<typeof meta>

export const Loaded: Story = {
  ...storyRecovery(),
  play: async ({ canvas }) => {
    expect(await canvas.findByRole('heading', { level: 2, name: 'Portable backup and recovery' })).toBeTruthy()
    expect(await canvas.findByText(/Includes notes, chat history and logs, workspace assets and settings/)).toBeTruthy()
    expect(canvas.getByText(/Secrets pasted into notes or chats remain in the backup/)).toBeTruthy()
    expect(canvas.getByText(/Notes, chat history, Ciaobot logs, separate vaults/)).toBeTruthy()
    expect(canvas.getAllByLabelText('Backup password')).toHaveLength(2)
    expect(canvas.getByRole('button', { name: 'Check again' })).toBeTruthy()
  },
}

export const Narrow: Story = {
  ...storyRecovery({ narrow: true }),
  play: async ({ canvas, canvasElement }) => {
    await canvas.findByText(/Includes notes, chat history and logs/)
    const toggle = canvas.getByRole('button', { name: 'Details' })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(canvas.queryByText(/Notes, chat history, Ciaobot logs, separate vaults/)).toBeNull()
    expect(canvasElement.scrollWidth).toBeLessThanOrEqual(canvasElement.clientWidth + 1)
  },
}

export const Busy: Story = {
  ...storyRecovery({
    status: () => json({ ...STATUS, busy: true, busy_reason: 'a chat is still running' }),
  }),
  play: async ({ canvas }) => {
    await canvas.findByText(/Ciaobot is busy: a chat is still running/)
    expect(canvas.getByRole('button', { name: 'Download encrypted backup' })).toBeDisabled()
  },
}

export const Unsupported: Story = {
  ...storyRecovery({
    status: () => json({ supported: false, busy: false }),
  }),
  play: async ({ canvas }) => {
    expect(await canvas.findByText('Portable backup is not available on this server.')).toBeTruthy()
    expect(canvas.queryByRole('button', { name: 'Download encrypted backup' })).toBeNull()
  },
}

export const Loading: Story = {
  ...storyRecovery({ status: held }),
  play: async ({ canvas, canvasElement }) => {
    expect(await canvas.findByRole('status', { name: 'Checking backup status' })).toBeTruthy()
    expect(canvasElement.querySelector('[data-sk-server-recovery]')).toBeTruthy()
    expect(canvas.queryByText('Back up this install')).toBeNull()
  },
}

export const Failed: Story = {
  ...storyRecovery({
    status: () => json({ error: 'Synthetic recovery status failed' }, 503),
  }),
  play: async ({ canvas }) => {
    const alert = await canvas.findByRole('alert')
    expect(alert.textContent).toContain('Synthetic recovery status failed')
    expect(canvas.getByRole('button', { name: 'Check again' })).toBeTruthy()
  },
}

export const RestoreComplete: Story = {
  ...storyRecovery(),
  play: async ({ canvas, canvasElement, userEvent }) => {
    await canvas.findByText(/Includes notes, chat history and logs/)
    const fileInput = canvas.getByLabelText('Backup file')
    await userEvent.upload(fileInput, new File(['archive'], 'backup.ciaobak', { type: 'application/octet-stream' }))
    await userEvent.type(canvas.getAllByLabelText('Backup password')[1], 'correct horse battery staple')
    await userEvent.click(canvas.getByRole('checkbox', { name: /I understand restore creates a separate folder/ }))
    await userEvent.click(canvas.getByRole('button', { name: 'Restore to a new folder' }))
    expect(await canvas.findByText(RESTORED.restored_to)).toBeTruthy()
    expect(canvas.getByText('42 files, 1.2 MB.')).toBeTruthy()
    expect(canvasElement.querySelectorAll('.recovery-steps li')).toHaveLength(3)
  },
}
