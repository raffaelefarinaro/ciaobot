import type { Meta, StoryObj } from '@storybook/vue3-vite'
import { expect } from 'storybook/test'
import { onUnmounted } from 'vue'
import SettingsMacDevice from '../components/settings/SettingsMacDevice.vue'
import { settingsScope } from './settingsScope'

function withBridge(preferences: { keepAwake?: boolean; hideDockIcon?: boolean; widgetWorkspace?: { choices: string[]; selected: string | null } }) {
  return () => ({
    components: { SettingsMacDevice },
    setup() {
      const g = globalThis as { webkit?: unknown }
      const original = g.webkit
      const state = {
        v: 1, notifications: null, showInMenuBar: true,
        startAtSignIn: { enabled: true, detail: '', retry: null },
        ...structuredClone(preferences),
      }
      async function postMessage({ op, on, name }: { op: string; on: boolean; name: string | null }) {
        if (op === 'setWidgetWorkspace' && state.widgetWorkspace) state.widgetWorkspace.selected = name
        if (op === 'setKeepAwake') state.keepAwake = on
        if (op === 'setHideDockIcon') state.hideDockIcon = on
        if (op === 'setShowInMenuBar') state.showInMenuBar = on
        if (op === 'setStartAtSignIn') state.startAtSignIn.enabled = on
        return structuredClone(state)
      }
      g.webkit = { messageHandlers: { ciaobotAppSettings: { postMessage } } }
      onUnmounted(() => {
        if (original === undefined) delete g.webkit
        else g.webkit = original
      })
    },
    template: `<section class="card" style="max-width: 640px">
      <h2 class="section-title">This Mac</h2>
      <SettingsMacDevice />
    </section>`,
  })
}

const meta = {
  id: 'settings-mac-device',
  title: 'Settings general/SettingsMacDevice',
  component: SettingsMacDevice,
  decorators: [settingsScope],
  render: withBridge({
    keepAwake: true, hideDockIcon: false,
    widgetWorkspace: { choices: ['Personal', 'Work'], selected: null },
  }),
} satisfies Meta<typeof SettingsMacDevice>
export default meta
type Story = StoryObj<typeof meta>

export const ThisMac: Story = {
  play: async ({ canvas }) => {
    expect(await canvas.findByRole('switch', { name: 'Keep this Mac awake' })).toHaveAttribute('aria-checked', 'true')
    expect(canvas.getByRole('switch', { name: 'Hide Dock icon' })).toHaveAttribute('aria-checked', 'false')
    expect(canvas.getByRole('button', { name: 'Follow Ciaobot' })).toHaveAttribute('aria-pressed', 'true')
  },
}

export const OlderApp: Story = {
  render: withBridge({}),
  play: async ({ canvas }) => {
    await canvas.findByRole('switch', { name: 'Show in menu bar' })
    expect(canvas.queryByText('Keep this Mac awake')).toBeNull()
    expect(canvas.queryByText('Hide Dock icon')).toBeNull()
    expect(canvas.queryByText('Widget workspace')).toBeNull()
  },
}
