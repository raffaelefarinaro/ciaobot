// @vitest-environment jsdom
import { expect, it } from 'vitest'
import { artifactLink } from './artifactLinks'

it('canonicalizes web destinations and preserves exact app links', () => {
  expect(artifactLink('HTTPS://Example.org:443/report?q=1#next')).toBe('https://example.org/report?q=1#next')
  expect(artifactLink('http://example.org')).toBe('http://example.org/')
  expect(artifactLink(`${location.origin}/chat/chat-deadbeef`)).toBe('/chat/chat-deadbeef')
  expect(artifactLink('/tasks')).toBe('/tasks')
})

it.each([
  null, {}, 42, '', '#here', '../file', '//example.org', '/api/status', '/ws/chat',
  '/tasks?redirect=x', 'file:///etc', 'javascript:alert(1)', 'data:text/html,bad',
  'blob:https://example.org/foo', 'https://user:pass@example.org', 'https:///host',
  'https://example.org\\@other', 'https://ex\nample.org', 'https://example.org/\u202eabc',
  `${location.origin}/api/status`, `${location.origin}/unknown/../tasks`,
  `https://example.org/${'a'.repeat(8192)}`,
])('rejects unsafe or unsupported destination %#', value => {
  expect(artifactLink(value)).toBeNull()
})
