// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { flushPromises, mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { api } from '../../lib/api'
import { resetNativeHapticForTest } from '../../lib/pwaPlatform'
import { useProjectStore } from '../../stores/projects'
import { useTaskStore } from '../../stores/tasks'
import { useTaskSignalsStore } from '../../stores/taskSignals'
import type { ChatInfo, Task } from '../../lib/types'

function timestamp(secondsAgo: number): string {
  return new Date(Date.now() - secondsAgo * 1000).toISOString()
}

function seedChats(includeChats = true) {
  const store = useProjectStore()
  store.workspaces = [
    { name: 'personal', vault_root: '', default_provider: 'claude', color: 'pink' },
    { name: 'work', vault_root: '', default_provider: 'claude', color: 'cyan' },
  ]
  store.projects = [
    { project_id: 'personal-project', name: 'Personal project', workspace: 'personal' },
    { project_id: 'personal-general', name: 'General', workspace: 'personal' },
    { project_id: 'work-project', name: 'Work project', workspace: 'work' },
    { project_id: 'work-general', name: 'General', workspace: 'work' },
  ] as unknown as typeof store.projects
  store.chats = includeChats ? [
    {
      chat_id: 'needs', project_id: 'personal-project', title: 'Needs an answer',
      pending_question: JSON.stringify({ questions: [{ question: 'Which launch date should we use?' }] }),
      created_at: timestamp(60 * 60), last_activity_at: timestamp(60 * 60), last_read_at: timestamp(60 * 60), archived: false, local: true,
    },
    {
      chat_id: 'working', project_id: 'work-project', title: 'Background work',
      created_at: timestamp(2 * 60 * 60), last_activity_at: timestamp(2 * 60 * 60), last_read_at: timestamp(2 * 60 * 60), archived: false, local: true,
    },
    {
      chat_id: 'quiet', project_id: 'personal-project', title: 'A quiet chat',
      created_at: timestamp(2 * 24 * 60 * 60), last_activity_at: timestamp(2 * 24 * 60 * 60), last_read_at: timestamp(2 * 24 * 60 * 60), archived: false, local: true,
    },
    {
      chat_id: 'older', project_id: 'work-project', title: 'An older chat',
      created_at: timestamp(8 * 24 * 60 * 60), last_activity_at: timestamp(8 * 24 * 60 * 60), last_read_at: timestamp(8 * 24 * 60 * 60), archived: false, local: true,
    },
  ] as unknown as typeof store.chats : [] as unknown as typeof store.chats
  store.activeWorkspace = 'personal'
  store.bootstrapped = true
  store.projectStreaming = { working: true }
  return store
}

async function mountHome(includeChats = true) {
  seedChats(includeChats)
  const { default: HomeRecentChats } = await import('../HomeRecentChats.vue')
  const wrapper = mount(HomeRecentChats, { attachTo: document.body })
  await nextTick()
  return wrapper
}

