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
  expect(wrapper.text()).toContain('Own note → Shared note')
  expect(wrapper.findAll('button').map(b => b.text())).not.toContain('Delete note')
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
