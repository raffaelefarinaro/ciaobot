// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import SharedBrainMap from '../SharedBrainMap.vue'

const get = vi.hoisted(() => vi.fn())
vi.mock('../../lib/api', () => ({ api: { get } }))

const personal = [{ id: 'own', title: 'Own note', type: 'note', degree: 0 }]
const payload = {
  workspace: 'alpha',
  brains: [
    { id: 'brain', name: 'Team', kind: 'folder', status: 'available', truncated: false,
      nodes: [{ id: 'shared', title: 'Shared note', type: 'note', degree: 0 }], edges: [] },
    { id: 'off', name: 'Old team', kind: 'git', status: 'disabled', truncated: false, nodes: [], edges: [] },
  ],
  connections: [{ source: 'alpha', target: 'brain' }],
  citations: [{ source: 'own', target: 'shared' }, { source: 'missing', target: 'shared' }],
  citations_truncated: false,
}

beforeEach(() => { get.mockReset() })
afterEach(() => vi.restoreAllMocks())

it('shows real visible citations separately from settings connections and no shared file actions', async () => {
  get.mockResolvedValue(payload)
  const wrapper = mount(SharedBrainMap, { props: { workspace: 'alpha', nodes: personal, edges: [] } })
  await flushPromises()
  expect(wrapper.text()).toContain('Shared note')
  expect(wrapper.text()).toContain('Old team')
  expect(wrapper.text()).toContain('Disabled')
  expect(wrapper.findAll('[data-citation]')).toHaveLength(1)
  expect(wrapper.findAll('[data-connection]')).toHaveLength(1)
  expect(wrapper.text()).toContain('alpha: Own note → Team: Shared note')
  expect(wrapper.findAll('button').map(b => b.text())).not.toContain('Delete note')
  wrapper.unmount()
})

it('names the focusable citation selector with its visible native label', async () => {
  get.mockResolvedValue(payload)
  const wrapper = mount(SharedBrainMap, {
    attachTo: document.body,
    props: { workspace: 'alpha', nodes: personal, edges: [] },
  })
  await flushPromises()
  const select = wrapper.get('select').element as HTMLSelectElement
  expect(select.labels?.[0].textContent?.trim()).toBe('Citation shown on the graph')
  expect(select.hasAttribute('aria-label')).toBe(false)
  expect(document.getElementById(select.getAttribute('aria-describedby')!)?.textContent)
    .toContain('One citation at a time')
  select.focus()
  expect(document.activeElement).toBe(select)
  wrapper.unmount()
})

it('routes a nonadjacent citation around every unrelated marker and qualifies names', async () => {
  const makeNodes = (prefix: string) => Array.from({ length: 16 }, (_, i) =>
    ({ id: `${prefix}${i}`, title: i ? `Note ${i}` : 'Same title', type: 'note', degree: 0 }))
  const own = makeNodes('own')
  const middle = makeNodes('middle')
  const far = makeNodes('far')
  get.mockResolvedValue({ ...payload, brains: [
    { ...payload.brains[0], nodes: middle, name: 'Middle' },
    { ...payload.brains[0], id: 'far-brain', nodes: far, name: 'Far' },
  ], citations: [{ source: 'own0', target: 'far0' }, { source: 'far15', target: 'own8' }] })
  const wrapper = mount(SharedBrainMap, { props: { workspace: 'alpha', nodes: own, edges: [] } })
  await flushPromises()
  expect(wrapper.text()).toContain('alpha: Same title → Far: Same title')
  const circles = wrapper.findAll('circle:not(.citation-end)').map(c => [Number(c.attributes('cx')), Number(c.attributes('cy'))])
  const distance = ([x, y]: number[], [ax, ay]: number[], [bx, by]: number[]) => {
    const dx = bx - ax, dy = by - ay
    const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1)))
    return Math.hypot(x - ax - t * dx, y - ay - t * dy)
  }
  const select = wrapper.get('select')
  expect(select.findAll('option')).toHaveLength(2)
  for (const option of select.findAll('option')) {
    await select.setValue(option.element.value)
    expect(wrapper.findAll('[data-citation]')).toHaveLength(1)
    const path = wrapper.get('[data-citation]').attributes('points')!.trim().split(/\s+/).map(pair => pair.split(',').map(Number))
    const endpoints = [path[0], path[path.length - 1]]
    for (const circle of circles.filter(c => !endpoints.some(p => p[0] === c[0] && p[1] === c[1]))) {
      for (let i = 1; i < path.length; i++) expect(distance(circle, path[i - 1], path[i])).toBeGreaterThan(6)
    }
  }
  wrapper.unmount()
})

