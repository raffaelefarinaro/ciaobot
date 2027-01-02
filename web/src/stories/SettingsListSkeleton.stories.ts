import type { Meta, StoryObj } from '@storybook/vue3-vite'
import { expect } from 'storybook/test'
import SettingsListSkeleton from '../components/settings/SettingsListSkeleton.vue'
import { settingsScope } from './settingsScope'

/**
 * The Settings cards' first-load placeholders, each beside the loaded card it
 * mirrors: the access form panel and its action row, the health rows, the flat
 * subagent/command rows, the two sectioned skill lists, the sign-in key/value
 * row, the backup status, the shared-brain rows, the archived workspaces and
 * the MCP launch buttons. The desktop stories and the 390px ones are the two
 * panes these cards are laid out in.
 */
const meta = {
  decorators: [settingsScope],
  id: 'settings-list-skeleton',
  title: 'Settings/List skeleton',
  component: SettingsListSkeleton,
  args: { label: 'Loading settings', variant: 'health', count: 3 },
  tags: ['!autodocs'],
  parameters: { controls: { disable: true } },
} satisfies Meta<typeof SettingsListSkeleton>
export default meta
type Story = StoryObj<typeof meta>

export const Health: Story = {
  args: { label: 'Scanning workspace health', variant: 'health', count: 3 },
  play: async ({ canvas, canvasElement }) => {
    expect(canvas.getByRole('status', { name: 'Scanning workspace health' })).toBeTruthy()
    const rows = [...canvasElement.querySelectorAll('[data-sk-health-row]')]
    expect(rows).toHaveLength(3)
    for (const row of rows) {
      expect(row.querySelector('.health-dot')).not.toBeNull()
      expect(row.querySelector('.health-main .health-title-row .health-title')).not.toBeNull()
      expect(row.querySelector('.health-main .health-title-row .health-path')).not.toBeNull()
      expect(row.querySelector('.health-main > .hint')).not.toBeNull()
    }
    expect(canvasElement.querySelector('.sk-tile')).toBeNull()
  },
}

export const Fields: Story = {
  args: { label: 'Loading access settings', variant: 'fields', count: 2 },
  play: async ({ canvas, canvasElement }) => {
    expect(canvas.getByRole('status', { name: 'Loading access settings' })).toBeTruthy()
    const panel = canvasElement.querySelector('[data-sk-fields]') as HTMLElement
    const panelStyle = getComputedStyle(panel)
    expect(panel.classList.contains('settings-form-panel')).toBe(true)
    expect(panelStyle.display).toBe('flex')
    expect(panelStyle.flexDirection).toBe('column')
    expect(panelStyle.gap).toBe('8px')
    expect(panelStyle.padding).toBe('12px')
    expect(panelStyle.marginTop).toBe('12px')
    expect(panelStyle.marginBottom).toBe('16px')
    const fields = panel.querySelectorAll('.settings-field')
    expect(fields).toHaveLength(2)
    for (const field of fields) {
      expect(field.querySelector('.ws-label .sk-line--label')).not.toBeNull()
      expect(field.querySelector('.sk-input')).not.toBeNull()
      expect(getComputedStyle(field).gap).toBe('4px')
    }
    const actions = panel.lastElementChild as HTMLElement
    expect(actions.classList.contains('action-row')).toBe(true)
    expect(actions.classList.contains('settings-actions')).toBe(true)
    const actionStyle = getComputedStyle(actions)
    expect(actionStyle.gap).toBe('8px')
    expect(actionStyle.marginTop).toBe('8px')
    const button = actions.querySelector('.sk-btn') as HTMLElement
    expect(button.getBoundingClientRect().width).toBeGreaterThanOrEqual(150)
    expect(button.getBoundingClientRect().height).toBeGreaterThanOrEqual(34)
    // Measured, because Chromium 161 reports a computed `flex-end` as `flow-end`.
    expect(button.getBoundingClientRect().right).toBeCloseTo(actions.getBoundingClientRect().right, 0)
  },
}

