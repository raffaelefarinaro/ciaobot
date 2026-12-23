// @vitest-environment node
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { JSDOM } from 'jsdom'
import { effectScope, shallowRef } from 'vue'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useArtifactState } from './useArtifactState'

const script = readFileSync(new URL('../../../ciao/web/artifact_bridge.py', import.meta.url), 'utf8')
  .split('BRIDGE_SCRIPT = r"""')[1].split('"""')[0]
const origin = 'https://ciao.test'
const template = 'a'.repeat(64)
const cleanup: (() => void)[] = []
const digest = (html: string) => createHash('sha256').update(html).digest('hex')
const tick = () => new Promise(resolve => setImmediate(resolve))
const fetchPage = vi.fn()

beforeEach(() => {
  const { window } = new JSDOM('', { url: origin })
  vi.stubGlobal('location', window.location)
  vi.stubGlobal('localStorage', window.localStorage)
  vi.stubGlobal('fetch', fetchPage.mockReset())
  cleanup.push(() => window.close())
})
afterEach(() => {
  cleanup.splice(0).forEach(fn => fn())
  vi.unstubAllGlobals()
})

function mount(scope = 'workspace/chat/path', hash = template, suffix = '', revision = '1') {
  const src = `${origin}/api/workspace-html?path=file.html&t=${revision}`
  const tag = '<script data-ciao-artifact-bridge'
  const body = `${tag}>${script}</script>${suffix}`
  const html = body.replace(tag, hash ? `${tag} data-template="${hash}"` : `${tag} data-state-template="${digest(body)}"`)
  const { window: w } = new JSDOM(html, { url: src, runScripts: 'dangerously' })
  Object.assign(w, { structuredClone })
  const api = w.eval('window.ciao') as {
    saveState(value: unknown): void
    onState(cb: (value: unknown) => void): () => void
  }
  const response = new Response(html, {
    headers: { 'Content-Type': 'text/html; charset=utf-8', ...(hash && { 'X-Artifact-Template': hash }) },
  })
  Object.defineProperty(response, 'url', { value: src, configurable: true })
  fetchPage.mockResolvedValue(response)
  const send = vi.fn((data, target, ports) => {
    expect(data).toEqual({ type: 'ciao:state-port' })
    expect(target).toBe('*')
    w.dispatchEvent(new w.MessageEvent('message', { source: w.parent, data, ports }))
    cleanup.push(() => ports[0].close())
  })
  const frame = Object.assign(new EventTarget(), {
    src, contentWindow: { postMessage: send }, hasAttribute: () => false,
  }) as unknown as HTMLIFrameElement
  const owner = effectScope()
  const key = shallowRef(scope)
  owner.run(() => useArtifactState(shallowRef(frame), () => key.value))
  cleanup.push(() => { owner.stop(); w.close() })
  const load = () => frame.dispatchEvent(new Event('load'))
  const restore = () => new Promise(resolve => api.onState(resolve))
  load()
  return { api, load, restore, send, key, response, src }
}

it('opts in, restores through a new document after data refresh, clears, and isolates scopes', async () => {
  const page = mount()
  await tick()
  expect(fetchPage).not.toHaveBeenCalled()
  expect(await page.restore()).toBeNull()
  page.api.saveState({ page: 2, filter: ['open'] })
  await vi.waitFor(() => expect(localStorage.length).toBe(1))
  expect(await mount('workspace/other/path').restore()).toBeNull()
  const reload = mount(undefined, template, 'new data', '2')
  expect(await reload.restore()).toEqual({ page: 2, filter: ['open'] })
  reload.api.saveState(null)
  await vi.waitFor(() => expect(localStorage.length).toBe(0))
  expect(await mount().restore()).toBeNull()
})

it.each([true, false])('invalidates changed HTML (managed=%s) and snapshots early edits', async managed => {
  const page = mount(undefined, managed ? template : '')
  const value = { tab: 3 }
  page.api.saveState(value)
  value.tab++
  expect(await page.restore()).toEqual({ tab: 3 })
  await vi.waitFor(() => expect(localStorage.length).toBe(1))
  expect(await mount(undefined, managed ? template : '').restore()).toEqual({ tab: 3 })
  expect(await mount(undefined, managed ? 'b'.repeat(64) : '', 'changed').restore()).toBeNull()
  expect(localStorage.length).toBe(0)
})

