import { afterEach, describe, expect, it, vi } from 'vitest'
import { installTapHaptics, isIosClient, nativeHaptic, nativeServer, openNativeServerSwitcher, resetNativeHapticForTest } from './pwaPlatform'

const g = globalThis as { ciaobotNative?: unknown, __ciaobotServer?: unknown }

describe('mobile app probes', () => {
  afterEach(() => { delete g.ciaobotNative; delete g.__ciaobotServer; resetNativeHapticForTest(); vi.useRealTimers() })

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

  it('plays one haptic per gesture: a repeat or a trailing tick is dropped, a different outcome is not', () => {
    vi.useFakeTimers()
    const haptic = vi.fn()
    g.ciaobotNative = { platform: 'ios', haptic }
    nativeHaptic('success')
    nativeHaptic('success')
    nativeHaptic('selection')
    nativeHaptic('tap')
    expect(haptic.mock.calls).toEqual([['success']])
    nativeHaptic('error')
    expect(haptic.mock.calls).toEqual([['success'], ['error']])
    vi.advanceTimersByTime(400)
    nativeHaptic('selection')
    expect(haptic.mock.calls).toEqual([['success'], ['error'], ['selection']])
  })

  it.each(['ios', 'android'])('ticks on %s app button presses, skipping disabled and opted-out ones', platform => {
    vi.useFakeTimers()
    let onClick: ((event: { target: unknown }) => void) | undefined
    const doc = { addEventListener: vi.fn((_type: string, fn: typeof onClick) => { onClick = fn }) } as unknown as Document
    installTapHaptics(doc)
    expect(doc.addEventListener).not.toHaveBeenCalled()

    const haptic = vi.fn()
    g.ciaobotNative = { platform, haptic }
    installTapHaptics(doc)
    const el = (attrs: Record<string, string> = {}, tappable = true, extra: object = {}) => {
      const node: Record<string, unknown> = {
        ...extra,
        getAttribute: (name: string) => attrs[name] ?? null,
      }
      node.closest = (selector: string) => {
        if (selector === '[data-haptic="none"]') return attrs['data-haptic'] === 'none' ? node : null
        return tappable ? node : null
      }
      return node
    }
    const press = (target: unknown) => { onClick?.({ target }); vi.advanceTimersByTime(400) }
    press(el())
    press(el({}, false))
    press(el({}, true, { disabled: true }))
    press(el({ 'aria-disabled': 'true' }))
    press(el({ 'data-haptic': 'none' }))
    expect(haptic.mock.calls).toEqual([['selection']])
  })

  it.each(['ios', 'android'])('reads and validates the %s app server', platform => {
    g.__ciaobotServer = { label: 'Studio', monogram: 'S', tint: '#8B6FE0', status: 'live', othersNeedYou: 2, serverCount: 3 }
    expect(nativeServer()).toBeNull()
    g.ciaobotNative = { platform }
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
