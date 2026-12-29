// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest'

import { api } from './api'

const fetchMock = vi.hoisted(() => vi.fn())
vi.stubGlobal('fetch', fetchMock)

afterEach(() => {
  fetchMock.mockReset()
})

function jsonResponse(body: unknown): Response {
  return {
    status: 200,
    ok: true,
    headers: { get: () => 'application/json' },
    text: async () => JSON.stringify(body),
  } as unknown as Response
}

describe('same-origin request containment', () => {
  it('sends relative paths from the page origin with query strings intact', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ ok: true }))
    await api.get('/api/chats?active_only=1')
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/chats?active_only=1',
      expect.objectContaining({ credentials: 'same-origin' }),
    )
  })

  it('bypasses the HTTP cache so a resumed page never reads stale history', async () => {
    // API JSON carries no Cache-Control header; a WebKit PWA resumed from a
    // push must not answer /messages from a copy taken before the reply.
    fetchMock.mockResolvedValue(jsonResponse({}))
    await api.get('/api/chats/c1/messages?limit=50')
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ cache: 'no-store' })
  })

  it('keeps encoded path segments byte-for-byte', async () => {
    fetchMock.mockResolvedValue(jsonResponse({}))
    await api.get('/api/workspaces/my%20ws/files/a%2Fb')
    expect(fetchMock.mock.calls[0][0]).toBe('/api/workspaces/my%20ws/files/a%2Fb')
  })

  it('still resolves a same-origin absolute URL', async () => {
    fetchMock.mockResolvedValue(jsonResponse({}))
    await api.get('http://localhost:3000/api/status')
    expect(fetchMock.mock.calls[0][0]).toBe('/api/status')
  })

  it.each([
    'https://evil.example/api/chats',
    '//evil.example/api/chats',
    'javascript:alert(1)',
    'data:text/plain,hi',
  ])('refuses %s before any request is made', async (path) => {
    await expect(api.get(path)).rejects.toThrow(`Blocked non-same-origin API path: ${path}`)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('session expiry', () => {
  function unauthorized(): Response {
    return {
      status: 401,
      ok: false,
      headers: { get: () => 'application/json' },
      json: async () => ({ error: 'unauthorized' }),
      text: async () => JSON.stringify({ error: 'unauthorized' }),
    } as unknown as Response
  }

  it('raises the quick sign-in event instead of leaving /quick on a 401', async () => {
    const assign = vi.fn()
    const raised = vi.fn()
    window.addEventListener('ciao:quick-sign-in-required', raised)
    try {
      fetchMock.mockResolvedValue(unauthorized())
      vi.stubGlobal('location', { ...window.location, pathname: '/quick', assign })
      await expect(api.get('/api/projects')).rejects.toMatchObject({ status: 401 })
      expect(raised).toHaveBeenCalledTimes(1)
      expect(assign).not.toHaveBeenCalled()

      vi.stubGlobal('location', { ...window.location, pathname: '/', assign })
      await expect(api.post('/api/auth/logout')).rejects.toMatchObject({ status: 401 })
      expect(assign).not.toHaveBeenCalled()
      await expect(api.get('/api/projects')).rejects.toMatchObject({ status: 401 })
      expect(assign).toHaveBeenCalledWith('/login')
      expect(raised).toHaveBeenCalledTimes(1)
    } finally {
      window.removeEventListener('ciao:quick-sign-in-required', raised)
      // Unstubbing also drops this file's module-level fetch stub: put it back.
      vi.unstubAllGlobals()
      vi.stubGlobal('fetch', fetchMock)
    }
  })
})