it('refuses secrets, non-JSON, prototype keys and oversized UTF-8 before storage', async () => {
  const page = mount()
  await page.restore()
  const write = vi.spyOn(Object.getPrototypeOf(localStorage), 'setItem')
  const cycle: unknown[] = []
  cycle.push(cycle)
  for (const value of [
    cycle, NaN, new Date(), new Map(), { user: { api_key: 'x' } }, { password: 'x' },
    JSON.parse('{"__proto__":1}'), { constructor: 1 }, ['Bearer example'], '♥'.repeat(3000),
  ]) page.api.saveState(value)
  page.api.saveState(false)
  await vi.waitFor(() => expect(localStorage.length).toBe(1))
  expect(write).toHaveBeenCalledTimes(1)
  expect(await mount().restore()).toBe(false)
  write.mockRestore()
})

it('rejects a mismatched host template or revision and closes on a second load or scope switch', async () => {
  for (const reason of ['hash', 'revision', 'navigation', 'scope']) {
    const page = mount()
    if (reason === 'hash') page.response.headers.set('X-Artifact-Template', 'b'.repeat(64))
    if (reason === 'revision') Object.defineProperty(page.response, 'url', { value: page.src + '2' })
    const seen = vi.fn()
    page.api.onState(seen)
    if (reason === 'navigation') page.load()
    if (reason === 'scope') page.key.value = 'other'
    await tick()
    await tick()
    expect(page.send).toHaveBeenCalledTimes(1)
    expect(seen).not.toHaveBeenCalled()
  }
})

it('evicts oldest scopes and expires stored edits', async () => {
  const page = mount()
  await page.restore()
  for (let i = 0; i < 32; i++) {
    localStorage.setItem(`ciao:artifact-state:v1:${i}`, JSON.stringify({ time: Date.now() - 100 + i, template, value: i }))
  }
  page.api.saveState(42)
  await vi.waitFor(() => expect(localStorage.getItem('ciao:artifact-state:v1:0')).toBeNull())
  expect(localStorage.length).toBe(32)
  const time = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 8 * 86400000)
  expect(await mount().restore()).toBeNull()
  expect(localStorage.length).toBe(0)
  time.mockRestore()
})

it('aborts a pending verification on navigation and never restores into the replacement document', async () => {
  const first = mount()
  await first.restore()
  first.api.saveState({ selected: 7 })
  await vi.waitFor(() => expect(localStorage.length).toBe(1))
  const page = mount()
  let finish!: (response: Response) => void
  const pending = new Promise<Response>(resolve => { finish = resolve })
  fetchPage.mockReturnValueOnce(pending)
  const seen = vi.fn()
  page.api.onState(seen)
  await vi.waitFor(() => expect(fetchPage).toHaveBeenCalledTimes(2))
  const [url, init] = fetchPage.mock.calls[1]
  expect(url).toBe(page.src)
  expect(init).toMatchObject({ mode: 'same-origin', redirect: 'error', cache: 'no-store' })
  page.load()
  expect(init.signal.aborted).toBe(true)
  finish(page.response)
  await tick()
  expect(page.send).toHaveBeenCalledTimes(1)
  expect(seen).not.toHaveBeenCalled()
})

it('rejects one-off content changed under an unchanged state marker', async () => {
  const page = mount(undefined, '')
  const changed = new Response(await page.response.text() + '<p>edited</p>', { headers: page.response.headers })
  Object.defineProperty(changed, 'url', { value: page.src })
  fetchPage.mockResolvedValueOnce(changed)
  const seen = vi.fn()
  page.api.onState(seen)
  await vi.waitFor(() => expect(changed.bodyUsed).toBe(true))
  await tick()
  expect(seen).not.toHaveBeenCalled()
})
