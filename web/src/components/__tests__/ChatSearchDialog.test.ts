// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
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
  const input = document.querySelector<HTMLInputElement>('#chat-search-input')!
  input.value = q
  input.dispatchEvent(new Event('input', { bubbles: true }))
  await nextTick()
  await vi.advanceTimersByTimeAsync(250)
  await settle()
  return input
}

describe('ChatSearchDialog', () => {
  Element.prototype.scrollIntoView = vi.fn()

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

  afterEach(() => { document.body.innerHTML = ''; post.mockReset(); get.mockReset(); vi.clearAllMocks(); vi.useRealTimers() })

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
    document.querySelector<HTMLButtonElement>('.search-scopes button:last-child')!.click()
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
    await settle()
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
    const close = document.querySelector<HTMLButtonElement>('.chat-search-title + button')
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
    expect(label.textContent).toBe('Title or conversation text')
    expect(document.querySelector<HTMLInputElement>('#chat-search-input')!.placeholder).toBe('Title or conversation text')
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
    expect(tabbable().map(el => el.getAttribute('aria-label') || el.textContent?.trim() || el.id)).toEqual(['Close', 'Chats', 'Artifacts', 'Automations', 'chat-search-input', 'Clear search', 'Try again'])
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
})
