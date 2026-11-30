import type { Meta, StoryObj } from '@storybook/vue3-vite'
import { expect, fn, waitFor } from 'storybook/test'
import SettingsServer from '../components/settings/SettingsServer.vue'
import type { RoutineSettings } from '../lib/types'

/**
 * SettingsServer (the `components-settings-settings-server` inventory row,
 * #3307): the Network access and Source checkout cards, selected by `section`. It
 * takes props only, so these stories render the production component with
 * synthetic routine settings and a spy in place of persistence.
 */

const baseRoutines: RoutineSettings = {
  model_options: { anthropic: [] },
  pwa_host: '',
  app_repo: '',
  server_defaults: {
    pwa_host: '0.0.0.0',
  },
  server_running: { pwa_host: '0.0.0.0' },
}

const meta = {
  id: 'settings-server',
  title: 'Settings access and memory/SettingsServer',
  component: SettingsServer,
  tags: ['!autodocs'],
  args: { section: 'network', routines: baseRoutines, routinesSaving: false },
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

export const NetworkDefault: Story = {
  args: { saveRoutines: fn() },
  play: async ({ args, canvasElement, userEvent }) => {
    const select = cardSelect(canvasElement)
    expect(select.value).toBe('')
    expect(select.disabled).toBe(false)
    expect(canvasElement.querySelector('[role="status"]')).toBeNull()
    await userEvent.selectOptions(select, '127.0.0.1')
    expect(args.saveRoutines).toHaveBeenCalledWith({ pwa_host: '127.0.0.1' })
  },
}

export const NetworkRestartPending: Story = {
  args: {
    saveRoutines: fn(),
    routines: { ...baseRoutines, pwa_host: '127.0.0.1' },
  },
  play: async ({ canvasElement }) => {
    expect(cardSelect(canvasElement).value).toBe('127.0.0.1')
    await waitFor(() => expect(canvasElement.querySelector('[role="status"]')?.textContent)
      .toContain('Restart Ciaobot to listen on 127.0.0.1'))
  },
}

export const NetworkCustomHost: Story = {
  args: {
    saveRoutines: fn(),
    routines: {
      ...baseRoutines,
      pwa_host: '192.0.2.44',
      server_running: { pwa_host: '192.0.2.44' },
    },
  },
  play: async ({ canvasElement }) => {
    const select = cardSelect(canvasElement)
    expect(select.value).toBe('192.0.2.44')
    expect([...select.options].map((option) => option.textContent?.trim())).toContain('Custom address: 192.0.2.44')
    expect(canvasElement.querySelector('[role="status"]')).toBeNull()
  },
}

export const NetworkUnloaded: Story = {
  args: { saveRoutines: fn(), routines: null },
  play: async ({ canvasElement }) => {
    expect(cardSelect(canvasElement).disabled).toBe(true)
  },
}

export const SourceCheckout: Story = {
  args: { section: 'source-checkout', saveRoutines: fn() },
  play: async ({ args, canvasElement, userEvent }) => {
    expect(canvasElement.querySelector('[role="switch"]')).toBeNull()
    const save = [...canvasElement.querySelectorAll('button')].find((button) => button.textContent?.trim() === 'Save') as HTMLButtonElement
    expect(save.disabled).toBe(true)
    const checkout = canvasElement.querySelector('input[type="text"]') as HTMLInputElement
    await userEvent.type(checkout, '/src/ciaobot')
    await userEvent.click(save)
    expect(args.saveRoutines).toHaveBeenCalledWith({ app_repo: '/src/ciaobot' })
  },
}

export const SourceCheckoutSaving: Story = {
  args: { section: 'source-checkout', saveRoutines: fn(), routinesSaving: true },
  play: async ({ args, canvasElement }) => {
    expect(canvasElement.querySelector('input')?.disabled).toBe(true)
    const save = [...canvasElement.querySelectorAll('button')].find((button) => button.textContent?.trim() === 'Save') as HTMLButtonElement
    expect(save.disabled).toBe(true)
    save.click()
    expect(args.saveRoutines).not.toHaveBeenCalled()
  },
}
