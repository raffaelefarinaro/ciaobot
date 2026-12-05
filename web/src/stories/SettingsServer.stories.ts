import type { Meta, StoryObj } from '@storybook/vue3-vite'
import { expect, fn, waitFor } from 'storybook/test'
import SettingsServer from '../components/settings/SettingsServer.vue'
import type { RoutineSettings } from '../lib/types'

/**
 * SettingsServer (the `components-settings-settings-server` inventory row,
 * #3307): the Developer card (source checkout and log level). It
 * takes props only, so these stories render the production component with
 * synthetic routine settings and a spy in place of persistence.
 */

const baseRoutines: RoutineSettings = {
  model_options: { anthropic: [] },
  log_level: '',
  app_repo: '',
  server_defaults: {
    log_level: 'info',
    log_levels: ['debug', 'info', 'warning', 'error'],
  },
  server_running: { log_level: 'info' },
}

const meta = {
  id: 'settings-server',
  title: 'Settings access and memory/SettingsServer',
  component: SettingsServer,
  tags: ['!autodocs'],
  args: { routines: baseRoutines, routinesSaving: false },
  parameters: {
    docs: { disable: true, story: { inline: false } },
    controls: { disable: true },
  },
  render: (args) => ({
    components: { SettingsServer },
    setup() {
      return { args }
    },
    template: '<SettingsServer v-bind="args" />',
  }),
} satisfies Meta<typeof SettingsServer>
export default meta
type Story = StoryObj<typeof meta>

const cardSelect = (canvasElement: HTMLElement) => canvasElement.querySelector('select') as HTMLSelectElement

const developerToggle = (canvasElement: HTMLElement) =>
  canvasElement.querySelector('.developer-toggle') as HTMLButtonElement

export const DeveloperClosed: Story = {
  args: { saveRoutines: fn() },
  play: async ({ canvasElement, userEvent }) => {
    const toggle = developerToggle(canvasElement)
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(canvasElement.querySelector('#developer-panel')).toBeNull()
    await userEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(canvasElement.querySelector('#developer-panel')).toBeTruthy()
  },
}

export const DeveloperOpen: Story = {
  args: { saveRoutines: fn() },
  play: async ({ args, canvasElement, userEvent }) => {
    await userEvent.click(developerToggle(canvasElement))
    expect(canvasElement.querySelector('[role="switch"]')).toBeNull()
    const save = [...canvasElement.querySelectorAll('button')].find((button) => button.textContent?.trim() === 'Save') as HTMLButtonElement
    expect(save.disabled).toBe(true)
    const checkout = canvasElement.querySelector('#developer-panel input[type="text"]') as HTMLInputElement
    await userEvent.type(checkout, '/src/ciaobot')
    await userEvent.click(save)
    expect(args.saveRoutines).toHaveBeenCalledWith({ app_repo: '/src/ciaobot' })
  },
}

export const DeveloperLogLevelPending: Story = {
  args: {
    saveRoutines: fn(),
    routines: { ...baseRoutines, log_level: 'debug' },
  },
  play: async ({ canvasElement, userEvent }) => {
    await userEvent.click(developerToggle(canvasElement))
    await waitFor(() => expect(canvasElement.querySelector('[role="status"]')?.textContent)
      .toContain('Restart Ciaobot to log at debug'))
  },
}

export const DeveloperSaving: Story = {
  args: { saveRoutines: fn(), routinesSaving: true },
  play: async ({ args, canvasElement }) => {
    expect(developerToggle(canvasElement).getAttribute('aria-expanded')).toBe('false')
    // The toggle itself stays usable while saving; only the persisted controls lock.
    const panelToggle = developerToggle(canvasElement)
    panelToggle.click()
    await waitFor(() => expect(canvasElement.querySelector('#developer-panel')).toBeTruthy())
    const select = cardSelect(canvasElement)
    expect(select.disabled).toBe(true)
    const save = [...canvasElement.querySelectorAll('button')].find((button) => button.textContent?.trim() === 'Save') as HTMLButtonElement
    expect(save.disabled).toBe(true)
    save.click()
    expect(args.saveRoutines).not.toHaveBeenCalled()
  },
}
