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
    expect(list.get('#recent-heading').text()).toBe('Work $& içinde son açılanlar')
  } finally {
    languagePreference.value = 'auto'
    list.unmount()
  }
})

it('shows the last five other available chats in open order, even with gaps in history', async () => {
  const store = useProjectStore()
  store.projects = [
    { project_id: 'notes', name: 'Notes', workspace: 'work' },
    { project_id: 'elsewhere', name: 'Elsewhere', workspace: 'personal' },
  ] as typeof store.projects
  const chat = (id: string, fields: Partial<ChatInfo> = {}): ChatInfo => ({
    chat_id: id, project_id: 'notes', title: id, ...fields,
  }) as ChatInfo
  store.chats = [
    ...['one', 'two', 'three', 'four', 'five', 'six', 'current'].map(id => chat(id)),
    chat('archived', { archived: true }),
    chat('moved', { project_id: 'elsewhere' }),
  ]
  for (const id of ['one', 'two', 'three', 'four', 'five', 'six', 'three', 'archived', 'deleted', 'moved', 'current']) {
    rememberOpenedChat('work', id, store.chats)
  }

  const list = mount(RecentChatList, { props: { chatId: 'current', workspace: 'work', headingId: 'recent-heading' } })
  const rows = list.findAll('button')
  expect(rows.map(row => row.get('.recent-chat-title').text())).toEqual(['three', 'six', 'five', 'four', 'two'])
  await rows[0].trigger('click')
  expect(list.emitted('select')).toEqual([['three']])
  list.unmount()
})
