// @vitest-environment jsdom

/**
 * Memory · Queue · Unsure as inline expandable rows inside the unified queue:
 * the first waiting row opens in place, one row at a time; Approve ticks,
 * Dismiss removes, Skip moves on, acting moves to the next, and the last
 * action can be undone. Every write goes through /api/memory/unsure, which
 * names the line by a hash of its text.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Mock } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { flushPromises, mount } from '@vue/test-utils'
import { createMemoryHistory, createRouter } from 'vue-router'
import MemoryUnsurePanel from '../MemoryUnsurePanel.vue'
import { api } from '../../lib/api'
import { useProjectStore } from '../../stores/projects'
import { useCareReportStore } from '../../stores/careReport'
import { useFileViewerStore } from '../../stores/fileViewer'
import type { UnsureItem, UnsureList } from '../../lib/unsureList'

const startFileDiscussion = vi.hoisted(() => vi.fn())
vi.mock('../../lib/fileDiscussion', async importOriginal => ({
  ...await importOriginal<typeof import('../../lib/fileDiscussion')>(), startFileDiscussion,
}))
vi.mock('../../lib/api', () => ({
  api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), del: vi.fn() },
}))
const apiGet = api.get as unknown as Mock
const apiPost = api.post as unknown as Mock

const PATH = 'memory-vault/work/Workspace/Unsure.md'

function item(id: string, over: Partial<UnsureItem> = {}): UnsureItem {
  return {
    id: id.repeat(16).slice(0, 16), checked: false, kind: '', qualifier: '',
    title: `Item ${id}?`, text: `Item ${id}? More detail.`, reason: 'only one chat says it',
    source: 'chat-0123abcd', date: '2026-11-20', destination: 'profile', destination_ok: true, section: 'Unsure', proposal: 'A concrete statement', raw: `- [ ] Item ${id}? More detail. — unsure because only one chat says it; source: chat-0123abcd; 2026-11-20`,
    malformed: false, ...over,
  }
}

function listOf(items: UnsureItem[]): UnsureList {
  const ticked = items.filter(i => i.checked).length
  return { workspace: 'work', discussion_token: 'revision', path: PATH, found: true, items, counts: { waiting: items.length - ticked, ticked } }
}

function answer(list: UnsureList | Error, questions: unknown[] = [], extra: Record<string, unknown> = {}) {
  apiGet.mockImplementation(async (url: string) => {
    if (url.startsWith('/api/memory/unsure')) {
      if (list instanceof Error) throw list
      return list
    }
    if (url.startsWith('/api/memory/managed-queue')) {
      return { workspace: new URL(url, 'https://ciaobot.local').searchParams.get('workspace'), questions, ...extra }
    }
    if (url.startsWith('/api/care-report')) {
      return { status: 'ok', workspace: 'work', steps: [], needs_you: [], counts: { total: 0, done: 0, blocked: 0, open: 0 }, schedule: { id: 'system-memory-curation@work', enabled: true, last_status: '', last_run_at: '' }, running: null }
    }
    return {}
  })
}

const mounted: { unmount: () => void }[] = []

async function mountPanel(props: Record<string, unknown> = {}, slots: Record<string, string> = {}) {
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/:any(.*)*', component: { template: '<div />' } }] })
  const wrapper = mount(MemoryUnsurePanel, { attachTo: document.body, props, slots, global: { plugins: [router] } })
  mounted.push(wrapper)
  await flushPromises()
  return wrapper
}

function button(wrapper: Awaited<ReturnType<typeof mountPanel>>, name: string) {
  const found = wrapper.findAll('button').find(b => b.attributes('aria-label') === name || b.text() === name)
  if (!found) throw new Error(`no button ${name}`)
  return found
}

function press(key: string, init: KeyboardEventInit = {}, target: EventTarget = document.body): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })
  target.dispatchEvent(event)
  return event
}

const titles = (wrapper: Awaited<ReturnType<typeof mountPanel>>) => wrapper.findAll('.rq-row-title').map(t => t.text())
const detailTitle = (wrapper: Awaited<ReturnType<typeof mountPanel>>) => wrapper.get('#mu-detail-title').text()
const live = () => document.querySelector('[data-unsure-live]')?.textContent ?? ''
const lastSummary = (wrapper: Awaited<ReturnType<typeof mountPanel>>) => wrapper.emitted('summary')?.at(-1)?.[0]

describe('MemoryUnsurePanel', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    apiGet.mockReset()
    apiPost.mockReset()
    startFileDiscussion.mockReset()
    const store = useProjectStore()
    store.workspaces = [{ name: 'work', vault_root: 'memory-vault/work', default_provider: 'claude' }]
    store.activeWorkspace = 'work'
  })

  afterEach(() => {
    for (const wrapper of mounted.splice(0)) {
      try { wrapper.unmount() } catch { /* already unmounted by the test */ }
    }
    document.body.innerHTML = ''
    vi.unstubAllGlobals()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('sends the answered question reference once, without copying its answer or granting approval', async () => {
    const store = useProjectStore()
    store.workspaceRegistryStatus = 'ready'
    vi.spyOn(store, 'generalProject').mockReturnValue({ project_id: 'general' } as NonNullable<ReturnType<typeof store.generalProject>>)
    vi.spyOn(store, 'createChat').mockResolvedValue({ chat_id: 'answer-chat', project_id: 'general' } as import('../../lib/types').ChatInfo)
    vi.spyOn(store, 'switchChat').mockImplementation(async id => { store.activeChatId = id })
    const send = vi.spyOn(store, 'sendMessage').mockReturnValue(true)
    answer(listOf([]), [{
      id: 'q-example', revision: 2, status: 'answered', question: 'Which one?', choices: [], sources: [],
      answer: { choice: '', comment: 'private answer' },
    }])
    const wrapper = await mountPanel({ questionId: 'q-example' })
    await button(wrapper, 'Discuss answer in chat').trigger('click')
    await flushPromises()
    expect(send).toHaveBeenCalledExactlyOnceWith('answer-chat', expect.stringContaining('q-example'), expect.anything())
    expect(send.mock.calls[0][1]).not.toContain('private answer')
    expect(send.mock.calls[0][1]).toContain('Do not save anything until I explicitly approve')
  })

  it('offers discussion, not approval, for an incomplete legacy question', async () => {
    answer(listOf([item('a', { proposal: '', destination: '', destination_ok: false })]))
    const wrapper = await mountPanel()
    expect(wrapper.text()).toContain('Needs an answer')
    await button(wrapper, 'Discuss: Item a?').trigger('click')
    press('a')
    await flushPromises()
    expect(startFileDiscussion).toHaveBeenCalledTimes(2)
    expect(apiPost).not.toHaveBeenCalled()
  })

  it('does not promise an ambiguous checked item will be saved', async () => {
    answer(listOf([item('a', { checked: true, proposal: '', destination: '', destination_ok: false })]))
    const wrapper = await mountPanel()
    expect(wrapper.text()).toContain('Previously checked')
    const toggle = wrapper.get('button.mu-group-title')
    expect(toggle.attributes('aria-expanded')).toBe('false')
    expect(wrapper.find('.mq-detail').exists()).toBe(false)
    await toggle.trigger('click')
    const checked = wrapper.get('[data-unsure-row]')
    expect(checked.attributes('aria-expanded')).toBe('false')
    await checked.trigger('click')
    expect(wrapper.emitted('history')).toHaveLength(1)
    expect(wrapper.emitted('activate')).toBeUndefined()
    expect(detailTitle(wrapper)).toBe('Item a?')
    expect(wrapper.find('textarea').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('Needs an answer')
    expect(wrapper.text()).not.toContain('saved by the next Workspace care run')
    expect(wrapper.findAll('button').some(b => b.text() === 'Apply now')).toBe(false)
    await checked.trigger('click')
    expect(wrapper.emitted('collapse')).toHaveLength(1)
    expect(wrapper.find('.mq-detail').exists()).toBe(false)
  })

  it('shows a linked leading note as a source without losing the question or selection', async () => {
    const title = '[People/Mo.md](../People/Mo.md): Which job is current?'
    answer(listOf([item('a', { title, text: title, proposal: '', destination: '' }), item('b')]))
    const wrapper = await mountPanel()
    expect(detailTitle(wrapper)).toBe('Which job is current?')
    const source = wrapper.get('button[aria-label="Open the note People/Mo.md"]')
    expect(source.text()).toBe('Mo.md')
    expect(source.attributes('title')).toBe('People/Mo.md')
    const open = vi.spyOn(useFileViewerStore(), 'open').mockResolvedValue(undefined as never)
    await source.trigger('click')
    expect(open).toHaveBeenCalledWith('memory-vault/work/People/Mo.md')
    expect(detailTitle(wrapper)).toBe('Which job is current?')
  })

  it('shows a skeleton until the first read answers and reports a pending summary', async () => {
    apiGet.mockImplementation(() => new Promise(() => {}))
    const wrapper = await mountPanel()
    expect(wrapper.find('.rq-skeleton').exists()).toBe(true)
    expect(wrapper.get('.mu').attributes('aria-busy')).toBe('true')
    expect(wrapper.emitted('summary')?.at(-1)).toEqual([{ count: 0, ready: false, partial: false }])
  })

  it('counts only unticked lines and open standalone questions, not checked items', async () => {
    answer(listOf([
      item('a'), item('b', { kind: 'category' }), item('c', { malformed: true }),
      item('d', { checked: true }), item('e', { checked: true, kind: 'rule' }),
    ]))
    const wrapper = await mountPanel()
    const { useUnsureStore } = await import('../../stores/unsure')
    expect(useUnsureStore().list!.counts.waiting).toBe(3)
    expect(wrapper.findAll('[data-unsure-row]:not(.mu-row--approved)')).toHaveLength(3)
    expect(wrapper.get('.mu-group-title').text()).toBe('Previously checked 2')
    expect(lastSummary(wrapper)).toEqual({ count: 3, ready: true, partial: false })
  })

  it('lists the waiting items with their reason and chats, and opens the first one inline', async () => {
    const full = item('a', {
      title: 'Should I remember that Mo now works at Acme?',
      text: 'Should I remember that Mo now works at Acme? He said so. "Mo works at Acme."',
      proposal: 'Mo works at Acme.', destination: 'People/Mo.md', destination_ok: true, reason: 'the [Mo note](../People/Mo.md) says otherwise',
    })
    answer(listOf([full, item('b', { kind: 'observation' }), item('c', { checked: true })]))
    const wrapper = await mountPanel()
    const rows = wrapper.findAll('[data-unsure-row]')
    expect(rows).toHaveLength(2)
    expect(rows[0].get('.rq-kind').text()).toBe('Unsure')
    expect(rows[1].get('.rq-kind').text()).toBe('Unsure')
    expect(rows[0].get('.rq-row-sub').text()).toContain('from 1 chat')
    expect(rows[0].text()).not.toContain('the Mo note says otherwise')
    expect(rows[0].attributes('aria-expanded')).toBe('true')
    expect(rows[1].attributes('aria-expanded')).toBe('false')
    expect(wrapper.findAll('article > button.rq-row')).toHaveLength(2)
    expect(wrapper.findAll('.mq-detail')).toHaveLength(1)
    expect(wrapper.find('.rq-list-head, #mu-title, .rq-deck, .rq-queue').exists()).toBe(false)
    expect(wrapper.get('.mu-group-title').text()).toBe('Previously checked 1')

    // The detail: the whole title, the words after it, why, where from, and what approving saves where.
    expect(detailTitle(wrapper)).toBe('Should I remember that Mo now works at Acme?')
    expect(wrapper.get('.mud-more').text()).toBe('He said so.')
    expect(wrapper.get('.mud-reason').text()).toBe('the Mo note says otherwise')
    expect(wrapper.get('.mud-meta').text()).toContain('Found Nov 20')
    expect(wrapper.get('.mud-meta').text()).toContain('1 chat')
    expect(wrapper.get('a.rvs-chip').attributes('href')).toBe('/chat/chat-0123abcd')
    expect(wrapper.get('.mud-effect-line').text()).toBe('Mo works at Acme.')
    expect(wrapper.get('.mud-effect-where').text()).toContain('Saved to People/Mo.md')
    expect(wrapper.get('.mud-effect-how').text()).toBe('The next Workspace care run writes it there and takes the line off this list.')
  })

  it('opens the note a reason links to and the destination note in the file viewer', async () => {
    answer(listOf([item('a', { reason: 'the [Mo note](../People/Mo.md) says otherwise', proposal: 'Mo works at Acme.', destination: 'People/Mo.md', destination_ok: true })]))
    const wrapper = await mountPanel()
    const viewer = useFileViewerStore()
    const open = vi.spyOn(viewer, 'open').mockResolvedValue(undefined as never)
    await wrapper.get('.mud-reason button').trigger('click')
    expect(open).toHaveBeenLastCalledWith('memory-vault/work/People/Mo.md')
    await wrapper.get('.mud-effect-where button').trigger('click')
    expect(open).toHaveBeenLastCalledWith('memory-vault/work/People/Mo.md')
  })

  it('shows no line and no destination for an item that does not carry them', async () => {
    answer(listOf([item('a', { proposal: '', destination: '', destination_ok: false })]))
    const wrapper = await mountPanel()
    expect(wrapper.find('.mud-effect-line').exists()).toBe(false)
    expect(wrapper.find('.mud-effect-where').exists()).toBe(false)
    expect(wrapper.get('.mud-effect-how').text()).toContain('does not specify a complete change')
  })

  it('opens one row at a time, emits activate and collapse, and keeps selection while inactive', async () => {
    answer(listOf([item('a'), item('b')]))
    const wrapper = await mountPanel()
    const rows = () => wrapper.findAll('[data-unsure-row]')
    await rows()[1].trigger('click')
    expect(detailTitle(wrapper)).toBe('Item b?')
    expect(rows()[0].attributes('aria-expanded')).toBe('false')
    expect(rows()[1].attributes('aria-expanded')).toBe('true')
    expect(wrapper.findAll('.mq-detail')).toHaveLength(1)
    expect(wrapper.emitted('activate')).toHaveLength(1)
    await rows()[1].trigger('click')
    expect(wrapper.emitted('collapse')).toHaveLength(1)
    expect(wrapper.find('.mq-detail').exists()).toBe(false)
  })

  it('keeps rows collapsed and ignores shortcuts when another source owns expansion', async () => {
    answer(listOf([item('a'), item('b')]))
    const wrapper = await mountPanel({ active: false })
    const rows = () => wrapper.findAll('[data-unsure-row]')
    expect(rows()[0].attributes('aria-expanded')).toBe('false')
    expect(rows()[1].attributes('aria-expanded')).toBe('false')
    expect(wrapper.find('.mq-detail').exists()).toBe(false)
    press('a'); press('d'); press('s')
    await flushPromises()
    expect(apiPost).not.toHaveBeenCalled()
    expect(startFileDiscussion).not.toHaveBeenCalled()
    expect(wrapper.emitted('activate')).toBeUndefined()
    await rows()[1].trigger('click')
    expect(wrapper.emitted('activate')).toHaveLength(1)
    expect(wrapper.find('.mq-detail').exists()).toBe(false)
    await wrapper.setProps({ active: true })
    await flushPromises()
    expect(rows()[1].attributes('aria-expanded')).toBe('true')
    expect(detailTitle(wrapper)).toBe('Item b?')
  })

  it('selects and activates the first item through the exposed first() helper', async () => {
    answer(listOf([item('a'), item('b')]))
    const wrapper = await mountPanel()
    const rows = () => wrapper.findAll('[data-unsure-row]')
    await rows()[1].trigger('click')
    expect(detailTitle(wrapper)).toBe('Item b?')
    const first = (wrapper.vm as unknown as { first: () => boolean }).first
    expect(first()).toBe(true)
    await flushPromises()
    expect(detailTitle(wrapper)).toBe('Item a?')
    expect(rows()[0].attributes('aria-expanded')).toBe('true')
    expect(wrapper.emitted('activate')).toHaveLength(2)
  })

  it('Approve ticks the line, moves to the next item, says so, and Undo unticks it', async () => {
    const [a, b] = [item('a'), item('b')]
    answer(listOf([a, b]))
    const tickedA = { ...a, checked: true, id: 'f'.repeat(16), raw: a.raw.replace('- [ ]', '- [x]') }
    apiPost.mockResolvedValueOnce(listOf([tickedA, b]))
    const wrapper = await mountPanel()
    await button(wrapper, 'Approve: Item a?').trigger('click')
    await flushPromises()
    expect(apiPost).toHaveBeenCalledWith('/api/memory/unsure', { workspace: 'work', op: 'tick', id: a.id })
    expect(detailTitle(wrapper)).toBe('Item b?')
    expect(wrapper.get('[data-unsure-notice]').text()).toContain('Approved “Item a?”. The next Workspace care run saves it.')
    await flushPromises()
    expect(live()).toBe('Approved “Item a?”. The next Workspace care run saves it. Now 1 of 1: “Item b?”.')

    apiPost.mockResolvedValueOnce(listOf([a, b]))
    await button(wrapper, 'Undo').trigger('click')
    await flushPromises()
    expect(apiPost).toHaveBeenLastCalledWith('/api/memory/unsure', { workspace: 'work', op: 'untick', id: 'f'.repeat(16) })
    expect(detailTitle(wrapper)).toBe('Item a?')
    expect(wrapper.find('.rq-undo').exists()).toBe(false)
  })

  it('closes the gap only after acknowledgement and unfolds the restored row on Undo', async () => {
    const [a, b] = [item('a'), item('b')]
    answer(listOf([a, b]))
    const wrapper = await mountPanel()
    let acknowledge!: () => void
    apiPost.mockReturnValueOnce(new Promise(resolve => { acknowledge = () => resolve(listOf([b])) }))
    const animate = vi.fn(() => ({ cancel: vi.fn() }))
    const prototype = Object.getPrototypeOf(wrapper.get('article').element)
    const previous = Object.getOwnPropertyDescriptor(prototype, 'animate')
    Object.defineProperty(prototype, 'animate', { configurable: true, value: animate })
    try {
      vi.spyOn(wrapper.get('article').element, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 320, 124))
      press('d')
      await flushPromises()
      expect(animate).not.toHaveBeenCalled()
      acknowledge()
      await flushPromises()
      expect(animate).toHaveBeenCalledWith([{ marginTop: '124px' }, {}], expect.anything())
      apiPost.mockResolvedValueOnce(listOf([a, b]))
      await button(wrapper, 'Undo').trigger('click')
      await flushPromises()
      expect(animate.mock.contexts.at(-1)).toBe(wrapper.get('article').element)
      expect(animate).toHaveBeenCalledTimes(2)
    } finally {
      if (previous) Object.defineProperty(prototype, 'animate', previous)
      else Reflect.deleteProperty(prototype, 'animate')
    }
  })

  it('D dismisses the open item and Undo puts the exact line back before its neighbour', async () => {
    const [a, b, c] = [item('a'), item('b'), item('c')]
    answer(listOf([a, b, c]))
    const wrapper = await mountPanel()
    await wrapper.findAll('[data-unsure-row]')[1].trigger('click')
    apiPost.mockResolvedValueOnce(listOf([a, c]))
    press('d')
    await flushPromises()
    expect(apiPost).toHaveBeenCalledWith('/api/memory/unsure', { workspace: 'work', op: 'remove', id: b.id })
    expect(detailTitle(wrapper)).toBe('Item c?')
    expect(wrapper.get('[data-unsure-notice]').text()).toContain('Dismissed “Item b?”.')

    apiPost.mockResolvedValueOnce(listOf([a, b, c]))
    await button(wrapper, 'Undo').trigger('click')
    await flushPromises()
    expect(apiPost).toHaveBeenLastCalledWith('/api/memory/unsure', { workspace: 'work', op: 'restore', line: b.raw, before: c.id, after: a.id, section: 'Unsure' })
    expect(detailTitle(wrapper)).toBe('Item b?')
    expect(live()).toContain('“Item b?” is back on the list.')
  })

  it('A approves, S skips without writing, the arrows move, and skipping the last item emits advance', async () => {
    const [a, b, c] = [item('a'), item('b'), item('c')]
    answer(listOf([a, b, c]))
    const wrapper = await mountPanel()
    expect(press('ArrowDown').defaultPrevented).toBe(false)
    expect(detailTitle(wrapper)).toBe('Item a?')
    const row = () => document.querySelector<HTMLElement>('[data-unsure-row][aria-expanded="true"]')!
    row().focus()
    press('ArrowDown', {}, row())
    await flushPromises()
    expect(detailTitle(wrapper)).toBe('Item b?')
    press('ArrowUp', {}, row())
    await flushPromises()
    expect(detailTitle(wrapper)).toBe('Item a?')
    press('s')
    await flushPromises()
    expect(apiPost).not.toHaveBeenCalled()
    expect(detailTitle(wrapper)).toBe('Item b?')
    expect(live()).toBe('Skipped. Now 2 of 3: “Item b?”.')
    apiPost.mockResolvedValueOnce(listOf([a, { ...b, checked: true }, c]))
    press('a')
    await flushPromises()
    expect(apiPost).toHaveBeenCalledWith('/api/memory/unsure', { workspace: 'work', op: 'tick', id: b.id })
    expect(detailTitle(wrapper)).toBe('Item c?')

    // Skip the last item: tell the parent to advance to the next source.
    press('s')
    await flushPromises()
    expect(wrapper.emitted('advance')).toHaveLength(1)
    expect(detailTitle(wrapper)).toBe('Item c?')
  })

  it('an item whose destination the engine refuses says so and cannot be approved by click or key', async () => {
    const hostile = item('h', { proposal: 'x', destination: '../../.ssh/authorized_keys', destination_ok: false })
    answer(listOf([hostile, item('b')]))
    const wrapper = await mountPanel()
    expect(wrapper.get('.mud-effect-blocked').text()).toBe('Not allowed as a destination: ../../.ssh/authorized_keys')
    expect(wrapper.text()).not.toContain('Saved to')
    expect(wrapper.find('.mud-effect-where button').exists()).toBe(false)
    expect(wrapper.get('.mud-effect-how').text()).toContain('cannot be approved here')
    expect(button(wrapper, 'Discuss: Item h?').attributes('disabled')).toBeUndefined()
    expect(button(wrapper, 'Dismiss: Item h?').attributes('disabled')).toBeUndefined()
    press('a')
    await flushPromises()
    expect(apiPost).not.toHaveBeenCalled()
    expect(startFileDiscussion).toHaveBeenCalled()
    expect(detailTitle(wrapper)).toBe('Item h?')
  })

  it('the keys do nothing in a text field, with a modifier, mid-composition, under a dialog or in a slotted source', async () => {
    answer(listOf([item('a'), item('b')]))
    const wrapper = await mountPanel({}, {
      default: '<div class="msk"><button id="slot-skill">Proposal</button></div><div class="managed-queue"><button id="slot-managed">Managed</button></div>',
    })
    const field = document.createElement('input')
    document.body.appendChild(field)
    field.focus()
    expect(press('a', {}, field).defaultPrevented).toBe(false)
    expect(press('ArrowDown', {}, field).defaultPrevented).toBe(false)
    expect(press('d', { metaKey: true }).defaultPrevented).toBe(false)
    expect(press('d', { shiftKey: true }).defaultPrevented).toBe(false)
    expect(press('a', { isComposing: true }).defaultPrevented).toBe(false)
    expect(press('d', {}, wrapper.get('#slot-skill').element).defaultPrevented).toBe(false)
    expect(press('d', {}, wrapper.get('#slot-managed').element).defaultPrevented).toBe(false)
    const dialog = document.createElement('div')
    dialog.setAttribute('aria-modal', 'true')
    document.body.appendChild(dialog)
    expect(press('d').defaultPrevented).toBe(false)
    dialog.remove()
    await flushPromises()
    expect(apiPost).not.toHaveBeenCalled()
    expect(detailTitle(wrapper)).toBe('Item a?')
  })

  it('mounts the default slot unconditionally across loading, error and empty, immediately before history', async () => {
    const slot = { default: '<div class="slot-other" data-slot-other>Other source</div>' }
    apiGet.mockImplementation(() => new Promise(() => {}))
    const loading = await mountPanel({}, slot)
    expect(loading.find('[data-slot-other]').exists()).toBe(true)
    expect(loading.find('.rq-skeleton').exists()).toBe(true)
    loading.unmount()

    setActivePinia(createPinia())
    useProjectStore().activeWorkspace = 'work'
    answer(new Error('HTTP 500'))
    const failed = await mountPanel({}, slot)
    expect(failed.find('[data-slot-other]').exists()).toBe(true)
    expect(failed.get('[role="alert"]').text()).toContain('Could not read the list. HTTP 500')
    failed.unmount()

    setActivePinia(createPinia())
    useProjectStore().activeWorkspace = 'work'
    answer(listOf([item('a')]))
    const withRows = await mountPanel({}, slot)
    expect(withRows.find('[data-slot-other]').exists()).toBe(true)
    expect(withRows.get('.mu > .slot-other').element.nextElementSibling?.matches('.mu-history')).toBe(true)
    const children = [...withRows.get('.mu').element.children]
    const slotAt = children.findIndex(el => el.matches('.slot-other'))
    const lastRowAt = children.map(el => el.matches('article')).lastIndexOf(true)
    const historyAt = children.findIndex(el => el.matches('.mu-history'))
    expect(slotAt).toBeGreaterThan(lastRowAt)
    expect(historyAt).toBe(slotAt + 1)
  })

  it('arrows on a focused row move focus with the expansion', async () => {
    answer(listOf([item('a'), item('b'), item('c')]))
    const wrapper = await mountPanel()
    const rows = () => wrapper.findAll<HTMLElement>('[data-unsure-row]')
    rows()[0].element.focus()
    await rows()[0].trigger('keydown', { key: 'ArrowDown' })
    await flushPromises()
    expect(document.activeElement).toBe(rows()[1].element)
    expect(rows()[1].attributes('aria-expanded')).toBe('true')
    await rows()[1].trigger('keydown', { key: 'ArrowUp' })
    await flushPromises()
    expect(document.activeElement).toBe(rows()[0].element)
  })

  it('a key on a focused row other than the open one never acts behind focus', async () => {
    answer(listOf([item('a'), item('b')]))
    const wrapper = await mountPanel()
    const rows = () => wrapper.findAll<HTMLElement>('[data-unsure-row]')
    rows()[1].element.focus()
    press('d', {}, rows()[1].element)
    await flushPromises()
    expect(apiPost).not.toHaveBeenCalled()
    expect(detailTitle(wrapper)).toBe('Item a?')
  })

  it('after acting from a row focus lands on the row that took its place, then the history control', async () => {
    const [a, b] = [item('a'), item('b')]
    answer(listOf([a, b]))
    const wrapper = await mountPanel()
    ;(wrapper.get('[data-unsure-row]').element as HTMLElement).focus()
    apiPost.mockResolvedValueOnce(listOf([b]))
    press('d', {}, document.activeElement as HTMLElement)
    await flushPromises()
    expect((document.activeElement as HTMLElement).matches('[data-unsure-row][aria-expanded="true"]')).toBe(true)
    expect(document.activeElement?.textContent).toContain('Item b?')

    const approve = button(wrapper, 'Approve: Item b?')
    apiPost.mockResolvedValueOnce(listOf([{ ...b, checked: true }]))
    ;(approve.element as HTMLElement).focus()
    await approve.trigger('click')
    await flushPromises()
    expect(document.activeElement).toBe(wrapper.get('#mu-approved-title').element)
    expect(wrapper.get('#mu-approved-title').attributes('aria-expanded')).toBe('false')
  })

  it('a category, repository or rule item opens a chat to approve, from the button or the key', async () => {
    answer(listOf([item('r', { kind: 'repo', qualifier: '~/repos/app' }), item('u', { kind: 'rule' })]))
    const wrapper = await mountPanel()
    expect(wrapper.findAll('.rq-row .mu-kind--chat')).toHaveLength(2)
    await button(wrapper, 'Discuss: Item r?').trigger('click')
    expect(startFileDiscussion).toHaveBeenCalledTimes(1)
    press('a')
    await flushPromises()
    expect(startFileDiscussion).toHaveBeenCalledTimes(2)
    expect(apiPost).not.toHaveBeenCalled()
  })

  it('Discuss sends the finding, source and optional context', async () => {
    answer(listOf([item('a', { proposal: '', destination: '', destination_ok: false })]))
    const wrapper = await mountPanel()
    await wrapper.get('textarea').setValue('The team confirmed the newer brief is current.')
    await button(wrapper, 'Discuss: Item a?').trigger('click')
    expect(apiPost).not.toHaveBeenCalled()
    const [, options] = startFileDiscussion.mock.calls[0]
    expect(options.path).toBe(PATH)
    expect(options.sendNow).toBe(true)
    expect(options.seed).toContain('Item a? More detail. — unsure because only one chat says it; source: chat-0123abcd')
    expect(options.seed).toContain('My context:\nThe team confirmed the newer brief is current.')
  })

  it('a stale page changes nothing: a 409 reads the list again and says why', async () => {
    answer(listOf([item('a')]))
    const wrapper = await mountPanel()
    apiPost.mockRejectedValueOnce(Object.assign(new Error('the list changed; reload it'), { status: 409, payload: { code: 'line_changed' } }))
    answer(listOf([item('z')]))
    await button(wrapper, 'Approve: Item a?').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-unsure-notice]').text()).toContain('The list changed since this page read it')
    expect(titles(wrapper)).toEqual(['Item z?'])
  })

  it('while care runs, Approve, Dismiss and the keys wait; Skip and a chat approval still work', async () => {
    answer(listOf([item('a'), item('b'), item('r', { kind: 'repo' })]))
    const wrapper = await mountPanel()
    const care = useCareReportStore()
    care.report = { ...(care.report as object), running: { since: '', step: 'unsure', index: 1, total: 6 } } as never
    await flushPromises()
    expect(wrapper.text()).toContain('Workspace care is running and may change this list.')
    expect(button(wrapper, 'Approve: Item a?').attributes('disabled')).toBeDefined()
    expect(button(wrapper, 'Dismiss: Item a?').attributes('disabled')).toBeDefined()
    expect(button(wrapper, 'Skip: Item a?').attributes('disabled')).toBeUndefined()
    press('a')
    await flushPromises()
    expect(apiPost).not.toHaveBeenCalled()
    expect(live()).toBe('Workspace care is running; try again when it finishes.')
    await wrapper.findAll('[data-unsure-row]')[2].trigger('click')
    expect(button(wrapper, 'Discuss: Item r?').attributes('disabled')).toBeUndefined()
  })

  it('an approved item says when it is saved, with Apply now and Undo approval', async () => {
    const done = item('a', { checked: true, raw: '- [x] Item a? More detail. — unsure because only one chat says it; source: chat-0123abcd; 2026-11-20' })
    answer(listOf([done]))
    const wrapper = await mountPanel()
    await wrapper.get('.mu-group-title').trigger('click')
    const checked = wrapper.get('[data-unsure-row]')
    await checked.trigger('click')
    expect(wrapper.emitted('history')).toHaveLength(1)
    expect(wrapper.get('.rq-detail-actions').text()).toContain('Approved: saved by the next Workspace care run.')
    const care = useCareReportStore()
    const run = vi.spyOn(care, 'runAgain').mockResolvedValue({ ok: true, message: 'Care started.' })
    await button(wrapper, 'Apply now: run care to save Item a?').trigger('click')
    await flushPromises()
    expect(run).toHaveBeenCalled()
    expect(wrapper.get('[data-unsure-notice]').text()).toBe('Care started.')
    apiPost.mockResolvedValueOnce(listOf([item('a')]))
    await button(wrapper, 'Undo approval: Item a?').trigger('click')
    await flushPromises()
    expect(apiPost).toHaveBeenLastCalledWith('/api/memory/unsure', { workspace: 'work', op: 'untick', id: done.id })
    expect(button(wrapper, 'Approve: Item a?').exists()).toBe(true)
  })

  it('reads the list again when the page opens on a workspace it already showed', async () => {
    answer(listOf([item('a')]))
    const first = await mountPanel()
    first.unmount()
    const reads = () => apiGet.mock.calls.filter(([url]) => String(url).startsWith('/api/memory/unsure')).length
    expect(reads()).toBe(1)
    answer(listOf([item('a'), item('n')]))
    const again = await mountPanel()
    expect(reads()).toBe(2)
    expect(again.findAll('[data-unsure-row]')).toHaveLength(2)
  })

  it('reads the list again when the tab comes back', async () => {
    answer(listOf([item('a')]))
    const again = await mountPanel()
    answer(listOf([item('a'), item('n'), item('m')]))
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
    document.dispatchEvent(new Event('visibilitychange'))
    await flushPromises()
    expect(again.findAll('[data-unsure-row]')).toHaveLength(3)
  })

  it('refreshes visible questions even while another source owns expansion', async () => {
    answer(listOf([item('a')]))
    const wrapper = await mountPanel({ active: false })
    const before = apiGet.mock.calls.filter(([url]) => String(url).startsWith('/api/memory/managed-queue')).length
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
    document.dispatchEvent(new Event('visibilitychange'))
    await flushPromises()
    const after = apiGet.mock.calls.filter(([url]) => String(url).startsWith('/api/memory/managed-queue')).length
    expect(after).toBeGreaterThan(before)
    expect(wrapper.emitted('activate')).toBeUndefined()
  })

  it('keeps the last items visible and warns when a refresh fails', async () => {
    answer(listOf([item('a')]))
    const wrapper = await mountPanel()
    answer(new Error('read failed'))
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
    document.dispatchEvent(new Event('visibilitychange'))
    await flushPromises()
    expect(wrapper.findAll('[data-unsure-row]')).toHaveLength(1)
    expect(wrapper.text()).toContain('the displayed items may be out of date')
  })

  it('renders no empty state of its own, reports an empty summary, and offers a retry when the read fails', async () => {
    answer(listOf([]))
    const empty = await mountPanel()
    expect(empty.find('.rq-state').exists()).toBe(false)
    expect(empty.text()).not.toContain('Nothing is waiting.')
    expect(empty.findAll('[data-unsure-row]')).toHaveLength(0)
    expect(lastSummary(empty)).toEqual({ count: 0, ready: true, partial: false })
    empty.unmount()

    setActivePinia(createPinia())
    useProjectStore().activeWorkspace = 'work'
    answer(new Error('HTTP 500'))
    const failed = await mountPanel()
    expect(failed.get('[role="alert"]').text()).toContain('Could not read the list. HTTP 500')
    expect(lastSummary(failed)).toEqual({ count: 0, ready: true, partial: true })
    answer(listOf([item('a')]))
    await button(failed, 'Try again').trigger('click')
    await flushPromises()
    expect(failed.findAll('[data-unsure-row]')).toHaveLength(1)
  })

  it('keeps a malformed line visible: it can be dismissed or discussed, and Approve opens a chat', async () => {
    answer(listOf([item('m', { malformed: true, kind: '', title: 'a plain bullet', raw: '- a plain bullet' })]))
    const wrapper = await mountPanel()
    expect(wrapper.get('.rq-kind').text()).toBe('Unsure')
    await button(wrapper, 'Discuss: a plain bullet').trigger('click')
    expect(startFileDiscussion).toHaveBeenCalled()
    expect(apiPost).not.toHaveBeenCalled()
  })

  it('keeps one discussion through a double click and reopens the returned chat', async () => {
    const finding = item('m', { malformed: true })
    answer(listOf([finding]))
    let created!: (value: { chat_id: string }) => void
    startFileDiscussion.mockReturnValueOnce(new Promise(resolve => { created = resolve }))
    const open = vi.spyOn(useProjectStore(), 'switchChat').mockResolvedValue(undefined)
    const wrapper = await mountPanel()
    const discuss = button(wrapper, `Discuss: ${finding.title}`)
    await discuss.trigger('click')
    await discuss.trigger('click')
    expect(startFileDiscussion).toHaveBeenCalledTimes(1)
    expect(startFileDiscussion.mock.calls[0][1]).toMatchObject({ workspace: 'work', unsureItemId: finding.id })
    created({ chat_id: 'chat-1234abcd' })
    await flushPromises()
    await button(wrapper, `Open discussion: ${finding.title}`).trigger('click')
    await flushPromises()
    expect(open).toHaveBeenCalledWith('chat-1234abcd', { shouldOpen: expect.any(Function) })
  })

  it.each(['token', 'chat', 'workspace', 'read failure'])('refuses a cached Open discussion after a %s mismatch', async mismatch => {
    const linked = item('m', { malformed: true, discussion_chat_id: 'expected' })
    answer(listOf([linked]))
    const wrapper = await mountPanel()
    const store = useProjectStore()
    const recover = vi.spyOn(store, 'recoverDiscussionDraft').mockResolvedValue(undefined)
    const open = vi.spyOn(store, 'switchChat').mockResolvedValue(undefined)
    const fresh = listOf([{ ...linked }])
    if (mismatch === 'token') fresh.discussion_token = 'replacement'
    if (mismatch === 'chat') fresh.items[0].discussion_chat_id = 'another'
    if (mismatch === 'workspace') fresh.workspace = 'other'
    answer(mismatch === 'read failure' ? new Error('offline') : fresh)
    apiGet.mockClear()
    await button(wrapper, `Open discussion: ${linked.title}`).trigger('click')
    await flushPromises()
    expect(apiGet).toHaveBeenCalledWith('/api/memory/unsure?workspace=work')
    expect(recover).not.toHaveBeenCalled()
    expect(open).not.toHaveBeenCalled()
    expect(startFileDiscussion).not.toHaveBeenCalled()
    expect(apiPost).not.toHaveBeenCalled()
  })

  it('opens the linked discussion from a freshly loaded card without creating another chat', async () => {
    const linked = item('m', { malformed: true, discussion_chat_id: 'chat-1234abcd' })
    answer(listOf([linked]))
    const open = vi.spyOn(useProjectStore(), 'switchChat').mockResolvedValue(undefined)
    const wrapper = await mountPanel()
    await button(wrapper, `Open discussion: ${linked.title}`).trigger('click')
    await flushPromises()
    expect(open).toHaveBeenCalledWith('chat-1234abcd', { shouldOpen: expect.any(Function) })
    expect(startFileDiscussion).not.toHaveBeenCalled()
    expect(apiPost).not.toHaveBeenCalled()
  })

  it('keeps the exact row when two identical bullets differ by id and section', async () => {
    const raw = '- [ ] Same bullet — unsure because two sources disagree; 2026-11-20'
    const first = item('a', { title: 'Same bullet', text: 'Same bullet', raw, section: 'People' })
    const second = item('b', { title: 'Same bullet', text: 'Same bullet', raw, section: 'Projects' })
    answer(listOf([first, second]))
    const wrapper = await mountPanel()
    const rows = wrapper.findAll('[data-unsure-row]')
    await rows[1].trigger('click')
    expect(rows[1].attributes('aria-expanded')).toBe('true')
    expect(rows[0].attributes('aria-expanded')).toBe('false')
    expect(wrapper.findAll('article')[1].find('.mq-detail').exists()).toBe(true)
    expect(wrapper.findAll('article')[0].find('.mq-detail').exists()).toBe(false)
    apiPost.mockResolvedValueOnce(listOf([first]))
    press('d')
    await flushPromises()
    expect(apiPost).toHaveBeenCalledWith('/api/memory/unsure', { workspace: 'work', op: 'remove', id: second.id })
  })

  it('opens history and the exact checked item for a discussion link after loading', async () => {
    const linked = item('m', {
      checked: true, title: 'The checked linked finding', text: 'The checked linked finding',
      raw: '- [x] The checked linked finding — unsure because only one chat says it; source: chat-0123abcd; 2026-11-20',
      discussion_chat_id: 'chat-linked',
    })
    const pending: ((value: UnsureList) => void)[] = []
    apiGet.mockImplementation((url: string) => {
      if (url.startsWith('/api/memory/unsure')) return new Promise(resolve => { pending.push(resolve) })
      if (url.startsWith('/api/memory/managed-queue')) return Promise.resolve({ workspace: 'work', questions: [] })
      if (url.startsWith('/api/care-report')) return Promise.resolve({ status: 'ok', workspace: 'work', steps: [], needs_you: [], counts: { total: 0, done: 0, blocked: 0, open: 0 }, schedule: null, running: null })
      return Promise.resolve({})
    })
    const wrapper = await mountPanel({ discussionChatId: 'chat-linked', discussionWorkspace: 'work' })
    expect(wrapper.find('.rq-skeleton').exists()).toBe(true)
    for (const resolve of pending) resolve(listOf([item('a'), linked]))
    await flushPromises()
    expect(wrapper.get('#mu-approved-title').attributes('aria-expanded')).toBe('true')
    const rows = wrapper.findAll('[data-unsure-row]')
    expect(rows).toHaveLength(2)
    expect(rows[0].attributes('aria-expanded')).toBe('false')
    const checkedRow = rows.find(row => row.classes().includes('mu-row--approved'))!
    expect(checkedRow.attributes('aria-expanded')).toBe('true')
    expect(detailTitle(wrapper)).toBe('The checked linked finding')
  })

  it('labels a durable conflict Discuss and starts a chat without ticking it', async () => {
    const title = 'Which release rule applies?'
    answer(listOf([item('m', { malformed: true, kind: '', title, raw: `- Discuss: ${title}` })]))
    const wrapper = await mountPanel()
    expect(wrapper.text()).toContain('Needs an answer')
    expect(wrapper.text()).not.toContain('If you approve')
    await button(wrapper, `Discuss: ${title}`).trigger('click')
    expect(startFileDiscussion).toHaveBeenCalled()
    expect(apiPost).not.toHaveBeenCalled()
  })
})
