// @vitest-environment jsdom
//
// Settings → Devices, mounted on its own. No SettingsView, no router, no
// Pinia: the panel's only inputs are `api` and the clipboard, both stubbed.
//
// The split is the point of the page. Only an HTTPS address another device can
// reach pairs the iPhone app (and installs the web app or gets push), so it
// leads with one QR. Plain HTTP on the network is browser-only, and the steps
// to get an HTTPS address replace the QR until one exists.

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import SettingsDevices from '../settings/SettingsDevices.vue'
import { api } from '../../lib/api'
import { writeClipboard } from '../../lib/codeCopy'
import { ANDROID_APP_GROUP_URL, IOS_APP_STORE_URL } from '../../lib/nativeApps'

const trusted = { url: 'https://mini.tail1.ts.net/', kind: 'trusted' as const, source: 'tailscale' as const, secure: true, loopback: false }
const otherTrusted = { url: 'https://ciao.example.com/', kind: 'trusted' as const, secure: true, loopback: false }
const lan = { url: 'http://192.168.1.20:9443/', kind: 'lan' as const, secure: false, loopback: false }
const loopback = { url: 'http://localhost:9443/', kind: 'loopback' as const, secure: false, loopback: true }

const listing = (addresses: unknown[]) => ({ port: 9443, addresses })

vi.mock('../../lib/api', () => ({
  api: {
    get: vi.fn(),
  },
}))

vi.mock('../../lib/codeCopy', () => ({
  writeClipboard: vi.fn(async () => true),
}))

beforeEach(() => {
  vi.mocked(api.get).mockReset().mockResolvedValue(listing([trusted, lan, loopback]) as never)
  vi.mocked(writeClipboard).mockClear()
})

async function mountPanel() {
  const wrapper = mount(SettingsDevices, { attachTo: document.body })
  await flushPromises()
  return wrapper
}

describe('SettingsDevices with an HTTPS address', () => {
  it('leads with one pairing card for the iPhone app on the stable #other-devices anchor', async () => {
    const wrapper = await mountPanel()
    const card = wrapper.get('#other-devices')

    expect(card.classes()).toContain('devices-pair')
    expect(card.get('h2').text()).toBe('Scan with the Ciaobot iPhone app')
    expect(card.text()).toContain('Open the app, tap Scan QR Code, and sign in with your Ciaobot password. The code holds only the address.')
    expect(card.get('.devices-address').text()).toContain('https://mini.tail1.ts.net/')
    // Generated locally, with the mark over its centre.
    expect(card.find('.devices-qr-code svg').exists()).toBe(true)
    expect(card.find('.devices-qr-mark .ciao-mark').exists()).toBe(true)
    // The server is named from its own address.
    expect(card.get('.devices-server-name').text()).toBe('mini')
    wrapper.unmount()
  })

  it('links the App Store and Android closed test in new tabs', async () => {
    const wrapper = await mountPanel()
    const store = wrapper.get('.devices-store')
    const android = wrapper.get('.devices-store-android')

    expect(store.attributes('href')).toBe(IOS_APP_STORE_URL)
    expect(store.attributes('target')).toBe('_blank')
    expect(store.attributes('rel')).toBe('noopener noreferrer')
    expect(android.attributes('href')).toBe(ANDROID_APP_GROUP_URL)
    expect(android.attributes('target')).toBe('_blank')
    expect(android.attributes('rel')).toBe('noopener noreferrer')
    wrapper.unmount()
  })

  it('prefers the Tailscale address and lists other HTTPS addresses small under it', async () => {
    vi.mocked(api.get).mockResolvedValue(listing([otherTrusted, trusted, lan]) as never)
    const wrapper = await mountPanel()

    expect(wrapper.get('.devices-address').text()).toContain('https://mini.tail1.ts.net/')
    const more = wrapper.findAll('.devices-list--more .device-row')
    expect(more.map(row => row.text())).toEqual([expect.stringContaining('https://ciao.example.com/')])
    wrapper.unmount()
  })

  it('keeps plain HTTP and this computer in a collapsed same-Wi-Fi disclosure', async () => {
    const wrapper = await mountPanel()

    expect(wrapper.text()).toContain('Other ways in')
    expect(wrapper.text()).toContain('Any browser on your Tailscale network')
    const details = wrapper.get('details.devices-local')
    expect((details.element as HTMLDetailsElement).open).toBe(false)
    expect(details.get('summary').text()).toBe('Addresses for the same Wi-Fi only (browser, no iPhone app)')
    const rows = details.findAll('.device-row')
    expect(rows.map(row => row.attributes('data-kind'))).toEqual(['lan', 'loopback'])
    expect(rows[0].text()).toContain('Wi-Fi')
    expect(rows[1].text()).toContain('This computer')
    // No setup steps once an HTTPS address exists.
    expect(wrapper.text()).not.toContain('tailscale serve --bg')
    wrapper.unmount()
  })

  it('copies an address and confirms it on that button only', async () => {
    const wrapper = await mountPanel()
    await wrapper.get('.devices-address button').trigger('click')
    await flushPromises()

    expect(writeClipboard).toHaveBeenCalledWith('https://mini.tail1.ts.net/')
    expect(wrapper.get('.devices-address button').text()).toBe('Copied')
    expect(wrapper.get('.devices-address button').classes()).toContain('copied')
    expect(wrapper.findAll('.copied')).toHaveLength(1)
    expect(wrapper.findAll('.devices-local button').every(b => b.text() === 'Copy')).toBe(true)
    wrapper.unmount()
  })
})