it('shows exactly the selected citation for dense shared routes, never merging edges', async () => {
  const own = Array.from({ length: 16 }, (_, i) => ({ id: `p${i}`, title: `Personal ${i}`, type: 'note', degree: 0 }))
  const shared = Array.from({ length: 16 }, (_, i) => ({ id: `s${i}`, title: `Shared ${i}`, type: 'note', degree: 0 }))
  const citations = Array.from({ length: 16 }, (_, i) => ({ source: `p${i}`, target: `s${15 - i}` }))
  get.mockResolvedValue({ ...payload, brains: [{ ...payload.brains[0], nodes: shared }], citations })
  const wrapper = mount(SharedBrainMap, { props: { workspace: 'alpha', nodes: own, edges: [] } })
  await flushPromises()
  const select = wrapper.get('select')
  expect(select.findAll('option')).toHaveLength(16)
  const seen = new Set<string>()
  for (const option of select.findAll('option')) {
    await select.setValue(option.element.value)
    const lines = wrapper.findAll('[data-citation]')
    expect(lines).toHaveLength(1)
    seen.add(lines[0].attributes('points')!)
  }
  expect(seen.size).toBe(16)
  expect(wrapper.text()).toContain('One citation at a time')
  await wrapper.setProps({ nodes: own.slice(0, 1) })
  expect(wrapper.findAll('[data-citation]')).toHaveLength(1)
  expect((wrapper.get('select').element as HTMLSelectElement).selectedOptions[0].textContent)
    .toContain('Personal 0 → Team: Shared 15')
  wrapper.unmount()
})

it('discards earlier workspace responses including when returning to the same workspace', async () => {
  const pending: Array<(value: unknown) => void> = []
  get.mockImplementation(() => new Promise(resolve => pending.push(resolve)))
  const wrapper = mount(SharedBrainMap, { props: { workspace: 'alpha', nodes: personal, edges: [] } })
  await wrapper.setProps({ workspace: 'beta' })
  await wrapper.setProps({ workspace: 'alpha' })
  pending[2](payload)
  await flushPromises()
  pending[0]({ ...payload, brains: [{ ...payload.brains[0], name: 'Obsolete' }] })
  await flushPromises()
  expect(wrapper.text()).toContain('Team')
  expect(wrapper.text()).not.toContain('Obsolete')
  wrapper.unmount()
})

it('reports unavailable and partial data without inventing connections', async () => {
  get.mockResolvedValue({ ...payload, citations: [], citations_truncated: true,
    brains: [{ ...payload.brains[0], status: 'unavailable', nodes: [], truncated: true }] })
  const wrapper = mount(SharedBrainMap, { props: { workspace: 'alpha', nodes: personal, edges: [] } })
  await flushPromises()
  expect(wrapper.text()).toContain('Unavailable')
  expect(wrapper.text()).toContain('partial map')
  expect(wrapper.text()).toContain('No citations between the notes shown.')
  expect(wrapper.findAll('[data-citation]')).toHaveLength(0)
  wrapper.unmount()
})

it('only accepts the newest refresh in one workspace', async () => {
  const pending: Array<(value: unknown) => void> = []
  get.mockImplementation(() => new Promise(resolve => pending.push(resolve)))
  const wrapper = mount(SharedBrainMap, { props: { workspace: 'alpha', nodes: personal, edges: [] } })
  await wrapper.get('button').trigger('click')
  pending[1](payload)
  await flushPromises()
  pending[0]({ ...payload, brains: [{ ...payload.brains[0], name: 'Old response' }] })
  await flushPromises()
  expect(wrapper.text()).not.toContain('Old response')
  expect(wrapper.text()).toContain('Team')
  wrapper.unmount()
})
