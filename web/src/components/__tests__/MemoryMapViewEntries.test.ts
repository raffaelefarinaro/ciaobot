// @vitest-environment jsdom

/**
 * The facts inside a note, on the Memory Map.
 *
 * A note is not the unit anybody keeps current, so a map that could only answer
 * "is this file old?" would show a person note re-stamped yesterday as clean
 * while it held a fact from 2019. What is pinned here is that the node reports
 * the entry coverage *beside* the whole-note flag (never raising it, because the
 * care worklist is where an overdue bullet becomes a plan), that a mixed note
 * looks mixed, and that a node whose body could not be read carries no coverage
 * rather than a clean-looking zero.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { createMemoryHistory, createRouter } from 'vue-router'
import { flushPromises, mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import MemoryMapView from '../MemoryMapView.vue'
import { useMemoryMapStore } from '../../stores/memoryMap'
import { useProjectStore } from '../../stores/projects'

const apiGet = vi.hoisted(() => vi.fn())
const apiPost = vi.hoisted(() => vi.fn())

vi.mock('../../lib/api', () => ({
  api: { get: apiGet, post: apiPost, patch: vi.fn(), del: vi.fn() },
}))

const Stub = { template: '<div />' }
const PinnedFilePanelStub = {
  props: ['filePath', 'closeLabel', 'inMemoryMap'],
  emits: ['close'],
  template: `<div class="pfp-stub" :data-file="filePath">
    <button type="button" class="pfp-close" :aria-label="closeLabel" @click="$emit('close')">x</button>
    <slot name="lead" /><slot name="after" />
  </div>`,
}

/** One overdue fact, named the way the server reports it. */
function finding(over: Record<string, unknown> = {}) {
  return {
    identity: 'a'.repeat(64),
    fact_id: 'revision-one',
    excerpt: '- Landlord is Mr Silva [verified: 2019-05-01]',
    reason: 'aged',
    detail: 'unverified for 2698d against a 30d horizon',
    age_days: 2698,
    last_verified: '2019-05-01',
    own_date: true,
    ...over,
  }
}

function payload(overdue = [finding()]) {
  const base = (over: Record<string, unknown> = {}) => ({
    tags: [], aliases: [], description: '', workspace: 'personal', degree: 1,
    mtime: 1, updated: '2026-09-29', age_days: 1, threshold_days: 30, ...over,
  })
  return {
    nodes: [
      base({
        id: 'mixed', title: 'Alice', type: 'person',
        // The file is current — the whole-note flag is off — and it still holds a
        // fact from 2019. This is the case the level exists for.
        stale: false,
        entry_coverage: {
          entries: 2, checked: 2, exempt: 0, unverified: 0, uncovered: 0, stale: overdue.length,
          coverage_ratio: 0.8, fully_verified: false,
          stale_entries: overdue, more_stale_entries: 0,
        },
      }),
      base({
        id: 'clean', title: 'Clean', type: 'person', stale: false,
        entry_coverage: {
          entries: 2, checked: 2, exempt: 0, unverified: 0, uncovered: 0, stale: 0,
          coverage_ratio: 0.9, fully_verified: true, stale_entries: [], more_stale_entries: 0,
        },
      }),
      base({
        id: 'prose', title: 'Prose', type: 'person', stale: false,
        entry_coverage: {
          entries: 0, checked: 0, exempt: 0, unverified: 0, uncovered: 1, stale: 0,
          coverage_ratio: 0.1, fully_verified: false, stale_entries: [], more_stale_entries: 0,
        },
      }),
      base({
        id: 'unreadable', title: 'Unreadable', type: 'person', stale: false,
        entry_coverage: null,
      }),
      base({
        id: 'journal', title: 'Journal', type: 'journal', stale: false,
        entry_coverage: {
          entries: 0, checked: 0, exempt: 0, unverified: 0, uncovered: 1, stale: 0,
          coverage_ratio: 0.1, fully_verified: false,
          note_exempt: true,
          stale_entries: [], more_stale_entries: 0,
        },
      }),
    ],
    edges: [],
  }
}