describe('SettingsDevices without an HTTPS address', () => {
  beforeEach(() => {
    vi.mocked(api.get).mockResolvedValue(listing([lan, loopback]) as never)
  })

  it('shows the three steps for automatic HTTPS, the guide and Check again', async () => {
    const wrapper = await mountPanel()
    const card = wrapper.get('#other-devices')

    expect(card.get('h2').text()).toBe('Connect your iPhone in three steps')
    expect(card.findAll('.devices-steps li')).toHaveLength(3)
    expect(card.text()).toContain('sets up private HTTPS automatically')
    expect(card.text()).toContain('Scan the QR code here when it appears.')
    expect(card.find('.devices-qr-code').exists()).toBe(false)
    const guide = card.get('a.btn-primary')
    expect(guide.attributes('href')).toBe('https://www.raffaelefarinaro.com/ciaobot/remote.html')
    expect(guide.attributes('target')).toBe('_blank')
    wrapper.unmount()
  })

  it('Check again re-reads the addresses and shows the QR once one is HTTPS', async () => {
    const wrapper = await mountPanel()
    expect(api.get).toHaveBeenCalledTimes(1)

    vi.mocked(api.get).mockResolvedValue(listing([trusted, lan, loopback]) as never)
    const check = wrapper.findAll('#other-devices button').find(b => b.text() === 'Check again')!
    await check.trigger('click')
    await flushPromises()

    expect(api.get).toHaveBeenCalledTimes(2)
    expect(wrapper.get('#other-devices').classes()).toContain('devices-pair')
    expect(wrapper.find('.devices-qr-code svg').exists()).toBe(true)
    wrapper.unmount()
  })

  it('lists the network address as browser-only, without this computer', async () => {
    const wrapper = await mountPanel()

    expect(wrapper.text()).toContain('Same Wi-Fi, in a browser')
    expect(wrapper.text()).toContain("The iPhone app can't use it.")
    const rows = wrapper.findAll('.device-row')
    expect(rows.map(row => row.attributes('data-kind'))).toEqual(['lan'])
    wrapper.unmount()
  })

  it('falls back to this computer when there is no network address', async () => {
    vi.mocked(api.get).mockResolvedValue(listing([loopback]) as never)
    const wrapper = await mountPanel()

    const rows = wrapper.findAll('.device-row')
    expect(rows.map(row => row.attributes('data-kind'))).toEqual(['loopback'])
    expect(rows[0].text()).toContain('This computer')
    wrapper.unmount()
  })
})

describe('SettingsDevices loading and failure', () => {
  it('says it is looking up addresses, then names a failure with a retry', async () => {
    let reject!: (e: Error) => void
    vi.mocked(api.get).mockReturnValue(new Promise((_, r) => { reject = r }) as never)
    const wrapper = mount(SettingsDevices, { attachTo: document.body })
    await flushPromises()
    expect(wrapper.text()).toContain('Looking up addresses')

    reject(new Error('refused'))
    await flushPromises()
    expect(wrapper.get('[role="alert"]').text()).toBe('Could not read addresses: refused')

    vi.mocked(api.get).mockResolvedValue(listing([trusted]) as never)
    await wrapper.get('#other-devices button').trigger('click')
    await flushPromises()
    expect(wrapper.find('.devices-pair').exists()).toBe(true)
    wrapper.unmount()
  })
})

describe('SettingsDevices on a phone', () => {
  it('gives the address to add instead of a QR code the phone cannot scan', async () => {
    const descriptor = Object.getOwnPropertyDescriptor(navigator, 'userAgent')
    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      value: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
    })
    try {
      const wrapper = await mountPanel()
      const card = wrapper.get('#other-devices')
      expect(card.find('.devices-qr').exists()).toBe(false)
      expect(card.classes()).toContain('devices-pair--no-qr')
      expect(card.get('h2').text()).toBe('Add this address in the Ciaobot iPhone app')
      expect(card.text()).toContain('tap Add Server')
      expect(card.get('.devices-address').text()).toContain('https://mini.tail1.ts.net/')
      wrapper.unmount()
    } finally {
      if (descriptor) Object.defineProperty(navigator, 'userAgent', descriptor)
      else delete (navigator as unknown as Record<string, unknown>).userAgent
    }
  })
})
