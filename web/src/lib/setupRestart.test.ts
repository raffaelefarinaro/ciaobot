import { describe, expect, it } from 'vitest'
import { isValidSetupPort, setupPortDestination } from './setupRestart'

describe('isValidSetupPort', () => {
  it('accepts only whole numbers inside 1..65535', () => {
    expect(isValidSetupPort(1)).toBe(true)
    expect(isValidSetupPort(65535)).toBe(true)
    expect(isValidSetupPort(8443)).toBe(true)
    expect(isValidSetupPort(0)).toBe(false)
    expect(isValidSetupPort(65536)).toBe(false)
    expect(isValidSetupPort(8443.5)).toBe(false)
    expect(isValidSetupPort('8443')).toBe(false)
    expect(isValidSetupPort(Number.NaN)).toBe(false)
    expect(isValidSetupPort(undefined)).toBe(false)
  })
})

describe('setupPortDestination', () => {
  const base = {
    desktop: false,
    origin: 'http://localhost:8443',
    enginePort: 8443,
    selectedPort: 9443,
  }

  it('is unchanged when the chosen port is the engine port', () => {
    expect(setupPortDestination({ ...base, selectedPort: 8443 })).toEqual({ kind: 'unchanged' })
  })

  it('never treats an unknown or malformed engine port as unchanged', () => {
    expect(setupPortDestination({ ...base, enginePort: undefined })).toEqual({
      kind: 'unknown',
      selectedPort: 9443,
    })
    expect(setupPortDestination({ ...base, enginePort: 0 })).toEqual({ kind: 'unknown', selectedPort: 9443 })
    expect(setupPortDestination({ ...base, enginePort: 70000 })).toEqual({ kind: 'unknown', selectedPort: 9443 })
    expect(setupPortDestination({ ...base, enginePort: 8443.5 })).toEqual({ kind: 'unknown', selectedPort: 9443 })
    expect(setupPortDestination({ ...base, enginePort: '8443' as unknown as number })).toEqual({
      kind: 'unknown',
      selectedPort: 9443,
    })
  })

  it('gives no destination for a chosen port outside 1..65535', () => {
    expect(setupPortDestination({ ...base, selectedPort: 0 })).toEqual({ kind: 'unknown', selectedPort: null })
    expect(setupPortDestination({ ...base, selectedPort: 65536 })).toEqual({ kind: 'unknown', selectedPort: null })
    expect(setupPortDestination({ ...base, selectedPort: Number.NaN })).toEqual({ kind: 'unknown', selectedPort: null })
  })

  it('accepts both port boundaries', () => {
    expect(setupPortDestination({ ...base, origin: 'http://localhost:1', enginePort: 1, selectedPort: 2 })).toEqual({
      kind: 'loopback',
      port: 2,
      href: 'http://localhost:2/login',
    })
    expect(setupPortDestination({ ...base, origin: 'http://localhost:65535', enginePort: 65535, selectedPort: 65534 })).toEqual({
      kind: 'loopback',
      port: 65534,
      href: 'http://localhost:65534/login',
    })
  })

  it('lets the Mac app reconnect instead of giving a cross-origin address', () => {
    expect(setupPortDestination({ ...base, desktop: true })).toEqual({
      kind: 'desktop',
      port: 9443,
    })
  })

  it('does not claim desktop guidance when the engine port is unknown', () => {
    expect(setupPortDestination({ ...base, desktop: true, enginePort: undefined })).toEqual({
      kind: 'unknown',
      selectedPort: 9443,
    })
  })

  it('links a direct loopback page to the same host and selected port', () => {
    expect(setupPortDestination(base)).toEqual({
      kind: 'loopback',
      port: 9443,
      href: 'http://localhost:9443/login',
    })
  })

  it('keeps IPv6 loopback bracketed in the destination', () => {
    expect(setupPortDestination({ ...base, origin: 'http://[::1]:8443' })).toEqual({
      kind: 'loopback',
      port: 9443,
      href: 'http://[::1]:9443/login',
    })
  })

  it('never links through a proxy or tunnel on the same loopback host', () => {
    expect(setupPortDestination({ ...base, origin: 'http://localhost:3000' })).toEqual({
      kind: 'mediated',
      port: 9443,
      origin: 'http://localhost:3000',
    })
  })

  it('never links a non-loopback page, even when the port is direct', () => {
    expect(setupPortDestination({ ...base, origin: 'https://ciao.example.test:8443' })).toEqual({
      kind: 'mediated',
      port: 9443,
      origin: 'https://ciao.example.test:8443',
    })
  })

  it('refuses a non-http origin', () => {
    expect(setupPortDestination({ ...base, origin: 'file:///tmp/ciaobot' })).toEqual({
      kind: 'mediated',
      port: 9443,
      origin: 'file:///tmp/ciaobot',
    })
  })
})
