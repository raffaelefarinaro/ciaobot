import { afterEach, describe, expect, it, vi } from 'vitest'
import { isIosClient, nativeHaptic, nativeServer, openNativeServerSwitcher } from './pwaPlatform'

const g = globalThis as { ciaobotNative?: unknown, __ciaobotServer?: unknown }

describe('iOS app probes', () => {
  afterEach(() => { delete g.ciaobotNative; delete g.__ciaobotServer })

  it('is true only when the iOS app declared itself', () => {
    expect(isIosClient()).toBe(false)
    g.ciaobotNative = { platform: 'android' }
    expect(isIosClient()).toBe(false)
    g.ciaobotNative = { platform: 'ios' }
    expect(isIosClient()).toBe(true)
  })

  it('asks the native bridge for a haptic and is a no-op without one', () => {
    expect(() => nativeHaptic('send')).not.toThrow()
    const haptic = vi.fn()
    g.ciaobotNative = { platform: 'ios', haptic }
    nativeHaptic('success')
    expect(haptic).toHaveBeenCalledWith('success')
    g.ciaobotNative = { platform: 'ios', haptic: () => { throw new Error('gone') } }
    expect(() => nativeHaptic('send')).not.toThrow()
  })

  it('reads the app server only inside the iOS app, and validates it', () => {
    g.__ciaobotServer = { label: 'Studio', monogram: 'S', tint: '#8B6FE0', status: 'live', othersNeedYou: 2, serverCount: 3 }
    expect(nativeServer()).toBeNull()
    g.ciaobotNative = { platform: 'ios' }
    expect(nativeServer()).toEqual({ label: 'Studio', monogram: 'S', tint: '#8B6FE0', status: 'live', othersNeedYou: 2, serverCount: 3 })
    g.__ciaobotServer = { label: 'studio', tint: 'red; background:url(x)', status: 'hacked', othersNeedYou: -4, serverCount: 'many' }
    expect(nativeServer()).toEqual({ label: 'studio', monogram: 'S', tint: '#FB923C', status: 'connecting', othersNeedYou: 0, serverCount: 1 })
    g.__ciaobotServer = { label: '   ' }
    expect(nativeServer()).toBeNull()
  })

  it('asks the app for its switcher and is a no-op without one', () => {
    expect(() => openNativeServerSwitcher()).not.toThrow()
    const switchServer = vi.fn()
    g.ciaobotNative = { platform: 'ios', switchServer }
    openNativeServerSwitcher()
    expect(switchServer).toHaveBeenCalledOnce()
  })
})
