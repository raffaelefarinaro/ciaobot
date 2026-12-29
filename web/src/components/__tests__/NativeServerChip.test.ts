// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import NativeServerChip from '../NativeServerChip.vue'

const g = globalThis as { ciaobotNative?: unknown, __ciaobotServer?: unknown }

describe('NativeServerChip', () => {
  afterEach(() => { delete g.ciaobotNative; delete g.__ciaobotServer })

  it('renders nothing outside the mobile apps', () => {
    g.__ciaobotServer = { label: 'Studio', status: 'live' }
    expect(mount(NativeServerChip).find('button').exists()).toBe(false)
  })

  it('keeps a usable picker when an older shell cannot provide a saved name', async () => {
    const switchServer = vi.fn()
    g.ciaobotNative = { platform: 'ios', switchServer }
    const wrapper = mount(NativeServerChip, { props: { homePicker: true } })
    expect(wrapper.get('.server-name').text()).toBe('Servers')
    await wrapper.get('button').trigger('click')
    expect(switchServer).toHaveBeenCalledOnce()
    wrapper.unmount()
  })

  it.each(['ios', 'android'])('names the server, follows %s updates and opens the switcher', async platform => {
    const switchServer = vi.fn()
    g.ciaobotNative = { platform, switchServer }
    g.__ciaobotServer = { label: 'Studio', monogram: 'S', tint: '#8B6FE0', status: 'connecting', othersNeedYou: 0, serverCount: 2 }
    const wrapper = mount(NativeServerChip, { attachTo: document.body })
    const button = wrapper.get('button')
    expect(button.text()).toContain('Studio')
    expect(button.attributes('aria-label')).toBe('Server: Studio, connecting. Switch server')
    expect(wrapper.find('.server-others').exists()).toBe(false)

    g.__ciaobotServer = { label: 'Studio', monogram: 'S', tint: '#8B6FE0', status: 'live', othersNeedYou: 3, serverCount: 2 }
    window.dispatchEvent(new Event('ciaobot-native-server'))
    await wrapper.vm.$nextTick()
    expect(wrapper.find('.server-dot--live').exists()).toBe(true)
    expect(wrapper.find('.server-others').exists()).toBe(true)
    expect(button.attributes('aria-label')).toBe('Server: Studio, connected, 3 waiting on other servers. Switch server')

    await button.trigger('click')
    expect(switchServer).toHaveBeenCalledOnce()
    wrapper.unmount()
  })

  it('keeps the Home picker name without a tile when native status arrives', async () => {
    g.ciaobotNative = { platform: 'ios', serverLabel: async () => 'Home MacMini' }
    const wrapper = mount(NativeServerChip, { props: { homePicker: true } })
    await vi.waitFor(() => expect(wrapper.get('button').text()).toBe('Home MacMini'))
    expect(wrapper.find('.server-tile').exists()).toBe(false)
    g.__ciaobotServer = { label: 'Home MacMini', monogram: 'H', tint: '#4CAF50', status: 'live', othersNeedYou: 1 }
    window.dispatchEvent(new Event('ciaobot-native-server'))
    await wrapper.vm.$nextTick()
    expect(wrapper.get('button').text()).toBe('Home MacMini')
    expect(wrapper.find('.server-tile').exists()).toBe(false)
    expect(wrapper.find('.server-dot--live').exists()).toBe(true)
    expect(wrapper.find('.server-others').exists()).toBe(true)
    wrapper.unmount()
  })

  it('shows only the tile when compact', () => {
    g.ciaobotNative = { platform: 'ios' }
    g.__ciaobotServer = { label: 'Laptop', monogram: 'L', tint: '#4CAF50', status: 'live' }
    const wrapper = mount(NativeServerChip, { props: { compact: true } })
    expect(wrapper.find('.server-name').exists()).toBe(false)
    expect(wrapper.get('.server-tile').text()).toBe('L')
  })
})