describe('HomeRecentChats lanes and tiers', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.restoreAllMocks()
    if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {}
  })

  it('renders only the active workspace lane', async () => {
    const wrapper = await mountHome()
    expect(wrapper.findAll('.home-list-search')).toHaveLength(1)
    expect(wrapper.get('.home-list-search').text()).toBe('Search')
    expect(wrapper.get('.home-list-search').attributes('title')).toBeUndefined()
    expect(wrapper.get('.home-tier--needsYou .home-list-search').attributes('aria-label')).toBe('Search')
    expect(wrapper.findAll('.home-lane')).toHaveLength(1)
    // The sidebar scope names the workspace; the lane does not repeat it.
    expect(wrapper.find('.home-lane-name').exists()).toBe(false)
    expect(wrapper.find('[data-lane-key="personal"]').exists()).toBe(true)
    expect(wrapper.find('[data-lane-key="work"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('keeps Working at the right edge above the time when a schedule is attached', async () => {
    const wrapper = await mountHome()
    useProjectStore().projectStreaming.quiet = true
    const tasks = useTaskStore()
    tasks.schedules = [{
      schedule_id: 'daily', web_chat_id: 'quiet', enabled: true,
    }] as typeof tasks.schedules
    await nextTick()

    const end = wrapper.get('.home-chat-item--working .list-row-end')
    expect(end.get('.chat-signals + .home-chat-time').text()).toBeTruthy()
    expect(end.find('.chat-signals > .chat-signal--schedule').exists()).toBe(true)
    expect(end.find('.chat-signals > .chat-signal--working').exists()).toBe(true)
    // jsdom does not lay out flex items; check the Home-only ordering rule.
    const source = readFileSync(join(__dirname, '..', 'HomeRecentChats.vue'), 'utf8')
    expect(source).toMatch(/\.home-chat-item :deep\(\.chat-signal--working\)\s*\{\s*order: 1;/)
    wrapper.unmount()
  })

  async function failedRow(flags: Partial<ChatInfo>) {
    const wrapper = await mountHome()
    const store = useProjectStore()
    const chat = store.chats.find(c => c.chat_id === 'quiet')!
    Object.assign(chat, { last_error: 'Provider failed', failure_id: 'f1' }, flags)
    const read = vi.spyOn(api, 'get').mockResolvedValue({ ...chat })
    const resume = vi.spyOn(store, 'continueRecovery').mockResolvedValue(chat)
    const resend = vi.spyOn(store, 'resendFailedTurn').mockResolvedValue(chat)
    await nextTick()
    const row = wrapper.get('[data-chat-id="quiet"]')
    return { wrapper, store, chat, row, read, resume, resend }
  }

  it.each([
    ['Archive', -1, false],
    ['Mark read', 1, true],
    ['Mark unread', 1, false],
  ] as const)('ticks when a Home swipe first reveals a ready %s action', async (label, direction, unread) => {
    const haptic = vi.fn()
    vi.stubGlobal('ciaobotNative', { platform: 'ios', haptic })
    const wrapper = await mountHome()
    try {
      if (unread) useProjectStore().unread.quiet = 1
      await nextTick()
      const row = wrapper.get('[data-chat-id="quiet"]')
      const item = row.get('.home-chat-item')
      const touches = (distance: number) => [{ clientX: 180 + direction * distance, clientY: 60 }]
      resetNativeHapticForTest()
      await item.trigger('touchstart', { touches: touches(0) })
      await item.trigger('touchmove', { touches: touches(50) })
      expect(haptic).not.toHaveBeenCalled()
      await item.trigger('touchmove', { touches: touches(90) })
      expect(row.get('.swipe-hint').text()).toBe(label)
      expect(haptic.mock.calls).toEqual([['selection']])
      resetNativeHapticForTest()
      await item.trigger('touchmove', { touches: touches(110) })
      expect(haptic).toHaveBeenCalledOnce()
    } finally {
      wrapper.unmount()
      vi.unstubAllGlobals()
      resetNativeHapticForTest()
    }
  })

  it('swipes right to recover once from Needs you and preserves Archive', async () => {
    const { wrapper, row, read, resume, resend, chat } = await failedRow({ recovery_eligible: true })
    expect(row.get('.home-chat-action').attributes('title')).toBe('Retry')
    expect(row.find('[title="Archive"]').exists()).toBe(true)
    let resolve!: (chat: ChatInfo) => void
    read.mockReturnValueOnce(new Promise<ChatInfo>(done => { resolve = done }))
    const item = row.get('.home-chat-item')
    const touch = { clientX: 210, clientY: 60 }
    await item.trigger('touchstart', { touches: [{ clientX: 100, clientY: 60 }] })
    await item.trigger('touchmove', { touches: [touch] })
    expect(row.get('.swipe-hint').text()).toBe('Retry')
    await item.trigger('touchend', { touches: [], changedTouches: [touch] })
    await row.get('.home-chat-action').trigger('click')
    expect(read).toHaveBeenCalledExactlyOnceWith('/api/chats/quiet')
    resolve(chat)
    await flushPromises()
    expect(resume).toHaveBeenCalledExactlyOnceWith('quiet', 'f1', true)
    expect(resend).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([false, true])('uses the saved request from hover, warning for replay=%s', async replay => {
    const { wrapper, row, resend, resume } = await failedRow({ resend_eligible: !replay, replay_eligible: replay })
    expect(row.text().includes('may repeat work')).toBe(replay)
    await row.get('.home-chat-action').trigger('click')
    await flushPromises()
    expect(resend).toHaveBeenCalledExactlyOnceWith('quiet', 'f1', replay)
    expect(resume).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('resolves eligibility after streaming-done without loading messages', async () => {
    const { wrapper, row, read, chat } = await failedRow({ failure_id: '' })
    read.mockResolvedValue({ ...chat, failure_id: 'f2', resend_eligible: true })
    chat.failure_id = 'f2'
    await flushPromises()
    expect(read).toHaveBeenCalledExactlyOnceWith('/api/chats/quiet')
    expect(row.get('.home-chat-action').attributes('title')).toBe('Retry')
    wrapper.unmount()
  })

  it.each([{ failure_id: 'new' }, { replay_eligible: true }, { retry: { status: 'pending' } }])(
    'rejects a changed failure, mode or pending retry: %o', async changed => {
      const { wrapper, row, read, chat, resume, resend } = await failedRow({ recovery_eligible: true })
      read.mockResolvedValue({ ...chat, ...changed })
      await row.get('.home-chat-action').trigger('click')
      await flushPromises()
      expect(resume).not.toHaveBeenCalled()
      expect(resend).not.toHaveBeenCalled()
      if ('replay_eligible' in changed) {
        expect(row.text()).toContain('may repeat work')
        await row.get('.home-chat-action').trigger('click')
        await flushPromises()
        expect(resend).toHaveBeenCalledExactlyOnceWith('quiet', 'f1', true)
      }
      wrapper.unmount()
    },
  )

  it('keeps read actions for unsafe outcomes and scheduled retries', async () => {
    const { wrapper, store, chat } = await failedRow({ recovery_eligible: true })
    store.unknownRecoveryOutcomes.quiet = true
    await nextTick()
    expect(wrapper.get('[data-chat-id="quiet"] .home-chat-action').attributes('title')).toBe('Mark unread')
    delete store.unknownRecoveryOutcomes.quiet
    Object.assign(chat, { retry: { status: 'pending' } })
    await nextTick()
    expect(wrapper.get('.home-tier--retry .home-chat-action').attributes('title')).toBe('Mark unread')
    wrapper.unmount()
  })

  it('does not retry a different failure that arrived during the swipe', async () => {
    const { wrapper, row, chat, read, resend } = await failedRow({ resend_eligible: true })
    const item = row.get('.home-chat-item')
    const touch = { clientX: 210, clientY: 60 }
    await item.trigger('touchstart', { touches: [{ clientX: 100, clientY: 60 }] })
    await item.trigger('touchmove', { touches: [touch] })
    chat.failure_id = 'f2'
    await nextTick()
    await row.get('.home-chat-item').trigger('touchend', { touches: [], changedTouches: [touch] })
    expect(read).not.toHaveBeenCalled()
    expect(resend).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('keeps the row actionable after an unsuccessful retry', async () => {
    const { wrapper, store, row, resend } = await failedRow({ resend_eligible: true })
    const toast = vi.spyOn(store, 'pushErrorToast')
    resend.mockRejectedValueOnce(new Error('Offline'))
    await row.get('.home-chat-action').trigger('click')
    await flushPromises()
    expect(toast).toHaveBeenCalledWith('Could not retry', 'Offline', { source: { chatId: 'quiet' } })
    expect(row.get('.home-chat-action').attributes('disabled')).toBeUndefined()
    wrapper.unmount()
  })

  it('offers read, unread and archive beside a row, but no archive on a running chat', async () => {
    const wrapper = await mountHome()
    const store = useProjectStore()
    const names = (tier: string) => wrapper.findAll(`.home-tier--${tier} .home-chat-action`).map(b => b.attributes('aria-label'))
    expect(names('quiet')).toEqual(['Mark unread · A quiet chat', 'Archive · A quiet chat'])
    await vi.dynamicImportSettled()
    expect(wrapper.get('.home-tier--quiet .item-menu-trigger').attributes('aria-label')).toBe('More actions for A quiet chat')
    const mark = vi.spyOn(api, 'post').mockResolvedValue({})
    await wrapper.get('.home-tier--quiet .home-chat-action').trigger('click')
    expect(mark).toHaveBeenCalledWith('/api/chats/quiet/unread', {})
    expect(names('unread')[0]).toBe('Mark read · A quiet chat')
    store.projectStreaming.quiet = true
    await nextTick()
    expect(names('working').some(name => name!.startsWith('Archive'))).toBe(false)
    expect(wrapper.get('.home-tier--working').getComponent({ name: 'SwipeRow' }).props('leftLabel')).toBe('')
    wrapper.unmount()
  })

  it('uses the long-press menu on native mobile while keeping the menu button accessible', async () => {
    vi.stubGlobal('ciaobotNative', { platform: 'ios' })
    try {
      const wrapper = await mountHome()
      await vi.dynamicImportSettled()
      const row = wrapper.get('.home-tier--quiet .home-chat-row')
      expect(row.get('.swipe-row').classes()).toContain('swipe-row--long-press-menu')
      expect(row.get('.swipe-content').classes()).not.toContain('swipe-content--menu')
      expect(row.get('.item-menu-trigger').attributes('aria-label')).toBe('More actions for A quiet chat')
      wrapper.unmount()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('filters ordinary pins while retaining questions and later unread replies', async () => {
    const wrapper = await mountHome()
    await wrapper.setProps({ pinned: [] })
    expect(wrapper.get('.home-tier--quiet .chat-line').findAll('button:not(.home-chat-action, .item-menu-trigger)')).toHaveLength(1)
    expect(wrapper.find('[aria-label^="Save to Home:"]').exists()).toBe(false)
    await wrapper.setProps({ pinned: ['needs', 'quiet'] })
    expect(wrapper.findAll('.home-chat-title').map(el => el.text())).toEqual(['Needs an answer'])
    const store = useProjectStore()
    store.unread.quiet = 1
    store.chats.find(c => c.chat_id === 'quiet')!.last_snippet = 'Here are the totals'
    await nextTick()
    expect(wrapper.get('.home-tier--unread').text()).toContain('Here are the totals')
    wrapper.unmount()
  })

  async function mountBusyHome() {
    const wrapper = await mountHome()
    const store = useProjectStore()
    const quiet = store.chats.find(c => c.chat_id === 'quiet')!
    store.chats = Array.from({ length: 9 }, (_, i) => ({
      ...quiet, chat_id: `chat-${i}`, title: `Chat ${i}`,
      last_activity_at: timestamp(100 - i), last_read_at: timestamp(1),
    }))
    for (let i = 0; i < 4; i++) store.projectStreaming[`chat-${i}`] = true
    await nextTick()
    return { wrapper, store }
  }

  it('expands Working and Recent chats independently and resets both on workspace change', async () => {
    const { wrapper, store } = await mountBusyHome()
    const titles = (tier: string) => wrapper.findAll(`.home-tier--${tier} .home-chat-title`).map(row => row.text())
    const working = wrapper.get('.home-tier--working button.recent-toggle')
    const recent = wrapper.get('.home-tier--quiet button.recent-toggle')
    expect(titles('working')).toEqual(['Chat 3', 'Chat 2', 'Chat 1'])
    expect(titles('quiet')).toEqual(['Chat 8', 'Chat 7', 'Chat 6'])
    expect(working.text()).toBe('Show all (4)')
    expect(recent.text()).toBe('Show all (5)')
    expect(wrapper.get('.home-lane-status-text').text()).toContain('4 agents still working')
    expect(wrapper.findAll('.home-list-search')).toHaveLength(1)
    expect(wrapper.get('.home-tier--working .recent-toggle + .home-list-search').attributes('aria-label')).toBe('Search')

    await working.trigger('click')
    expect(working.attributes('aria-expanded')).toBe('true')
    expect(working.text()).toBe('Show less')
    expect(titles('working')).toHaveLength(4)
    expect(titles('quiet')).toHaveLength(3)
    store.projectStreaming['chat-8'] = true
    await nextTick()
    expect(titles('working')).toHaveLength(5)
    expect(recent.text()).toBe('Show all (4)')
    await recent.trigger('click')
    await working.trigger('click')
    expect(working.text()).toBe('Show all (5)')
    expect(titles('working')).toEqual(['Chat 8', 'Chat 3', 'Chat 2'])
    expect(titles('quiet')).toHaveLength(4)
    await working.trigger('click')
    store.activeWorkspace = 'work'
    await nextTick()
    store.activeWorkspace = 'personal'
    await nextTick()
    expect(wrapper.findAll('.recent-toggle[aria-expanded="false"]')).toHaveLength(2)
    expect(wrapper.findAll('.chat-line')).toHaveLength(6)
    wrapper.unmount()
  })

  it('roams only visible Working rows and moves Search when Working empties', async () => {
    const { wrapper, store } = await mountBusyHome()
    const third = wrapper.findAll<HTMLButtonElement>('.home-chat-item--working')[2].element
    third.focus()
    wrapper.vm.onArrow('ArrowDown')
    expect(document.activeElement).toBe(wrapper.get('.home-chat-item--quiet').element)
    await wrapper.get('.home-tier--working .recent-toggle').trigger('click')
    third.focus()
    wrapper.vm.onArrow('ArrowDown')
    expect(document.activeElement).toBe(wrapper.findAll('.home-chat-item--working')[3].element)
    store.projectStreaming['chat-0'] = false
    await nextTick()
    expect(wrapper.find('.home-tier--working .recent-toggle').exists()).toBe(false)
    store.projectStreaming = {}
    await nextTick()
    expect(wrapper.find('.home-tier--working').exists()).toBe(false)
    expect(wrapper.get('.home-tier--quiet .recent-toggle + .home-list-search').text()).toBe('Search')
    wrapper.unmount()
  })

  it('leaves Needs you and Unread uncapped and hides the Recent toggle at three eligible chats', async () => {
    const { wrapper, store } = await mountBusyHome()
    await wrapper.setProps({ pinned: ['chat-4', 'chat-5'] })
    expect(wrapper.find('.home-tier--quiet .recent-toggle').exists()).toBe(false)
    expect(wrapper.findAll('.home-chat-item--quiet')).toHaveLength(3)
    for (let i = 0; i < 4; i++) {
      store.chats[i].pending_question = JSON.stringify({ questions: [{ question: 'Proceed?' }] })
      store.unread[`chat-${i + 4}`] = 1
    }
    await nextTick()
    expect(wrapper.findAll('.home-chat-item--needsYou')).toHaveLength(4)
    expect(wrapper.findAll('.home-chat-item--unread')).toHaveLength(4)
    expect(wrapper.find('.recent-toggle').exists()).toBe(false)
    wrapper.unmount()
  })

  it('includes expanded Recent chats in arrow navigation', async () => {
    const wrapper = await mountHome()
    const store = useProjectStore()
    const quiet = store.chats.find(c => c.chat_id === 'quiet')!
    for (let i = 0; i < 4; i++) store.chats.push({ ...quiet, title: `Earlier ${i}`, chat_id: `old-${i}` })
    await nextTick()
    expect(wrapper.findAll('.home-tier--quiet .chat-line')).toHaveLength(3)
    expect(wrapper.get('.recent-toggle').text()).toBe('Show all (5)')
    await wrapper.get('.recent-toggle').trigger('click')
    expect(wrapper.get('.recent-toggle').text()).toBe('Show less')
    const rows = wrapper.findAll('.home-tier--quiet .home-chat-item')
    expect(rows).toHaveLength(5)
    ;(rows[2].element as HTMLElement).focus()
    wrapper.vm.onArrow('ArrowDown')
    expect(document.activeElement).toBe(rows[3].element)
    wrapper.unmount()
  })

  it('opens the chat without exposing native choices or sending an answer', async () => {
    const wrapper = await mountHome()
    const store = useProjectStore()
    const open = vi.spyOn(store, 'switchChat').mockResolvedValue(undefined)
    const respond = vi.spyOn(store, 'respondQuestion')
    store.activeQuestions.needs = [{
      id: 'day', question: 'Which day?', header: '', allowOther: true, multiSelect: false,
      isSecret: false, requestId: 'one', sessionId: 'live', options: [{ label: 'Monday', value: 'mon' }],
    }]
    await vi.dynamicImportSettled()
    const line = wrapper.findAll('.chat-line').find(line => line.text().includes('Needs an answer'))!
    expect(line.find('input, form, textarea').exists()).toBe(false)
    expect(line.text()).not.toMatch(/Monday|Send answer/)
    await line.get('.home-chat-item').trigger('click')
    expect(open).toHaveBeenCalledWith('needs')
    expect(respond).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('leaves structured requests inside the chat', async () => {
    const wrapper = await mountHome()
    const store = useProjectStore()
    const answer = vi.spyOn(store, 'answerChatAction').mockResolvedValue(undefined)
    const open = vi.spyOn(store, 'switchChat').mockResolvedValue(undefined)
    store.chatActions.quiet = [{
      id: 'choice', kind: 'request_input', origin: 'agent', state: 'open', params: {}, error: '',
      revision: 'v1', created_at: 1, input: {
        question: 'Which launch date?', fields: [{ id: 'date', kind: 'text', label: 'Date', required: true }],
      },
    }]
    await vi.dynamicImportSettled()
    const line = wrapper.findAll('.home-tier--needsYou .chat-line').find(line => line.text().includes('A quiet chat'))!
    expect(line.find('form, input, textarea').exists()).toBe(false)
    expect(line.text()).not.toMatch(/Which launch date|Submit answer/)
    await line.get('.home-chat-item').trigger('click')
    expect(open).toHaveBeenCalledWith('quiet')
    expect(answer).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('keeps a sole command inside the row and restores mixed requests on update', async () => {
    const wrapper = await mountHome()
    const store = useProjectStore()
    store.chatActions.quiet = [{
      id: 'cmd', kind: 'command', origin: 'engine', state: 'open', params: { command: 'echo private' },
      error: '', created_at: 2,
    }]
    await vi.dynamicImportSettled()
    const line = wrapper.findAll('.chat-line').find(line => line.text().includes('A quiet chat'))!
    expect(line.findAll('button:not(.home-chat-action, .item-menu-trigger)')).toHaveLength(1)
    expect(line.get('button').text()).toContain('Review command')
    expect(line.text()).not.toMatch(/waiting for you|Suggested command|echo private/)
    expect(line.get('.home-chat-project').text()).toBe('Personal project')
    expect(line.find('.home-chat-time').exists()).toBe(true)
    store.chatActions.quiet[0].state = 'working'
    await vi.dynamicImportSettled()
    expect(line.get('.home-terminal-hint').text()).toContain('Review the command in the terminal, then press Enter to run it.')
    expect(line.find('.list-row-sub .home-chat-time').exists()).toBe(true)
    expect(line.get('.home-terminal-open').text()).toBe('Open chat')
    expect(line.find('.home-answer').exists()).toBe(false)
    expect(line.text()).not.toMatch(/waiting for you|Review command|echo private/)
    store.chatActions.quiet.push({ ...store.chatActions.quiet[0], id: 'second', kind: 'restart' })
    await vi.dynamicImportSettled()
    expect(line.find('.home-command-review').exists()).toBe(false)
    expect(line.get('.home-chat-status').text()).toContain('waiting for you')
    wrapper.unmount()
  })

  it.each([true, false])('preserves focus when mixed requests change (inside: %s)', async inside => {
    const wrapper = await mountHome()
    const store = useProjectStore()
    store.chatActions.quiet = [
      { id: 'cmd', kind: 'command', origin: 'engine', state: 'open', params: { command: 'echo test' }, error: '', created_at: 2 },
      { id: 'other', kind: 'restart', origin: 'engine', state: 'open', params: {}, error: '', created_at: 3 },
    ]
    await vi.dynamicImportSettled()
    const line = wrapper.findAll('.chat-line').find(line => line.text().includes('A quiet chat'))!
    const row = line.get<HTMLButtonElement>('.home-chat-item').element
    const elsewhere = wrapper.get<HTMLButtonElement>('.home-chat-item[title="Needs an answer"]').element
    row.focus()
    expect(document.activeElement).toBe(row)
    store.chatActions.quiet.pop()
    if (!inside) elsewhere.focus()
    await nextTick()
    expect(line.find('.review').exists()).toBe(false)
    expect(document.activeElement).toBe(inside ? row : elsewhere)
    wrapper.unmount()
  })

  it('places chat signals above the right-aligned relative time', async () => {
    const wrapper = await mountHome()
    const row = wrapper.find('.home-chat-item:not(.home-chat-item--insight)')
    expect(row.find('.list-row-end .chat-signals').exists()).toBe(true)
    expect(row.find('.list-row-end .home-chat-time').exists()).toBe(true)
    expect(row.find('.list-row-heading .chat-signals').exists()).toBe(false)
    wrapper.unmount()
  })

  // The point of the scoped home: the workspace toggle swaps the lane's
  // content instead of revealing another column.
  it('swaps the lane content when the active workspace changes', async () => {
    seedChats()
    const store = useProjectStore()
    const { default: HomeRecentChats } = await import('../HomeRecentChats.vue')
    const wrapper = mount(HomeRecentChats, { attachTo: document.body })
    await nextTick()

    expect(wrapper.find('[data-lane-key="personal"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('Needs an answer')

    // What the workspace toggle in the sidebar drives.
    store.activeWorkspace = 'work'
    await nextTick()

    expect(wrapper.find('[data-lane-key="work"]').exists()).toBe(true)
    expect(wrapper.findAll('.home-lane')).toHaveLength(1)
    const titles = wrapper.findAll('.home-chat-title').map(n => n.text())
    expect(titles).toContain('Background work')
    expect(titles).not.toContain('Needs an answer')
    wrapper.unmount()
  })

  it('hides other workspaces chats until they are switched to', async () => {
    const wrapper = await mountHome()
    const titles = wrapper.findAll('.home-chat-title').map(n => n.text())
    expect(titles).toContain('Needs an answer')
    expect(titles).toContain('A quiet chat')
    expect(titles).not.toContain('Background work')
    expect(titles).not.toContain('An older chat')
    wrapper.unmount()
  })

  it('assigns chats to one priority tier and shows the pending question', async () => {
    const wrapper = await mountHome()
    expect(wrapper.find('.home-tier--needsYou .home-chat-title').text()).toBe('Needs an answer')
    expect(wrapper.find('.home-chat-question').text()).toContain('Which launch date')
    // The work chat sits in another workspace, so no working tier renders here.
    expect(wrapper.find('.home-tier--working').exists()).toBe(false)
    expect(wrapper.find('.home-tier--quiet .home-chat-title').text()).toBe('A quiet chat')
    // Older chats are listed in quiet now, not split behind a disclosure, so
    // every seeded chat renders as a row.
    expect(wrapper.find('.home-lane-older-toggle').exists()).toBe(false)
    expect(wrapper.findAll('.home-chat-item')).toHaveLength(2)
  })

  it('hides Workspace care even with a pending question, but keeps user routines', async () => {
    const wrapper = await mountHome()
    const store = useProjectStore()
    const base = { project_id: 'personal-project', archived: false, local: true, created_at: timestamp(60), last_activity_at: timestamp(60), last_read_at: timestamp(60) }
    store.chats = [
      ...store.chats,
      { ...base, chat_id: 'care', title: 'Workspace care run', schedule_id: 'system-memory-curation@personal' },
      { ...base, chat_id: 'routine', title: 'Morning routine', schedule_id: 'daily-digest' },
    ] as unknown as typeof store.chats
    await nextTick()
    let titles = wrapper.findAll('.home-chat-title').map(el => el.text())
    expect(titles).toContain('Morning routine')
    expect(titles).toContain('A quiet chat')
    expect(titles).not.toContain('Workspace care run')
    store.chats = store.chats.map(c => c.chat_id === 'care'
      ? { ...c, pending_question: JSON.stringify({ questions: [{ question: 'Merge these notes?' }] }) }
      : c)
    await nextTick()
    titles = wrapper.findAll('.home-tier--needsYou .home-chat-title').map(el => el.text())
    expect(titles).not.toContain('Workspace care run')
  })

  it('keeps failed and permission-blocked care runs out of Home chat rows', async () => {
    const wrapper = await mountHome(false)
    const store = useProjectStore()
    const base = { project_id: 'personal-project', archived: false, local: true, created_at: timestamp(60), last_activity_at: timestamp(60), last_read_at: timestamp(60), schedule_id: 'system-memory-curation@personal' }
    store.chats = [
      { ...base, chat_id: 'care-failed', title: 'Care failed', last_error: 'boom' },
      { ...base, chat_id: 'care-perm', title: 'Care permission' },
    ] as unknown as typeof store.chats
    store.pendingPermissions = { 'care-perm': [{ request_id: 'r1', tool_name: 'Bash' }] } as unknown as typeof store.pendingPermissions
    await nextTick()
    expect(wrapper.findAll('.home-chat-title')).toHaveLength(0)
  })

  it('does not show Home activity for a lane whose only chat is the care run', async () => {
    const wrapper = await mountHome(false)
    const store = useProjectStore()
    store.chats = [{ chat_id: 'care', project_id: 'personal-project', title: 'Workspace care run', schedule_id: 'system-memory-curation@personal', archived: false, local: true, created_at: timestamp(60), last_activity_at: timestamp(60), last_read_at: timestamp(60) }] as unknown as typeof store.chats
    await nextTick()
    expect(wrapper.find('.home-chat-item').exists()).toBe(false)
  })

  // A chat whose turn ended but whose background shells still run is alive: it sits
  // in Working with the shell mark and a counted sub-line, not in Earlier.
  it('files a chat with only background shells running under Working', async () => {
    const wrapper = await mountHome()
    const store = useProjectStore()
    store.runningShells = { quiet: 3 }
    await nextTick()
    const working = wrapper.find('.home-tier--working')
    expect(working.find('.home-chat-title').text()).toBe('A quiet chat')
    expect(working.find('.home-chat-status').text()).toBe('3 shells running')
    expect(working.find('.chat-signal--shells').attributes('aria-label')).toBe('3 shells running')
    expect(wrapper.find('.home-tier--quiet').exists()).toBe(false)
    // Attention is unchanged: the needs-you tier still holds only the question.
    expect(wrapper.findAll('.home-tier--needsYou .home-chat-item')).toHaveLength(1)

    store.runningShells = {}
    await nextTick()
    expect(wrapper.find('.home-tier--working').exists()).toBe(false)
    expect(wrapper.find('.home-tier--quiet .home-chat-title').text()).toBe('A quiet chat')
    wrapper.unmount()
  })

  it('keeps native subagents in their owning workspace Working tier until completion', async () => {
    const wrapper = await mountHome()
    const store = useProjectStore()
    store.chats.find(c => c.chat_id === 'quiet')!.last_activity_at = timestamp(5)
    store.runningShells = { quiet: 1 }
    store.runningAgents = { quiet: 2 }
    await nextTick()
    expect(wrapper.find('.home-tier--unread').exists()).toBe(false)
    expect(wrapper.find('.chat-signal--unread').exists()).toBe(false)
    expect(wrapper.get('.home-tier--working .home-chat-status').text()).toBe('2 subagents running')
    store.activeWorkspace = 'work'
    await nextTick()
    expect(wrapper.text()).not.toContain('A quiet chat')
    store.activeWorkspace = 'personal'
    store.runningAgents = { quiet: 1 }
    await nextTick()
    expect(wrapper.get('.home-tier--working .home-chat-status').text()).toBe('1 subagent running')
    store.runningAgents = {}
    store.projectStreaming = { quiet: true }
    await nextTick()
    expect(wrapper.get('.home-tier--working .home-chat-title').text()).toBe('A quiet chat')
    store.projectStreaming = {}
    await nextTick()
    expect(wrapper.find('.home-tier--working').exists()).toBe(false)
    expect(wrapper.get('.home-tier--unread .home-chat-title').text()).toBe('A quiet chat')
    expect(wrapper.get('.home-tier--unread .chat-signal--shells').attributes('aria-label')).toBe('1 shell running')
    wrapper.unmount()
  })

  it('keeps the project without repeating the Working heading in each row', async () => {
    const wrapper = await mountHome()
    const needs = wrapper.find('.home-tier--needsYou .home-chat-item')
    expect(needs.find('.home-chat-project').text()).toBe('Personal project')
    expect(needs.find('.home-chat-status').text()).toBe('waiting for you')
    expect(wrapper.find('.home-tier--quiet .home-chat-status').text()).toBe('no new activity')

    useProjectStore().activeWorkspace = 'work'
    await nextTick()
    const working = wrapper.get('.home-tier--working .home-chat-item')
    expect(working.get('.home-chat-project').text()).toBeTruthy()
    expect(working.get('.home-chat-status').text()).toBe('')
    wrapper.unmount()
  })

  it('lists older chats inline with quiet instead of behind a disclosure', async () => {
    const store = seedChats()
    // The seeded old chat lives in the other workspace; pull it into the
    // active one so the tier shape is what is under test here.
    store.chats = store.chats.map(chat =>
      chat.chat_id === 'older' ? { ...chat, project_id: 'personal-project' } : chat,
    ) as unknown as typeof store.chats
    const { default: HomeRecentChats } = await import('../HomeRecentChats.vue')
    const wrapper = mount(HomeRecentChats, { attachTo: document.body })
    await nextTick()
    const quietTitles = wrapper.findAll('.home-tier--quiet .home-chat-title').map(n => n.text())
    expect(quietTitles).toContain('A quiet chat')
    expect(quietTitles).toContain('An older chat')
    expect(wrapper.find('.home-tier--older').exists()).toBe(false)
    wrapper.unmount()
  })

  it('hides the needs-you tier entirely when nothing needs the user', async () => {
    const store = seedChats()
    store.chats = store.chats.filter(chat => chat.chat_id !== 'needs')
    const { default: HomeRecentChats } = await import('../HomeRecentChats.vue')
    const wrapper = mount(HomeRecentChats)
    // Previously rendered an empty tier plus "// nothing needs you here" in
    // every lane, which meant the loudest label on screen was usually a
    // statement that there was nothing to do.
    expect(wrapper.findAll('.home-tier--needsYou')).toHaveLength(0)
    expect(wrapper.text()).not.toContain('nothing needs you here')
  })

  it('lists unread replies before chats still working, and has no visible section heading', async () => {
    const wrapper = await mountHome()
    // In the shown (personal) lane: one chat with a new reply, one still working.
    const store = useProjectStore()
    const quiet = store.chats.find(c => c.chat_id === 'quiet')!
    quiet.last_activity_at = timestamp(60)
    quiet.last_read_at = timestamp(3600)
    store.chats.push({ ...quiet, chat_id: 'busy', title: 'Still working', last_read_at: timestamp(60) } as typeof quiet)
    store.projectStreaming = { ...store.projectStreaming, busy: true }
    await nextTick()
    const order = wrapper.findAll('.home-tier').map(n => n.classes().find(c => c.startsWith('home-tier--'))!)
    expect(order).toContain('home-tier--unread')
    expect(order).toContain('home-tier--working')
    expect(order.indexOf('home-tier--unread')).toBeLessThan(order.indexOf('home-tier--working'))
    expect(wrapper.text()).not.toContain('Continue where you left off')
    expect(wrapper.find('h2.sr-only').text()).toBe('Your chats')
  })

  it('labels ordinary recents separately from attention', async () => {
    const wrapper = await mountHome()
    const labels = wrapper.findAll('.home-tier-label > span').map(n => n.text())
    expect(labels).toContain('needs you')
    expect(labels).toContain('Recent chats')
    expect(labels.some(l => l === l.toUpperCase() && /[A-Z]/.test(l))).toBe(false)
  })

  it('leaves running extractions to the archive status', async () => {
    const store = seedChats()
    store.activeWorkspace = 'work'
    store.chats = [
      ...store.chats,
      {
        chat_id: 'src', project_id: 'work-project', title: 'Archived work chat',
        created_at: timestamp(300), last_activity_at: timestamp(300), last_read_at: timestamp(300),
        archived: true, local: true, archive_path: 'archive/src.md',
        postprocess: { steps: { memory_pass: { status: 'running', extra: { chat_id: 'pass-1' } } } },
      },
      {
        chat_id: 'pass-1', project_id: 'work-project', title: 'Memory pass · Archived work chat',
        created_at: timestamp(120), last_activity_at: timestamp(120), last_read_at: timestamp(300),
        archived: false, local: true,
        helper: {
          kind: 'memory_pass', state: 'running', source_chat_id: 'src', archive_path: 'archive/src.md',
          doc_path: '', source_title: 'Archived work chat', source_project: '', archive_policy: 'when_clean',
        },
      },
    ] as unknown as typeof store.chats

    const { default: HomeRecentChats } = await import('../HomeRecentChats.vue')
    const wrapper = mount(HomeRecentChats, { attachTo: document.body })
    await nextTick()

    const workLane = wrapper.find('[data-lane-key="work"]')
    expect(workLane.find('.home-insights').exists()).toBe(false)
    expect(workLane.text()).not.toContain('Archived work chat')
    expect(workLane.text()).not.toContain('updating memory')
    wrapper.unmount()
  })

  it('hides in-flight archives with or without a transcript', async () => {
    const store = seedChats()
    store.activeWorkspace = 'work'
    store.chats = [
      ...store.chats,
      {
        chat_id: 'tidy', project_id: 'work-project', title: 'Archived work chat',
        created_at: timestamp(300), last_activity_at: timestamp(300), last_read_at: timestamp(300),
        archived: true, local: true, archive_path: 'archive/tidy.md',
      },
      {
        chat_id: 'tidy-no-file', project_id: 'work-project', title: 'Archived without file',
        created_at: timestamp(600), last_activity_at: timestamp(600), last_read_at: timestamp(600),
        archived: true, local: true,
      },
    ] as unknown as typeof store.chats
    store.archivingChats = { tidy: true, 'tidy-no-file': true }
    const { default: HomeRecentChats } = await import('../HomeRecentChats.vue')
    const wrapper = mount(HomeRecentChats, { attachTo: document.body })
    await nextTick()

    const workLane = wrapper.find('[data-lane-key="work"]')
    expect(workLane.find('.home-insights').exists()).toBe(false)
    expect(workLane.text()).not.toContain('Archived work chat')
    expect(workLane.text()).not.toContain('Archived without file')
    wrapper.unmount()
  })

  it('keeps a pass blocked on the owner in the attention count with its question', async () => {
    const store = seedChats()
    store.activeWorkspace = 'work'
    store.chats = [
      ...store.chats,
      {
        chat_id: 'src', project_id: 'work-project', title: 'Archived work chat',
        created_at: timestamp(300), last_activity_at: timestamp(300), last_read_at: timestamp(300),
        archived: true, local: true, archive_path: 'archive/src.md',
      },
      {
        chat_id: 'pass-1', project_id: 'work-project', title: 'Memory pass · Archived work chat',
        created_at: timestamp(120), last_activity_at: timestamp(120), last_read_at: timestamp(300),
        archived: false, local: true,
        pending_question: JSON.stringify({ questions: [{ question: 'Which project is this?' }] }),
        helper: {
          kind: 'memory_pass', state: 'running', source_chat_id: 'src', archive_path: 'archive/src.md',
          doc_path: '', source_title: 'Archived work chat', source_project: '', archive_policy: 'when_clean',
        },
      },
    ] as unknown as typeof store.chats
    const { default: HomeRecentChats } = await import('../HomeRecentChats.vue')
    const wrapper = mount(HomeRecentChats, { attachTo: document.body })
    await nextTick()

    const workLane = wrapper.find('[data-lane-key="work"]')
    const row = workLane.find('.home-insight-row')
    expect(row.find('.home-chat-tidy-note').text()).toBe('needs you')
    expect(row.find('.home-chat-question').text()).toBe('Which project is this?')
    // One actionable item, and the sentence that says so has a row behind it.
    // The seeded work chat also has a background agent, which is the working
    // clause.
    expect(workLane.find('.home-lane-status-text').text())
      .toBe('1 chat needs your attention. 1 agent still working.')
    // A pass already waiting on you is not "still updating", so it is not
    // counted in the in-flight fragment either.
    expect(workLane.find('.home-lane-status-text').text()).not.toContain('updating memory')
    wrapper.unmount()
  })

  it('reports an unclean pass as needing attention on its own row', async () => {
    const store = seedChats()
    store.activeWorkspace = 'work'
    store.chats = [
      ...store.chats,
      {
        chat_id: 'src', project_id: 'work-project', title: 'Archived work chat',
        created_at: timestamp(300), last_activity_at: timestamp(300), last_read_at: timestamp(300),
        archived: true, local: true, archive_path: 'archive/src.md',
      },
      {
        chat_id: 'pass-1', project_id: 'work-project', title: 'Memory pass · Archived work chat',
        created_at: timestamp(120), last_activity_at: timestamp(120), last_read_at: timestamp(300),
        archived: false, local: true,
        helper: {
          kind: 'memory_pass', state: 'attention', source_chat_id: 'src', archive_path: 'archive/src.md',
          doc_path: '', source_title: 'Archived work chat', source_project: '', archive_policy: 'when_clean',
        },
      },
    ] as unknown as typeof store.chats
    const { default: HomeRecentChats } = await import('../HomeRecentChats.vue')
    const wrapper = mount(HomeRecentChats, { attachTo: document.body })
    await nextTick()

    const workLane = wrapper.find('[data-lane-key="work"]')
    expect(workLane.findAll('.home-insight-row')).toHaveLength(1)
    expect(workLane.find('.home-chat-tidy-note').text()).toBe('needs attention')
    expect(workLane.find('.home-lane-status-text').text())
      .toBe('1 chat needs your attention. 1 agent still working.')
    wrapper.unmount()
  })

  it('keeps a malformed-helper pass reachable without counting it as attention', async () => {
    const store = seedChats()
    store.activeWorkspace = 'work'
    store.projects = [
      ...store.projects,
      { project_id: 'work-memory', name: 'Memory', workspace: 'work', kind: 'memory' },
    ] as unknown as typeof store.projects
    store.chats = [
      ...store.chats,
      {
        chat_id: 'fallback-pass', project_id: 'work-memory', title: 'Memory pass · Archived work chat',
        created_at: timestamp(120), last_activity_at: timestamp(120), last_read_at: timestamp(300),
        archived: false, local: true,
        pending_question: JSON.stringify({ questions: [{ question: 'Which project is this?' }] }),
        helper: { kind: 'legacy-memory-pass' },
      },
    ] as unknown as typeof store.chats
    const { default: HomeRecentChats } = await import('../HomeRecentChats.vue')
    const wrapper = mount(HomeRecentChats, { attachTo: document.body })
    await nextTick()

    const workLane = wrapper.find('[data-lane-key="work"]')
    // No helper means no insight row, so the ordinary chat row is the access path.
    expect(workLane.findAll('.home-insight-row')).toHaveLength(0)
    const passRow = workLane.findAll('.home-chat-item')
      .find(row => row.find('.home-chat-title').text() === 'Memory pass · Archived work chat')
    expect(passRow).toBeDefined()
    // The status sentence counts only real attention; the pass never adds one.
    expect(workLane.find('.home-lane-status-text').text())
      .toBe('nothing needs your attention. 1 agent still working.')
    wrapper.unmount()
  })

  it('does not create a chat list just for an archive', async () => {
    const store = seedChats(false)
    store.activeWorkspace = 'work'
    store.chats = [{
      chat_id: 'only-archiving', project_id: 'work-project', title: 'Archiving chat',
      created_at: timestamp(300), last_activity_at: timestamp(300), last_read_at: timestamp(300),
      archived: true, local: true, archive_path: 'archive/only-archiving.md',
    }] as unknown as typeof store.chats
    store.archivingChats = { 'only-archiving': true }
    const { default: HomeRecentChats } = await import('../HomeRecentChats.vue')
    const wrapper = mount(HomeRecentChats, { attachTo: document.body })
    await nextTick()

    expect(wrapper.find('.home-recent').exists()).toBe(false)
    wrapper.unmount()
  })

  // One lane on screen: up/down roams its rows, left/right has nowhere to go
  // and is consumed so ChatLayout's global handler does not roam elsewhere.
  it('roams the single lane vertically and consumes sideways arrows at its edge', async () => {
    const wrapper = await mountHome()
    const vm = wrapper.vm as unknown as { onArrow: (key: string) => boolean }
    const cards = wrapper.findAll('.home-chat-item')

    expect(vm.onArrow('ArrowDown')).toBe(true)
    expect(document.activeElement).toBe(cards[0].element)
    expect(vm.onArrow('ArrowDown')).toBe(true)
    expect(document.activeElement).toBe(cards[1].element)
    expect(vm.onArrow('ArrowUp')).toBe(true)
    expect(document.activeElement).toBe(cards[0].element)
    // No second lane to move to; the key is still consumed.
    expect(vm.onArrow('ArrowRight')).toBe(true)
    expect(document.activeElement).toBe(cards[0].element)
    expect(vm.onArrow('ArrowLeft')).toBe(true)
    expect(document.activeElement).toBe(cards[0].element)
  })

  // Rescue lanes (stale or unknown workspaces) stack beneath the selected
  // workspace's lane, so vertical motion crosses between them while horizontal
  // motion stays within one.
  it('crosses into stacked rescue lanes vertically and roams them horizontally', async () => {
    const store = seedChats()
    // A chat whose project vanished renders in an unknown-workspace rescue
    // lane below the active workspace's lane.
    store.projects = store.projects.filter(project => project.project_id !== 'work-project')
    store.chats = [
      ...store.chats,
      {
        chat_id: 'orphan', project_id: 'work-project', title: 'An orphaned chat',
        created_at: timestamp(90), last_activity_at: timestamp(90), last_read_at: timestamp(90), archived: false, local: true,
      },
    ] as unknown as typeof store.chats
    const { default: HomeRecentChats } = await import('../HomeRecentChats.vue')
    const wrapper = mount(HomeRecentChats, { attachTo: document.body })
    await nextTick()
    const vm = wrapper.vm as unknown as { onArrow: (key: string) => boolean }
    const lanes = wrapper.findAll('.home-lane')
    expect(lanes).toHaveLength(2)

    const laneRects = [
      { top: 0, left: 0, width: 600, height: 300 },
      { top: 320, left: 0, width: 600, height: 300 },
    ]
    lanes.forEach((lane, index) => {
      vi.spyOn(lane.element, 'getBoundingClientRect').mockReturnValue({
        ...laneRects[index],
        right: laneRects[index].left + laneRects[index].width,
        bottom: laneRects[index].top + laneRects[index].height,
        x: laneRects[index].left,
        y: laneRects[index].top,
        toJSON: () => ({}),
      })
    })

    const personalCards = lanes[0].findAll('.home-chat-item')
    const orphanCards = lanes[1].findAll('.home-chat-item')

    expect(vm.onArrow('ArrowDown')).toBe(true)
    expect(document.activeElement).toBe(personalCards[0].element)
    expect(vm.onArrow('ArrowDown')).toBe(true)
    expect(document.activeElement).toBe(orphanCards[0].element)
    // Stacked lanes: sideways roams within a lane.
    expect(vm.onArrow('ArrowRight')).toBe(true)
    expect(document.activeElement).toBe(orphanCards[1].element)
    expect(vm.onArrow('ArrowLeft')).toBe(true)
    expect(document.activeElement).toBe(orphanCards[0].element)
    expect(vm.onArrow('ArrowUp')).toBe(true)
    expect(document.activeElement).toBe(personalCards[0].element)
    wrapper.unmount()
  })

  it('consumes arrow keys at edges and reports no navigation without chats', async () => {
    const wrapper = await mountHome()
    const vm = wrapper.vm as unknown as { onArrow: (key: string) => boolean }
    vm.onArrow('ArrowDown')
    expect(vm.onArrow('ArrowUp')).toBe(true)

    const empty = await mountHome(false)
    const emptyVm = empty.vm as unknown as { onArrow: (key: string) => boolean }
    expect(emptyVm.onArrow('ArrowDown')).toBe(false)
  })

  it('makes quiet rows focusable buttons', async () => {
    const wrapper = await mountHome()
    expect(wrapper.find('.home-tier--quiet .home-chat-item').element.tagName).toBe('BUTTON')
  })

  // Regression: with focus on the body (empty-space click, or Esc back out of
  // a chat), the first arrow used to jump to whichever lane came first in DOM
  // order rather than the workspace the user is actually looking at.
  it('anchors the first arrow press to the active workspace lane', async () => {
    const store = seedChats()
    store.activeWorkspace = 'work'
    const { default: HomeRecentChats } = await import('../HomeRecentChats.vue')
    const wrapper = mount(HomeRecentChats, { attachTo: document.body })
    await nextTick()
    const vm = wrapper.vm as unknown as { onArrow: (key: string) => boolean }

    expect(vm.onArrow('ArrowDown')).toBe(true)
    const workCards = wrapper.find('[data-lane-key="work"]').findAll('.home-chat-item')
    expect(document.activeElement).toBe(workCards[0].element)
    wrapper.unmount()
  })
})


// Regression coverage for defects the lane rewrite introduced. The original
// suite asserted lane counts but had no assertion that every non-archived chat
// still reaches the screen, which is how these got through.
describe('HomeRecentChats regressions', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.restoreAllMocks()
    if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {}
  })

  it('still renders chats whose workspace is missing from workspaceOptions', async () => {
    const store = seedChats()
    // What a workspace rename or delete leaves behind: workspaces.value is
    // refreshed, projects.value[].workspace keeps the stale name.
    store.projects = [
      { project_id: 'personal-project', name: 'Personal project', workspace: 'renamed-away' },
    ] as unknown as typeof store.projects
    const { default: HomeRecentChats } = await import('../HomeRecentChats.vue')
    const wrapper = mount(HomeRecentChats, { attachTo: document.body })
    await nextTick()

    const titles = wrapper.findAll('.home-chat-title').map(n => n.text())
    expect(titles).toContain('Needs an answer')
    expect(titles).toContain('A quiet chat')
    wrapper.unmount()
  })

  it('does not print a quiet count and "all quiet" together', async () => {
    const wrapper = await mountHome()
    for (const summary of wrapper.findAll('.home-lane-status-text')) {
      expect(summary.text()).not.toMatch(/quiet\s+all quiet/)
    }
    wrapper.unmount()
  })

  // The lane header is derived from the same chat set as the rows beneath it,
  // so it can never claim a chat needs you with no row to click.
  it('keeps the lane needs-you count equal to the rows rendered', async () => {
    const store = seedChats()
    store.chats = [
      ...store.chats,
      {
        chat_id: 'asker', project_id: 'personal-project', title: 'Asks a question',
        pending_question: JSON.stringify({ questions: [{ question: 'Internal?' }] }),
        created_at: timestamp(30), last_activity_at: timestamp(30), last_read_at: timestamp(30), archived: false, local: true,
      },
    ] as unknown as typeof store.chats
    const { default: HomeRecentChats } = await import('../HomeRecentChats.vue')
    const wrapper = mount(HomeRecentChats, { attachTo: document.body })
    await nextTick()

    const personalLane = wrapper.find('[data-lane-key="personal"]')
    const summary = personalLane.find('.home-lane-status-text').text()
    const rows = personalLane.findAll('.home-tier--needsYou .home-chat-item').length
    const claimed = Number(/(\d+)\s+chat(?:s)?\s+need/.exec(summary)?.[1] ?? 0)
    expect(claimed).toBe(rows)
    wrapper.unmount()
  })
})

// The header is a single line: the workspace name and its status phrase sit
// together in the topline row, with "+ new" at the far end. The old face-and-
// sentence status row is gone.
describe('the lane header line', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.restoreAllMocks()
    if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {}
  })

  it('keeps the selected lane header for screen readers only', async () => {
    const wrapper = await mountHome()
    const lane = wrapper.find('[data-lane-key="personal"]')
    const header = lane.get('.home-lane-header')
    expect(header.classes()).toContain('home-lane-header--quiet')
    expect(header.find('.home-lane-name').exists()).toBe(false)
    expect(header.find('.home-lane-shortcut').exists()).toBe(false)
    expect(header.get('.home-lane-status-text').attributes('aria-live')).toBe('polite')
    wrapper.unmount()
  })

  it('speaks the needs and working state in the status phrase', async () => {
    const wrapper = await mountHome()
    const personal = wrapper.find('[data-lane-key="personal"]')
    // Seeded: one needs-you chat in personal, no agents working.
    expect(personal.find('.home-lane-status-text').text())
      .toBe('1 chat needs your attention. no agents working.')
    wrapper.unmount()
  })

  it('counts unread replies in the status phrase', async () => {
    const store = seedChats()
    store.chats = [
      ...store.chats,
      {
        chat_id: 'unread', project_id: 'personal-project', title: 'Unread reply',
        created_at: timestamp(30), last_activity_at: timestamp(30), last_read_at: timestamp(90),
        archived: false, local: true,
      },
    ] as unknown as typeof store.chats
    const { default: HomeRecentChats } = await import('../HomeRecentChats.vue')
    const wrapper = mount(HomeRecentChats, { attachTo: document.body })
    await nextTick()

    const lane = wrapper.find('[data-lane-key="personal"]')
    expect(lane.find('.home-lane-status-text').text())
      .toBe('2 chats need your attention. no agents working.')
    wrapper.unmount()
  })

  it('omits memory work in flight from the status phrase', async () => {
    const store = seedChats()
    store.chats = [
      ...store.chats,
      {
        chat_id: 'tidy', project_id: 'personal-project', title: 'Archived chat',
        created_at: timestamp(300), last_activity_at: timestamp(300), last_read_at: timestamp(300),
        archived: true, local: true, archive_path: 'archive/tidy.md',
      },
    ] as unknown as typeof store.chats
    store.archivingChats = { tidy: true }
    const { default: HomeRecentChats } = await import('../HomeRecentChats.vue')
    const wrapper = mount(HomeRecentChats, { attachTo: document.body })
    await nextTick()

    const lane = wrapper.find('[data-lane-key="personal"]')
    expect(lane.find('.home-lane-status-text').text())
      .toBe('1 chat needs your attention. no agents working.')
    wrapper.unmount()
  })
})

describe('HomeRecentChats new-chat entry', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.restoreAllMocks()
    if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {}
  })

  it('leaves new work to the composer on the selected lane', async () => {
    const wrapper = await mountHome()
    expect(wrapper.find('[data-lane-key="personal"] .home-lane-new').exists()).toBe(false)
    wrapper.unmount()
  })

  it('keeps a New action on a rescue lane and routes it to the shared picker', async () => {
    const store = seedChats()
    store.projects = [
      ...store.projects,
      { project_id: 'stale-general', name: 'General', workspace: 'renamed-away' },
    ] as unknown as typeof store.projects
    store.chats = store.chats.map(chat =>
      chat.chat_id === 'quiet' ? { ...chat, project_id: 'stale-general' } : chat,
    ) as unknown as typeof store.chats
    const { default: HomeRecentChats } = await import('../HomeRecentChats.vue')
    const wrapper = mount(HomeRecentChats, { attachTo: document.body })
    await nextTick()

    const rescue = wrapper.get('[data-lane-key="renamed-away"]')
    expect(rescue.get('.home-lane-name').text()).toBe('renamed away')
    const button = rescue.get('.home-lane-new')
    expect(button.attributes('aria-haspopup')).toBe('dialog')
    await button.trigger('click')
    expect(wrapper.emitted('choose-new-chat')?.[0]).toEqual(['renamed-away'])
    wrapper.unmount()
  })
})

describe('delegated task chats on Home', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.restoreAllMocks()
  })

  function task(overrides: Partial<Task>): Task {
    return {
      id: 'task-1', title: 'Ship it', status: 'in_progress', project_id: '', due: '',
      assignee: 'agent', chat_id: 'quiet', attempt_id: 'attempt-1', linked_chats: [],
      created_at: '', updated_at: '',
      revision: 'r1', relative_path: 'tasks/ship-it.md', attempt_state: 'running',
      attempt_outcome: '', attempt_summary: '', attempt_detail: '', live_attempt_id: 'attempt-1',
      ...overrides,
    } as Task
  }

  async function mountWithTask(overrides: Partial<Task>) {
    seedChats()
    const signals = useTaskSignalsStore()
    signals.tasks = [task(overrides)]
    signals.loadedWorkspace = 'personal'
    const { default: HomeRecentChats } = await import('../HomeRecentChats.vue')
    const wrapper = mount(HomeRecentChats, { attachTo: document.body })
    await nextTick()
    return wrapper
  }

  function rowFor(wrapper: Awaited<ReturnType<typeof mountWithTask>>, title: string) {
    return wrapper.findAll('.home-chat-item').find(row => row.text().includes(title))!
  }

  it.each(['blocked', 'needs_input'] as const)('keeps %s beside a sole command', async outcome => {
    const wrapper = await mountWithTask({ attempt_state: 'needs_you', attempt_outcome: outcome })
    useProjectStore().chatActions.quiet = [{
      id: 'cmd', kind: 'command', origin: 'engine', state: 'open', params: { command: 'echo test' },
      error: '', created_at: 2,
    }]
    await nextTick()
    const row = rowFor(wrapper, 'A quiet chat')
    expect(row.get('.home-chat-status').text()).toBe(outcome.replace('_', ' '))
    expect(row.get('.home-command-review').text()).toContain('Review command')
    wrapper.unmount()
  })

  it('files a task waiting on the user under needs you and names its outcome', async () => {
    const wrapper = await mountWithTask({ attempt_state: 'needs_you', attempt_outcome: 'needs_input' })
    const row = wrapper.get('.home-tier--needsYou').findAll('.home-chat-item')
      .find(r => r.text().includes('A quiet chat'))!
    expect(row.get('.home-chat-project').text()).toBe('Personal project')
    expect(row.get('.home-chat-task').find('.task-glyph').exists()).toBe(true)
    // Delegation is the relation this chat has with the task, and the badge
    // says so rather than leaving the word `task` to speak for it.
    expect(row.get('.home-chat-task').attributes('title')).toBe('Delegated board task')
    // A plain span cannot carry a name, so the qualifier is text: the row's
    // title for a pointer and a hidden line for a screen reader.
    expect(row.get('.home-chat-task').attributes('aria-label')).toBeUndefined()
    expect(row.attributes('title')).toBe('A quiet chat\nDelegated board task')
    expect(row.get('.list-row-heading .sr-only').text()).toBe(', Delegated board task')
    expect(row.get('.home-chat-status').text()).toBe('needs input')
    wrapper.unmount()
  })

  it.each([
    [{ attempt_state: 'needs_you', attempt_outcome: 'blocked' }, 'blocked'],
    [{ attempt_state: 'needs_you', attempt_outcome: '' }, 'waiting on you'],
    [{ status: 'in_review', attempt_state: 'ready_for_review', attempt_outcome: 'done' }, 'ready for review'],
    [{ attempt_state: 'running' }, 'working'],
    [{ attempt_state: 'stopped', live_attempt_id: '' }, 'no new activity'],
  ] as Array<[Partial<Task>, string]>)('reads %o as "%s"', async (overrides, phrase) => {
    const wrapper = await mountWithTask(overrides)
    expect(rowFor(wrapper, 'A quiet chat').get('.home-chat-status').text()).toBe(phrase)
    wrapper.unmount()
  })

  it('keeps a finished turn without a report out of needs you', async () => {
    const wrapper = await mountWithTask({
      attempt_state: 'needs_you', attempt_unreported: true,
      attempt_detail: 'the turn ended without a report from the agent',
    })
    expect(wrapper.find('.home-tier--needsYou').text()).not.toContain('A quiet chat')
    expect(rowFor(wrapper, 'A quiet chat').get('.home-chat-status').text()).toBe('no new activity')
    wrapper.unmount()
  })

  it('lets a live card speak for a running turn filed under needs you', async () => {
    const wrapper = await mountWithTask({ chat_id: 'needs', attempt_state: 'running' })
    const row = wrapper.get('.home-tier--needsYou').findAll('.home-chat-item')
      .find(r => r.text().includes('Needs an answer'))!
    expect(row.get('.home-chat-status').text()).toBe('waiting for you')
    wrapper.unmount()
  })

  it('does not read an earlier attempt\'s chat as the task\'s current state', async () => {
    seedChats()
    const store = useProjectStore()
    const quiet = store.chats.find(c => c.chat_id === 'quiet')!
    quiet.helper = { kind: 'task_delegation', task_id: 'task-1', task_revision: 'r1', attempt_id: 'attempt-0' }
    const signals = useTaskSignalsStore()
    signals.tasks = [task({ chat_id: 'newer-chat', attempt_state: 'needs_you', attempt_outcome: 'needs_input' })]
    signals.loadedWorkspace = 'personal'
    const { default: HomeRecentChats } = await import('../HomeRecentChats.vue')
    const wrapper = mount(HomeRecentChats, { attachTo: document.body })
    await nextTick()
    expect(wrapper.find('.home-tier--needsYou').text()).not.toContain('A quiet chat')
    expect(rowFor(wrapper, 'A quiet chat').get('.home-chat-status').text()).toBe('no new activity')
    wrapper.unmount()
  })

  it('keeps a ready-for-review task out of needs you', async () => {
    const wrapper = await mountWithTask({ status: 'in_review', attempt_state: 'ready_for_review', attempt_outcome: 'done' })
    expect(wrapper.get('.home-tier--quiet').text()).toContain('A quiet chat')
    wrapper.unmount()
  })

  it('leaves ordinary chats without the task word', async () => {
    const wrapper = await mountWithTask({ chat_id: 'someone-else' })
    expect(wrapper.find('.home-chat-task').exists()).toBe(false)
    wrapper.unmount()
  })

  it.each([
    ['linked', { path: '/repos/app', branch: 'main', dirty: false, missing: false }, true],
    ['linked to a missing folder', { path: '/repos/app', branch: '', dirty: false, missing: true }, false],
    ['unlinked', undefined, false],
  ])('marks the project line of a chat in a %s project, not the chat', async (_label, repo, tagged) => {
    seedChats()
    const store = useProjectStore()
    const project = store.projectFor('quiet')!
    project.repo = repo
    const { default: HomeRecentChats } = await import('../HomeRecentChats.vue')
    const wrapper = mount(HomeRecentChats, { attachTo: document.body })
    await nextTick()
    const row = rowFor(wrapper, 'A quiet chat')
    // The "·" before the status is a sibling rule: the status must follow the
    // project group directly, marked or not.
    expect(row.get('.home-chat-status').element.previousElementSibling?.classList.contains('home-chat-project-group')).toBe(true)
    const tag = row.find('.code-mark')
    expect(tag.exists()).toBe(tagged)
    expect(row.find('.home-chat-code').exists()).toBe(false)
    if (tag.exists()) {
      expect(tag.text()).toBe('›_')
      expect(tag.attributes('aria-hidden')).toBe('true')
      expect(row.text()).toContain('Linked to a repository: app')
    } else {
      expect(row.text()).not.toContain('Linked to a repository')
    }
    wrapper.unmount()
  })
})

describe('linked task chats on Home', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.restoreAllMocks()
  })

  /**
   * A task the chat only works on: no delegation, so no attempt of its own and
   * nothing about the task's state is this chat's to act on.
   */
  function linkedTask(overrides: Partial<Task> = {}): Task {
    return {
      id: 'task-linked', title: 'Ship it', status: 'in_progress', project_id: '', due: '',
      assignee: 'agent', chat_id: '', attempt_id: '', linked_chats: ['quiet'],
      created_at: '', updated_at: '',
      revision: 'r1', relative_path: 'tasks/ship-it.md', attempt_state: '',
      attempt_outcome: '', attempt_summary: '', attempt_detail: '', live_attempt_id: '',
      ...overrides,
    } as Task
  }

  async function mountWithLinkedTask(overrides: Partial<Task> = {}) {
    seedChats()
    const signals = useTaskSignalsStore()
    signals.tasks = [linkedTask(overrides)]
    signals.loadedWorkspace = 'personal'
    const { default: HomeRecentChats } = await import('../HomeRecentChats.vue')
    const wrapper = mount(HomeRecentChats, { attachTo: document.body })
    await nextTick()
    return wrapper
  }

  function rowFor(wrapper: Awaited<ReturnType<typeof mountWithLinkedTask>>, title: string) {
    return wrapper.findAll('.home-chat-item').find(row => row.text().includes(title))!
  }

  it('tags a linked task chat and says it is only linked', async () => {
    const wrapper = await mountWithLinkedTask()
    const tag = rowFor(wrapper, 'A quiet chat').get('.home-chat-task')
    // The same checkbox glyph as a delegated chat.
    expect(tag.find('.task-glyph').exists()).toBe(true)
    // A link is a relation, not an attempt, and the badge says which it is.
    expect(tag.attributes('title')).toBe('Linked to a board task')
    expect(tag.attributes('aria-label')).toBeUndefined()
    expect(rowFor(wrapper, 'A quiet chat').attributes('title'))
      .toBe('A quiet chat\nLinked to a board task')
    expect(rowFor(wrapper, 'A quiet chat').get('.list-row-heading .sr-only').text())
      .toBe(', Linked to a board task')
    wrapper.unmount()
  })

  it('does not promote a linked task chat to needs you when the task waits on the user', async () => {
    const wrapper = await mountWithLinkedTask({
      attempt_state: 'needs_you', attempt_outcome: 'needs_input',
      attempt_id: 'attempt-1', live_attempt_id: 'attempt-1',
    })
    expect(wrapper.find('.home-tier--needsYou').text()).not.toContain('A quiet chat')
    const row = rowFor(wrapper, 'A quiet chat')
    // The task's state is not this chat's to report: the link says nothing
    // about the attempt, so the row keeps the plain tier phrase.
    expect(row.get('.home-chat-status').text()).toBe('no new activity')
    expect(row.text()).not.toContain('needs input')
    wrapper.unmount()
  })

  it('drops the badge when the refreshed task no longer links the chat', async () => {
    const wrapper = await mountWithLinkedTask()
    expect(wrapper.find('.home-chat-task').exists()).toBe(true)
    // What the `tasks_changed` re-read delivers after the unlink.
    useTaskSignalsStore().tasks = [linkedTask({ linked_chats: [] })]
    await nextTick()
    expect(wrapper.find('.home-chat-task').exists()).toBe(false)
    wrapper.unmount()
  })
})

it('files a chat whose last turn failed under needs you with the error and next step', async () => {
  const store = seedChats()
  store.chats.push({
    chat_id: 'failed', project_id: 'personal-project', title: 'Failed turn',
    created_at: timestamp(60 * 60), last_activity_at: timestamp(60 * 60), last_read_at: timestamp(60 * 60),
    archived: false, local: true,
    last_error: 'API Error: Request rejected (429) · you (x) have reached your weekly usage limit, upgrade for higher limits',
  } as unknown as typeof store.chats[number])
  const { default: HomeRecentChats } = await import('../HomeRecentChats.vue')
  const wrapper = mount(HomeRecentChats, { attachTo: document.body })
  await nextTick()

  const needsYou = wrapper.find('.home-tier--needsYou')
  expect(needsYou.text()).toContain('Failed turn')
  expect(needsYou.text()).toContain('usage limit reached · switch model or retry')
  wrapper.unmount()
})

it('names a scheduled retry on a chat whose turn did not fail', async () => {
  setActivePinia(createPinia())
  const store = seedChats()
  const nextAt = new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString()
  store.chats.push({
    chat_id: 'retrying', project_id: 'personal-project', title: 'Retrying chat',
    created_at: timestamp(60 * 60), last_activity_at: timestamp(60 * 60), last_read_at: timestamp(2 * 60 * 60),
    archived: false, local: true,
    retry: { status: 'pending', next_at: nextAt, last_error: '', attempts: 0, interval_seconds: 300 },
  } as unknown as typeof store.chats[number])
  const { default: HomeRecentChats } = await import('../HomeRecentChats.vue')
  const wrapper = mount(HomeRecentChats, { attachTo: document.body })
  await nextTick()

  const row = wrapper.findAll('.home-tier--retry .home-chat-item')
    .find(item => item.find('.home-chat-title').text() === 'Retrying chat')!
  expect(row.text()).toContain('automatic retry at')
  expect(row.text()).not.toContain('new reply')
  wrapper.unmount()
})

it('names a scheduled retry without a time when the retry has none', async () => {
  setActivePinia(createPinia())
  const store = seedChats()
  store.chats.push({
    chat_id: 'retrying', project_id: 'personal-project', title: 'Retrying chat',
    created_at: timestamp(60 * 60), last_activity_at: timestamp(60 * 60), last_read_at: timestamp(2 * 60 * 60),
    archived: false, local: true,
    retry: { status: 'pending', next_at: '', last_error: 'mcp', attempts: 0, interval_seconds: 300 },
  } as unknown as typeof store.chats[number])
  const { default: HomeRecentChats } = await import('../HomeRecentChats.vue')
  const wrapper = mount(HomeRecentChats, { attachTo: document.body })
  await nextTick()

  const row = wrapper.findAll('.home-tier--retry .home-chat-item')
    .find(item => item.find('.home-chat-title').text() === 'Retrying chat')!
  expect(row.find('.home-chat-status').text()).toBe('automatic retry scheduled')
  wrapper.unmount()
})

it('distinguishes a failed automatic retry from active work and a manual retry', async () => {
  setActivePinia(createPinia())
  const store = seedChats()
  const retry = { status: 'pending', next_at: '', last_error: '', attempts: 0, interval_seconds: 300 } as const
  const failed = {
    project_id: 'personal-project',
    created_at: timestamp(60), last_activity_at: timestamp(60), archived: false, local: true,
    last_error: 'API Error: Request rejected (429) · you have reached your weekly usage limit',
  }
  store.chats.push(
    { ...failed, chat_id: 'auto', title: 'Automatic failure', retry } as typeof store.chats[number],
    { ...failed, chat_id: 'active', title: 'Still working', retry } as typeof store.chats[number],
    { ...failed, chat_id: 'manual', title: 'Manual draft', last_error: '', retry: { ...retry, manual_only: true } } as typeof store.chats[number],
  )
  store.projectStreaming = { ...store.projectStreaming, active: true }
  const { default: HomeRecentChats } = await import('../HomeRecentChats.vue')
  const wrapper = mount(HomeRecentChats)
  await nextTick()

  await wrapper.setProps({ pinned: ['auto', 'active', 'manual'] })
  expect(wrapper.get('.home-tier--retry').text()).toContain('Automatic failure')
  expect(wrapper.get('.home-tier--retry').text()).toContain('automatic retry scheduled · usage limit reached')
  expect(wrapper.get('.home-tier--working .home-chat-status').text()).toBe('retry scheduled')
  expect(wrapper.get('.home-tier--needsYou').text()).toContain('Manual draft')
  expect(wrapper.get('.home-tier--needsYou').text()).not.toContain('Automatic failure')
  wrapper.unmount()
})

// The naming placeholder: one bar, one class name, and a name that reaches
// assistive tech. Home used to carry its own shimmer rule, so the same class
// name meant two different bars.
describe('the naming placeholder on Home', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.restoreAllMocks()
  })

  async function mountWithPendingTitle() {
    const store = seedChats()
    store.chats = [
      ...store.chats,
      {
        chat_id: 'naming', project_id: 'personal-project', title: 'New Chat',
        title_status: 'pending',
        created_at: timestamp(30), last_activity_at: timestamp(30), last_read_at: timestamp(30),
        archived: false, local: true,
      },
    ] as unknown as typeof store.chats
    const { default: HomeRecentChats } = await import('../HomeRecentChats.vue')
    const wrapper = mount(HomeRecentChats, { attachTo: document.body })
    await nextTick()
    return wrapper
  }

  it('shows the shared placeholder and names the row once', async () => {
    const wrapper = await mountWithPendingTitle()
    const row = wrapper.findAll('.home-chat-item').find(item => item.find('.title-shimmer').exists())!
    expect(row).toBeTruthy()
    const bar = row.get('.title-shimmer')
    // A bare span is role=generic, which cannot be named: the bar is hidden
    // from assistive tech and the name travels as text beside it.
    expect(bar.attributes('aria-hidden')).toBe('true')
    expect(bar.attributes('aria-label')).toBeUndefined()
    expect(bar.attributes('title')).toBe('Naming conversation')
    const names = row.findAll('.sr-only').filter(node => node.text() === 'Naming conversation')
    expect(names).toHaveLength(1)
    // Once, and only once, so a screen reader does not hear it twice.
    expect(row.text().split('Naming conversation').length - 1).toBe(1)
    // The placeholder stands in for the title, so the temporary one never shows.
    expect(row.text()).not.toContain('New Chat')
    wrapper.unmount()
  })

  it('loads the shared placeholder stylesheet instead of keeping its own bar', () => {
    const here = join(__dirname, '..')
    const source = readFileSync(join(here, 'HomeRecentChats.vue'), 'utf8')
    expect(source).toContain('<style scoped src="./titleShimmer.css">')
    // One class name, one bar: the local rule is gone.
    expect(source).not.toMatch(/\.title-shimmer\s*\{/)
  })
})
