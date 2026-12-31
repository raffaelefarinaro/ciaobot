// @vitest-environment jsdom

import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, expect, it, vi } from 'vitest'
import { installI18n, languagePreference } from '../../i18n'
import { rememberOpenedChat } from '../../lib/recentChats'
import type { ChatInfo } from '../../lib/types'
import { useProjectStore } from '../../stores/projects'
import RecentChatList from '../RecentChatList.vue'

beforeEach(() => {
  setActivePinia(createPinia())
  localStorage.clear()
})

it('reorders the heading for Turkish and keeps the workspace name literal', async () => {
  const list = mount(RecentChatList, {
    props: { chatId: 'current', workspace: 'Work $&', headingId: 'recent-heading' },
    global: { plugins: [installI18n] },
  })
  try {
    languagePreference.value = 'tr'
    await vi.dynamicImportSettled()
    await flushPromises()
    expect(list.get('#recent-heading').text()).toBe('Work $& içindeki sohbetler')
  } finally {
    languagePreference.value = 'auto'
    list.unmount()
  }
})

it('puts three eligible recent chats first and shows the rest exactly once, even with gaps in history', async () => {
  const store = useProjectStore()
  store.projects = [
    { project_id: 'notes', name: 'Notes', workspace: 'work' },
    { project_id: 'elsewhere', name: 'Elsewhere', workspace: 'personal' },
  ] as typeof store.projects
  const chat = (id: string, fields: Partial<ChatInfo> = {}): ChatInfo => ({
    chat_id: id, project_id: 'notes', title: id, created_at: '', ...fields,
  }) as ChatInfo
  store.chats = [
    ...['one', 'two', 'three', 'four', 'five', 'six', 'current'].map(id => chat(id)),
    chat('archived', { archived: true }),
    chat('remote', { local: false }),
    chat('care', { schedule_id: 'system-memory-curation@work' }),
    chat('moved', { project_id: 'elsewhere' }),
  ]
  for (const id of ['one', 'two', 'three', 'four', 'five', 'six', 'three', 'archived', 'deleted', 'moved', 'current']) {
    rememberOpenedChat('work', id, store.chats)
  }

  const list = mount(RecentChatList, { props: { chatId: 'current', workspace: 'work', headingId: 'recent-heading' } })
  const rows = list.findAll('.recent-chat-row')
  const titles = rows.map(row => row.get('.recent-chat-title').text())
  expect(titles.slice(0, 3)).toEqual(['three', 'six', 'five'])
  expect(titles.slice(3).sort()).toEqual(['four', 'one', 'two'])
  await rows[0].trigger('click')
  expect(list.emitted('select')).toEqual([['three']])
  list.unmount()
})

it('filters the whole workspace, counts recent matches and follows changes while open', async () => {
  const store = useProjectStore()
  store.projects = [{ project_id: 'notes', name: 'Notes', workspace: 'work' }] as typeof store.projects
  store.chats = ['current', 'recent', 'shell', 'agent', 'news', 'idle', 'decision'].map(id => ({
    chat_id: id, project_id: 'notes', title: id, created_at: '', archived: false, local: true,
  } as ChatInfo))
  store.projectStreaming = { current: true, recent: true }
  store.runningShells = { shell: 2 }
  store.runningAgents = { agent: 3 }
  store.chats[4].last_activity_at = '2026-08-11T12:00:00Z'
  store.chats[4].last_read_at = '2026-08-10T12:00:00Z'
  store.chats[6].pending_question = JSON.stringify({ questions: [{ question: 'Which option?' }] })
  rememberOpenedChat('work', 'recent', store.chats)
  const list = mount(RecentChatList, { props: { chatId: 'current', workspace: 'work', headingId: 'heading' } })
  const titles = () => list.findAll('.recent-chat-title').map(row => row.text())
  const filter = (name: string) => list.findAll('button').find(b => b.text() === name)!
  expect(titles()[0]).toBe('recent')
  expect(titles()).toHaveLength(6)
  expect(list.find('.chat-signal--needs').exists()).toBe(true)
  await filter('Working (3)').trigger('click')
  expect(titles().sort()).toEqual(['agent', 'recent', 'shell'])
  store.runningAgents = {}
  await flushPromises()
  expect(titles().sort()).toEqual(['recent', 'shell'])
  expect(filter('Working (2)')).toBeDefined()
  await filter('To read (1)').trigger('click')
  expect(titles()).toEqual(['news'])
  await filter('Earlier').trigger('click')
  expect(titles().sort()).toEqual(['agent', 'idle'])
  await filter('All').trigger('click')
  expect(titles()[0]).toBe('recent')
  list.unmount()
})

it('keeps the current filter usable when its last chat stops working', async () => {
  const store = useProjectStore()
  store.projects = [{ project_id: 'notes', name: 'Notes', workspace: 'work' }] as typeof store.projects
  store.chats = [{ chat_id: 'only', project_id: 'notes', title: 'Only', created_at: '' }] as ChatInfo[]
  store.projectStreaming = { only: true }
  const list = mount(RecentChatList, {
    attachTo: document.body, props: { chatId: 'current', workspace: 'work', headingId: 'heading' },
  })
  const working = list.findAll('button').find(b => b.text() === 'Working (1)')!
  await working.trigger('click')
  list.get<HTMLButtonElement>('.recent-chat-row').element.focus()
  store.projectStreaming = {}
  await flushPromises()
  expect(list.findAll('.recent-chat-row')).toHaveLength(0)
  expect(document.activeElement).toBe(working.element)
  await list.findAll('button').find(b => b.text() === 'All')!.trigger('click')
  expect(list.get('.recent-chat-title').text()).toBe('Only')
  list.unmount()
})

it('shows an unread reply with a running shell once in All but in both status filters', async () => {
  const store = useProjectStore()
  store.projects = [{ project_id: 'notes', name: 'Notes', workspace: 'work' }] as typeof store.projects
  store.chats = [{
    chat_id: 'build', project_id: 'notes', title: 'Build',
    last_activity_at: '2026-08-11T12:00:00Z', last_read_at: '2026-08-10T12:00:00Z',
  }] as ChatInfo[]
  store.runningShells = { build: 1 }
  const list = mount(RecentChatList, { props: { chatId: 'current', workspace: 'work', headingId: 'heading' } })
  for (const label of ['All', 'Working (1)', 'To read (1)']) {
    await list.findAll('[role="tab"]').find(tab => tab.text() === label)!.trigger('click')
    expect(list.findAll('.recent-chat-title').map(row => row.text())).toEqual(['Build'])
  }
  list.unmount()
})