async function mountView() {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', component: Stub },
      { path: '/memory/:section?', component: Stub },
    ],
  })
  await router.push('/memory/map')
  await router.isReady()
  const wrapper = mount(MemoryMapView, {
    attachTo: document.body,
    global: { plugins: [router], stubs: { PinnedFilePanel: PinnedFilePanelStub } },
  })
  return wrapper
}

describe('MemoryMapView entry coverage', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    apiGet.mockReset()
    apiPost.mockReset()
    apiGet.mockImplementation((url: string) => {
      if (url.includes('/api/vault/graph')) return Promise.resolve(payload())
      return Promise.resolve({})
    })
    const store = useProjectStore()
    store.workspaces = [{ name: 'personal', vault_root: '/tmp/vault', default_provider: 'claude' }]
    store.activeWorkspace = 'personal'
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
    HTMLCanvasElement.prototype.getContext = vi.fn(() => null) as never
    vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1))
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
  })

  afterEach(() => {
    document.body.innerHTML = ''
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  async function open(id: string) {
    const wrapper = await mountView()
    await flushPromises()
    const mm = useMemoryMapStore()
    mm.selectedId = id
    await nextTick()
    return { wrapper, mm }
  }

  it('confirms only the selected fact and reloads the remaining facts and counts', async () => {
    const data = payload([finding(), finding({ identity: 'other', fact_id: 'second', excerpt: 'Lives in Paris' })])
    apiGet.mockImplementation(async url => url.includes('/api/vault/graph') ? data : {})
    const { wrapper, mm } = await open('mixed')
    apiPost.mockResolvedValue({ ok: true })
    apiGet.mockResolvedValue(payload())
    await wrapper.findAll('.mm-tile-entry-list button')[1].trigger('click')
    await flushPromises()
    expect(apiPost).toHaveBeenCalledWith('/api/memory/confirm-fact?workspace=personal', {
      path: 'mixed', fact_id: 'second',
    })
    expect(wrapper.get('.mm-tile-entries').text()).toContain('1 past due')
    expect(wrapper.get('.mm-tile-entry-list').text()).not.toContain('Lives in Paris')
    expect(mm.selectedId).toBe('mixed')
    expect(wrapper.get('[role="status"].mm-fact-status').text()).toContain('Fact confirmed')
    wrapper.unmount()
  })

  it('refreshes a changed fact even when the counts match, without retrying the write', async () => {
    const { wrapper } = await open('mixed')
    apiGet.mockResolvedValue(payload([finding({ fact_id: 'new', excerpt: 'New landlord' })]))
    apiPost.mockRejectedValue({ status: 409 })
    await wrapper.get('.mm-tile-entry-list button').trigger('click')
    await flushPromises()
    expect(wrapper.get('.mm-tile-entry-list').text()).toContain('New landlord')
    expect(wrapper.get('.mm-fact-status').text()).toContain('note changed')
    expect(apiPost).toHaveBeenCalledTimes(1)
    wrapper.unmount()
  })

  it('keeps the fact available for retry after a failed save', async () => {
    const { wrapper } = await open('mixed')
    apiPost.mockRejectedValue(new Error('Offline'))
    await wrapper.get('.mm-tile-entry-list button').trigger('click')
    await flushPromises()
    expect(wrapper.get('.mm-fact-status').text()).toContain('Try again')
    expect(wrapper.get('.mm-tile-entry-list button').attributes('disabled')).toBeUndefined()
    wrapper.unmount()
  })

  it('names the overdue fact on a node whose own date is current', async () => {
    const { wrapper } = await open('mixed')
    const block = wrapper.get('.mm-tile-entries')
    expect(block.text()).toContain('Facts inside this note')
    expect(block.text()).toContain('1 past due')
    expect(block.text()).toContain('Landlord is Mr Silva')
    // The date and the number in one clause. A trailing em dash here read as a
    // sentence the layout had cut off, which is a different claim from the one
    // the tile is making.
    expect(block.text()).toContain('Checked 2019-05-01 — unverified for 2698d against a 30d horizon')
    // The whole-note flag is untouched: `stale` is the file verdict and the
    // care worklist is where an overdue bullet becomes a plan, so the map
    // reports beside it rather than raising it.
    expect(wrapper.find('.mm-tile-stale').exists()).toBe(false)
    expect(block.classes()).toContain('mm-tile-entries--due')
    wrapper.unmount()
  })

  it('distinguishes a fact nobody checked from one that is merely old', async () => {
    const { wrapper, mm } = await open('mixed')
    mm.selectedNode!.entryCoverage = {
      ...mm.selectedNode!.entryCoverage!,
      stale: 0, unverified: 1,
      stale_entries: [finding({
        reason: 'no-stamp', own_date: false, last_verified: '2026-09-29', age_days: 1,
        detail: 'nobody has recorded a [verified:] check on this entry',
        excerpt: '- Works at Radix',
      })],
    }
    await nextTick()
    const why = wrapper.get('.mm-tile-entry-why').text()
    expect(why).toContain('No verification date')
    // "Last checked <today>" with no qualifier would be a claim about the fact
    // that was never made, so the map says whose date that is instead.
    expect(why).not.toContain('Last checked 2026-09-29')
    wrapper.unmount()
  })

  it('says every fact in the note is current when they all are', async () => {
    const { wrapper } = await open('clean')
    const block = wrapper.get('.mm-tile-entries')
    expect(block.text()).toContain('all of the note read as facts')
    // Neutral, not a warning: a box that shouted about a well-kept note would be
    // ignored on the notes that need it.
    expect(block.classes()).not.toContain('mm-tile-entries--due')
    wrapper.unmount()
  })

  it('says plainly when the note has nothing written as a list item', async () => {
    const { wrapper } = await open('prose')
    const block = wrapper.get('.mm-tile-entries')
    expect(block.text()).toContain('no facts written as list items')
    expect(block.text()).toContain('1 block of prose this check could not read')
    wrapper.unmount()
  })

  it('says so when the note type never ages out, rather than reporting a gap', async () => {
    // A journal's prose is a record of what happened and is not meant to be
    // verified, so printing "1 block of prose not read as facts" beside a fact
    // nobody has read makes two different problems look like one. The server
    // sends `note_exempt` for this; a client without it says nothing, which is
    // the conservative direction.
    const { wrapper } = await open('journal')
    const block = wrapper.get('.mm-tile-entries')
    expect(block.text()).toContain("type never ages out")
    expect(block.text()).toContain('nothing in it needs checking')
    wrapper.unmount()
  })

  it('shows nothing at all for a node whose body could not be read', async () => {
    // A default object of zeroes would read as "read nothing, found nothing
    // wrong" — a claim about the note rather than about this client's ability to
    // see it, which is the one thing a coverage figure must never be.
    const { wrapper } = await open('unreadable')
    expect(wrapper.find('.mm-tile-entries').exists()).toBe(false)
    wrapper.unmount()
  })

  it('counts notes holding an overdue fact separately from unchecked notes', async () => {
    useMemoryMapStore().mapView = 'list'
    const wrapper = await mountView()
    await flushPromises()
    // The two figures are not a subset relation — a note re-stamped last week is
    // absent from the unchecked list and belongs in this one — so merging them
    // would hide exactly the case this level exists to surface.
    expect(wrapper.find('.mm-toolbar-stale').exists()).toBe(false)
    const chip = wrapper.get('.mm-toolbar-entries')
    expect(chip.text()).toContain('1')
    expect(chip.text()).toContain('with flagged facts')
    const mm = useMemoryMapStore()
    expect(mm.entryStaleNotes.map(n => n.id)).toEqual(['mixed'])
    wrapper.unmount()
  })
})
