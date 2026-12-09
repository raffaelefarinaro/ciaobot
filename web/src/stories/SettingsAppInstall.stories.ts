import type { Meta, StoryObj } from '@storybook/vue3-vite'
import { expect } from 'storybook/test'
import { onUnmounted } from 'vue'
import SettingsAppInstall from '../components/settings/SettingsAppInstall.vue'
import { installedOnDevice } from '../lib/installPrompt'
import { IOS_APP_STORE_URL, MAC_DOWNLOAD_URL } from '../lib/nativeApps'
import { settingsScope } from './settingsScope'

const UA = {
  windows: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36',
  iphone: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
  mac: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15',
}

/** The card reads the platform once at setup, so the device it describes is
 *  set before the story mounts and put back when it unmounts. The workshop's
 *  own browser would otherwise decide which card shows. */
function onDevice(ua: string) {
  return () => ({
    setup() {
      const saved = Object.getOwnPropertyDescriptor(navigator, 'userAgent')
      Object.defineProperty(navigator, 'userAgent', { value: ua, configurable: true })
      onUnmounted(() => {
        if (saved) Object.defineProperty(navigator, 'userAgent', saved)
        else Reflect.deleteProperty(navigator, 'userAgent')
      })
      return {}
    },
    template: '<story />',
  })
}

// No transport: the owner reads its platform and window facts once at setup,
// so it mounts plain under the default empty fixture fence. Windows shows the
// web-app card; IphoneApp and MacApp show the native ones.
const meta = {
  id: 'settings-app-install',
  title: 'Settings general/SettingsAppInstall',
  component: SettingsAppInstall,
  decorators: [onDevice(UA.windows), settingsScope],
  render: () => ({
    components: { SettingsAppInstall },
    template: '<SettingsAppInstall />',
  }),
} satisfies Meta<typeof SettingsAppInstall>
export default meta
type Story = StoryObj<typeof meta>

// The workshop runs on a loopback origin, which is a secure context, and in a
// browser tab, so the row reads "A browser tab" and the localhost origin.
export const Default: Story = {
  play: async ({ canvas }) => {
    expect(await canvas.findByText('A browser tab')).toBeTruthy()
    expect(canvas.getByText(/Secure: the host/)).toBeTruthy()
    const summary = canvas.getByText('Steps for every platform')
    expect((summary.closest('details') as HTMLDetailsElement).open).toBe(false)
  },
}

export const StepsExpanded: Story = {
  render: () => ({
    components: { SettingsAppInstall },
    template: '<SettingsAppInstall :expand-steps="true" />',
  }),
  play: async ({ canvas }) => {
    const summary = await canvas.findByText('Steps for every platform')
    expect((summary.closest('details') as HTMLDetailsElement).open).toBe(true)
  },
}

// The runner's keyboard events do not activate a native <summary>, so this story
// asserts the keyboard focus and its ring. The open state is StepsExpanded's.
export const KeyboardFocus: Story = {
  play: async ({ canvas, userEvent }) => {
    const summary = canvas.getByText('Steps for every platform')
    // Tab from the page start (the HTTPS help link comes first) to the summary.
    for (let i = 0; i < 5 && document.activeElement !== summary; i++) await userEvent.tab()
    expect(document.activeElement).toBe(summary)
    expect(summary.matches(':focus-visible')).toBe(true)
    expect((summary.closest('details') as HTMLDetailsElement).open).toBe(false)
  },
}

// The device-level fact comes from the install list SettingsView keeps; the
// story sets the same shared flag and clears it on teardown.
export const InstalledOnDevice: Story = {
  render: () => ({
    components: { SettingsAppInstall },
    setup() {
      installedOnDevice.value = true
      onUnmounted(() => { installedOnDevice.value = false })
      return {}
    },
    template: '<SettingsAppInstall />',
  }),
  play: async ({ canvas }) => {
    expect(await canvas.findByText(/The app is installed on this device too/)).toBeTruthy()
    expect(canvas.getByText('A browser tab')).toBeTruthy()
  },
}

export const Narrow: Story = {
  decorators: [() => ({ template: '<div style="max-width: 390px"><story /></div>' })],
  play: async ({ canvas }) => {
    const row = (await canvas.findByText('This window')).closest('.install-row') as HTMLElement
    expect(row.getBoundingClientRect().width).toBeLessThanOrEqual(390)
  },
}

export const IphoneApp: Story = {
  decorators: [onDevice(UA.iphone)],
  play: async ({ canvas }) => {
    expect(await canvas.findByText('Get the iPhone app')).toBeTruthy()
    expect(canvas.getByRole('link', { name: 'Download on the App Store' }).getAttribute('href')).toBe(IOS_APP_STORE_URL)
    expect(canvas.queryByText('Steps for every platform')).toBeNull()
  },
}

export const MacApp: Story = {
  decorators: [onDevice(UA.mac)],
  play: async ({ canvas }) => {
    expect(await canvas.findByText('Get Ciaobot for Mac')).toBeTruthy()
    expect(canvas.getByRole('link', { name: 'Download for Mac' }).getAttribute('href')).toBe(MAC_DOWNLOAD_URL)
    expect(canvas.queryByText('Steps for every platform')).toBeNull()
  },
}
