// @vitest-environment jsdom
import { mount } from '@vue/test-utils'
import { expect, it } from 'vitest'
import type { MemoryTopic } from '../../lib/memoryTopics'
import MemoryTopicAtlas from '../MemoryTopicAtlas.vue'

function topic(id: string, note: string): MemoryTopic {
  return {
    id, title: id, kind: 'topic',
    nodes: [{
      id: note, title: note, type: 'project', tags: [], aliases: [], description: '',
      workspace: '', degree: 0, mtime: 0, updated: '', stale: false, ageDays: null,
      x: 0, y: 0, vx: 0, vy: 0,
    }],
  }
}

it('routes visible links by note membership and groups reciprocal citations by brain pair', async () => {
  const brains = [
    { id: 'a', name: 'Home', shared: false, topics: [topic('First', '1'), topic('Second', '2')] },
    { id: 'b', name: 'Team', shared: true, topics: [topic('First', '3')] },
  ]
  const wrapper = mount(MemoryTopicAtlas, { props: {
    brains,
    edges: [{ source: '1', target: '2' }, { source: '2', target: '1' }],
    citations: [
      { source: '3', target: '1' }, { source: '2', target: '3' },
      { source: 'missing', target: '3' }, { source: '1', target: '2' },
    ],
  } })
  expect(wrapper.findAll('circle')).toHaveLength(3)
  expect(wrapper.findAll('.citation')).toHaveLength(1)
  expect(wrapper.get('.citation').attributes('d')?.match(/M/g)).toHaveLength(3)
  expect(wrapper.get('.pair').attributes('aria-label')).toBe('Home ↔ Team: 2 links')
  await wrapper.get('.pair').trigger('focus')
  expect(wrapper.get('.citation').attributes('opacity')).toBe('1')
  await wrapper.get('.pair').trigger('blur')
  expect(wrapper.get('.citation').attributes('opacity')).toBe('0.45')
  await wrapper.get('.pair').trigger('click')
  await wrapper.findAll('.brain')[1].trigger('click')
  await wrapper.findAll('.topic')[2].trigger('click')
  expect(wrapper.emitted('connections')).toEqual([['a', 'b']])
  expect(wrapper.emitted('isolate')).toEqual([['b']])
  expect(wrapper.emitted('topic')).toEqual([['b', 'First']])
  await wrapper.setProps({ brains: brains.slice(0, 1) })
  expect(wrapper.find('.pair').exists()).toBe(false)
  expect(wrapper.find('.citation').exists()).toBe(false)
  wrapper.unmount()
})
