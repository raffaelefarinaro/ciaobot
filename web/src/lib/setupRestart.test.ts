import { describe, expect, it } from 'vitest'
import { setupPortDestination } from './setupRestart'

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

  it('is unchanged when the server did not report its current port', () => {
    expect(setupPortDestination({ ...base, enginePort: undefined })).toEqual({ kind: 'unchanged' })
    expect(setupPortDestination({ ...base, enginePort: 0 })).toEqual({ kind: 'unchanged' })
  })

  it('is unchanged for a port that cannot be used', () => {
    expect(setupPortDestination({ ...base, selectedPort: Number.NaN })).toEqual({ kind: 'unchanged' })
    expect(setupPortDestination({ ...base, selectedPort: 70000 })).toEqual({ kind: 'unchanged' })
  })

  it('lets the Mac app reconnect instead of giving a cross-origin address', () => {
    expect(setupPortDestination({ ...base, desktop: true })).toEqual({
      kind: 'desktop',
      port: 9443,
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
