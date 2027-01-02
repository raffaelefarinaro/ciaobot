// @vitest-environment jsdom
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MemoryGraphNode } from '../../stores/memoryMap'
import MemoryTopicExplorer from '../MemoryTopicExplorer.vue'
import MemoryTopicAtlas from '../MemoryTopicAtlas.vue'

enableAutoUnmount(afterEach)
afterEach(() => vi.unstubAllGlobals())

function note(id: string, type = 'note'): MemoryGraphNode {
  return {
    id, title: id, type, tags: [], aliases: [], description: '', workspace: '', degree: 0,
    mtime: 0, updated: '', stale: false, ageDays: null, x: 0, y: 0, vx: 0, vy: 0,
  }
}
const brains = [
  { id: 'a', name: 'Home', shared: false, nodes: [note('Plan'), note('Agenda'), note('Diary', 'journal')] },
  { id: 'b', name: 'Team', shared: true, nodes: [note('Budget')] },
  { id: 'c', name: 'Sales', shared: true, nodes: [note('Pitch')] },
]
const edges = [{ source: 'Plan', target: 'Agenda' }, { source: 'Agenda', target: 'Diary' }]
const citations = [
  { source: 'Budget', target: 'Plan' }, { source: 'Plan', target: 'Pitch' },
  { source: 'Plan', target: 'Missing' }, { source: 'Diary', target: 'Budget' },
]
function render(props = { brains, edges, citations }) {
  return mount(MemoryTopicExplorer, {
    attachTo: document.body, props, global: { stubs: { MemoryTopicAtlas: true } },
  })
}
describe('MemoryTopicExplorer', () => {
  it('moves only between levels, reverses on Back and respects a changed motion preference', async () => {
    const wrapper = render()
    const cancel = vi.fn()
    const animate = vi.fn(() => ({ cancel }))
    Object.defineProperty(wrapper.get('.body').element, 'animate', { value: animate })
    await wrapper.setProps({ refreshing: true })
    await wrapper.setProps({ refreshing: false })
    expect(animate).not.toHaveBeenCalled()
    wrapper.vm.reveal('Agenda', true)
    await flushPromises()
    expect(animate).toHaveBeenCalledWith([expect.objectContaining({ transform: 'translateX(20px)' }), {}], expect.anything())
    await wrapper.get('[aria-label="Back"]').trigger('click')
    await flushPromises()
    expect(cancel).toHaveBeenCalledOnce()
    expect(animate).toHaveBeenLastCalledWith([expect.objectContaining({ transform: 'translateX(-20px)' }), {}], expect.anything())
    vi.stubGlobal('matchMedia', () => ({ matches: true }))
    wrapper.vm.reveal('Diary', false)
    await flushPromises()
    expect(wrapper.get('.current').text()).toContain('Diary')
    expect(animate).toHaveBeenCalledTimes(2)
  })

  it('retains isolated shared focus and history across a scan without rendering the old note', async () => {
    const wrapper = render()
    const atlas = wrapper.getComponent(MemoryTopicAtlas)
    atlas.vm.$emit('isolate', 'b')
    await nextTick()
    atlas.vm.$emit('topic', 'b', atlas.props('brains')[0].topics[0].id)
    await nextTick()
    await wrapper.get('.diagram button').trigger('click')
    expect(wrapper.get('.current').text()).toContain('Budget')

    await wrapper.setProps({ refreshing: true, brains: [brains[0]], citations: [] })
    expect(wrapper.text()).not.toContain('Budget')
    expect(wrapper.findComponent(MemoryTopicAtlas).exists()).toBe(false)
    expect(wrapper.find('.current').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('No notes match')

    const updated = { ...brains[1], nodes: [{ ...note('Budget'), title: 'Revised budget' }] }
    await wrapper.setProps({ refreshing: false, brains: [brains[0], updated, brains[2]], citations })
    expect(wrapper.get('.current').text()).toContain('Revised budget')
    expect(wrapper.find('.diagram [title="Plan"]').exists()).toBe(false)
    await wrapper.get('[aria-label="Back"]').trigger('click')
    expect(wrapper.get('.diagram button').text()).toContain('Revised budget')
    await wrapper.get('[aria-label="Back"]').trigger('click')
    expect(wrapper.getComponent(MemoryTopicAtlas).props('brains').map(b => b.id)).toEqual(['b'])
  })

  it('validates scope and history when a scan completes without another graph update', async () => {
    const wrapper = render()
    wrapper.getComponent(MemoryTopicAtlas).vm.$emit('isolate', 'b')
    await nextTick()
    const atlas = wrapper.getComponent(MemoryTopicAtlas)
    atlas.vm.$emit('topic', 'b', atlas.props('brains')[0].topics[0].id)
    await nextTick()
    await wrapper.get('.diagram button').trigger('click')
    await wrapper.setProps({ refreshing: true, brains: [brains[0]] })
    expect(wrapper.findComponent(MemoryTopicAtlas).exists()).toBe(false)
    await wrapper.setProps({ refreshing: false })
    expect(wrapper.getComponent(MemoryTopicAtlas).props('brains').map(b => b.id)).toEqual(['a'])
    await wrapper.get('[aria-label="Back"]').trigger('click')
    expect(wrapper.find('[aria-label="Back"]').exists()).toBe(false)
    expect(wrapper.getComponent(MemoryTopicAtlas).props('brains').map(b => b.id)).toEqual(['a'])
  })

  it('distinguishes orphans from citation endpoints and links hidden by filters', async () => {
    const wrapper = render()
    const atlas = wrapper.getComponent(MemoryTopicAtlas)
    expect(atlas.props('brains').slice(1).map(b => b.topics[0].title)).toEqual(['Other notes', 'Other notes'])
    atlas.vm.$emit('isolate', 'b')
    await nextTick()
    expect(atlas.props('citations')).toEqual([])
    expect(atlas.props('brains')[0].topics[0].title).toBe('Other notes')
    await wrapper.setProps({ citations: [], linkedIds: new Set(['Budget']) })
    expect(atlas.props('brains')[0].topics[0].title).toBe('Other notes')
    await wrapper.setProps({ linkedIds: new Set<string>() })
    expect(atlas.props('brains')[0].topics[0].title).toBe('Unlinked')
    const mixed = { ...brains[1], nodes: [note('Budget'), { ...note('Forecast'), degree: 1 }] }
    await wrapper.setProps({ brains: [mixed] })
    expect(atlas.props('brains')[0].topics[0].title).toBe('Other notes')
  })

  it('filters both endpoints, honors direction and pair scope, and follows an incoming citation', async () => {
    const wrapper = render()
    const atlas = wrapper.getComponent(MemoryTopicAtlas)
    expect(atlas.props('edges')).toEqual(edges.slice(0, 1))
    expect(atlas.props('citations')).toEqual(citations.slice(0, 2))
    atlas.vm.$emit('connections', 'a', 'b')
    await nextTick()
    expect(wrapper.findAll('.citation')).toHaveLength(1)
    const buttons = wrapper.findAll('.citation button')
    expect(buttons[0].text()).toContain('Budget')
    expect(buttons[1].text()).toContain('Plan')
    await buttons[1].trigger('click')
    expect(wrapper.get('.diagram .dashed')).toBeTruthy()
    expect(wrapper.text()).not.toContain('Pitch')
    await wrapper.get('.diagram [title="Budget"]').trigger('click')
    expect(wrapper.get('.trail').text()).toContain('Read-only')
    await wrapper.get('.current button').trigger('click')
    expect(wrapper.emitted('open')).toEqual([['Budget']])
    await wrapper.get('[aria-label="Back"]').trigger('click')
    expect(wrapper.get('.current').text()).toContain('Plan')
    await wrapper.get('[aria-label="Back"]').trigger('click')
    expect(wrapper.findAll('.citation')).toHaveLength(1)
    await wrapper.get('.trail button:nth-child(2)').trigger('click')
    expect(wrapper.getComponent(MemoryTopicAtlas).props('brains')).toHaveLength(3)
  })

  it('reveals a searched note or topic outside the current view and restores it on Back', async () => {
    const wrapper = render()
    wrapper.getComponent(MemoryTopicAtlas).vm.$emit('isolate', 'b')
    await nextTick()
    wrapper.vm.reveal('Diary', false)
    await nextTick()
    expect(wrapper.get('.current').text()).toContain('Diary')
    expect(wrapper.get('.diagram [title="Agenda"]')).toBeTruthy()
    await wrapper.get('[aria-label="Back"]').trigger('click')
    expect(wrapper.getComponent(MemoryTopicAtlas).props('brains').map(b => b.id)).toEqual(['b'])
    wrapper.vm.reveal('Agenda', true)
    await nextTick()
    expect(wrapper.find('.current').exists()).toBe(false)
    expect(wrapper.get('.rows h3').text()).toBe('All notes · 2')
    wrapper.vm.reveal('Missing', false)
    await nextTick()
    expect(wrapper.get('.rows h3').text()).toBe('All notes · 2')
  })

  it('includes journals in the atlas on request', async () => {
    const wrapper = render()
    wrapper.getComponent(MemoryTopicAtlas).vm.$emit('isolate', 'a')
    await nextTick()
    expect(wrapper.getComponent(MemoryTopicAtlas).props('edges')).toHaveLength(1)
    await wrapper.get('.journal input').setValue(true)
    expect(wrapper.getComponent(MemoryTopicAtlas).props('edges')).toHaveLength(2)
  })

  it('supports multiselect, protects the last selected brain and offers isolation', async () => {
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} })
    const wrapper = render()
    await wrapper.get('.trigger').trigger('click')
    await flushPromises()
    const boxes = document.querySelectorAll<HTMLInputElement>('.mm-brain-picker input')
    boxes[1].click()
    await nextTick()
    expect(wrapper.getComponent(MemoryTopicAtlas).props('brains').map(b => b.id)).toEqual(['a', 'c'])
    boxes[2].click()
    await nextTick()
    expect(boxes[0].disabled).toBe(true)
    document.querySelector<HTMLButtonElement>('[aria-label="Only Team"]')!.click()
    await nextTick()
    expect(wrapper.getComponent(MemoryTopicAtlas).props('brains').map(b => b.id)).toEqual(['b'])
  })

  it('bounds the graph, exposes all members and neighbors and drops unavailable focus', async () => {
    const leaves = Array.from({ length: 79 }, (_, i) => note(`Leaf ${i}`))
    const wrapper = render({
      brains: [{ ...brains[0], nodes: [note('Center'), ...leaves] }],
      edges: leaves.map(n => ({ source: 'Center', target: n.id })), citations: [],
    })
    const atlas = wrapper.getComponent(MemoryTopicAtlas)
    atlas.vm.$emit('topic', 'a', atlas.props('brains')[0].topics[0].id)
    await nextTick()
    expect(wrapper.findAll('.diagram button')).toHaveLength(7)
    await wrapper.get('.more').trigger('click')
    expect(wrapper.findAll('.rows button')).toHaveLength(80)
    await wrapper.get('.diagram [title="Center"]').trigger('click')
    expect(wrapper.findAll('.diagram line')).toHaveLength(6)
    await wrapper.get('.more').trigger('click')
    expect(wrapper.findAll('.rows button')).toHaveLength(79)
    await wrapper.findAll('.rows button')[78].trigger('click')
    window.dispatchEvent(new Event('resize'))
    await nextTick()
    expect(wrapper.get('.current').text()).toContain('Leaf 78')
    await wrapper.setProps({ brains })
    expect(wrapper.find('.current').exists()).toBe(false)
    expect(wrapper.getComponent(MemoryTopicAtlas).props('brains')).toHaveLength(3)
  })
})