export const Assets: Story = {
  args: { label: 'Loading subagents', variant: 'assets', count: 4 },
  play: async ({ canvas, canvasElement }) => {
    expect(canvas.getByRole('status', { name: 'Loading subagents' })).toBeTruthy()
    expect(canvasElement.querySelectorAll('.skill-list')).toHaveLength(1)
    const rows = [...canvasElement.querySelectorAll('[data-sk-asset-row]')]
    expect(rows).toHaveLength(4)
    for (const row of rows) {
      const title = row.querySelector('.skill-title-row')!
      expect(title.firstElementChild?.classList.contains('sk-chevron')).toBe(true)
      expect(title.querySelector('.skill-name .sk-line')).not.toBeNull()
      expect(title.querySelector('.skill-badges .sk-pill--tag')).not.toBeNull()
      expect(row.querySelector('.skill-description .sk-line')).not.toBeNull()
    }
    // Other assets stay flat: only Skills has section headings.
    expect(canvasElement.querySelector('.skill-section')).toBeNull()
    expect(canvasElement.querySelector('.subsection-title')).toBeNull()
    expect(canvasElement.querySelector('.sk-tile')).toBeNull()
  },
}

export const Skills: Story = {
  args: { label: 'Loading skills', variant: 'skills', count: 4 },
  play: async ({ canvas, canvasElement }) => {
    expect(canvas.getByRole('status', { name: 'Loading skills' })).toBeTruthy()
    const sections = [...canvasElement.querySelectorAll('[data-sk-skill-section]')]
    expect(sections).toHaveLength(2)
    for (const [index, section] of sections.entries()) {
      expect(section.classList.contains('skill-section')).toBe(true)
      expect(section.classList.contains('skill-section--spaced')).toBe(index === 1)
      const heading = section.querySelector('[data-sk-skill-heading]')!
      expect(heading.classList.contains('subsection-title')).toBe(true)
      expect(heading.classList.contains('subsection-title--spaced')).toBe(true)
      expect(heading.querySelector('.sk-line')).not.toBeNull()
      expect(section.firstElementChild).toBe(heading)
      const list = section.querySelector('.skill-list')!
      expect(list.classList.contains('skill-list--section')).toBe(true)
      expect(section.querySelectorAll('[data-sk-asset-row]')).toHaveLength(2)
    }
    expect(canvasElement.querySelectorAll('.skill-list')).toHaveLength(2)
    expect(canvasElement.querySelector('.sk-tile')).toBeNull()
  },
}

export const Login: Story = {
  args: { label: 'Checking this host', variant: 'login' },
  play: async ({ canvas, canvasElement }) => {
    expect(canvas.getByRole('status', { name: 'Checking this host' })).toBeTruthy()
    const row = canvasElement.querySelector('[data-sk-login-row]')!
    expect([...row.children].map(child => child.classList[0])).toEqual(['login-key', 'login-value', 'login-end'])
    expect(row.querySelector('.login-value > .sk-login-state > .sk-login-dot')).not.toBeNull()
    expect(row.querySelector('.login-value > .sk-login-detail .sk-line')).not.toBeNull()
    expect(row.querySelector('.login-end > .sk-btn')).not.toBeNull()
    expect(canvasElement.querySelector('.set-row')).toBeNull()
  },
}

export const Backup: Story = {
  args: { label: 'Checking your backup', variant: 'backup' },
  play: async ({ canvas, canvasElement }) => {
    expect(canvas.getByRole('status', { name: 'Checking your backup' })).toBeTruthy()
    const status = canvasElement.querySelector('.sk-backup-status')!
    expect(status.firstElementChild?.classList.contains('sk-backup-state-line')).toBe(true)
    expect(status.querySelector('.sk-backup-state-line .sk-backup-dot')).not.toBeNull()
    expect(status.querySelectorAll('.sk-backup-detail')).toHaveLength(3)
    expect(canvasElement.querySelector('.sk-tile')).toBeNull()
  },
}

