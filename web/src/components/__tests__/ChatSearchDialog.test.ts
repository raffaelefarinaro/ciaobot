// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import ChatSearchDialog from '../ChatSearchDialog.vue'
import { createPinia, setActivePinia } from 'pinia'
import { useProjectStore } from '../../stores/projects'

const { post, get } = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn() }))
vi.mock('../../lib/api', () => ({ api: { post, get } }))

async function settle() {
  await nextTick()
  await nextTick()
}

async function searchFor(q: string) {
  await nextTick()
  const input = document.querySelector<HTMLInputElement>('#chat-search-input')!
  input.value = q
  input.dispatchEvent(new Event('input', { bubbles: true }))
  await nextTick()
  await vi.advanceTimersByTimeAsync(250)
  await vi.dynamicImportSettled()
  await settle()
  return input
}

describe('ChatSearchDialog', () => {
  Element.prototype.scrollIntoView = vi.fn()
  beforeEach(() => {
    setActivePinia(createPinia())
    get.mockImplementation(async url => url === '/api/schedules' ? [] : { artifacts: [] })
  })

  afterEach(() => { localStorage.removeItem('ciao:quick-actions'); document.body.innerHTML = ''; post.mockReset(); get.mockReset(); vi.clearAllMocks(); vi.useRealTimers() })

  it('excludes a pending chat archive even if the server still returns it', async () => {
    vi.useFakeTimers()
    post.mockResolvedValueOnce({ items: ['pending', 'active'].map(chat_id => ({ chat_id, title: `Test ${chat_id}` })) })
    const wrapper = mount(ChatSearchDialog, { attachTo: document.body, props: {
      open: true, workspace: 'work', isArchiving: id => id === 'pending',
    } })
    await settle()
    await searchFor('test')
    expect(document.querySelectorAll('[role="option"]')).toHaveLength(1)
    expect(document.querySelector('[role="option"]')?.textContent).toContain('Test active')
    wrapper.unmount()
  })

  it('retains the query across scopes, ignores stale results and only opens a matching local automation', async () => {
    vi.useFakeTimers()
    setActivePinia(createPinia())
    const store = useProjectStore()
    store.activeWorkspace = 'work'
    let resolve!: (value: unknown) => void
    get.mockImplementationOnce(() => new Promise(done => { resolve = done }))
      .mockResolvedValueOnce(['work', 'other'].map(workspace => ({
        workspace, schedule_id: workspace, prompt: 'Send weekly report', title: 'Report',
      })))
    const wrapper = mount(ChatSearchDialog, { attachTo: document.body, props: { open: true, workspace: 'work', initialScope: 'artifacts' } })
    await settle()
    const input = await searchFor('weekly')
    document.querySelector<HTMLButtonElement>('.search-scopes button:nth-child(4)')!.click()
    await nextTick()
    await vi.advanceTimersByTimeAsync(250)
    resolve({ artifacts: [{ id: 'late', title: 'Weekly artifact' }] })
    await settle()
    expect(input.value).toBe('weekly')
    expect(document.querySelectorAll('[role="option"]')).toHaveLength(1)
    document.querySelector<HTMLElement>('[role="option"]')!.click()
    expect(wrapper.emitted('navigate')).toEqual([['/schedules/work']])
    expect(post).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('matches archived artifacts by project and navigates directly to preview after retry', async () => {
    vi.useFakeTimers()
    setActivePinia(createPinia())
    const store = useProjectStore()
    store.activeWorkspace = 'work'
    store.projects = [{ name: 'Orchard', workspace: 'work', project_id: 'p' }] as typeof store.projects
    get.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({
      artifacts: [{ id: 'a', project_id: 'p', archived: true, title: 'Sales', summary: 'Totals' }],
    })
    const wrapper = mount(ChatSearchDialog, { attachTo: document.body, props: { open: true, workspace: 'work', initialScope: 'artifacts' } })
    await settle()
    await searchFor('orchard')
    document.querySelector<HTMLButtonElement>('.chat-search-retry')!.click()
    await settle()
    const option = document.querySelector<HTMLElement>('[role="option"]')!
    expect(option.textContent).toContain('Archived')
    option.click()
    expect(wrapper.emitted('navigate')).toEqual([['/artifacts/a']])
    expect(get).toHaveBeenCalledWith('/api/artifacts?workspace=work')
    wrapper.unmount()
  })

  it('offers to draft a chat search when no matches are found', async () => {
    vi.useFakeTimers()
    post.mockResolvedValueOnce({ items: [], next_cursor: null, skipped_large_transcripts: false })
    const wrapper = mount(ChatSearchDialog, { attachTo: document.body, props: { open: true, workspace: 'work' } })
    await settle()
    await searchFor('launch plans')
    const button = [...document.querySelectorAll('button')].find(el => el.textContent?.includes('Ask Ciaobot'))
    expect(button).toBeTruthy()
    button!.click()
    expect(wrapper.emitted('ask')).toEqual([['launch plans', 'work']])
    wrapper.unmount()
  })

  it('searches through empty pages before offering a model-assisted draft', async () => {
    vi.useFakeTimers()
    let finishSearch!: (value: unknown) => void
    post.mockResolvedValueOnce({ items: [], next_cursor: 'next', skipped_large_transcripts: false })
    post.mockResolvedValueOnce({ items: [], next_cursor: 'last', skipped_large_transcripts: false })
    post.mockImplementationOnce(() => new Promise(resolve => { finishSearch = resolve }))
    const wrapper = mount(ChatSearchDialog, { attachTo: document.body, props: { open: true, workspace: 'work' } })
    await settle()
    await searchFor('launch')
    expect(post.mock.calls.map(([, body]) => body.cursor)).toEqual([undefined, 'next', 'last'])
    expect(document.querySelector('[role="status"]')?.textContent).toBe('Searching…')
    expect(document.querySelector('.chat-search-ask')).toBeNull()
    expect(document.body.textContent).not.toContain('Check next batch')
    finishSearch({ items: [], next_cursor: null, skipped_large_transcripts: false })
    await flushPromises()
    expect(document.querySelector('[role="status"]')?.textContent).toContain('No literal matches.')
    expect(document.querySelector('[role="status"]')?.textContent).toContain('model')
    expect(document.querySelector('.chat-search-ask')).not.toBeNull()
    wrapper.unmount()
  })

  it('does not offer an older query while a changed query is waiting to search', async () => {
    vi.useFakeTimers()
    post.mockResolvedValueOnce({ items: [], next_cursor: null, skipped_large_transcripts: false })
    const wrapper = mount(ChatSearchDialog, { attachTo: document.body, props: { open: true, workspace: 'work' } })
    await settle()
    const input = await searchFor('old query')
    input.value = 'new query'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    expect(document.querySelector('.chat-search-ask')).toBeNull()
    wrapper.unmount()
  })

  it('keeps the query available after a draft-opening failure', async () => {
    vi.useFakeTimers()
    post.mockResolvedValueOnce({ items: [], next_cursor: null, skipped_large_transcripts: false })
    const wrapper = mount(ChatSearchDialog, { attachTo: document.body, props: { open: true, workspace: 'work' } })
    await settle()
    const input = await searchFor('launch')
    await wrapper.setProps({ askBusy: true })
    expect(input.disabled).toBe(true)
    await wrapper.setProps({ askBusy: false, askError: 'Try again.' })
    expect(input.disabled).toBe(false)
    expect(input.value).toBe('launch')
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('Try again')
    wrapper.unmount()
  })

  it('resets and restores focus when a saved draft closes without navigation', async () => {
    vi.useFakeTimers()
    post.mockResolvedValue({ items: [], next_cursor: null, skipped_large_transcripts: false })
    const opener = document.createElement('button')
    document.body.append(opener)
    opener.focus()
    const wrapper = mount(ChatSearchDialog, { attachTo: document.body, props: { open: true, workspace: 'work' } })
    await settle()
    await vi.advanceTimersByTimeAsync(20)
    await searchFor('launch')
    document.querySelector<HTMLButtonElement>('.chat-search-ask')!.click()
    await wrapper.setProps({ open: false })
    await settle()
    expect(document.activeElement).toBe(opener)
    await wrapper.setProps({ open: true })
    await settle()
    expect(document.querySelector<HTMLInputElement>('#chat-search-input')!.value).toBe('')
    wrapper.unmount()
  })

  it('does not steal focus already moved to the destination', async () => {
    const opener = document.createElement('button')
    const destination = document.createElement('button')
    document.body.append(opener, destination)
    opener.focus()
    const wrapper = mount(ChatSearchDialog, { attachTo: document.body, props: { open: true, workspace: 'work' } })
    await settle()
    destination.focus()
    await wrapper.setProps({ open: false })
    await settle()
    expect(document.activeElement).toBe(destination)
    wrapper.unmount()
  })

  it('posts scoped queries in the body and renders matches as literal text', async () => {
    vi.useFakeTimers()
    post.mockResolvedValue({ items: [{ chat_id: 'c1', title: '<img src=x>', project_title: 'Project', archived: false, snippet: '<script>match</script>' }], next_cursor: null, skipped_large_transcripts: false })
    const wrapper = mount(ChatSearchDialog, { attachTo: document.body, props: { open: true, workspace: 'work' } })
    await settle()
    await vi.advanceTimersByTimeAsync(20)
    expect(document.activeElement).toBe(document.querySelector('#chat-search-input'))
    const input = document.querySelector<HTMLInputElement>('#chat-search-input')!
    input.value = 'match'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    await vi.advanceTimersByTimeAsync(250)
    expect(post).toHaveBeenCalledWith('/api/chats/search', { workspace: 'work', q: 'match' })
    await settle()
    expect(document.querySelector('.chat-search-result-title')?.textContent).toBe('<img src=x>')
    expect(document.querySelector('.chat-search-snippet')?.textContent).toBe('<script>match</script>')
    expect(document.querySelector('img, script')).toBeNull()
    wrapper.unmount()
  })

  it('restores focus to the invoking control after dismissal', async () => {
    const opener = document.createElement('button')
    opener.textContent = 'Search chats'
    document.body.append(opener)
    opener.focus()
    const wrapper = mount(ChatSearchDialog, { attachTo: document.body, props: { open: true, workspace: 'work' } })
    await settle()

    document.querySelector<HTMLButtonElement>('.chat-search-close')!.click()
    await wrapper.setProps({ open: false })
    await settle()
    expect(document.activeElement).toBe(opener)
    wrapper.unmount()
  })

  it('offers a top-right close icon with an accessible name', async () => {
    const wrapper = mount(ChatSearchDialog, { attachTo: document.body, props: { open: true, workspace: 'work' } })
    await settle()
    const close = document.querySelector<HTMLButtonElement>('.chat-search-header .chat-search-close')
    expect(close?.getAttribute('aria-label')).toBe('Close')
    expect(close?.querySelector('svg[aria-hidden="true"]')).not.toBeNull()
    close?.click()
    expect(wrapper.emitted('close')).toHaveLength(1)
    wrapper.unmount()
  })

  it('clears and refocuses the field using a labelled icon button', async () => {
    vi.useFakeTimers()
    post.mockResolvedValueOnce({ items: [], next_cursor: null, skipped_large_transcripts: false })
    const wrapper = mount(ChatSearchDialog, { attachTo: document.body, props: { open: true, workspace: 'work' } })
    await settle()
    await vi.advanceTimersByTimeAsync(20)
    const input = await searchFor('launch')
    const clear = document.querySelector<HTMLButtonElement>('button[aria-label="Clear search"]')!
    expect(clear.querySelector('svg[aria-hidden="true"]')).not.toBeNull()
    clear.focus()
    clear.click()
    await settle()
    expect(input.value).toBe('')
    expect(document.activeElement).toBe(input)
    expect(document.querySelector('.chat-search-ask')).toBeNull()
    wrapper.unmount()
  })

  it('keeps focus with the destination when selecting a result closes the dialog', async () => {
    vi.useFakeTimers()
    post.mockResolvedValueOnce({ items: [
      { chat_id: 'chosen', title: 'Chosen chat', project_title: 'Project', archived: false, snippet: 'match' },
    ], next_cursor: null, skipped_large_transcripts: false })
    const opener = document.createElement('button')
    const destination = document.createElement('button')
    document.body.append(opener, destination)
    opener.focus()
    const wrapper = mount(ChatSearchDialog, {
      attachTo: document.body,
      props: { open: true, workspace: 'work' },
    })
    await settle()
    await vi.advanceTimersByTimeAsync(20)
    const input = document.querySelector<HTMLInputElement>('#chat-search-input')!
    input.value = 'match'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    await vi.advanceTimersByTimeAsync(250)
    await settle()
    document.querySelector<HTMLButtonElement>('.chat-search-result')!.click()
    await wrapper.setProps({ open: false })
    destination.focus()
    await settle()
    expect(document.activeElement).toBe(destination)
    wrapper.unmount()
  })

  it('discards late responses after query or workspace changes and automatically appends matches', async () => {
    vi.useFakeTimers()
    let resolveOld!: (value: unknown) => void
    post.mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve }))
    post.mockResolvedValueOnce({ items: [
      { chat_id: 'active', title: 'Active match', project_title: 'Project', archived: false, snippet: 'literal' },
      { chat_id: 'archived', title: 'Archived match', project_title: 'Project', archived: true, snippet: 'saved text' },
    ], next_cursor: 'next', skipped_large_transcripts: false })
    post.mockResolvedValueOnce({ items: [
      { chat_id: 'next', title: 'Next result', project_title: 'Project', archived: false, snippet: 'more' },
    ], next_cursor: null, skipped_large_transcripts: false })
    post.mockResolvedValueOnce({ items: [
      { chat_id: 'archived-other', title: 'Archived in other workspace', project_title: 'Other', archived: true, snippet: 'saved' },
    ], next_cursor: null, skipped_large_transcripts: false })
    const wrapper = mount(ChatSearchDialog, { attachTo: document.body, props: { open: true, workspace: 'work' } })
    await settle()
    await vi.advanceTimersByTimeAsync(20)
    const input = document.querySelector<HTMLInputElement>('#chat-search-input')!
    input.value = 'old query'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    await vi.advanceTimersByTimeAsync(250)
    input.value = 'new query'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    expect(document.querySelector('.chat-search-results')).toBeNull()
    await vi.advanceTimersByTimeAsync(250)
    resolveOld({ items: [{ chat_id: 'stale', title: 'Stale', project_title: 'Old', archived: false, snippet: '' }], next_cursor: 'stale', skipped_large_transcripts: false })
    await nextTick()
    await nextTick()
    expect(document.querySelector('.chat-search-result-title')?.textContent).toBe('Active match')
    expect(post.mock.calls[1]).toEqual(['/api/chats/search', { workspace: 'work', q: 'new query' }])
    expect(post.mock.calls[2]).toEqual(['/api/chats/search', { workspace: 'work', q: 'new query', cursor: 'next' }])
    expect([...document.querySelectorAll('.chat-search-result-title')].map(node => node.textContent)).toEqual([
      'Active match', 'Archived match', 'Next result',
    ])
    expect(document.body.textContent).toContain('Archived')
    await wrapper.setProps({ workspace: 'other' })
    await nextTick()
    expect(document.querySelector('.chat-search-results')).toBeNull()
    await vi.advanceTimersByTimeAsync(250)
    await nextTick()
    expect(post.mock.calls[3]).toEqual(['/api/chats/search', { workspace: 'other', q: 'new query' }])
    expect(document.querySelector('.chat-search-result-title')?.textContent).toBe('Archived in other workspace')
    document.querySelector<HTMLButtonElement>('.chat-search-result')!.click()
    expect(wrapper.emitted('select')?.at(-1)).toEqual(['archived-other'])
    wrapper.unmount()
  })

  it('announces empty and failed states and lets the user retry', async () => {
    vi.useFakeTimers()
    post.mockResolvedValueOnce({ items: [], next_cursor: null, skipped_large_transcripts: false })
    post.mockRejectedValueOnce(new Error('offline'))
    post.mockResolvedValueOnce({ items: [], next_cursor: null, skipped_large_transcripts: true })
    const wrapper = mount(ChatSearchDialog, { attachTo: document.body, props: { open: true, workspace: 'work' } })
    await settle()
    await vi.advanceTimersByTimeAsync(20)
    const input = document.querySelector<HTMLInputElement>('#chat-search-input')!
    input.value = 'none'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    await vi.advanceTimersByTimeAsync(250)
    await nextTick()
    expect(document.querySelector('[role="status"]')?.textContent).toContain('No literal matches.')
    input.value = 'retry'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    await vi.advanceTimersByTimeAsync(250)
    await nextTick()
    expect(document.querySelector('[role="status"]')?.textContent).toBe('Search failed. Try again.')
    document.querySelector<HTMLButtonElement>('.chat-search-more')!.click()
    await nextTick()
    await nextTick()
    expect(post).toHaveBeenCalledTimes(3)
    expect(document.body.textContent).toContain('Some large transcripts were skipped')
    wrapper.unmount()
  })

  it('retains skipped transcript status across pages and retries a failed more request with its cursor', async () => {
    vi.useFakeTimers()
    post.mockResolvedValueOnce({ items: [
      { chat_id: 'first', title: 'First', project_title: 'Project', archived: false, snippet: 'one' },
    ], next_cursor: 'cursor-2', skipped_large_transcripts: true })
    post.mockRejectedValueOnce(new Error('offline'))
    post.mockResolvedValueOnce({ items: [
      { chat_id: 'second', title: 'Second', project_title: 'Project', archived: true, snippet: 'two' },
    ], next_cursor: null, skipped_large_transcripts: false })
    const wrapper = mount(ChatSearchDialog, { attachTo: document.body, props: { open: true, workspace: 'work' } })
    await settle()
    await vi.advanceTimersByTimeAsync(20)
    const input = document.querySelector<HTMLInputElement>('#chat-search-input')!
    input.value = 'history'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    await vi.advanceTimersByTimeAsync(250)
    await nextTick()
    expect(document.body.textContent).toContain('Some large transcripts were skipped')

    expect(document.querySelector('[role="status"]')?.textContent).toContain('Search could not finish')
    document.querySelector<HTMLButtonElement>('.chat-search-retry')!.click()
    await nextTick()
    await nextTick()
    expect(post.mock.calls[2]).toEqual(['/api/chats/search', { workspace: 'work', q: 'history', cursor: 'cursor-2' }])
    expect([...document.querySelectorAll('.chat-search-result-title')].map(node => node.textContent)).toEqual(['First', 'Second'])
    expect(document.body.textContent).toContain('Some large transcripts were skipped')
    wrapper.unmount()
  })

  it('shows the project with a labelled Archived chip, or the chip alone without a project', async () => {
    vi.useFakeTimers()
    post.mockResolvedValue({ items: [
      { chat_id: 'a', title: 'Live', project_title: 'Upwordo', archived: false, snippet: '' },
      { chat_id: 'b', title: 'Old', project_title: 'Upwordo', archived: true, snippet: '' },
      { chat_id: 'c', title: 'Orphan', project_title: '', archived: true, snippet: '' },
    ], next_cursor: null, skipped_large_transcripts: false })
    const wrapper = mount(ChatSearchDialog, { attachTo: document.body, props: { open: true, workspace: 'work' } })
    await settle()
    await vi.advanceTimersByTimeAsync(20)
    await searchFor('upwordo')
    const metas = [...document.querySelectorAll('.chat-search-meta')]
    expect(metas).toHaveLength(3)
    expect(metas[0]!.querySelector('.chat-search-project')?.textContent).toBe('Upwordo')
    expect(metas[0]!.querySelector('.chat-search-chip')).toBeNull()
    expect(metas[1]!.querySelector('.chat-search-project')?.textContent).toBe('Upwordo')
    expect(metas[1]!.querySelector('.chat-search-chip')?.textContent).toBe('Archived')
    expect(metas[2]!.querySelector('.chat-search-project')).toBeNull()
    expect(metas[2]!.querySelector('.chat-search-chip')?.textContent).toBe('Archived')
    wrapper.unmount()
  })

  it('renders snippets as plain text and highlights query terms in title and snippet', async () => {
    vi.useFakeTimers()
    post.mockResolvedValue({ items: [
      { chat_id: 'a', title: 'Haven fix', project_title: 'P', archived: false, snippet: "**haven't** merged [PR #254](https://x.test/254)\n1. done <b>x</b>" },
    ], next_cursor: null, skipped_large_transcripts: false })
    const wrapper = mount(ChatSearchDialog, { attachTo: document.body, props: { open: true, workspace: 'work' } })
    await settle()
    await vi.advanceTimersByTimeAsync(20)
    await searchFor('haven pr')
    const snippet = document.querySelector('.chat-search-snippet')!
    expect(snippet.textContent).toBe("haven't merged PR #254 done <b>x</b>")
    expect(snippet.querySelector('b')).toBeNull()
    expect([...snippet.querySelectorAll('mark')].map(m => m.textContent)).toEqual(['haven', 'PR'])
    expect([...document.querySelectorAll('.chat-search-result-title mark')].map(m => m.textContent)).toEqual(['Haven'])
    wrapper.unmount()
  })

  it('moves a selection with Up and Down from the input and opens it with Enter', async () => {
    vi.useFakeTimers()
    post.mockResolvedValue({ items: [
      { chat_id: 'one', title: 'One', project_title: 'P', archived: false, snippet: '' },
      { chat_id: 'two', title: 'Two', project_title: 'P', archived: false, snippet: '' },
    ], next_cursor: null, skipped_large_transcripts: false })
    const wrapper = mount(ChatSearchDialog, { attachTo: document.body, props: { open: true, workspace: 'work' } })
    await settle()
    await vi.advanceTimersByTimeAsync(20)
    const input = await searchFor('match')
    const key = async (name: string) => { input.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true })); await nextTick() }
    const options = () => [...document.querySelectorAll('[role="option"]')]
    expect(input.getAttribute('role')).toBe('combobox')
    expect(input.hasAttribute('aria-activedescendant')).toBe(false)
    await key('ArrowDown')
    expect(options()[0]!.getAttribute('aria-selected')).toBe('true')
    expect(input.getAttribute('aria-activedescendant')).toBe(options()[0]!.id)
    await key('ArrowDown')
    await key('ArrowDown')
    expect(options().map(o => o.getAttribute('aria-selected'))).toEqual(['false', 'true'])
    await key('ArrowUp')
    await key('ArrowUp')
    expect(input.hasAttribute('aria-activedescendant')).toBe(false)
    await key('ArrowDown')
    await key('ArrowDown')
    expect(document.activeElement).toBe(input)
    await key('Enter')
    expect(wrapper.emitted('select')?.at(-1)).toEqual(['two'])
    wrapper.unmount()
  })

  it('names the field with a visually hidden label and a placeholder', async () => {
    const wrapper = mount(ChatSearchDialog, { attachTo: document.body, props: { open: true, workspace: 'work' } })
    await settle()
    const label = document.querySelector<HTMLLabelElement>('label[for="chat-search-input"]')!
    expect(label.className).toBe('sr-only')
    expect(label.textContent).toBe('Search or run an action')
    expect(document.querySelector<HTMLInputElement>('#chat-search-input')!.placeholder).toBe('Search or run an action')
    wrapper.unmount()
  })

  const two = { items: [
    { chat_id: 'one', title: 'One', project_title: 'P', archived: false, snippet: '' },
    { chat_id: 'two', title: 'Two', project_title: 'P', archived: false, snippet: '' },
  ], next_cursor: null, skipped_large_transcripts: false }
  const press = async (el: Element, init: KeyboardEventInit) => {
    const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
    el.dispatchEvent(event)
    await nextTick()
    return event
  }

  const rows = [
    { id: 'terminal', label: 'Open terminal', group: 'This chat', keywords: 'shell' },
    { id: 'new', label: 'New chat', group: 'Create', shortcut: '⌘N' },
    { id: 'project', label: 'Shell tools', group: 'Projects', queryOnly: true },
  ]

  it('treats > as literal text in Artifacts and restores commands on All', async () => {
    vi.useFakeTimers()
    setActivePinia(createPinia())
    useProjectStore().activeWorkspace = 'work'
    get.mockResolvedValueOnce({ artifacts: [{ id: 'a', title: '> shell' }] })
    const wrapper = mount(ChatSearchDialog, { attachTo: document.body, props: { open: true, workspace: 'work', rows } })
    await settle()
    const input = await searchFor('> shell')
    const scopes = document.querySelectorAll<HTMLButtonElement>('.search-scopes button')
    scopes[2]!.click()
    await nextTick()
    await vi.advanceTimersByTimeAsync(250)
    expect(document.querySelector('.chat-search-action')).toBeNull()
    expect(document.querySelector('.chat-search-result-title')?.textContent).toBe('> shell')
    scopes[0]!.click()
    await nextTick()
    expect(input.value).toBe('> shell')
    expect(document.querySelector('.chat-search-result')).toBeNull()
    await press(input, { key: 'Enter' })
    expect(wrapper.emitted('run')).toEqual([['terminal']])
    expect(post).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('keeps a selected artifact when late chat hits arrive and retries only a failed list', async () => {
    vi.useFakeTimers()
    let finish!: (page: typeof two) => void
    post.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    get.mockResolvedValueOnce({ artifacts: [{ id: 'one', title: 'One artifact' }] })
      .mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce([])
    const wrapper = mount(ChatSearchDialog, { attachTo: document.body, props: { open: true, workspace: 'work', rows } })
    await settle()
    const field = await searchFor('one')
    await press(field, { key: 'ArrowDown' })
    finish(two)
    await flushPromises()
    expect(document.querySelector('[aria-selected="true"]')?.textContent).toContain('One artifact')
    document.querySelector<HTMLButtonElement>('.chat-search-retry')!.click()
    await flushPromises()
    expect(post).toHaveBeenCalledTimes(1)
    expect(get).toHaveBeenCalledTimes(3)
    expect(document.querySelectorAll('[aria-label="Chats"] [role="option"], [aria-label="Artifacts"] [role="option"]')).toHaveLength(3)
    await press(field, { key: 'Enter' })
    expect(wrapper.emitted('navigate')).toEqual([['/artifacts/one']])
    wrapper.unmount()
  })

  it('separates actions from chats and keeps the typed query', async () => {
    vi.useFakeTimers()
    post.mockResolvedValueOnce(two)
    const wrapper = mount(ChatSearchDialog, { attachTo: document.body, props: { open: true, workspace: 'work', rows } })
    await settle()
    const scopes = document.querySelectorAll<HTMLButtonElement>('.search-scopes button')
    scopes[6]!.click()
    const field = await searchFor('shell')
    expect(document.querySelector('[role="option"]')?.textContent).toBe('Open terminal')
    expect(post).not.toHaveBeenCalled()
    scopes[1]!.click()
    await nextTick()
    await vi.advanceTimersByTimeAsync(250)
    expect(field.value).toBe('shell')
    expect(document.querySelector('.chat-search-action')).toBeNull()
    expect(document.querySelectorAll('[role="option"]')).toHaveLength(2)
    wrapper.unmount()
  })

  it('limits > to commands and skips chat search, including on Enter', async () => {
    vi.useFakeTimers()
    const wrapper = mount(ChatSearchDialog, { attachTo: document.body, props: { open: true, workspace: 'work', rows } })
    await settle()
    const options = () => [...document.querySelectorAll('[role="option"]')].map(row => row.textContent)
    await searchFor('>')
    expect(options()).toHaveLength(2)
    await searchFor('> shell')
    expect(options()).toEqual(['Open terminal'])
    const input = await searchFor('>missing')
    await press(input, { key: 'Enter' })
    expect(document.body.textContent).toContain('No matches')
    expect(post).not.toHaveBeenCalled()
    post.mockResolvedValueOnce(two)
    await searchFor('shell')
    expect(options()).toContain('Shell tools')
    expect(post).toHaveBeenCalledTimes(1)
    wrapper.unmount()
  })

  it('selects the first matching task even when its board loads after typing', async () => {
    vi.useFakeTimers()
    post.mockResolvedValueOnce({ items: [], next_cursor: null, skipped_large_transcripts: false })
    const wrapper = mount(ChatSearchDialog, { attachTo: document.body, props: { open: true, workspace: 'work', rows } })
    await settle()
    const input = await searchFor('Invoice')
    await wrapper.setProps({ rows: [...rows, { id: 'task:1', label: 'Invoice', group: 'Tasks', queryOnly: true }] })
    expect(document.querySelector('[aria-selected="true"]')?.textContent).toBe('Invoice')
    expect(document.body.textContent).not.toContain('No literal matches')
    await press(input, { key: 'Enter' })
    expect(wrapper.emitted('run')).toEqual([['task:1']])
    wrapper.unmount()
  })

  it('opens on the first action, shows shortcuts and navigates across groups', async () => {
    const wrapper = mount(ChatSearchDialog, { attachTo: document.body, props: { open: true, workspace: 'work', rows } })
    await settle()
    const input = document.querySelector<HTMLInputElement>('#chat-search-input')!
    expect(document.querySelector('.chat-search-title')?.textContent).toBe('Search')
    expect([...document.querySelectorAll('[role="group"]')].map(group => group.getAttribute('aria-label'))).toEqual(['Quick actions'])
    expect(document.querySelector('[aria-selected="true"]')?.textContent).toBe('Open terminal')
    expect(document.querySelector('kbd')?.textContent).toBe('⌘N')
    await press(input, { key: 'Enter', isComposing: true })
    await press(input, { key: 'ArrowDown' })
    await press(input, { key: 'Enter' })
    expect(wrapper.emitted('run')).toEqual([['new']])
    expect(post).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('filters keywords and projects locally, then appends chats without moving the selection', async () => {
    vi.useFakeTimers()
    post.mockResolvedValue(two)
    const wrapper = mount(ChatSearchDialog, { attachTo: document.body, props: { open: true, workspace: 'work', rows } })
    await settle()
    const input = await searchFor('s')
    expect(post).not.toHaveBeenCalled()
    expect(document.querySelectorAll('[role="option"]')).toHaveLength(2)
    input.value = 'SHELL'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    await press(input, { key: 'ArrowDown' })
    await vi.advanceTimersByTimeAsync(250)
    expect(wrapper.emitted('query')?.at(-1)).toEqual(['SHELL'])
    expect(document.querySelector('[aria-selected="true"]')?.textContent).toBe('Shell tools')
    expect(document.querySelectorAll('[role="group"][aria-label="Chats"] [role="option"]')).toHaveLength(2)
    await press(input, { key: 'ArrowDown' })
    await press(input, { key: 'Enter' })
    expect(wrapper.emitted('select')).toEqual([['one']])
    wrapper.unmount()
  })

  it('does not offer a draft when local results match and runs the clicked action', async () => {
    vi.useFakeTimers()
    post.mockResolvedValue({ items: [], next_cursor: null, skipped_large_transcripts: false })
    const wrapper = mount(ChatSearchDialog, { attachTo: document.body, props: { open: true, workspace: 'work', rows } })
    await settle()
    await searchFor('new')
    expect(document.body.textContent).not.toContain('Ask Ciaobot')
    document.querySelector<HTMLElement>('[role="option"]')!.click()
    expect(wrapper.emitted('run')).toEqual([['new']])
    wrapper.unmount()
  })

  it('edits text in place without searching or recording the input and supports Backspace on empty', async () => {
    vi.useFakeTimers()
    const wrapper = mount(ChatSearchDialog, { attachTo: document.body, props: { open: true, workspace: 'work', rows } })
    await settle()
    const step = { label: 'Rename', initial: 'First title', text: true }
    await wrapper.setProps({ step })
    const field = document.querySelector<HTMLInputElement>('#chat-search-input')!
    expect(field.value).toBe('First title')
    expect(document.querySelector('[role="listbox"]')).toBeNull()
    expect([...document.querySelectorAll('[role="dialog"] button')].map(b => b.getAttribute('aria-label'))).toEqual(['Back', 'Clear search', 'Close'])
    expect(field.getAttribute('enterkeyhint')).toBe('done')
    await searchFor(' New title ')
    await press(field, { key: 'Backspace' })
    expect(wrapper.emitted('back')).toBeUndefined()
    await press(field, { key: 'Enter' })
    expect(wrapper.emitted('submit')).toEqual([['New title']])
    await wrapper.setProps({ step: { ...step, error: 'Already taken' } })
    expect(document.querySelector('[role="alert"]')?.textContent).toBe('Already taken')
    expect(field.value).toBe(' New title ')
    await searchFor('')
    await press(field, { key: 'Backspace', isComposing: true })
    await press(field, { key: 'Backspace' })
    expect(wrapper.emitted('back')).toHaveLength(1)
    expect(post).not.toHaveBeenCalled()
    expect(wrapper.emitted('query')).toBeUndefined()
    wrapper.unmount()
  })

  it('filters choices locally, ignores input while busy and restores the previous search on Back', async () => {
    vi.useFakeTimers()
    post.mockResolvedValue(two)
    const wrapper = mount(ChatSearchDialog, { attachTo: document.body, props: { open: true, workspace: 'work', rows } })
    await settle()
    const input = await searchFor('new')
    const animate = vi.fn(() => ({ cancel: vi.fn() }))
    Object.defineProperty(document.querySelector('.chat-search-body')!, 'animate', { value: animate })
    const choices = [{ id: 'm', label: 'Model A', group: 'Models' }]
    const step = { label: 'Change model' }
    await wrapper.setProps({ step, rows: choices })
    expect(input.value).toBe('')
    await press(input, { key: 'Enter', repeat: true })
    expect(wrapper.emitted('run')).toBeUndefined()
    await searchFor('model')
    expect(animate).toHaveBeenCalledTimes(1)
    expect(animate).toHaveBeenCalledWith(
      [expect.objectContaining({ translate: '20px 0' }), expect.anything()], expect.objectContaining({ duration: 185 }),
    )
    expect(post).toHaveBeenCalledTimes(1)
    await wrapper.setProps({ step: { ...step, busy: true } })
    await press(input, { key: 'Enter' })
    expect(wrapper.emitted('run')).toBeUndefined()
    await wrapper.setProps({ step })
    await press(input, { key: 'Enter' })
    expect(wrapper.emitted('run')).toEqual([['m']])
    document.querySelector<HTMLButtonElement>('button[aria-label="Back"]')!.click()
    expect(wrapper.emitted('back')).toHaveLength(1)
    await wrapper.setProps({ step: undefined, rows })
    await nextTick()
    expect(animate).toHaveBeenCalledTimes(2)
    expect(animate).toHaveBeenLastCalledWith(
      [expect.objectContaining({ translate: '-20px 0' }), expect.anything()], expect.anything(),
    )
    expect(input.value).toBe('new')
    expect(localStorage.getItem('ciao:quick-actions')).toBeNull()
    wrapper.unmount()
  })

  it('ranks recent actions only among matches and stores no search-only entities', async () => {
    vi.useFakeTimers()
    post.mockResolvedValue({ items: [], next_cursor: null, skipped_large_transcripts: false })
    const props = { open: true, workspace: 'work', rows: rows.map(row => ({ ...row, keywords: 'match' })) }
    const first = mount(ChatSearchDialog, { attachTo: document.body, props })
    await settle()
    document.querySelectorAll<HTMLElement>('[role="option"]')[1]!.click()
    first.unmount()
    const second = mount(ChatSearchDialog, { attachTo: document.body, props })
    await settle()
    expect(document.querySelector('[role="option"]')?.textContent).toBe('Open terminal')
    await searchFor('match')
    expect(document.querySelector('[role="option"]')?.textContent).toContain('New chat')
    document.querySelectorAll<HTMLElement>('[role="option"]')[2]!.click()
    expect(JSON.parse(localStorage.getItem('ciao:quick-actions')!)).toEqual(['new'])
    second.unmount()
  })

  it('ignores Enter and arrows during IME composition', async () => {
    vi.useFakeTimers()
    post.mockResolvedValue(two)
    const wrapper = mount(ChatSearchDialog, { attachTo: document.body, props: { open: true, workspace: 'work' } })
    await settle()
    await vi.advanceTimersByTimeAsync(20)
    const input = await searchFor('match')
    await press(input, { key: 'ArrowDown' })
    expect(input.getAttribute('aria-activedescendant')).toBe('chat-search-option-0')
    const composingEnter = await press(input, { key: 'Enter', isComposing: true })
    const legacyEnter = await press(input, { key: 'Enter', keyCode: 229 })
    const composingArrow = await press(input, { key: 'ArrowDown', isComposing: true })
    expect(wrapper.emitted('select')).toBeUndefined()
    expect(composingEnter.defaultPrevented || legacyEnter.defaultPrevented || composingArrow.defaultPrevented).toBe(false)
    expect(input.getAttribute('aria-activedescendant')).toBe('chat-search-option-0')
    wrapper.unmount()
  })

  it('selects on click, and hover moves the single active option', async () => {
    vi.useFakeTimers()
    post.mockResolvedValue(two)
    const wrapper = mount(ChatSearchDialog, { attachTo: document.body, props: { open: true, workspace: 'work' } })
    await settle()
    await vi.advanceTimersByTimeAsync(20)
    const input = await searchFor('match')
    const options = [...document.querySelectorAll<HTMLElement>('[role="option"]')]
    options[1]!.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }))
    await nextTick()
    expect(input.getAttribute('aria-activedescendant')).toBe(options[1]!.id)
    expect(document.querySelectorAll('.chat-search-result--active')).toHaveLength(1)
    options[0]!.click()
    expect(wrapper.emitted('select')?.at(-1)).toEqual(['one'])
    wrapper.unmount()
  })

  it('searches at once on Enter with nothing selected', async () => {
    vi.useFakeTimers()
    post.mockResolvedValue(two)
    const wrapper = mount(ChatSearchDialog, { attachTo: document.body, props: { open: true, workspace: 'work' } })
    await settle()
    await vi.advanceTimersByTimeAsync(20)
    const input = document.querySelector<HTMLInputElement>('#chat-search-input')!
    input.value = 'quick'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    expect(post).not.toHaveBeenCalled()
    await press(input, { key: 'Enter' })
    expect(post).toHaveBeenCalledWith('/api/chats/search', { workspace: 'work', q: 'quick' })
    wrapper.unmount()
  })

  it('closes on Escape', async () => {
    const wrapper = mount(ChatSearchDialog, { attachTo: document.body, props: { open: true, workspace: 'work' } })
    await settle()
    await press(document.querySelector('#chat-search-input')!, { key: 'Escape' })
    await settle()
    expect(wrapper.emitted('close')).toBeTruthy()
    wrapper.unmount()
  })

  it('keeps Try again as a real tab stop and scrolls the active option into view', async () => {
    vi.useFakeTimers()
    post.mockResolvedValueOnce({ ...two, next_cursor: 'next' })
    post.mockRejectedValueOnce(new Error('offline'))
    const wrapper = mount(ChatSearchDialog, { attachTo: document.body, props: { open: true, workspace: 'work' } })
    await settle()
    await vi.advanceTimersByTimeAsync(20)
    const input = await searchFor('match')
    const tabbable = () => [...document.querySelectorAll<HTMLElement>('input, button, [tabindex]')].filter(el => el.tabIndex >= 0)
    expect(tabbable().map(el => el.getAttribute('aria-label') || el.textContent?.trim() || el.id)).toEqual(['chat-search-input', 'Clear search', 'Close', 'All', 'Chats', 'Artifacts', 'Automations', 'Settings', 'Memory', 'Actions', 'Try again'])
    expect(document.querySelector('[role="option"]')!.hasAttribute('tabindex')).toBe(false)
    const scroll = vi.mocked(Element.prototype.scrollIntoView)
    await press(input, { key: 'ArrowDown' })
    await vi.advanceTimersByTimeAsync(0)
    expect(scroll).toHaveBeenCalledWith({ block: 'nearest' })
    wrapper.unmount()
  })

  it('only points aria-controls at a rendered listbox', async () => {
    vi.useFakeTimers()
    post.mockResolvedValue(two)
    const wrapper = mount(ChatSearchDialog, { attachTo: document.body, props: { open: true, workspace: 'work' } })
    await settle()
    await vi.advanceTimersByTimeAsync(20)
    const input = document.querySelector<HTMLInputElement>('#chat-search-input')!
    expect(input.hasAttribute('aria-controls')).toBe(false)
    await searchFor('match')
    expect(input.getAttribute('aria-controls')).toBe(document.querySelector('[role="listbox"]')!.id)
    wrapper.unmount()
  })

  const scopes = () => [...document.querySelectorAll<HTMLButtonElement>('.search-scopes button')]
  const pressed = () => scopes().find(button => button.ariaPressed === 'true' || button.getAttribute('aria-pressed') === 'true')?.textContent
  const options = () => [...document.querySelectorAll<HTMLElement>('[role="option"]')]

  it('lists the settings sections, finds a loaded row and hands over its control', async () => {
    vi.useFakeTimers()
    get.mockImplementation(async (url: string) => url.startsWith('/api/admin/skills')
      ? { skills: [{ name: 'monthly-summary', label: 'custom' }] } : {})
    const wrapper = mount(ChatSearchDialog, { attachTo: document.body, props: { open: true, workspace: 'work', initialScope: 'settings' } })
    await vi.advanceTimersByTimeAsync(0)
    await vi.dynamicImportSettled()
    await vi.waitFor(() => expect(options()[0]?.textContent).toContain('Appearance & language'))
    expect(get).not.toHaveBeenCalled()
    await searchFor('monthly')
    await vi.waitFor(() => expect(options()).toHaveLength(1))
    expect(options()[0].textContent).toContain('AI & tools › Skills')
    options()[0].click()
    expect(wrapper.emitted('navigate')).toEqual([['/settings/extensions#skills', { kind: 'setting', section: 'skills', selector: '#asset-customSkills-0' }]])
    expect(post).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('offers a retry when some settings cannot be read, keeping the ones that can', async () => {
    vi.useFakeTimers()
    let offline = true
    get.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/admin/skills') && offline) throw new Error('offline')
      return url.startsWith('/api/admin/skills') ? { skills: [{ name: 'font-audit', label: 'custom' }] } : {}
    })
    const wrapper = mount(ChatSearchDialog, { attachTo: document.body, props: { open: true, workspace: 'work', initialScope: 'settings' } })
    await searchFor('font')
    await vi.waitFor(() => expect(document.querySelector('.chat-search-retry')).not.toBeNull())
    const before = options().length
    expect(before).toBeGreaterThan(0)
    offline = false
    document.querySelector<HTMLButtonElement>('.chat-search-retry')!.click()
    await vi.waitFor(() => expect(options()).toHaveLength(before + 1))
    wrapper.unmount()
  })

  it('closes All with a few settings, after the chats, and opens the rest on their tab', async () => {
    vi.useFakeTimers()
    post.mockResolvedValue({ items: [{ chat_id: 'one', title: 'Workspace plan' }], next_cursor: null })
    const wrapper = mount(ChatSearchDialog, { attachTo: document.body, props: { open: true, workspace: 'work' } })
    const input = await searchFor('workspace')
    await vi.dynamicImportSettled()
    await vi.waitFor(() => expect(options()).toHaveLength(5))
    expect(options()[0].textContent).toContain('Workspace plan')
    expect(options()[4].textContent).toMatch(/^Show all \(\d+\)$/)
    expect(get.mock.calls.map(call => call[0])).not.toContain('/api/package/status')
    for (let i = 0; i < 5; i++) input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    await nextTick()
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await nextTick()
    expect(pressed()).toBe('Settings')
    expect(input.value).toBe('workspace')
    expect(document.activeElement).toBe(input)
    wrapper.unmount()
  })

  it('limits Chats to a project, including status and archive matches, until the filter is removed', async () => {
    vi.useFakeTimers()
    const store = useProjectStore()
    store.chats = [
      { chat_id: 'active', title: 'Another plan', project_id: 'p', created_at: '2026-12-01' },
      { chat_id: 'elsewhere', title: 'Plan elsewhere', project_id: 'q', created_at: '2026-12-01' },
    ] as typeof store.chats
    const archive = Array.from({ length: 101 }, (_, i) => ({ chat_id: `old-${i}`, title: i === 100 ? 'Previous plan' : `Report ${i}` }))
    get.mockImplementation(async (path: string) => {
      const url = new URL(path, 'https://example.test')
      const offset = Number(url.searchParams.get('offset'))
      return { items: archive.slice(offset, offset + 100), total: archive.length }
    })
    post.mockResolvedValue({ items: [
      { chat_id: 'active', title: 'Another plan', snippet: 'the plan' }, { chat_id: 'old-3', title: 'Report 3', snippet: 'a plan', archived: true },
      { chat_id: 'elsewhere', title: 'Plan elsewhere' },
    ], next_cursor: null })
    const wrapper = mount(ChatSearchDialog, { attachTo: document.body, props: {
      open: true, workspace: 'work', initialScope: 'chats', project: { id: 'p', name: 'Garden' },
    } })
    const input = await searchFor('plan')
    await vi.waitFor(() => expect(options()).toHaveLength(3))
    expect(options().map(row => row.querySelector('.chat-search-result-title')!.textContent)).toEqual(['Another plan', 'Previous plan', 'Report 3'])
    expect(options()[0].textContent).toContain('the plan')
    await searchFor('no new activity')
    await vi.waitFor(() => expect(options()[0]?.textContent).toContain('Another plan'))
    post.mockClear()
    await searchFor('p')
    await vi.waitFor(() => expect(options().length).toBeGreaterThan(1))
    expect(post).not.toHaveBeenCalled()

    const filter = document.querySelector<HTMLButtonElement>('#chat-search-filter')!
    expect(filter.textContent).toContain('Garden')
    expect(input.getAttribute('aria-describedby')).toBe(filter.id)
    filter.click()
    await nextTick()
    expect(document.querySelector('#chat-search-filter')).toBeNull()
    expect(document.activeElement).toBe(input)
    await searchFor('plan')
    await vi.waitFor(() => expect(options().at(-1)?.textContent).toContain('Plan elsewhere'))
    wrapper.unmount()
  })

  it('finds notes by every field the map knows, plus topics, and retries a missing shared brain', async () => {
    vi.useFakeTimers()
    useProjectStore().activeWorkspace = 'work'
    const note = (id: string, extra = {}) => ({ id, title: id, type: 'note', degree: 1, ...extra })
    let offline = true
    get.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/vault/graph')) return {
        nodes: [note('Roof', { aliases: ['Attic'] }), note('Tiles', { tags: ['attic'] }), note('Day', { type: 'journal', description: 'attic visit' })],
        edges: [{ source: 'Roof', target: 'Tiles' }],
      }
      if (offline) throw new Error('offline')
      return { workspace: 'work', brains: [{ id: 's', name: 'Studio', status: 'available', nodes: [note('Attic lamp')], edges: [] }], citations: [] }
    })
    const wrapper = mount(ChatSearchDialog, { attachTo: document.body, props: { open: true, workspace: 'work', initialScope: 'memory' } })
    await nextTick()
    expect(document.body.textContent).toContain('Type to search.')
    expect(get).not.toHaveBeenCalled()
    await searchFor('attic')
    await vi.dynamicImportSettled()
    await vi.waitFor(() => expect(document.querySelector('.chat-search-retry')).not.toBeNull())
    expect(options()).toHaveLength(3)
    offline = false
    document.querySelector<HTMLButtonElement>('.chat-search-retry')!.click()
    await vi.waitFor(() => expect(options()).toHaveLength(4))
    expect(options()[3].textContent).toContain('Studio · Note')
    await searchFor('roof')
    await vi.waitFor(() => expect(options()).toHaveLength(2))
    expect(options()[1].textContent).toContain('Topic')
    options()[1].click()
    expect(wrapper.emitted('navigate')![0]).toMatchObject(['/memory/map', { kind: 'memory', topic: true }])
    wrapper.unmount()
  })

  it('runs commands by prefix from the tab a page opened, but not from a picked tab', async () => {
    vi.useFakeTimers()
    const wrapper = mount(ChatSearchDialog, { attachTo: document.body, props: {
      open: true, workspace: 'work', initialScope: 'settings', rows: [{ id: 'new', label: 'New chat', group: 'Create' }],
    } })
    await searchFor('>new')
    expect(pressed()).toBe('Actions')
    expect(options().map(row => row.textContent)).toEqual(['New chat'])
    scopes().find(button => button.textContent === 'Settings')!.click()
    await nextTick()
    expect(pressed()).toBe('Settings')
    expect(document.querySelector<HTMLInputElement>('#chat-search-input')!.value).toBe('>new')
    wrapper.unmount()
  })
})