export const SharedBrains: Story = {
  args: { label: 'Checking the shared brains', variant: 'brains', count: 2 },
  play: async ({ canvas, canvasElement }) => {
    expect(canvas.getByRole('status', { name: 'Checking the shared brains' })).toBeTruthy()
    const rows = [...canvasElement.querySelectorAll('[data-sk-brain-row]')]
    expect(rows).toHaveLength(2)
    for (const row of rows) {
      expect(row.querySelector('.shared-brain-head .shared-brain-name .sk-line')).not.toBeNull()
      expect(row.querySelector('.shared-brain-head .shared-brain-actions')).not.toBeNull()
      for (const part of ['identity', 'path', 'kind', 'status']) {
        expect(row.querySelector(`.shared-brain-${part} .sk-line`)).not.toBeNull()
      }
    }
    expect(canvasElement.querySelector('.sk-tile')).toBeNull()
  },
}

export const Archived: Story = {
  args: { label: 'Loading archived workspaces', variant: 'archived', count: 2 },
  play: async ({ canvas, canvasElement }) => {
    expect(canvas.getByRole('status', { name: 'Loading archived workspaces' })).toBeTruthy()
    const rows = [...canvasElement.querySelectorAll('[data-sk-archived-row]')]
    expect(rows).toHaveLength(2)
    for (const row of rows) {
      expect(row.querySelector('.archived-item-text .workspace-title .sk-line')).not.toBeNull()
      expect(row.querySelector('.archived-item-text .hint .sk-line')).not.toBeNull()
      const button = row.lastElementChild as HTMLElement
      expect(button.classList.contains('sk-btn')).toBe(true)
      expect(button.getBoundingClientRect().height).toBeGreaterThanOrEqual(34)
    }
    expect(canvasElement.querySelector('.sk-tile')).toBeNull()
  },
}

export const Mcp: Story = {
  args: { label: 'Loading MCP servers', variant: 'mcp', count: 3 },
  play: async ({ canvas, canvasElement }) => {
    expect(canvas.getByRole('status', { name: 'Loading MCP servers' })).toBeTruthy()
    const rows = [...canvasElement.querySelectorAll('[data-sk-mcp-row]')]
    expect(rows).toHaveLength(3)
    for (const row of rows) {
      const button = row.querySelector('.sk-btn') as HTMLElement
      expect(button).not.toBeNull()
      expect(button.getBoundingClientRect().height).toBeGreaterThanOrEqual(34)
    }
    // A coarse pointer gets the same --touch floor as the loaded btn-small.
    const owner = [...document.querySelectorAll('style')]
      .map(style => style.textContent ?? '')
      .find(text => text.includes('.mcp-open .sk-btn'))
    expect(owner).toBeDefined()
    expect(owner).toContain('@media (pointer: coarse)')
    expect(owner).toContain('height: var(--touch)')
    expect(canvasElement.querySelector('.set-row')).toBeNull()
  },
}

/** The flat asset rows in the phone pane: nothing spills past 390px. */
export const Narrow: Story = {
  args: { label: 'Loading subagents', variant: 'assets', count: 4 },
  decorators: [() => ({ template: '<div style="max-width: 390px"><story /></div>' })],
  play: async ({ canvas, canvasElement }) => {
    expect(canvas.getByRole('status', { name: 'Loading subagents' })).toBeTruthy()
    for (const row of canvasElement.querySelectorAll('[data-sk-asset-row]')) {
      expect((row as HTMLElement).getBoundingClientRect().width).toBeLessThanOrEqual(390)
    }
    expect(canvasElement.querySelector('.sk-tile')).toBeNull()
  },
}

/** The sectioned skills rows in the phone pane: the headings and lists both fit. */
export const SkillsNarrow: Story = {
  args: { label: 'Loading skills', variant: 'skills', count: 4 },
  decorators: [() => ({ template: '<div style="max-width: 390px"><story /></div>' })],
  play: async ({ canvas, canvasElement }) => {
    expect(canvas.getByRole('status', { name: 'Loading skills' })).toBeTruthy()
    expect(canvasElement.querySelectorAll('[data-sk-skill-section]')).toHaveLength(2)
    for (const row of canvasElement.querySelectorAll('[data-sk-asset-row]')) {
      expect((row as HTMLElement).getBoundingClientRect().width).toBeLessThanOrEqual(390)
    }
  },
}
